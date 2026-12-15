package otel_traces

import (
	"context"
	"errors"
	"fmt"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	"openreplay/backend/pkg/analytics/filters"
	"openreplay/backend/pkg/analytics/saved_searches"
	"openreplay/backend/pkg/logger"
)

const (
	chTimeoutCode = 159
	maxTraceSpans = 10000
	maxTraceLogs  = 1000
	traceLogsPad  = time.Minute
)

var (
	ErrTimeout  = errors.New("query timed out, narrow the time range or filters")
	ErrNotFound = errors.New("trace not found")
)

type Traces interface {
	Search(ctx context.Context, projectID uint32, req *SearchRequest) (*SearchResponse, error)
	Histogram(ctx context.Context, projectID uint32, req *HistogramRequest) (*HistogramResponse, error)
	Get(ctx context.Context, projectID uint32, traceID string) (*Trace, error)
	Facets(ctx context.Context, projectID uint32, req *FacetsRequest) (any, error)
	FacetsList(ctx context.Context, projectID uint32) ([]Facet, error)
	Autocomplete(ctx context.Context, projectID uint32, userID uint64, propertyName, source, q string) ([]AutocompleteRow, error)
}

type tracesImpl struct {
	log   logger.Logger
	conn  driver.Conn
	views saved_searches.TracesViews
}

func New(log logger.Logger, conn driver.Conn, views saved_searches.TracesViews) Traces {
	return &tracesImpl{log: log, conn: conn, views: views}
}

func facetContext(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time":            15,
		"timeout_overflow_mode":         "break",
		"use_query_cache":               0,
		"use_skip_indexes_on_data_read": 1,
	}))
}

func readContext(ctx context.Context) context.Context {
	return clickhouse.Context(ctx, clickhouse.WithSettings(clickhouse.Settings{
		"max_execution_time":            30,
		"use_skip_indexes_on_data_read": 1,
	}))
}

func wrapErr(err error) error {
	var ex *clickhouse.Exception
	if errors.As(err, &ex) && ex.Code == chTimeoutCode {
		return ErrTimeout
	}
	return err
}

const spanColumns = `toUnixTimestamp64Nano(Timestamp), TraceId, SpanId, ParentSpanId, TraceState, SpanName, SpanKind,
	ServiceName, Duration, StatusCode, StatusMessage, SpanAttributes, ResourceAttributes, ScopeName, ScopeVersion, SessionId`

func spanDest(s *Span, duration, sessionID *uint64) []any {
	return []any{&s.Timestamp, &s.TraceID, &s.SpanID, &s.ParentSpanID, &s.TraceState, &s.SpanName, &s.SpanKind,
		&s.ServiceName, duration, &s.StatusCode, &s.StatusMessage, &s.SpanAttributes, &s.ResourceAttributes, &s.ScopeName, &s.ScopeVersion, sessionID}
}

func (t *tracesImpl) Search(ctx context.Context, projectID uint32, req *SearchRequest) (*SearchResponse, error) {
	if err := req.validate(); err != nil {
		return nil, err
	}
	limit := req.Limit
	if limit <= 0 {
		limit = defaultLimit
	}
	if limit > maxLimit {
		return nil, invalid("limit must not exceed %d", maxLimit)
	}
	cur, err := decodeCursor(req.Cursor)
	if err != nil {
		return nil, err
	}

	resp := &SearchResponse{Spans: make([]Span, 0, limit)}
	for {
		lo, hi, ok := window(req.StartTime, req.EndTime, cur.Window)
		if !ok {
			return resp, nil
		}
		want := limit - len(resp.Spans)
		got, err := t.searchWindow(ctx, projectID, &req.Filter, lo, hi, want, cur.Offset)
		if err != nil {
			return nil, err
		}
		resp.Spans = append(resp.Spans, got...)
		if len(got) == want {
			next := encodeCursor(cursor{Window: cur.Window, Offset: cur.Offset + len(got)})
			resp.NextCursor = &next
			return resp, nil
		}
		cur = cursor{Window: cur.Window + 1}
	}
}

func (t *tracesImpl) searchWindow(ctx context.Context, projectID uint32, f *Filter, lo, hi int64, limit, offset int) ([]Span, error) {
	qp := filters.NewParams()
	where := buildConditions(projectID, f, lo, hi, exclusion{}, qp)
	qp.Set("limit", limit)
	qp.Set("offset", offset)
	query := fmt.Sprintf(`SELECT %s FROM otel.traces WHERE %s
		ORDER BY toStartOfFiveMinutes(Timestamp) DESC, Timestamp DESC, _block_number DESC, _block_offset DESC
		LIMIT @limit OFFSET @offset`, spanColumns, where)

	rows, err := t.conn.Query(readContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()

	var spans []Span
	for rows.Next() {
		var s Span
		var duration, sessionID uint64
		if err := rows.Scan(spanDest(&s, &duration, &sessionID)...); err != nil {
			return nil, err
		}
		s.DurationNs = int64(duration)
		s.SpanAttributes = publicAttributes(s.SpanAttributes, sessionID)
		spans = append(spans, s)
	}
	return spans, wrapErr(rows.Err())
}

func (t *tracesImpl) Histogram(ctx context.Context, projectID uint32, req *HistogramRequest) (*HistogramResponse, error) {
	if err := req.validate(); err != nil {
		return nil, err
	}
	f := &req.Filter
	step := histogramStep(f.StartTime, f.EndTime)
	off := req.TzOffset * 60
	qp := filters.NewParams()
	where := buildConditions(projectID, f, f.StartTime, f.EndTime, exclusion{}, qp)
	qp.Set("step", step)
	qp.Set("off", off)
	query := fmt.Sprintf(`SELECT intDiv(toInt64(toUnixTimestamp(Timestamp)) + toInt64(@off), @step) * @step - toInt64(@off) AS t,
		toString(StatusCode), count()
		FROM otel.traces WHERE %s GROUP BY t, StatusCode`, where)

	rows, err := t.conn.Query(readContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()

	counts := map[int64]map[string]uint64{}
	for rows.Next() {
		var (
			ts     int64
			status string
			c      uint64
		)
		if err := rows.Scan(&ts, &status, &c); err != nil {
			return nil, err
		}
		if counts[ts] == nil {
			counts[ts] = map[string]uint64{}
		}
		counts[ts][status] = c
	}
	if err := rows.Err(); err != nil {
		return nil, wrapErr(err)
	}
	return &HistogramResponse{Step: step, Buckets: fillBuckets(f.StartTime, f.EndTime, step, off, counts)}, nil
}

func (t *tracesImpl) Get(ctx context.Context, projectID uint32, traceID string) (*Trace, error) {
	if !isTraceID(traceID) {
		return nil, invalid("traceId must be 32 lowercase hex characters")
	}
	spans, err := t.traceSpans(ctx, projectID, traceID)
	if err != nil {
		return nil, err
	}
	if len(spans) == 0 {
		return nil, ErrNotFound
	}
	trace := &Trace{TraceID: traceID, Spans: spans}
	if len(spans) > maxTraceSpans {
		trace.Spans, trace.SpansTruncated = spans[:maxTraceSpans], true
	}

	lo, hi := spans[0].Timestamp, int64(0)
	for _, s := range spans {
		hi = max(hi, s.Timestamp+s.DurationNs)
	}
	logs, err := t.traceLogs(ctx, projectID, traceID, lo-traceLogsPad.Nanoseconds(), hi+traceLogsPad.Nanoseconds())
	if err != nil {
		return nil, err
	}
	trace.Logs = logs
	if len(logs) > maxTraceLogs {
		trace.Logs, trace.LogsTruncated = logs[:maxTraceLogs], true
	}
	return trace, nil
}

func (t *tracesImpl) traceSpans(ctx context.Context, projectID uint32, traceID string) ([]Span, error) {
	qp := filters.NewParams()
	qp.Set("projectId", projectID)
	qp.Set("traceId", traceID)
	qp.Set("limit", maxTraceSpans+1)
	query := `WITH (SELECT (min(Start), max(End)) FROM otel.traces_trace_id_ts
			WHERE ProjectId = @projectId AND TraceId = @traceId) AS w
		SELECT ` + spanColumns + `, Events.Timestamp, Events.Name, Events.Attributes,
			Links.TraceId, Links.SpanId, Links.TraceState, Links.Attributes
		FROM otel.traces
		WHERE ProjectId = @projectId AND TraceId = @traceId AND Timestamp BETWEEN w.1 AND w.2
		ORDER BY Timestamp
		LIMIT @limit`

	rows, err := t.conn.Query(readContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()

	var spans []Span
	for rows.Next() {
		var (
			s                                Span
			duration, sessionID              uint64
			eventTimes                       []time.Time
			eventNames                       []string
			eventAttrs, linkAttrs            []map[string]string
			linkTraces, linkSpans, linkState []string
		)
		dest := append(spanDest(&s, &duration, &sessionID), &eventTimes, &eventNames, &eventAttrs, &linkTraces, &linkSpans, &linkState, &linkAttrs)
		if err := rows.Scan(dest...); err != nil {
			return nil, err
		}
		s.DurationNs = int64(duration)
		s.SpanAttributes = publicAttributes(s.SpanAttributes, sessionID)
		for i := range eventNames {
			s.Events = append(s.Events, Event{Timestamp: eventTimes[i].UnixNano(), Name: eventNames[i], Attributes: eventAttrs[i]})
		}
		for i := range linkTraces {
			s.Links = append(s.Links, Link{TraceID: linkTraces[i], SpanID: linkSpans[i], TraceState: linkState[i], Attributes: linkAttrs[i]})
		}
		spans = append(spans, s)
	}
	return spans, wrapErr(rows.Err())
}

func (t *tracesImpl) traceLogs(ctx context.Context, projectID uint32, traceID string, loNs, hiNs int64) ([]TraceLog, error) {
	qp := filters.NewParams()
	qp.Set("projectId", projectID)
	qp.Set("traceId", traceID)
	qp.Set("lo", loNs)
	qp.Set("hi", hiNs)
	qp.Set("limit", maxTraceLogs+1)
	query := `SELECT toUnixTimestamp64Nano(Timestamp), SeverityText, ServiceName, Body, SpanId, LogAttributes, SessionId
		FROM otel.logs
		WHERE ProjectId = @projectId AND TraceId = @traceId
		  AND Timestamp BETWEEN fromUnixTimestamp64Nano(@lo) AND fromUnixTimestamp64Nano(@hi)
		ORDER BY Timestamp
		LIMIT @limit`

	rows, err := t.conn.Query(readContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()

	logs := make([]TraceLog, 0)
	for rows.Next() {
		var l TraceLog
		var sessionID uint64
		if err := rows.Scan(&l.Timestamp, &l.SeverityText, &l.ServiceName, &l.Body, &l.SpanID, &l.LogAttributes, &sessionID); err != nil {
			return nil, err
		}
		l.LogAttributes = publicAttributes(l.LogAttributes, sessionID)
		logs = append(logs, l)
	}
	return logs, wrapErr(rows.Err())
}
