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

type TimeSeriesQueryBuilder struct {
	Logger logger.Logger
}

const (
	MetricSessionCount = "sessionCount"
	MetricUserCount    = "userCount"
	MetricEventCount   = "eventCount"

	// metricRetentionUsers is internal to the retention metric: the sessions
	// with both their user_id and their user_uuid. user_uuid only exists on the
	// sessions table, so this one always reads it.
	metricRetentionUsers = "retentionUsers"
)

func (t *TimeSeriesQueryBuilder) Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error) {
	numBreakdowns := len(p.Breakdowns)

	if err := ValidateBreakdowns(p.Breakdowns); err != nil {
		return nil, err
	}

	data := make(map[breakdownKey]map[string]uint64)

	for _, series := range p.Series {
		query, params, err := t.buildQuery(p, series)
		if err != nil {
			t.Logger.Error(ctx, "buildQuery %s: %v", series.Name, err)
			return nil, fmt.Errorf("series %s: %v", series.Name, err)
		}
		_start := time.Now()
		t.Logger.Debug(ctx, "Executing query: %s", query)

		chParams := convertParams(params)

		if numBreakdowns == 0 {
			var pts []DataPoint
			if err = conn.Select(ctx, &pts, query, chParams...); err != nil {
				t.Logger.Error(ctx, "Select timeseries %s error: %v", series.Name, err)
				return nil, fmt.Errorf("series %s: %v", series.Name, err)
			}
			for _, dp := range pts {
				key := breakdownKey{Timestamp: dp.Timestamp}
				if data[key] == nil {
					data[key] = map[string]uint64{}
				}
				data[key][series.Name] = dp.Count
			}
		} else {
			rows, qErr := conn.Query(ctx, query, chParams...)
			if qErr != nil {
				t.Logger.Error(ctx, "Query timeseries %s error: %v", series.Name, qErr)
				return nil, fmt.Errorf("series %s: %v", series.Name, qErr)
			}
			defer rows.Close()
			err = ScanBreakdownRows(rows, numBreakdowns, series.Name, data)
			if err != nil {
				return nil, fmt.Errorf("series %s: %v", series.Name, err)
			}
		}

		if time.Since(_start) > 2*time.Second {
			t.Logger.Warn(ctx, "Query execution took longer than 2s: %s", query)
		}
	}

	seriesNames := make([]string, len(p.Series))
	for i, s := range p.Series {
		seriesNames[i] = s.Name
	}
	return BuildTimeseriesSeriesMap(data, p.Breakdowns, seriesNames), nil
}

func (t *TimeSeriesQueryBuilder) buildQuery(p *Payload, s model.Series) (string, map[string]any, error) {
	if err := t.validatePayload(p); err != nil {
		return "", nil, fmt.Errorf("invalid payload: %w", err)
	}

	switch p.MetricOf {
	case MetricSessionCount:
		return t.buildTimeSeriesQuery(p, s, MetricSessionCount, "session_id")
	case MetricUserCount:
		return t.buildTimeSeriesQuery(p, s, MetricUserCount, "user_id")
	case MetricEventCount:
		return t.buildTimeSeriesQuery(p, s, MetricEventCount, "event_id")
	default:
		return "", nil, fmt.Errorf("unsupported metric %q", p.MetricOf)
	}
}

func (t *TimeSeriesQueryBuilder) validatePayload(p *Payload) error {
	if p == nil {
		return fmt.Errorf("payload cannot be nil")
	}

	if len(p.Series) == 0 {
		return fmt.Errorf("at least one series is required")
	}
	return nil
}

func (t *TimeSeriesQueryBuilder) buildTimeSeriesQuery(p *Payload, s model.Series, metric, idField string) (string, map[string]any, error) {
	qp := NewParams()
	sub, err := t.buildSubQuery(p, s, metric, qp)
	if err != nil {
		return "", nil, fmt.Errorf("buildSubQuery: %w", err)
	}
	step := getStepSize(p.StartTimestamp, p.EndTimestamp, p.Density, 1)

	selectParts := []string{"gs.generate_series AS timestamp"}
	selectParts = append(selectParts, GetBreakdownSelectColumns(p.Breakdowns, "ps")...)
	selectParts = append(selectParts, fmt.Sprintf("COALESCE(COUNT(DISTINCT ps.%s),0) AS count", idField))

	groupByClause := BuildBreakdownGroupBy([]string{"timestamp"}, p.Breakdowns)

	query := fmt.Sprintf(`SELECT %s
					FROM generate_series(@startTimestamp,@endTimestamp,@step) AS gs
							INNER JOIN (%s) AS ps
							ON ps.datetime >= toDateTime(gs.generate_series/1000)
							AND ps.datetime < toDateTime((gs.generate_series+@step)/1000)
					%s ORDER BY timestamp;`,
		strings.Join(selectParts, ", "), sub, groupByClause)

	qp.Set("startTimestamp", p.StartTimestamp)
	qp.Set("endTimestamp", p.EndTimestamp)
	qp.Set("step", step)
	qp.Set("projectId", p.ProjectId)

	return query, qp.Values(), nil
}

func (t *TimeSeriesQueryBuilder) buildSubQuery(p *Payload, s model.Series, metric string, qp *Params) (string, error) {
	allFilters := s.Filter.Filters

	var (
		eventFilters   []model.Filter
		sessionFilters []model.Filter
	)

	for _, filter := range allFilters {
		if filter.AutoCaptured && !filter.IsEvent {
			filter.Name = CamelToSnake(filter.Name)
		}
		if _, exists := SessionColumns[filter.Name]; exists || IsMetadataColumn(filter.Name) {
			sessionFilters = append(sessionFilters, filter)
		} else {
			eventFilters = append(eventFilters, filter)
		}
	}

	requiresEventsTable := len(eventFilters) > 0 || metric == MetricEventCount || HasEventOnlyBreakdowns(p.Breakdowns)

	if requiresEventsTable {
		return t.buildEventsBasedSubQuery(p, s, metric, eventFilters, sessionFilters, qp)
	} else {
		return t.buildSessionsOnlySubQuery(p, s, metric, sessionFilters, qp)
	}
}

func (t *TimeSeriesQueryBuilder) buildEventsBasedSubQuery(p *Payload, s model.Series, metric string, eventFilters, sessionFilters []model.Filter, qp *Params) (string, error) {
	eventConds, eventNameConds, otherConds := BuildEventConditions(
		eventFilters,
		BuildConditionsOptions{
			DefinedColumns:             mainColumns,
			MainTableAlias:             "main",
			PropertiesColumnName:       "$properties",
			CustomPropertiesColumnName: "properties",
			EventsOrder:                string(s.Filter.EventsOrder),
		},
		qp,
	)

	// Session filters with an events-table equivalent run on the events
	// table; only session-only ones require experimental.sessions.
	sessionFiltersOnEvents, sessionOnlyFilters := SplitSessionFilters(sessionFilters)

	staticEvt := buildStaticEventWhere(p, qp)

	whereParts := []string{staticEvt}
	if len(otherConds) > 0 {
		whereParts = append(whereParts, strings.Join(otherConds, " AND "))
	}
	if conds := BuildSessionConditionsOnEvents(sessionFiltersOnEvents, "main", qp); len(conds) > 0 {
		whereParts = append(whereParts, strings.Join(conds, " AND "))
	}

	joinClause, extraWhereParts, err := BuildEventsJoinClause(s.Filter.EventsOrder, eventConds, "main")
	if err != nil {
		return "", fmt.Errorf("BuildEventsJoinClause: %w", err)
	}

	if len(eventNameConds) > 0 {
		whereParts = append(whereParts, fmt.Sprintf("(%s)", strings.Join(eventNameConds, " OR ")))
	}
	if len(extraWhereParts) > 0 {
		whereParts = append(whereParts, fmt.Sprintf("(%s)", strings.Join(extraWhereParts, " AND ")))
	}
	var mainEventsTable = getMainEventsTable(p.StartTimestamp)

	// The sessions table is only needed when a value has to come from it:
	// a session-only filter or a session-level breakdown column.
	sessionBreakdowns, _ := SplitBreakdowns(p.Breakdowns)
	needsSessions := len(sessionOnlyFilters) > 0 || len(sessionBreakdowns) > 0 || metric == metricRetentionUsers

	evtSelectCols := []string{
		"main.session_id",
		"MIN(main.created_at) AS first_event_ts",
		"MAX(main.created_at) AS last_event_ts",
	}
	if !needsSessions && metric == MetricUserCount {
		// '' marks an anonymous user (sessions.user_id would be NULL);
		// nullIf keeps COUNT(DISTINCT user_id) skipping them.
		evtSelectCols = append(evtSelectCols, `any(nullIf(main."$user_id", '')) AS user_id`)
	}
	eventOnlyBdProj := GetEventOnlyBreakdownNamedProjection(p.Breakdowns, "main")
	evtSelectCols = append(evtSelectCols, eventOnlyBdProj...)

	groupByCols := "main.session_id"
	if len(eventOnlyBdProj) > 0 {
		groupByCols = "ALL"
	}

	var sb strings.Builder
	sb.WriteString(fmt.Sprintf(
		"SELECT %s\n\t\t\t\tFROM %s AS main\n\t\t\t\tWHERE %s\n\t\t\t\tGROUP BY %s",
		strings.Join(evtSelectCols, ",\n\t\t\t\t\t   "),
		mainEventsTable,
		strings.Join(whereParts, " AND "),
		groupByCols,
	))

	if joinClause != "" {
		sb.WriteString(" ")
		sb.WriteString(joinClause)
	}

	subQuery := sb.String()
	projection, joinEvents := t.getProjectionAndJoin(metric, p, needsSessions, qp)

	if !needsSessions {
		for _, ref := range GetBreakdownJoinRefs(p.Breakdowns, "evt", "evt") {
			projection += ", " + ref
		}
		return fmt.Sprintf(
			`SELECT %s
		   FROM (%s) AS evt%s`,
			projection, subQuery, joinEvents,
		), nil
	}

	sessionsQuery := BuildSessionsSubQuery(sessionOnlyFilters, p.StartTimestamp, p.Breakdowns, qp)

	for _, ref := range GetBreakdownJoinRefs(p.Breakdowns, "evt", "s") {
		projection += ", " + ref
	}

	return fmt.Sprintf(
		`SELECT %s
		   FROM (%s) AS evt
		   INNER JOIN (%s) AS s ON s.session_id = evt.session_id%s`,
		projection, subQuery, sessionsQuery, joinEvents,
	), nil
}

func (t *TimeSeriesQueryBuilder) buildSessionsOnlySubQuery(p *Payload, s model.Series, metric string, sessionFilters []model.Filter, qp *Params) (string, error) {
	whereParts := BuildSessionsFilterConditions(sessionFilters, qp)
	projection := t.getSessionsOnlyProjection(metric)
	projection = AppendBreakdownProjection(projection, p.Breakdowns, "s")

	return fmt.Sprintf(
		`SELECT %s
		 FROM experimental.sessions AS s
		 WHERE %s`,
		projection, strings.Join(whereParts, " AND "),
	), nil
}

func (t *TimeSeriesQueryBuilder) getSessionsOnlyProjection(metric string) string {
	switch metric {
	case MetricUserCount:
		return "s.user_id AS user_id, s.datetime AS datetime"
	case metricRetentionUsers:
		return "s.user_id AS user_id, s.user_uuid AS user_uuid, s.datetime AS datetime"
	default:
		return "s.session_id AS session_id, s.datetime AS datetime"
	}
}

// getProjectionAndJoin returns the outer projection and an optional extra
// join. When the sessions table is not part of the query (withSessions ==
// false), the equivalent events-table columns are used instead: the first
// matching event timestamp stands in for the session start and "$user_id"
// for sessions.user_id.
func (t *TimeSeriesQueryBuilder) getProjectionAndJoin(metric string, p *Payload, withSessions bool, qp *Params) (string, string) {
	datetime := "evt.first_event_ts AS datetime"
	if withSessions {
		datetime = "s.datetime AS datetime"
	}

	switch metric {
	case metricRetentionUsers:
		// always with the sessions table, see needsSessions
		return "s.user_id AS user_id, s.user_uuid AS user_uuid, " + datetime, ""

	case MetricUserCount:
		if withSessions {
			return "s.user_id AS user_id, " + datetime, ""
		}
		return "evt.user_id AS user_id, " + datetime, ""

	case MetricEventCount:
		projection := "e.event_id AS event_id, "
		if withSessions {
			projection += datetime
		} else {
			projection += "e.created_at AS datetime"
		}
		joinEvents := `
		LEFT JOIN product_analytics.events AS e
		  ON e.session_id = evt.session_id
		 AND e.project_id = @projectId`
		if p.SampleRate > 0 && p.SampleRate < 100 {
			qp.Set("sampleRate", p.SampleRate)
			joinEvents += " AND e.sample_key < @sampleRate"
		}
		return projection, joinEvents

	default:
		return "evt.session_id AS session_id, " + datetime, ""
	}
}
