package charts

import (
	"context"
	"fmt"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

// featuresUsersStartCondition is the lower time bound of the sessions of the
// users query: the sessions that started up to 2 hours before the period,
// or that were still running by then (their start + their duration, in ms).
const featuresUsersStartCondition = "(s.datetime >= toDateTime(@sessionsStartTimestamp/1000) OR s.datetime >= toDateTime((@sessionsStartTimestamp-s.duration)/1000))"

// MaxFeaturesEvents is the number of events returned by the features metric:
// the ones with the highest count.
const MaxFeaturesEvents = 10

// featuresEventKinds are the kinds of events of the features metric, the
// values of metricValue (model.MetricValueFeatures), with the condition that
// selects their events: the auto-captured clicks and page visits, and the
// custom events (all the events that are not auto-captured).
var featuresEventKinds = map[string]string{
	"click":    `(main."$auto_captured" AND main."$event_name" = 'CLICK')`,
	"location": `(main."$auto_captured" AND main."$event_name" = 'LOCATION')`,
	"custom":   `NOT main."$auto_captured"`,
}

// featuresEventsCondition selects the events of the kinds of metricValue, all
// the kinds when it is empty.
func featuresEventsCondition(metricValue []string) (string, error) {
	selected := map[string]bool{}
	for _, v := range model.CleanMetricValue(metricValue) {
		kind := strings.ToLower(strings.TrimSpace(v))
		if _, ok := featuresEventKinds[kind]; !ok {
			return "", fmt.Errorf("unsupported metricValue '%s' for features, supported values: %s", v, strings.Join(model.MetricValueFeatures, ", "))
		}
		selected[kind] = true
	}
	// in the order of model.MetricValueFeatures, whatever the order of metricValue
	conds := make([]string, 0, len(featuresEventKinds))
	for _, kind := range model.MetricValueFeatures {
		if len(selected) == 0 || selected[kind] {
			conds = append(conds, featuresEventKinds[kind])
		}
	}
	return "(" + strings.Join(conds, " OR ") + ")", nil
}

// featuresValueExpr is the value of an event of the features metric: the
// label of a click, the path of a page visit, nothing for a custom event.
const featuresValueExpr = `multiIf(main."$auto_captured" AND main."$event_name" = 'CLICK', toString(getSubcolumn(main."$properties", 'label')),
                                   main."$auto_captured" AND main."$event_name" = 'LOCATION', toString(main."$current_path"),
                                   NULL)`

// FeatureEvent is an event of the features metric: how many times it happened
// during the period, and for how many unique users.
// Value tells the clicks (their label) and the page visits (their path)
// apart, each value is an event of its own; it is nil (null) for the custom
// events.
type FeatureEvent struct {
	EventName    string  `json:"eventName"`
	AutoCaptured bool    `json:"autoCaptured"`
	Value        *string `json:"value"`
	EventsCount  uint64  `json:"eventsCount"`
	UsersCount   uint64  `json:"usersCount"`
}

// FeaturesData is the result of a series of the features metric.
// TotalUsers is the number of unique users of the period; TotalEvents is the
// number of events of the kinds of metricValue (see featuresEventsCondition), all of them
// and not only the ones of Events; Events are the MaxFeaturesEvents events
// with the highest count.
// Everything follows the filters of the series.
type FeaturesData struct {
	Events      []FeatureEvent `json:"events"`
	TotalUsers  uint64         `json:"totalUsers"`
	TotalEvents uint64         `json:"totalEvents"`
}

type FeaturesQueryBuilder struct {
	Logger logger.Logger
}

func (f *FeaturesQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	seriesMap := make(map[string]interface{}, len(p.Series))
	for i, series := range p.Series {
		res := FeaturesData{Events: []FeatureEvent{}}
		_start := time.Now()

		query, params, err := f.buildUsersQuery(p, series)
		if err != nil {
			f.Logger.Error(ctx, "buildUsersQuery %s: %v", series.Name, err)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		f.Logger.Debug(ctx, "Executing query: %s", query)
		if err = conn.QueryRow(ctx, query, convertParams(params)...).Scan(&res.TotalUsers); err != nil {
			f.Logger.Error(ctx, "Features users %s error: %v, query: %s", series.Name, err, query)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}

		query, params, err = f.buildEventsQuery(p, series)
		if err != nil {
			f.Logger.Error(ctx, "buildEventsQuery %s: %v", series.Name, err)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		f.Logger.Debug(ctx, "Executing query: %s", query)
		if res.Events, res.TotalEvents, err = f.scanEvents(ctx, conn, query, params); err != nil {
			f.Logger.Error(ctx, "Features events %s error: %v, query: %s", series.Name, err, query)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		if time.Since(_start) > 2*time.Second {
			f.Logger.Warn(ctx, "Query execution took longer than 2s: %s", query)
		}
		seriesMap[SeriesKey(series.Name, fmt.Sprintf("Series %d", i+1))] = res
	}
	return map[string]interface{}{"series": seriesMap}, nil
}

// scanEvents returns the top events and the total of the events; every row
// carries the total.
func (f *FeaturesQueryBuilder) scanEvents(ctx context.Context, conn driver.Conn, query string, params map[string]any) ([]FeatureEvent, uint64, error) {
	rows, err := conn.Query(ctx, query, convertParams(params)...)
	if err != nil {
		return nil, 0, err
	}
	defer rows.Close()

	events := []FeatureEvent{}
	var total uint64
	for rows.Next() {
		var e FeatureEvent
		if err = rows.Scan(&e.EventName, &e.AutoCaptured, &e.Value, &e.EventsCount, &e.UsersCount, &total); err != nil {
			return nil, 0, err
		}
		events = append(events, e)
	}
	return events, total, rows.Err()
}

// buildUsersQuery counts the unique users of the sessions of the period that
// match the filters of the series; the sessions that started up to 2 hours
// before the period, or still running by then, are included.
func (f *FeaturesQueryBuilder) buildUsersQuery(p *Payload, s model.Series) (string, map[string]any, error) {
	qp := newTagsParams(p)
	source, series := filtersSource(p, s, s.Filter.Filters)
	ts := &TimeSeriesQueryBuilder{Logger: f.Logger}
	sub, err := ts.buildSubQuery(source, series, metricRetentionUsers, qp)
	if err != nil {
		return "", nil, fmt.Errorf("buildSubQuery: %w", err)
	}
	sub = withSessionsLookback(sub, p, qp, featuresUsersStartCondition)
	// user_id when it is not NULL, whatever its value, or user_uuid
	// (the distinct_id of the events of a session without a user_id)
	q := fmt.Sprintf(`
SELECT uniqExact(coalesce(user_id, toString(user_uuid))) AS total_users
FROM (%s) AS ps;`, sub)
	return q, qp.Values(), nil
}

// buildEventsQuery counts the events of the metric by name and value, with their unique
// users, and keeps the MaxFeaturesEvents with the highest count; total_events
// is the count of all of them, whatever their rank.
func (f *FeaturesQueryBuilder) buildEventsQuery(p *Payload, s model.Series) (string, map[string]any, error) {
	qp := newTagsParams(p)
	kinds, err := featuresEventsCondition(p.MetricValue)
	if err != nil {
		return "", nil, err
	}
	where := []string{
		"main.project_id = @projectId",
		"main.created_at >= toDateTime(@startTimestamp / 1000)",
		"main.created_at <= toDateTime(@endTimestamp / 1000)",
		kinds,
	}
	narrowing, err := eventsNarrowing(f.Logger, p, s, s.Filter.Filters, qp)
	if err != nil {
		return "", nil, err
	}
	where = append(where, narrowing...)
	qp.Set("maxEvents", MaxFeaturesEvents)

	// The events table (ReplacingMergeTree) may hold several versions of a
	// row until its parts are merged: the inner query keeps the most recent
	// one (_timestamp) of each event, and drops the deleted events.
	// The rows of an event share ("$event_name", session_id, created_at, event_id).
	// A user is "$user_id", or distinct_id when the user is not identified.
	q := fmt.Sprintf(`
SELECT event_name,
       auto_captured,
       value,
       events_count,
       users_count,
       sum(events_count) OVER () AS total_events
FROM (SELECT event_name,
             auto_captured,
             value,
             count() AS events_count,
             uniqExact(user_id) AS users_count
      FROM (SELECT main."$event_name" AS event_name,
                   main."$auto_captured" AS auto_captured,
                   argMax(%s, main._timestamp) AS value,
                   argMax(coalesce(nullIf(main."$user_id", ''), main.distinct_id), main._timestamp) AS user_id,
                   argMax(main._is_deleted, main._timestamp) AS is_deleted
            FROM %s AS main
            WHERE %s
            GROUP BY main."$event_name", main."$auto_captured", main.session_id, main.created_at, main.event_id
            HAVING NOT is_deleted) AS latest
      GROUP BY event_name, auto_captured, value) AS counted
ORDER BY events_count DESC, event_name, value
LIMIT @maxEvents;`, featuresValueExpr, getMainEventsTable(p.StartTimestamp), strings.Join(where, "\n              AND "))
	return q, qp.Values(), nil
}
