package charts

import (
	"context"
	"fmt"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
	tagAdmin "openreplay/backend/pkg/tags/admin"
)

const tagTriggerEvent = "TAG_TRIGGER"

// MaxTags is the most tags returned when the filters don't name the
// tags: the ones with the most users are kept.
const MaxTags = 100

// tagsSessionsLookbackMs: when the tags are narrowed by the sessions
// table, the sessions that started up to 2 hours before the period are kept,
// their tags may have been triggered during the period.
const tagsSessionsLookbackMs = uint64(2 * time.Hour / time.Millisecond)

const tagsSessionsStartCondition = "s.datetime >= toDateTime(@sessionsStartTimestamp/1000)"

// tagIdExpr reads the tag of a TAG_TRIGGER event; same accessor as the tag_id
// filter (see propertyKeyMap), cast to an integer.
const tagIdExpr = `toInt64(toFloat64OrNull(toString(getSubcolumn(main."$properties", 'tag_id'))))`

// StoredTags lists the tags stored for a project.
type StoredTags interface {
	ListForFilters(projectID int) ([]tagAdmin.TagsForFiltersItem, error)
}

// TagUsers is the number of unique users who triggered a tag, and how
// many times the tag was triggered.
type TagUsers struct {
	TagID      int64  `json:"tagId"`
	TagName    string `json:"tagName"`
	UsersCount uint64 `json:"usersCount"`
	UsageCount uint64 `json:"usageCount"`
}

// tagCounts is a row of the tags query.
type tagCounts struct {
	users, usage uint64
}

// TagsData is the result of a series of the tags metric.
// TotalUsers is the number of unique users who triggered at least one of the
// selected tags (a user who triggered two tags counts once, so it is not the
// sum of the users of the tags); TotalUsage is the sum of the usage of the
// tags.
// A user is a user_id, or the distinct_id (user_uuid) when there is no user_id.
type TagsData struct {
	Tags       []TagUsers `json:"tags"`
	TotalUsers uint64     `json:"totalUsers"`
	TotalUsage uint64     `json:"totalUsage"`
}

type TagsQueryBuilder struct {
	Logger logger.Logger
	Tags   StoredTags
}

func (f *TagsQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	if f.Tags == nil {
		return nil, fmt.Errorf("tags: the tags service is not available")
	}
	stored, err := f.Tags.ListForFilters(p.ProjectId)
	if err != nil {
		return nil, fmt.Errorf("tags: list tags: %w", err)
	}

	seriesMap := make(map[string]interface{}, len(p.Series))
	for i, series := range p.Series {
		tagFilters, others := splitTagFilters(series.Filter.Filters)
		tags, allTags := selectTags(tagFilters, stored)
		res := TagsData{Tags: tags}

		if len(tags) > 0 {
			_start := time.Now()
			query, params, err := f.buildTagsQuery(p, series, others, tags)
			if err != nil {
				f.Logger.Error(ctx, "buildTagsQuery %s: %v", series.Name, err)
				return nil, fmt.Errorf("series %s: %v", series.Name, err)
			}
			f.Logger.Debug(ctx, "Executing query: %s", query)
			counts, totalUsers, err := f.scanTags(ctx, conn, query, params)
			if err != nil {
				f.Logger.Error(ctx, "Tags %s error: %v, query: %s", series.Name, err, query)
				return nil, fmt.Errorf("series %s: %v", series.Name, err)
			}
			res.Tags = rankTags(tags, counts, allTags)
			res.TotalUsers = totalUsers
			for _, tag := range res.Tags {
				res.TotalUsage += tag.UsageCount
			}
			if time.Since(_start) > 2*time.Second {
				f.Logger.Warn(ctx, "Query execution took longer than 2s: %s", query)
			}
		}
		seriesMap[SeriesKey(series.Name, fmt.Sprintf("Series %d", i+1))] = res
	}
	return map[string]interface{}{"series": seriesMap}, nil
}

// scanTags returns the counts of each tag, and the unique users of all the
// tags together: the row of the query without a tag (see buildTagsQuery).
func (f *TagsQueryBuilder) scanTags(ctx context.Context, conn driver.Conn, query string, params map[string]any) (map[int64]tagCounts, uint64, error) {
	rows, err := conn.Query(ctx, query, convertParams(params)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	counts := map[int64]tagCounts{}
	var totalUsers uint64
	for rows.Next() {
		var tagID *int64
		var c tagCounts
		if err = rows.Scan(&tagID, &c.users, &c.usage); err != nil {
			return nil, 0, err
		}
		if tagID != nil {
			counts[*tagID] = c
		} else {
			totalUsers = c.users
		}
	}
	return counts, totalUsers, rows.Err()
}

// rankTags sets the users and the usage of the tags and sorts them, the most used first.
// When the tags were not named by the filters, only the first
// MaxTags are kept.
func rankTags(tags []TagUsers, counts map[int64]tagCounts, allTags bool) []TagUsers {
	for i := range tags {
		c := counts[tags[i].TagID]
		tags[i].UsersCount, tags[i].UsageCount = c.users, c.usage
	}
	sort.SliceStable(tags, func(a, b int) bool { return tags[a].UsersCount > tags[b].UsersCount })
	if allTags && len(tags) > MaxTags {
		tags = tags[:MaxTags]
	}
	return tags
}

// splitTagFilters separates the TAG_TRIGGER events, which select the tags of
// the metric, from the other filters, which narrow the users.
func splitTagFilters(filters []model.Filter) (tagFilters, others []model.Filter) {
	for _, flt := range filters {
		if flt.IsEvent && flt.Name == tagTriggerEvent {
			tagFilters = append(tagFilters, flt)
		} else {
			others = append(others, flt)
		}
	}
	return
}

func isTagIdProperty(name string) bool {
	return strings.ToUpper(strings.ReplaceAll(name, "_", "")) == "TAGID"
}

// tagFilterIds returns the tags a TAG_TRIGGER filter asks for (included) or
// rejects (excluded). The ids come from the value of the event itself or from
// its tag_id properties. all is true when the filter doesn't name any tag.
func tagFilterIds(flt model.Filter) (included, excluded []int64, all bool) {
	collect := func(values []string, operator string) {
		for _, v := range values {
			id, err := strconv.ParseInt(strings.TrimSpace(v), 10, 64)
			if err != nil {
				continue
			}
			if isNegativeOperator(operator) || operator == "notOn" {
				excluded = append(excluded, id)
			} else {
				included = append(included, id)
			}
		}
	}
	collect(flt.Value, flt.Operator)
	for _, sub := range flt.Filters {
		if isTagIdProperty(sub.Name) {
			collect(sub.Value, sub.Operator)
		}
	}
	return included, excluded, len(included) == 0
}

// selectTags returns the tags of a series: the ones of its TAG_TRIGGER
// filters, or all the stored tags of the project when no filter names a tag.
// A tag that is not stored anymore is kept, without a name.
// all is true when the stored tags were used.
func selectTags(tagFilters []model.Filter, stored []tagAdmin.TagsForFiltersItem) (tags []TagUsers, all bool) {
	names := make(map[int64]string, len(stored))
	for _, t := range stored {
		names[int64(t.TagID)] = t.Name
	}

	all = len(tagFilters) == 0
	var included []int64
	excluded := map[int64]bool{}
	for _, flt := range tagFilters {
		in, ex, anyTag := tagFilterIds(flt)
		included = append(included, in...)
		for _, id := range ex {
			excluded[id] = true
		}
		all = all || anyTag
	}
	if all {
		// the stored tags first, they are sorted by name
		ids := make([]int64, 0, len(stored)+len(included))
		for _, t := range stored {
			ids = append(ids, int64(t.TagID))
		}
		included = append(ids, included...)
	}

	res := make([]TagUsers, 0, len(included))
	seen := map[int64]bool{}
	for _, id := range included {
		if seen[id] || excluded[id] {
			continue
		}
		seen[id] = true
		res = append(res, TagUsers{TagID: id, TagName: names[id]})
	}
	return res, all
}

// filtersSource returns the payload and the series used to find the sessions
// matching the given filters of a series; breakdowns don't apply here.
func filtersSource(p *Payload, s model.Series, filters []model.Filter) (*Payload, model.Series) {
	metricPayload := *p.MetricPayload
	metricPayload.Breakdowns = nil
	source := *p
	source.MetricPayload = &metricPayload
	s.Filter.Filters = filters
	return &source, s
}

// eventsNarrowing returns the conditions that keep the events (alias main) of
// the sessions matching the filters of a series.
// The session filters that exist on the events table run on the events
// themselves; anything else needs the matching sessions, the ones that
// started up to 2 hours before the period included (tagsSessionsLookbackMs).
func eventsNarrowing(log logger.Logger, p *Payload, s model.Series, filters []model.Filter, qp *Params) ([]string, error) {
	if len(filters) == 0 {
		return nil, nil
	}
	if onEvents, onlyOnEvents := sessionFiltersOnEvents(filters); onlyOnEvents {
		return BuildSessionConditionsOnEvents(onEvents, "main", qp), nil
	}
	source, series := filtersSource(p, s, filters)
	ts := &TimeSeriesQueryBuilder{Logger: log}
	sub, err := ts.buildSubQuery(source, series, MetricSessionCount, qp)
	if err != nil {
		return nil, fmt.Errorf("buildSubQuery: %w", err)
	}
	sub = withSessionsLookback(sub, p, qp, tagsSessionsStartCondition)
	return []string{fmt.Sprintf("main.session_id IN (SELECT session_id FROM (%s) AS fs)", sub)}, nil
}

// withSessionsLookback makes a sessions sub-query keep the sessions that
// started up to 2 hours before the period (tagsSessionsLookbackMs): its lower
// time bound is replaced by condition, which reads @sessionsStartTimestamp.
func withSessionsLookback(sub string, p *Payload, qp *Params, condition string) string {
	if !strings.Contains(sub, sessionsStartCondition) {
		return sub
	}
	sessionsStart := uint64(0)
	if p.StartTimestamp > tagsSessionsLookbackMs {
		sessionsStart = p.StartTimestamp - tagsSessionsLookbackMs
	}
	qp.Set("sessionsStartTimestamp", sessionsStart)
	return strings.ReplaceAll(sub, sessionsStartCondition, condition)
}

func newTagsParams(p *Payload) *Params {
	qp := NewParams()
	qp.Set("projectId", p.ProjectId)
	qp.Set("startTimestamp", p.StartTimestamp)
	qp.Set("endTimestamp", p.EndTimestamp)
	return qp
}

// buildTagsQuery counts the unique users of each tag and how many times it
// was triggered. WITH ROLLUP adds a row for all the tags together, its tag_id
// is NULL: its users are the unique users of the selected tags.
func (f *TagsQueryBuilder) buildTagsQuery(p *Payload, s model.Series, others []model.Filter, tags []TagUsers) (string, map[string]any, error) {
	qp := newTagsParams(p)

	ids := make([]string, len(tags))
	for i, t := range tags {
		ids[i] = qp.Add(t.TagID)
	}
	where := []string{
		"main.project_id = @projectId",
		fmt.Sprintf(`main."$event_name" = '%s'`, tagTriggerEvent),
		"main.created_at >= toDateTime(@startTimestamp / 1000)",
		"main.created_at <= toDateTime(@endTimestamp / 1000)",
		fmt.Sprintf("%s IN (%s)", tagIdExpr, strings.Join(ids, ", ")),
	}

	narrowing, err := eventsNarrowing(f.Logger, p, s, others, qp)
	if err != nil {
		return "", nil, err
	}
	where = append(where, narrowing...)

	// The events table (ReplacingMergeTree) may hold several versions of a
	// row until its parts are merged: the inner query keeps the most recent
	// one (_timestamp) of each event, and drops the deleted events.
	// The rows of an event share (session_id, created_at, event_id).
	// A user is "$user_id", or distinct_id when the user is not identified.
	q := fmt.Sprintf(`
SELECT tag_id,
       uniqExact(user_id) AS users_count,
       count() AS usage_count
FROM (SELECT argMax(%s, main._timestamp) AS tag_id,
             argMax(coalesce(nullIf(main."$user_id", ''), main.distinct_id), main._timestamp) AS user_id,
             argMax(main._is_deleted, main._timestamp) AS is_deleted
      FROM %s AS main
      WHERE %s
      GROUP BY main.session_id, main.created_at, main.event_id
      HAVING NOT is_deleted) AS latest
GROUP BY tag_id WITH ROLLUP
ORDER BY users_count DESC, tag_id;`, tagIdExpr, getMainEventsTable(p.StartTimestamp), strings.Join(where, "\n        AND "))
	return q, qp.Values(), nil
}

// sessionFiltersOnEvents reports whether all the filters are session filters
// with an equivalent column on the events table, and returns them.
func sessionFiltersOnEvents(filters []model.Filter) ([]model.Filter, bool) {
	for _, flt := range filters {
		if flt.IsEvent {
			return nil, false
		}
		name := sessionFilterName(flt)
		if _, ok := SessionColumns[name]; !ok || !CanRunOnEventsTable(flt) {
			return nil, false
		}
	}
	return filters, true
}
