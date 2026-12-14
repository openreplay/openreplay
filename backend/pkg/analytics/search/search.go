package search

import (
	"context"
	"errors"
	"fmt"
	"maps"
	"openreplay/backend/pkg/db/postgres/pool"
	"slices"
	"strconv"
	"strings"
	"time"

	"openreplay/backend/pkg/analytics/charts"
	"openreplay/backend/pkg/analytics/lexicon"
	"openreplay/backend/pkg/analytics/model"

	"openreplay/backend/pkg/logger"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/jackc/pgx/v5"
	"github.com/jellydator/ttlcache/v3"
)

type Search interface {
	GetAll(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error)
	GetBookmarkedSessions(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error)
	GetSessionIds(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error)
	GetCounts(ctx context.Context, projectId int, req *model.SessionsSearchRequest) (sessions, users int64, err error)
}

type searchImpl struct {
	chConn     driver.Conn
	pgConn     pool.Pool
	Logger     logger.Logger
	filterRefs []lexicon.FilterRef
	metaCache  *ttlcache.Cache[int, map[string]string]
}

// newMetadataCache builds the per-project metadata columns cache. A TTL <= 0
// disables caching (nil cache). TouchOnHit is disabled so entries expire a
// fixed TTL after they were fetched, not after last use.
func newMetadataCache(ttl time.Duration) *ttlcache.Cache[int, map[string]string] {
	if ttl <= 0 {
		return nil
	}
	c := ttlcache.New[int, map[string]string](
		ttlcache.WithTTL[int, map[string]string](ttl),
		ttlcache.WithDisableTouchOnHit[int, map[string]string](),
	)
	go c.Start() // evicts expired entries in the background
	return c
}

// New creates the sessions search service. metadataCacheTTL controls how long
// a project's metadata column names (getMetadataColumns) are served from
// memory before being re-read from PostgreSQL; a TTL <= 0 disables the cache.
func New(logger logger.Logger, chConn driver.Conn, pgConn pool.Pool, segments lexicon.Segments, metadataCacheTTL time.Duration) (Search, error) {
	return &searchImpl{
		chConn: chConn,
		pgConn: pgConn,
		Logger: logger,
		filterRefs: []lexicon.FilterRef{
			lexicon.NewSegmentFilterRef(segments),
		},
		metaCache: newMetadataCache(metadataCacheTTL),
	}, nil
}

var sortOptions = map[string]string{
	"datetime":    "s.datetime",
	"startTs":     "s.datetime",
	"eventsCount": "s.events_count",
}

const (
	sessionsQuery = `
SELECT DISTINCT ON (session_id)
	toString(s.session_id)                    AS session_id,
	s.project_id,
	toUInt64(toUnixTimestamp(s.datetime)*1000) AS start_ts,
	s.duration,
	s.platform,
	s.timezone,
	s.user_id,
	s.user_uuid,
	s.user_anonymous_id,
	s.user_browser,
	s.user_city,
	s.user_country,
	s.user_device,
	s.user_device_type,
	s.user_os,
	s.user_state,
	s.screen_width,
	s.screen_height,
	greatest(s.events_count,1) AS events_count,
	s.errors_count,
	s.pages_count,
	s.issue_types,
	viewed_sessions.session_id>0 AS viewed,
	count(DISTINCT session_id) OVER() AS total_number_of_sessions
	%s
FROM experimental.sessions AS s
	%s
	%s
	%s
WHERE %s
ORDER BY %s %s
LIMIT @limit OFFSET @offset;`
	viewedSessionsJoin = `ANY LEFT JOIN (
	SELECT DISTINCT session_id
	FROM experimental.user_viewed_sessions
	WHERE user_id    = @userId
	  AND project_id = @projectId
	  AND _timestamp >= toDateTime(@startSec)
) AS viewed_sessions ON (viewed_sessions.session_id=s.session_id)`
)

// GetAll retrieves sessions based on the request parameters.
// Returns different response types based on whether series are requested:
//
// Regular request (req.Series is empty):
//   - Returns *model.GetSessionsResponse with total count and sessions array
//   - Uses req.Filters and req.EventsOrder for filtering
//
// Series request (req.Series has elements):
//   - Returns *model.SeriesSessionsResponse with grouped sessions by series
//   - Each series uses its own filters from req.Series[i].Filters
//   - Each series uses its own events order from req.Series[i].EventsOrder
//   - Pagination is applied to each series individually
//   - Response includes series index, total count, and sessions for each series
func (s *searchImpl) GetAll(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error) {
	if req == nil {
		return nil, errors.New("nil request")
	}

	if err := lexicon.ResolveSessionSearch(ctx, s.filterRefs, uint32(projectId), req); err != nil {
		return nil, err
	}

	if len(req.Series) > 0 {
		return s.getSeriesSessions(ctx, projectId, userId, req)
	}

	return s.getSingleSessions(ctx, projectId, userId, req)
}

type sessionsQueryComponents struct {
	eventsInnerJoin string
	leftAntiJoin    string
	viewedJoin      string
	sessionsWhere   []string
	sortField       string
	sortOrder       string
	params          *charts.Params
}

// buildSessionsQueryComponents assembles the reusable pieces of a sessions
// search query for the given filters. All values (project, time range, user,
// pagination and filter values) are bound as named parameters collected in
// the returned components' params. The main table is experimental.sessions,
// so session filters run on its own columns; the events table is only
// consulted through semi-join subqueries when event filters are present.
func (s *searchImpl) buildSessionsQueryComponents(projectId int, userId uint64, req *model.SessionsSearchRequest, filters []model.Filter, eventsOrder string, includeNegative bool) *sessionsQueryComponents {
	qp := charts.NewParams()
	qp.Set("projectId", projectId)
	qp.Set("startSec", req.StartDate/1000)
	qp.Set("endSec", req.EndDate/1000)
	qp.Set("userId", userId)
	qp.Set("limit", req.Limit)
	qp.Set("offset", (req.Page-1)*req.Limit)

	eventsWhere, filtersWhere, negativeEventsWhere, sessionsWhere := charts.BuildWhere(filters, eventsOrder, "e", "s", qp)
	sessionsWhere = append([]string{
		"s.project_id = @projectId",
		"s.datetime BETWEEN toDateTime(@startSec) AND toDateTime(@endSec)",
	}, sessionsWhere...)

	var eventsInnerJoin string
	var leftAntiJoin string

	if len(eventsWhere) > 0 || len(filtersWhere) > 0 {
		conds := []string{
			"e.project_id = @projectId",
			"e.created_at BETWEEN toDateTime(@startSec) AND toDateTime(@endSec)",
		}
		conds = append(conds, filtersWhere...)

		if len(eventsWhere) == 1 {
			conds = append(conds, eventsWhere[0])
		}

		joinClause := charts.BuildJoinClause(eventsOrder, eventsWhere)
		eventsInnerJoin = fmt.Sprintf(`ANY INNER JOIN (
		SELECT DISTINCT session_id
		FROM product_analytics.events AS e
		WHERE %s
		%s
	) AS fs USING (session_id)`,
			strings.Join(conds, " AND \n"), joinClause)
	}

	if includeNegative && len(negativeEventsWhere) > 0 {
		negConds := []string{
			"e.project_id = @projectId",
			"e.created_at BETWEEN toDateTime(@startSec) AND toDateTime(@endSec)",
		}
		negConds = append(negConds, negativeEventsWhere...)

		leftAntiJoin = fmt.Sprintf(`LEFT ANTI JOIN (
		SELECT DISTINCT session_id
		FROM product_analytics.events AS e
		WHERE %s
	) AS negative_sessions USING (session_id)`,
			strings.Join(negConds, " AND \n"))
	}

	sortField := sortOptions[req.Sort]
	if sortField == "" {
		sortField = sortOptions["datetime"]
	}
	sortOrder := "DESC"
	if strings.EqualFold(req.Order, "ASC") {
		sortOrder = "ASC"
	}

	return &sessionsQueryComponents{
		eventsInnerJoin: eventsInnerJoin,
		leftAntiJoin:    leftAntiJoin,
		viewedJoin:      viewedSessionsJoin,
		sessionsWhere:   sessionsWhere,
		sortField:       sortField,
		sortOrder:       sortOrder,
		params:          qp,
	}
}

func (s *searchImpl) getSingleSessions(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (*model.GetSessionsResponse, error) {
	qc := s.buildSessionsQueryComponents(projectId, userId, req, req.Filters, req.EventsOrder, true)

	var metasMap map[string]string = s.getMetadataColumns(projectId)
	var metas string = ""
	if len(metasMap) > 0 {
		metas = "," + strings.Join(sortedMetadataColumns(metasMap), ",")
	}
	query := fmt.Sprintf(sessionsQuery,
		metas,
		qc.eventsInnerJoin,
		qc.leftAntiJoin,
		qc.viewedJoin,
		strings.Join(qc.sessionsWhere, " AND "),
		qc.sortField,
		qc.sortOrder,
	)

	resp := &model.GetSessionsResponse{Sessions: make([]model.Session, 0)}
	_start := time.Now()
	if err := s.chConn.Select(ctx, &resp.Sessions, query, qc.params.Args()...); err != nil {
		if time.Since(_start) > 2*time.Second {
			s.Logger.Warn(ctx, "Slow getSingleSession select: %s", query)
		}
		s.Logger.Warn(ctx, "Error executing query: %s\nQuery: %s", err, query)
		return nil, err
	}
	if len(resp.Sessions) > 0 {
		resp.Total = resp.Sessions[0].TotalNumberOfSessions
	}
	processSessionsMetadata(resp.Sessions, metasMap)
	return resp, nil
}

func (s *searchImpl) getSeriesSessions(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (*model.SeriesSessionsResponse, error) {
	response := &model.SeriesSessionsResponse{
		Series: make([]model.SeriesSessionData, 0, len(req.Series)),
	}
	metasMap := s.getMetadataColumns(projectId)
	var metas string = ""
	if len(metasMap) > 0 {
		metas = "," + strings.Join(sortedMetadataColumns(metasMap), ",")
	}
	for i, series := range req.Series {
		// Each series uses its own filters and events order.
		// LEFT ANTI JOIN (negative event filters) is not supported in the
		// series context yet.
		qc := s.buildSessionsQueryComponents(projectId, userId, req, series.Filter.Filters, string(series.Filter.EventsOrder), false)

		query := fmt.Sprintf(sessionsQuery,
			metas,
			qc.eventsInnerJoin,
			"",
			qc.viewedJoin,
			strings.Join(qc.sessionsWhere, " AND "),
			qc.sortField,
			qc.sortOrder,
		)

		seriesData := model.SeriesSessionData{
			SeriesId:   series.SeriesID,
			SeriesName: series.Name,
			Sessions:   make([]model.Session, 0),
		}

		_start := time.Now()
		if err := s.chConn.Select(ctx, &seriesData.Sessions, query, qc.params.Args()...); err != nil {
			if time.Since(_start) > 2*time.Second {
				s.Logger.Warn(ctx, "Slow getSeriesSessions [series %d]: %s", i, query)
			}
			s.Logger.Error(ctx, "Error executing query: %s\nQuery: %s", err, query)
			return nil, err
		}
		if len(seriesData.Sessions) > 0 {
			seriesData.Total = seriesData.Sessions[0].TotalNumberOfSessions
		}
		response.Series = append(response.Series, seriesData)
	}
	processSessionsMetadata(response.Series[0].Sessions, metasMap)
	return response, nil
}

func sortedMetadataColumns(metasMap map[string]string) []string {
	keys := slices.Collect(maps.Keys(metasMap))
	slices.SortFunc(keys, func(a, b string) int {
		ai, _ := strconv.Atoi(strings.TrimPrefix(a, "metadata_"))
		bi, _ := strconv.Atoi(strings.TrimPrefix(b, "metadata_"))
		return ai - bi
	})
	return keys
}

// getMetadataColumns reads the project's configured metadata names directly
// from PostgreSQL. It deliberately avoids projects.GetProject, which serves a
// cached project copy and pulls in the whole projects service as a dependency.
// Successful results are cached in memory for metaCacheTTL (METADATA_CACHE_TTL,
// default 5m); errors are not cached. The returned map must not be mutated.
func (s *searchImpl) getMetadataColumns(projectId int) map[string]string {
	result := make(map[string]string)
	if s.pgConn == nil {
		return result
	}

	if s.metaCache != nil {
		if item := s.metaCache.Get(projectId); item != nil {
			return item.Value()
		}
	}
	metas := make([]*string, 10)
	scanPtrs := make([]interface{}, len(metas))
	for i := range metas {
		scanPtrs[i] = &metas[i]
	}
	err := s.pgConn.QueryRow(`
		SELECT metadata_1, metadata_2, metadata_3, metadata_4, metadata_5,
		       metadata_6, metadata_7, metadata_8, metadata_9, metadata_10
		FROM public.projects
		WHERE project_id = @projectId`,
		pgx.NamedArgs{"projectId": projectId},
	).Scan(scanPtrs...)
	if err != nil {
		s.Logger.Error(context.Background(), "Error getting project metadata: %v", err)
		return result
	}
	for i, meta := range metas {
		if meta != nil {
			result[fmt.Sprintf("metadata_%d", i+1)] = *meta
		}
	}

	if s.metaCache != nil {
		s.metaCache.Set(projectId, result, ttlcache.DefaultTTL)
	}
	return result
}

func (s *searchImpl) GetBookmarkedSessions(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error) {
	if req == nil {
		return nil, errors.New("nil request")
	}

	offset := (req.Page - 1) * req.Limit

	sortOrder := "DESC"
	if strings.EqualFold(req.Order, "ASC") {
		sortOrder = "ASC"
	}

	query := fmt.Sprintf(`
SELECT
	s.session_id::text AS session_id,
	s.project_id,
	s.start_ts,
	COALESCE(s.duration, 0) AS duration,
	s.platform,
	COALESCE(s.timezone, '') AS timezone,
	COALESCE(s.user_id, '') AS user_id,
	s.user_uuid::text,
	COALESCE(s.user_anonymous_id, '') AS user_anonymous_id,
	COALESCE(s.user_browser, '') AS user_browser,
	COALESCE(s.user_city, '') AS user_city,
	s.user_country,
	COALESCE(s.user_device, '') AS user_device,
	s.user_device_type,
	s.user_os,
	COALESCE(s.user_state, '') AS user_state,
	greatest(s.events_count,1) AS events_count,
	s.pages_count,
	ARRAY(SELECT unnest(s.issue_types)::text) AS issue_types,
	true AS viewed,
	COUNT(*) OVER() AS total_number_of_sessions,
	s.metadata_1,
	s.metadata_2,
	s.metadata_3,
	s.metadata_4,
	s.metadata_5,
	s.metadata_6,
	s.metadata_7,
	s.metadata_8,
	s.metadata_9,
	s.metadata_10
FROM public.user_favorite_sessions b
INNER JOIN public.sessions s ON s.session_id = b.session_id
WHERE b.user_id = @userId
  AND s.project_id = @projectId
ORDER BY s.start_ts %s
LIMIT @limit OFFSET @offset`,
		sortOrder,
	)

	start := time.Now()
	rows, err := s.pgConn.Query(query, pgx.NamedArgs{
		"userId":    userId,
		"projectId": projectId,
		"limit":     req.Limit,
		"offset":    offset,
	})
	duration := time.Since(start)
	if duration > 2*time.Second {
		s.Logger.Warn(context.Background(), "Slow bookmarked query (%.2fs): %s", duration.Seconds(), query)
	}
	if err != nil {
		s.Logger.Error(context.Background(), "Error executing bookmarked sessions query: %s\nQuery: %s", err, query)
		return nil, err
	}
	defer rows.Close()

	resp := &model.GetSessionsResponse{Sessions: make([]model.Session, 0)}
	metasMap := s.getMetadataColumns(projectId)

	// Columns are mapped to model.Session fields by name via the db tags.
	sessions, err := pgx.CollectRows(rows, pgx.RowToStructByNameLax[model.Session])
	if err != nil {
		s.Logger.Error(context.Background(), "Error scanning bookmarked sessions: %s", err)
		return nil, err
	}
	resp.Sessions = append(resp.Sessions, sessions...)

	if len(resp.Sessions) > 0 {
		resp.Total = resp.Sessions[0].TotalNumberOfSessions
	}

	processSessionsMetadata(resp.Sessions, metasMap)

	return resp, nil
}

const countsQuerySettings = "max_execution_time = 10, max_threads = 4, " +
	"use_query_cache = 1, query_cache_ttl = 1800, query_cache_min_query_duration = 200"

// buildCountsQuery builds the sessions/users count query. All values bind as
// named parameters collected in qp ("@projectId", "@startSec", "@endSec" plus
// the "@pN" filter values).
func buildCountsQuery(projectId int, req *model.SessionsSearchRequest, qp *charts.Params) string {
	sessionsWhere := append(countsWindow(projectId, req, qp), countConditions(req, qp)...)
	return countsSelect(sessionsWhere)
}

func buildUnionCountsQuery(projectId int, reqs []*model.SessionsSearchRequest, qp *charts.Params) string {
	sessionsWhere := countsWindow(projectId, reqs[0], qp)
	groups := make([]string, 0, len(reqs))
	for _, req := range reqs {
		conds := countConditions(req, qp)
		if len(conds) == 0 {
			return countsSelect(sessionsWhere)
		}
		groups = append(groups, "("+strings.Join(conds, " AND\n       ")+")")
	}
	sessionsWhere = append(sessionsWhere, "("+strings.Join(groups, "\n      OR ")+")")
	return countsSelect(sessionsWhere)
}

func countsWindow(projectId int, req *model.SessionsSearchRequest, qp *charts.Params) []string {
	qp.Set("projectId", projectId)
	qp.Set("startSec", req.StartDate/1000)
	qp.Set("endSec", req.EndDate/1000)
	return []string{
		"s.project_id = @projectId",
		"s.datetime >= toDateTime(@startSec)",
		"s.datetime < toDateTime(@endSec)",
	}
}

func countConditions(req *model.SessionsSearchRequest, qp *charts.Params) []string {
	eventsWhere, filtersWhere, negativeEventsWhere, sessionsWhere := charts.BuildWhere(req.Filters, req.EventsOrder, "e", "s", qp)
	sessionsWhere = append([]string(nil), sessionsWhere...)

	if sub := eventSessionsSubquery(eventsWhere, filtersWhere, req.EventsOrder); sub != "" {
		sessionsWhere = append(sessionsWhere, fmt.Sprintf("s.session_id IN (%s\n\t)", sub))
	}

	if len(negativeEventsWhere) > 0 {
		negConds := []string{
			"e.project_id = @projectId",
			"e.created_at >= toDateTime(@startSec)",
			"e.created_at < toDateTime(@endSec)",
		}
		negConds = append(negConds, negativeEventsWhere...)
		sessionsWhere = append(sessionsWhere, fmt.Sprintf(`s.session_id NOT IN (
		SELECT session_id
		FROM product_analytics.events AS e
		WHERE %s
	)`, strings.Join(negConds, " AND\n\t\t      ")))
	}
	return sessionsWhere
}

func countsSelect(sessionsWhere []string) string {
	return fmt.Sprintf(`
SELECT uniq(s.session_id) AS sessions_count,
       uniqIf(s.user_id, ifNull(s.user_id, '') != '') AS users_count
FROM experimental.sessions AS s
WHERE %s
SETTINGS %s;`,
		strings.Join(sessionsWhere, " AND\n      "),
		countsQuerySettings,
	)
}

// eventSessionsSubquery returns the events-table semi-join subquery for the
// given pre-rendered conditions. It relies on the "@projectId", "@startSec"
// and "@endSec" parameters set by its caller.
func eventSessionsSubquery(eventsWhere, filtersWhere []string, eventsOrder string) string {
	if len(eventsWhere) == 0 && len(filtersWhere) == 0 {
		return ""
	}

	conds := []string{
		"e.project_id = @projectId",
		"e.created_at >= toDateTime(@startSec)",
		"e.created_at < toDateTime(@endSec)",
	}
	conds = append(conds, filtersWhere...)

	groupBy := charts.BuildJoinClause(eventsOrder, eventsWhere)
	switch {
	case len(eventsWhere) == 1:
		conds = append(conds, eventsWhere[0])
	case len(eventsWhere) > 1 && groupBy != "":
		conds = append(conds, "("+strings.Join(eventsWhere, " OR ")+")")
	}

	if groupBy != "" {
		groupBy = "\n\t\t" + strings.ReplaceAll(groupBy, "\n", "\n\t\t")
	}

	return fmt.Sprintf(`
		SELECT session_id
		FROM product_analytics.events AS e
		WHERE %s%s`, strings.Join(conds, " AND\n\t\t      "), groupBy)
}

func (s *searchImpl) GetCounts(ctx context.Context, projectId int, req *model.SessionsSearchRequest) (int64, int64, error) {
	if req == nil {
		return 0, 0, errors.New("nil request")
	}
	if err := lexicon.ResolveSessionSearch(ctx, s.filterRefs, uint32(projectId), req); err != nil {
		return 0, 0, err
	}

	qp := charts.NewParams()
	query := buildCountsQuery(projectId, req, qp)

	var sessionsCount, usersCount uint64
	_start := time.Now()
	if err := s.chConn.QueryRow(ctx, query, qp.Args()...).Scan(&sessionsCount, &usersCount); err != nil {
		if time.Since(_start) > 2*time.Second {
			s.Logger.Warn(ctx, "Slow GetCounts query: %s", query)
		}
		s.Logger.Warn(ctx, "Error executing GetCounts query: %s\nQuery: %s", err, query)
		return 0, 0, err
	}
	return int64(sessionsCount), int64(usersCount), nil
}

func (s *searchImpl) GetUnionCounts(ctx context.Context, projectId int, reqs []*model.SessionsSearchRequest) (int64, int64, error) {
	if len(reqs) == 0 {
		return 0, 0, errors.New("no requests")
	}
	for _, req := range reqs {
		if req == nil {
			return 0, 0, errors.New("nil request")
		}
		if err := lexicon.ResolveSessionSearch(ctx, s.filterRefs, uint32(projectId), req); err != nil {
			return 0, 0, err
		}
	}

	qp := charts.NewParams()
	query := buildUnionCountsQuery(projectId, reqs, qp)

	var sessionsCount, usersCount uint64
	if err := s.chConn.QueryRow(ctx, query, qp.Args()...).Scan(&sessionsCount, &usersCount); err != nil {
		s.Logger.Warn(ctx, "Error executing GetUnionCounts query: %s\nQuery: %s", err, query)
		return 0, 0, err
	}
	return int64(sessionsCount), int64(usersCount), nil
}

func (s *searchImpl) GetSessionIds(ctx context.Context, projectId int, userId uint64, req *model.SessionsSearchRequest) (interface{}, error) {
	if req == nil {
		return nil, errors.New("nil request")
	}

	if err := lexicon.ResolveSessionSearch(ctx, s.filterRefs, uint32(projectId), req); err != nil {
		return nil, err
	}

	qc := s.buildSessionsQueryComponents(projectId, userId, req, req.Filters, req.EventsOrder, true)

	query := fmt.Sprintf(`
SELECT
	toString(s.session_id) AS session_id
FROM experimental.sessions AS s
	%s
	%s
WHERE %s
ORDER BY %s %s
LIMIT @limit OFFSET @offset;`,
		qc.eventsInnerJoin,
		qc.leftAntiJoin,
		strings.Join(qc.sessionsWhere, " AND "),
		qc.sortField,
		qc.sortOrder,
	)

	_start := time.Now()
	sessionIds := make([]model.SessionIdData, 0)
	if err := s.chConn.Select(ctx, &sessionIds, query, qc.params.Args()...); err != nil {
		s.Logger.Error(ctx, "Error executing GetSessionIds query: %s\nQuery: %s", err, query)
		return nil, err
	}
	if time.Since(_start) > 2*time.Second {
		s.Logger.Warn(ctx, "Slow GetSessionIds select: %s", query)
	}
	return sessionIds, nil
}

func processSessionsMetadata(rows []model.Session, metasMap map[string]string) {
	if metasMap == nil {
		return
	}
	for i := range len(rows) {
		rows[i].Metadata = make(map[string]*string)
		for metaKey, columnName := range metasMap {
			var value *string
			switch metaKey {
			case "metadata_1":
				value = rows[i].Metadata1
			case "metadata_2":
				value = rows[i].Metadata2
			case "metadata_3":
				value = rows[i].Metadata3
			case "metadata_4":
				value = rows[i].Metadata4
			case "metadata_5":
				value = rows[i].Metadata5
			case "metadata_6":
				value = rows[i].Metadata6
			case "metadata_7":
				value = rows[i].Metadata7
			case "metadata_8":
				value = rows[i].Metadata8
			case "metadata_9":
				value = rows[i].Metadata9
			case "metadata_10":
				value = rows[i].Metadata10
			}
			rows[i].Metadata[columnName] = value
		}
	}
}
