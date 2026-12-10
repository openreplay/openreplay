package charts

import (
	"context"
	"database/sql"
	"fmt"
	"openreplay/backend/pkg/logger"
	"slices"
	"sort"
	"strings"
	"time"

	"github.com/ClickHouse/clickhouse-go/v2"
	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"
	"github.com/google/uuid"

	chdb "openreplay/backend/pkg/db/clickhouse"
)

// Node represents a point in the journey diagram.
type Node struct {
	Depth        int    `json:"depth"`
	Name         string `json:"name"`
	EventType    string `json:"eventType"`
	ID           int    `json:"id"`
	StartingNode bool   `json:"startingNode"`
}

// Link represents a transition between nodes.
type Link struct {
	EventType     string  `json:"eventType"`
	SessionsCount int     `json:"sessionsCount"`
	Value         float64 `json:"value"`
	Source        int     `json:"source"`
	Target        int     `json:"target"`
}

// JourneyData holds all nodes and links for the response.
type JourneyData struct {
	Nodes []Node `json:"nodes"`
	Links []Link `json:"links"`
}

type SunburstData struct {
	Name     string          `json:"name"`
	Type     string          `json:"type"`
	Depth    uint16          `json:"depth"`
	Value    uint64          `json:"value"`
	Children *[]SunburstData `json:"children"`
}

// JourneyResponse is the API response structure.
type JourneyResponse struct {
	Data JourneyData `json:"data"`
}

type UserJourneyRawData struct {
	EventNumberInSession uint64         `ch:"event_number_in_session" db:"event_number_in_session"`
	EventType            string         `ch:"event_type" db:"event_type"`
	EValue               sql.NullString `ch:"e_value" db:"e_value"`
	NextType             string         `ch:"next_type" db:"next_type"`
	NextValue            sql.NullString `ch:"next_value" db:"next_value"`
	SessionsCount        uint64         `ch:"sessions_count" db:"sessions_count"`
	Value                uint64         `omitempty`
}

type JourneyStep struct {
	Column       string // expression used as e_value
	EventName    string // exact `$event_name` to match; empty means any event name
	AutoCaptured bool   // true: auto-captured events only, false: manually captured events only
	RequireValue bool   // skip events whose Column value is NULL or empty
}

// eventCondition returns the SQL condition identifying this step's events,
// optionally qualified with a table alias. It only references columns kept in
// pre_ranked_events, so it is safe to use after ranking as well.
func (s JourneyStep) eventCondition(alias string) string {
	if alias != "" {
		alias += "."
	}
	var conds []string = make([]string, 0, 2)
	if s.EventName != "" {
		conds = append(conds, fmt.Sprintf("%s`$event_name` = '%s'", alias, sqlStringReplacer.Replace(s.EventName)))
	}
	if s.AutoCaptured {
		conds = append(conds, fmt.Sprintf("%s`$auto_captured`", alias))
	} else {
		conds = append(conds, fmt.Sprintf("NOT %s`$auto_captured`", alias))
	}
	return strings.Join(conds, " AND ")
}

// selectCondition extends eventCondition with the non-empty value requirement;
// it references Column, so it may only be used where the raw event columns are
// in scope.
func (s JourneyStep) selectCondition(alias string) string {
	cond := s.eventCondition(alias)
	if s.RequireValue {
		if alias != "" {
			alias += "."
		}
		cond += fmt.Sprintf(" AND notEmpty(toString(%s%s))", alias, s.Column)
	}
	return cond
}

const customJourney = "custom"

var PredefinedJourneys = map[string]JourneyStep{
	"location":    {EventName: "LOCATION", Column: "`$current_path`", AutoCaptured: true},
	"click":       {EventName: "CLICK", Column: "`$properties`.label", AutoCaptured: true},
	"input":       {EventName: "INPUT", Column: "`$properties`.label", AutoCaptured: true},
	customJourney: {EventName: "", Column: "`$event_name`", AutoCaptured: false},
	"title":       {EventName: "LOCATION", Column: "`$properties`.page_title", AutoCaptured: true, RequireValue: true},
}

type UserJourneyQueryBuilder struct {
	Logger      logger.Logger
	SessionConn chdb.SessionFactory
}

func (h *UserJourneyQueryBuilder) Execute(ctx context.Context, p *Payload, _ driver.Conn) (interface{}, error) {
	queries, params, err := h.buildQuery(p)
	if err != nil {
		return nil, err
	}
	if len(queries) == 0 {
		return nil, fmt.Errorf("No queries to execute for userJourney")
	}
	chParams := convertParams(params)

	// Q1/Q2 create CLICKHOUSE TEMPORARY TABLES whose lifetime is bound to a single
	// TCP session. The shared pool may dispatch each statement on a different
	// connection, so we acquire a dedicated 1-conn handle here and run all three
	// queries through it.
	if h.SessionConn == nil {
		return nil, fmt.Errorf("userJourney requires a clickhouse session factory")
	}
	conn, err := h.SessionConn()
	if err != nil {
		return nil, fmt.Errorf("failed to acquire pinned clickhouse connection: %w", err)
	}
	defer func() {
		if cerr := conn.Close(); cerr != nil {
			h.Logger.Warn(ctx, "failed to close userJourney clickhouse session: %s", cerr)
		}
	}()

	chCtx := clickhouse.Context(context.Background(), clickhouse.WithQueryID(uuid.NewString()))

	for i := 0; i < len(queries)-1; i++ {
		_start := time.Now()
		h.Logger.Debug(ctx, "Executing query %d: %s", i+1, queries[i])
		err = conn.Exec(chCtx, queries[i], chParams...)

		if time.Since(_start) > 2*time.Second {
			h.Logger.Warn(ctx, "Query execution took longer than 2s: %s", queries[i])
		}
		if err != nil {
			for j := 0; j <= i; j++ {
				h.Logger.Error(ctx, "UserJourney query %d failed: %s\n", i+1, queries[j])
			}
			return nil, fmt.Errorf("error executing tmp query for userJourney: %w", err)
		}
	}

	var rawData []UserJourneyRawData
	_start := time.Now()
	h.Logger.Debug(ctx, "Executing query: %s", queries[len(queries)-1])
	if err = conn.Select(chCtx, &rawData, queries[len(queries)-1], chParams...); err != nil {
		for j := 0; j < len(queries); j++ {
			h.Logger.Error(ctx, "UserJourney query failed: %s", queries[j])
		}
		h.Logger.Error(ctx, "Error executing userJourney query: %s\nQuery: %s", err, queries[len(queries)-1])
		return nil, err
	}
	if time.Since(_start) > 2*time.Second {
		h.Logger.Warn(ctx, "Query execution took longer than 2s: %s", queries[len(queries)-1])
	}
	var result interface{}
	if p.ViewType == "sunburst" {
		result, err = h.transformSunburst(rawData)
	} else {
		result, err = h.transformJourney(rawData, p.StartType == "end")
	}
	if err != nil {
		h.Logger.Error(ctx, "Error transforming userJourney data: %s", err)
		return nil, err
	}
	return result, nil
}

func (h *UserJourneyQueryBuilder) buildQuery(p *Payload) ([]string, map[string]any, error) {
	qp := NewParams()
	qp.Set("projectId", p.ProjectId)
	qp.Set("startTimestamp", p.StartTimestamp)
	qp.Set("endTimestamp", p.EndTimestamp)
	// Remove useless starting point.
	// A valueless start point is kept when it is a custom event because UI is sending a name attribute
	i := 0
	for i < len(p.StartPoint) {
		sp := p.StartPoint[i]
		namedCustomEvent := !sp.AutoCaptured && strings.TrimSpace(sp.Name) != ""
		if !namedCustomEvent && sp.Operator != "isAny" && len(sp.Value) == 0 && len(sp.Filters) == 0 {
			p.StartPoint = slices.Delete(p.StartPoint, i, i+1)
		} else {
			i++
		}
	}
	var reverse bool = p.StartType == "end"
	var pathDirection string = "ASC"
	if reverse {
		pathDirection = "DESC"
	}
	if !p.HideExcess {
		p.HideExcess = true
		p.Rows = 50
	}

	var subEvents []JourneyStep = make([]JourneyStep, 0)
	var startPointsConditions []string = make([]string, 0)
	var step0Conditions []string = make([]string, 0)
	var step1PostConditions = []string{fmt.Sprintf("event_number_in_session <= %d", p.Density)}
	var q2ExtraCol string = ""
	var q2ExtraCondition string = ""
	var mainColumn string = ""

	if len(p.MetricValue) == 0 {
		p.MetricValue = []string{"location"}
	}
	for i := range p.MetricValue {
		p.MetricValue[i] = strings.ToLower(p.MetricValue[i])
		if _, ok := PredefinedJourneys[p.MetricValue[i]]; !ok {
			return nil, nil, fmt.Errorf("unsupported metricValue '%s' for pathAnalysis, supported values: location, click, input, custom, title", p.MetricValue[i])
		}
	}

	if len(p.StartPoint) > 0 {
		var extraMetricValues []string = make([]string, 0)
		for j := range p.StartPoint {
			name := strings.ToLower(p.StartPoint[j].Name)
			step, ok := PredefinedJourneys[name]
			if !ok {
				// A start point referencing a custom event by its own name
				name = customJourney
				step = PredefinedJourneys[name]
			} else if step.EventName != "" {
				// Normalize the filter name to the real `$event_name` for BuildEventConditions
				p.StartPoint[j].Name = step.EventName
			}
			if !slices.Contains(p.MetricValue, name) && !slices.Contains(extraMetricValues, name) {
				subEvents = append(subEvents, step)
				step1PostConditions = append(step1PostConditions, fmt.Sprintf("((%[1]s) AND event_number_in_session = 1 OR NOT (%[1]s) AND event_number_in_session > 1)",
					step.eventCondition("")))
				extraMetricValues = append(extraMetricValues, name)
				if q2ExtraCol == "" {
					// This is used in case start event has different type of the visible event,
					// because it causes intermediary events to be removed, so you find a jump from step-0 to step-3
					// because step-2 is not of a visible event
					q2ExtraCol = fmt.Sprintf(`,leadInFrame(toNullable(event_number_in_session))
										 OVER (PARTITION BY session_id ORDER BY created_at %s
										   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS next_event_number_in_session`, pathDirection)
					q2ExtraCondition = "WHERE event_number_in_session + 1 = next_event_number_in_session OR isNull(next_event_number_in_session);"

				}
			}
		}
		p.MetricValue = append(p.MetricValue, extraMetricValues...)
	}

	for _, v := range p.MetricValue {
		if !slices.Contains(subEvents, PredefinedJourneys[v]) {
			subEvents = append(subEvents, PredefinedJourneys[v])
		}
	}

	if len(subEvents) == 1 {
		mainColumn = subEvents[0].Column
	} else {
		var b []string = make([]string, 0)
		for i := 0; i < len(subEvents)-1; i++ {
			b = append(b, fmt.Sprintf("(%s),%s", subEvents[i].selectCondition(""), subEvents[i].Column))
		}
		mainColumn = fmt.Sprintf("multiIf(%s,%s)", strings.Join(b, ","), subEvents[len(subEvents)-1].Column)
	}

	startPointsConditions, _, _ = BuildEventConditions(p.StartPoint, BuildConditionsOptions{DefinedColumns: mainColumns, MainTableAlias: "events"}, qp)
	for j := 0; j < len(p.StartPoint); j++ {
		for i := 0; i < len(p.StartPoint[j].Filters); i++ {
			// In the future, make sure UI sends $auto_captured for predefined events properties
			p.StartPoint[j].Filters[i].Name = "e_value"
		}
	}
	step0Conditions, _, _ = BuildEventConditions(p.StartPoint, BuildConditionsOptions{DefinedColumns: map[string][]string{"e_value": {"e_value", "singleColumn"}}, MainTableAlias: "pre_ranked_events"}, qp)
	if len(startPointsConditions) > 0 {
		startPointsConditions = []string{fmt.Sprintf("(%s)", strings.Join(startPointsConditions, " OR "))}
		startPointsConditions = append(startPointsConditions, "events.project_id = toUInt16(@projectId)")
		startPointsConditions = append(startPointsConditions, "events.created_at >= toDateTime(@startTimestamp / 1000)")
		startPointsConditions = append(startPointsConditions, "events.created_at < toDateTime(@endTimestamp / 1000)")
		if p.SampleRate > 0 && p.SampleRate < 100 {
			qp.Set("sampleRate", p.SampleRate)
			startPointsConditions = append(startPointsConditions, "events.sample_key < @sampleRate")
		}
		step0Conditions = []string{fmt.Sprintf("(%s)", strings.Join(step0Conditions, " OR "))}
		step0Conditions = append(step0Conditions, "pre_ranked_events.event_number_in_session = 1")
	}

	var exclusions = make(map[string][]string)
	for _, ef := range p.Exclude {
		if len(ef.Value) == 0 {
			continue
		}
		name := strings.ToLower(ef.Name)
		if slices.Contains(p.MetricValue, name) {
			op, ok := compOps[ef.Operator]
			if !ok {
				return nil, nil, fmt.Errorf("unknown operator: %s", ef.Operator)
			}
			op = reverseSqlOperator(op)
			for _, v := range ef.Value {
				exclusions[name] = append(exclusions[name], fmt.Sprintf("%s %s %s", PredefinedJourneys[name].Column, op, qp.Add(v)))
			}
		}
	}
	// Session filters with an events-table equivalent are applied on the
	// events scan; only session-only filters require the sub_sessions CTE on
	// experimental.sessions.
	sessionFiltersOnEvents, sessionOnlyFilters := SplitSessionFilters(extractSessionFilters(p.Series[0].Filter.Filters))
	// The duration filter carries a [min, max] range that BuildEventConditions
	// cannot express (and deliberately skips), so render it separately.
	durationConditions, sessionOnlyFilters := BuildDurationWhere(sessionOnlyFilters, qp, "sessions")
	var sessionsConditions []string
	if len(sessionOnlyFilters) > 0 {
		_, _, sessionsConditions = BuildEventConditions(sessionOnlyFilters, BuildConditionsOptions{DefinedColumns: mainSessionsColumns, MainTableAlias: "sessions"}, qp)
	}
	sessionsConditions = append(sessionsConditions, durationConditions...)
	chSubQuery := []string{"events.project_id = toUInt16(@projectId)",
		"events.created_at >= toDateTime(@startTimestamp / 1000)",
		"events.created_at < toDateTime(@endTimestamp / 1000)"}
	chSubQuery = append(chSubQuery, BuildSessionConditionsOnEvents(sessionFiltersOnEvents, "events", qp)...)
	if p.SampleRate > 0 && p.SampleRate < 100 {
		qp.Set("sampleRate", p.SampleRate)
		chSubQuery = append(chSubQuery, "events.sample_key < @sampleRate")
	}
	selectedEventTypeSubQuery := make([]string, 0)
	for _, s := range p.MetricValue {
		cond := PredefinedJourneys[s].selectCondition("events")
		if _, ok := exclusions[s]; ok {
			cond += fmt.Sprintf(" AND (%s)", strings.Join(exclusions[s], " AND "))
		}
		selectedEventTypeSubQuery = append(selectedEventTypeSubQuery, fmt.Sprintf("(%s)", cond))
	}
	chSubQuery = append(chSubQuery, fmt.Sprintf("(%s)", strings.Join(selectedEventTypeSubQuery, " OR ")))

	mainSessionsTable := getMainSessionsTable(p.StartTimestamp) + " AS sessions"
	mainEventsTable := getMainEventsTable(p.StartTimestamp) + " AS events"
	initialSessionsCte := ""
	if len(sessionsConditions) > 0 {
		sessionsConditions = append(sessionsConditions, "sessions.project_id = toUInt16(@projectId)")
		sessionsConditions = append(sessionsConditions, "sessions.datetime >= toDateTime(@startTimestamp / 1000)")
		sessionsConditions = append(sessionsConditions, "sessions.datetime < toDateTime(@endTimestamp / 1000)")
		sessionsConditions = append(sessionsConditions, "sessions.events_count > 1")
		sessionsConditions = append(sessionsConditions, "sessions.duration > 0")
		initialSessionsCte = fmt.Sprintf("sub_sessions AS (SELECT DISTINCT session_id FROM %s WHERE %s),",
			mainSessionsTable, strings.Join(sessionsConditions, " AND "))
	}
	var step0SubQuery, initialEventCTE string
	if len(startPointsConditions) == 0 {
		step0SubQuery = `SELECT DISTINCT session_id
		                 FROM (SELECT "$event_name", e_value
		                       FROM pre_ranked_events
		                       WHERE event_number_in_session = 1
		                       GROUP BY "$event_name", e_value
		                       ORDER BY count(1) DESC LIMIT 1) AS top_start_events
		                          INNER JOIN pre_ranked_events
		                                     ON (top_start_events."$event_name" = pre_ranked_events."$event_name"
													AND top_start_events.e_value = pre_ranked_events.e_value)
		                 WHERE pre_ranked_events.event_number_in_session = 1`
		initialEventCTE = ""
	} else {
		step0SubQuery = fmt.Sprintf(`SELECT DISTINCT session_id
		                    FROM pre_ranked_events
		                    WHERE %s`, strings.Join(step0Conditions, " AND "))
		var joinSessions string
		if len(sessionsConditions) > 0 {
			joinSessions = "INNER JOIN sub_sessions USING (session_id)"
		}
		initialEventCTE = fmt.Sprintf(`initial_event AS (SELECT events.session_id, MIN(created_at) AS start_event_timestamp
		                  FROM %s %s WHERE %s GROUP BY 1),`, mainEventsTable, joinSessions, strings.Join(startPointsConditions, " AND "))
		chSubQuery = append(chSubQuery, "events.created_at >= initial_event.start_event_timestamp")
		mainEventsTable += " INNER JOIN initial_event ON (events.session_id = initial_event.session_id)"
		sessionsConditions = []string{}
	}
	var stepsQuery []string = make([]string, 0)
	var dropQuery []string = make([]string, 0)
	var topQuery []string = make([]string, 0)
	var topWithNextQuery []string = make([]string, 0)
	var otherQuery []string = make([]string, 0)
	for i := 1; i < p.Density+1; i++ {
		stepsQuery = append(stepsQuery,
			fmt.Sprintf(`n%[1]v AS (SELECT event_number_in_session,
		                                          "$event_name",
		                                          e_value,
		                                          next_type,
		                                          next_value,
		                                          COUNT(1) AS sessions_count
		                                   FROM ranked_events
		                                   WHERE event_number_in_session = %[1]v
		                                   GROUP BY event_number_in_session, "$event_name", e_value, next_type, next_value
		                                   ORDER BY sessions_count DESC)`, i))

		topQuery = append(topQuery,
			fmt.Sprintf(`SELECT event_number_in_session,
		                                   "$event_name",
		                                   e_value,
		                                   SUM(n%[1]v.sessions_count) AS sessions_count
		                            FROM n%[1]v
		                            GROUP BY event_number_in_session, "$event_name", e_value
		                            ORDER BY sessions_count DESC
		                            LIMIT %v`, i, p.Rows))
		if i < p.Density {
			dropQuery = append(dropQuery,
				fmt.Sprintf(`SELECT event_number_in_session,
											"$event_name",
											e_value,
											'DROP' AS next_type,
											NULL   AS next_value,
											sessions_count
									 FROM n%[1]v
									 WHERE isNull(n%[1]v.next_type)`, i))
			topWithNextQuery = append(topWithNextQuery,
				fmt.Sprintf(`SELECT n%[1]v.*
									FROM n%[1]v
										 INNER JOIN top_n
											 ON (n%[1]v.event_number_in_session = top_n.event_number_in_session
												 AND n%[1]v."$event_name" = top_n."$event_name"
												 AND n%[1]v.e_value = top_n.e_value)`, i))
		}

		if i > 1 {
			otherQuery = append(otherQuery,
				fmt.Sprintf(`SELECT n%[1]v.*
									FROM n%[1]v
									WHERE (event_number_in_session, "$event_name", e_value) NOT IN
										  (SELECT event_number_in_session, "$event_name", e_value
										   FROM top_n
										   WHERE top_n.event_number_in_session = %[1]v)`, i))
		}
	}

	tableKey := fmt.Sprintf("%d", time.Now().UnixMilli())
	var joinSessions string
	if len(sessionsConditions) > 0 {
		joinSessions = "INNER JOIN sub_sessions ON (sub_sessions.session_id = events.session_id)"
	} else {
		joinSessions = ""
	}

	q1 := fmt.Sprintf(`-- Q1:
CREATE TEMPORARY TABLE pre_ranked_events_%[1]v AS
WITH %s
	 %s
	 pre_ranked_events AS (SELECT *
						   FROM (SELECT session_id,
										"$event_name",
										"$auto_captured",
										created_at,
										toString(%s) AS e_value,
										row_number() OVER (PARTITION BY session_id
 														   ORDER BY created_at %s, event_id %s) AS event_number_in_session
	                                FROM %s %s
	                                WHERE %s
	                                ) AS full_ranked_events
	                          WHERE %s)
SELECT *
FROM pre_ranked_events;`,
		tableKey,
		initialSessionsCte,
		initialEventCTE,
		mainColumn,
		pathDirection,
		pathDirection,
		mainEventsTable,
		joinSessions,
		strings.Join(chSubQuery, " AND "),
		strings.Join(step1PostConditions, " AND "),
	)

	q2 := fmt.Sprintf(`-- Q2:
CREATE TEMPORARY TABLE ranked_events_%[1]v AS
WITH pre_ranked_events AS (SELECT *
						   FROM pre_ranked_events_%[1]v),
								start_points AS (%s),
								ranked_events AS (SELECT pre_ranked_events.*,
														 leadInFrame(e_value)
																	 OVER (PARTITION BY session_id ORDER BY created_at %s
																	   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS next_value,
														 leadInFrame(toNullable("$event_name"))
																	 OVER (PARTITION BY session_id ORDER BY created_at %s
																	   ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS next_type
														 %s
												  FROM start_points INNER JOIN pre_ranked_events USING (session_id))
							SELECT *
							FROM ranked_events
							%s;`,
		tableKey,
		step0SubQuery,
		pathDirection,
		pathDirection,
		q2ExtraCol,
		q2ExtraCondition,
	)

	q3 := fmt.Sprintf(`-- Q3:
WITH ranked_events AS (SELECT *
					   FROM ranked_events_%[1]v),
	               	   %s,
     drop_n AS (%s),
     top_n AS (%s),
     top_n_with_next AS (%s),
     others_n AS (%s)
SELECT event_number_in_session,
	  "$event_name" AS event_type,
	  e_value,
	  next_type,
	  next_value,
	  sessions_count
FROM (
  -- Top to Top: valid
  SELECT top_n_with_next.*
  FROM top_n_with_next
		   INNER JOIN top_n
					  ON (top_n_with_next.event_number_in_session + 1 =
						  top_n.event_number_in_session
						  AND top_n_with_next.next_type = top_n."$event_name"
						  AND top_n_with_next.next_value = top_n.e_value)
  UNION ALL
  -- Top to Others: valid
  SELECT top_n_with_next.event_number_in_session,
		 top_n_with_next."$event_name",
		 top_n_with_next.e_value,
		 'OTHER'                             AS next_type,
		 NULL                                AS next_value,
		 SUM(top_n_with_next.sessions_count) AS sessions_count
  FROM top_n_with_next
  WHERE (top_n_with_next.event_number_in_session + 1, top_n_with_next.next_type,
		 top_n_with_next.next_value) IN
		(SELECT others_n.event_number_in_session, others_n."$event_name", others_n.e_value
		 FROM others_n)
  GROUP BY top_n_with_next.event_number_in_session, top_n_with_next."$event_name",
		   top_n_with_next.e_value
  UNION ALL
  -- Top go to Drop: valid
  SELECT drop_n.event_number_in_session,
		 drop_n."$event_name",
		 drop_n.e_value,
			 drop_n.next_type,
		 drop_n.next_value,
		 drop_n.sessions_count
  FROM drop_n
		   INNER JOIN top_n
					  ON (drop_n.event_number_in_session = top_n.event_number_in_session
						  AND drop_n."$event_name" = top_n."$event_name"
						  AND drop_n.e_value = top_n.e_value)
  ORDER BY drop_n.event_number_in_session UNION ALL
  -- Others got to Drop: valid
  SELECT others_n.event_number_in_session,
		 'OTHER'                      AS "$event_name",
		 NULL                         AS e_value,
		 'DROP'                       AS next_type,
		 NULL                         AS next_value,
		 SUM(others_n.sessions_count) AS sessions_count
  FROM others_n
  WHERE isNull(others_n.next_type)
	AND others_n.event_number_in_session < 3
  GROUP BY others_n.event_number_in_session, next_type, next_value
  UNION ALL
  -- Others got to Top:valid
  SELECT others_n.event_number_in_session,
		 'OTHER'                      AS "$event_name",
		 NULL                         AS e_value,
		 others_n.next_type,
		 others_n.next_value,
		 SUM(others_n.sessions_count) AS sessions_count
  FROM others_n
  WHERE isNotNull(others_n.next_type)
	AND (others_n.event_number_in_session + 1, others_n.next_type, others_n.next_value) IN
		(SELECT top_n.event_number_in_session, top_n."$event_name", top_n.e_value
			 FROM top_n)
  GROUP BY others_n.event_number_in_session, others_n.next_type, others_n.next_value
  UNION ALL
  -- Others got to Others
  SELECT others_n.event_number_in_session,
		 'OTHER'                      AS "$event_name",
		 NULL                         AS e_value,
		 'OTHER'                      AS next_type,
		 NULL                         AS next_value,
		 SUM(others_n.sessions_count) AS sessions_count
  FROM others_n
  WHERE isNotNull(others_n.next_type)
	AND others_n.event_number_in_session < %d
	AND (others_n.event_number_in_session + 1, others_n.next_type,
		 others_n.next_value) NOT IN
		(SELECT event_number_in_session, "$event_name", e_value FROM top_n)
  GROUP BY others_n.event_number_in_session
) AS chart_steps
ORDER BY event_number_in_session, sessions_count DESC;
`,
		tableKey,
		strings.Join(stepsQuery, ", "),
		strings.Join(dropQuery, " UNION ALL "),
		strings.Join(topQuery, " UNION ALL "),
		strings.Join(topWithNextQuery, " UNION ALL "),
		strings.Join(otherQuery, " UNION ALL "),
		p.Density,
	)

	return []string{q1, q2, q3}, qp.Values(), nil
}

func (h *UserJourneyQueryBuilder) transformJourney(rows []UserJourneyRawData, reverse bool) (JourneyData, error) {
	if len(rows) == 0 {
		return JourneyData{}, nil
	}
	var total100p uint64
	for _, r := range rows {
		if r.EventNumberInSession > 1 {
			break
		}
		total100p += r.SessionsCount
	}
	type drop struct {
		depth         int
		sessionsCount uint64
	}
	var nodes []string = make([]string, 0)
	var nodesValues []Node = make([]Node, 0)
	var links []Link = make([]Link, 0)
	var drops []drop = make([]drop, 0)
	var maxDepth int = 0
	for i := range len(rows) {
		rows[i].Value = rows[i].SessionsCount * 100 / total100p
		if !rows[i].EValue.Valid {
			rows[i].EValue.String = ""
		}
		if !rows[i].NextValue.Valid {
			rows[i].NextValue.String = ""
		}
		source := fmt.Sprintf("%d_%s_%s", rows[i].EventNumberInSession-1, rows[i].EventType, rows[i].EValue.String)
		if !slices.Contains(nodes, source) {
			nodes = append(nodes, source)
			nodesValues = append(nodesValues, Node{
				Depth:        int(rows[i].EventNumberInSession - 1),
				Name:         rows[i].EValue.String,
				EventType:    rows[i].EventType,
				ID:           len(nodesValues),
				StartingNode: rows[i].EventNumberInSession == 1,
			})
		}
		target := fmt.Sprintf("%d_%s_%s", rows[i].EventNumberInSession, rows[i].NextType, rows[i].NextValue.String)
		if !slices.Contains(nodes, target) {
			nodes = append(nodes, target)
			nodesValues = append(nodesValues, Node{
				Depth:        int(rows[i].EventNumberInSession),
				Name:         rows[i].NextValue.String,
				EventType:    rows[i].NextType,
				ID:           len(nodesValues),
				StartingNode: false,
			})
		}

		var srcIdx int = slices.Index(nodes, source)
		var tgIdx int = slices.Index(nodes, target)
		if reverse {
			srcIdx, tgIdx = tgIdx, srcIdx
		}
		var link Link = Link{
			EventType:     rows[i].EventType,
			SessionsCount: int(rows[i].SessionsCount),
			Value:         float64(rows[i].Value),
			Source:        srcIdx,
			Target:        tgIdx,
		}
		links = append(links, link)
		maxDepth = int(rows[i].EventNumberInSession)
		if rows[i].NextType == "DROP" {
			var broke bool = false
			for j := range len(drops) {
				if drops[j].depth == int(rows[i].EventNumberInSession) {
					drops[j].sessionsCount += rows[i].SessionsCount
					broke = true
					break
				}
			}
			if !broke {
				drops = append(drops, drop{
					depth:         int(rows[i].EventNumberInSession),
					sessionsCount: rows[i].SessionsCount,
				})
			}
		}
	}
	var dropSum int = 0
	for i := range len(drops) {
		if drops[i].depth < maxDepth {
			source := fmt.Sprintf("%d_DROP_", drops[i].depth)
			target := fmt.Sprintf("%d_DROP_", drops[i].depth+1)
			srIdx := slices.Index(nodes, source)
			var tgIdx int
			if i < len(drops)-1 && drops[i].depth+1 == drops[i+1].depth {
				tgIdx = slices.Index(nodes, target)
			} else {
				nodes = append(nodes, target)
				nodesValues = append(nodesValues, Node{
					Depth:     drops[i].depth + 1,
					Name:      "None",
					EventType: "DROP",
					ID:        len(nodesValues),
				})
				tgIdx = len(nodes) - 1
			}
			dropSum += int(drops[i].sessionsCount)
			if reverse {
				srIdx, tgIdx = tgIdx, srIdx
			}
			link := Link{
				EventType:     "DROP",
				SessionsCount: dropSum,
				Value:         float64(dropSum) * 100 / float64(total100p),
				Source:        srIdx,
				Target:        tgIdx,
			}
			links = append(links, link)
		}
	}
	if reverse {
		for i := range len(nodesValues) {
			nodesValues[i].Depth = maxDepth - nodesValues[i].Depth
		}
	}
	sort.Slice(links, func(i, j int) bool {
		return links[i].Source < links[j].Source || (links[i].Source == links[j].Source && links[i].Target < links[j].Target)
	})
	return JourneyData{Nodes: nodesValues, Links: links}, nil
}

func (h *UserJourneyQueryBuilder) transformSunburst(rows []UserJourneyRawData) ([]SunburstData, error) {
	var getAllFromCurrentLevel = func(element SunburstData, levels []SunburstData) []SunburstData {
		var result []SunburstData = make([]SunburstData, 0)
		for _, l := range levels {
			if element.Depth == l.Depth && element.Name == l.Name && element.Type == l.Type {
				result = append(result, l)
			}
		}
		return result
	}

	var sumValues = func(children []SunburstData) uint64 {
		var result uint64 = 0
		for _, c := range children {
			result += c.Value
		}
		return result
	}

	var response []SunburstData = make([]SunburstData, 0)
	var levels []SunburstData = make([]SunburstData, 0)
	var depth uint64 = 1
	for _, r := range rows {
		if r.EventNumberInSession > 2 {
			break
		}
		var children = &response
		var currentElement = SunburstData{
			Name:     r.EValue.String,
			Type:     r.EventType,
			Depth:    uint16(r.EventNumberInSession),
			Value:    0,
			Children: &[]SunburstData{}}
		if r.EventNumberInSession > depth {
			depth += 1
		}

		var savedElements []SunburstData = getAllFromCurrentLevel(currentElement, levels)
		if len(savedElements) == 0 {
			*children = append(*children, currentElement)
			children = &[]SunburstData{currentElement}
			levels = append(levels, (*children)[0])
		} else {
			children = &savedElements
		}

		depth += 1
		currentElement = SunburstData{
			Name:     r.NextValue.String,
			Type:     r.NextType,
			Depth:    uint16(r.EventNumberInSession + 1),
			Value:    r.SessionsCount,
			Children: &[]SunburstData{},
		}
		for _, c := range *children {
			savedElements = getAllFromCurrentLevel(currentElement, *c.Children)
			if len(savedElements) == 0 {
				*c.Children = append(*c.Children, currentElement)
				levels = append(levels, (*c.Children)[len(*c.Children)-1])
			} else {
				for _, sc := range savedElements {
					sc.Value += r.SessionsCount
				}
			}
		}
		depth -= 1
	}

	// Count the value of the initial nodes
	for i, _ := range response {
		response[i].Value = sumValues(*response[i].Children)
	}
	return response, nil
}
