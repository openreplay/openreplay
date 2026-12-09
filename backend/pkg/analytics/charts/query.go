package charts

import (
	"context"
	"fmt"
	"openreplay/backend/pkg/logger"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/ClickHouse/clickhouse-go/v2"

	"github.com/ClickHouse/clickhouse-go/v2/lib/driver"

	filterspkg "openreplay/backend/pkg/analytics/filters"
	"openreplay/backend/pkg/analytics/model"
	chdb "openreplay/backend/pkg/db/clickhouse"
)

const (
	EventOrderThen = "then"
	EventOrderAnd  = "and"
	EventOrderOr   = "or"
)

var (
	sqlStringReplacer = strings.NewReplacer(`\`, `\\`, `'`, `''`, `@`, `' || char(64) || '`)
	camelToSnakeRe    = regexp.MustCompile("([a-z0-9])([A-Z])")
	metadataColumnRe  = regexp.MustCompile(`^metadata_(?:[1-9]|10)$`)
)

// Params is the shared named-parameter collector. It lives in the filters
// package (the bottom of the analytics dependency chain) and is aliased here
// for the charts/search call sites.
type Params = filterspkg.Params

func NewParams() *Params {
	return filterspkg.NewParams()
}

// bindScalar binds one filter value and returns its placeholder. Numeric
// values are parsed first; anything that is not a valid number degrades to a
// never-matching NULL literal, as before.
func bindScalar(qp *Params, value string, isNumeric bool) string {
	if isNumeric {
		f, err := strconv.ParseFloat(strings.TrimSpace(value), 64)
		if err != nil {
			return "NULL"
		}
		return qp.Add(f)
	}
	return qp.Add(value)
}

// IsMetadataColumn reports whether name is a valid metadata column
// (metadata_1 .. metadata_10). The metadata filter path splices the column
// name directly into the SQL expression position, so it must be validated
// against this fixed allowlist before use to prevent SQL injection.
func IsMetadataColumn(name string) bool {
	return metadataColumnRe.MatchString(name)
}

type Payload struct {
	*model.MetricPayload
	ProjectId int    `validate:"required,min=1"`
	UserId    uint64 `validate:"required,min=1"`
}

type QueryBuilder interface {
	Execute(ctx context.Context, p *Payload, conn driver.Conn) (interface{}, error)
}

func NewQueryBuilder(logger logger.Logger, p *Payload, sessionConn chdb.SessionFactory) (QueryBuilder, error) {
	switch p.MetricType {
	case MetricTypeTimeseries:
		return &TimeSeriesQueryBuilder{Logger: logger}, nil
	case MetricTypeFunnel:
		return &FunnelQueryBuilder{Logger: logger}, nil
	case MetricTypeTable:
		if p.MetricOf == "jsException" {
			return &TableErrorsQueryBuilder{Logger: logger, SessionConn: sessionConn}, nil
		}
		return &TableQueryBuilder{Logger: logger, SessionConn: sessionConn}, nil
	case MetricTypeHeatmap:
		return &HeatmapSessionQueryBuilder{Logger: logger}, nil
	case MetricTypeSession:
		if p.MetricOf == MetricOfScrollMap {
			return &ScrollmapQueryBuilder{Logger: logger}, nil
		}
		return &HeatmapQueryBuilder{Logger: logger}, nil
	case MetricUserJourney:
		return &UserJourneyQueryBuilder{Logger: logger, SessionConn: sessionConn}, nil
	case MetricWebVitals:
		return WebVitalsQueryBuilder{Logger: logger}, nil
	case MetricTypeRetention:
		return &RetentionQueryBuilder{Logger: logger}, nil
	case MetricTypeFeatures:
		return &FeaturesQueryBuilder{Logger: logger}, nil
	case MetricTypeTags:
		return &TagsQueryBuilder{Logger: logger}, nil
	default:
		return nil, fmt.Errorf("unknown metric type: %s", p.MetricType)
	}
}

type BuildConditionsOptions struct {
	MainTableAlias             string
	PropertiesColumnName       string
	CustomPropertiesColumnName string
	DefinedColumns             map[string][]string
	EventsOrder                string
}

var propertyKeyMap = map[string]filterConfig{
	"LOCATION":        {LogicalProperty: "$current_path", InDProperties: false, InProperties: false},
	"FETCH":           {LogicalProperty: "$current_path", InDProperties: false, InProperties: false},
	"REQUEST":         {LogicalProperty: "$current_path", InDProperties: false, InProperties: false},
	"CLICK":           {LogicalProperty: "label", InDProperties: true, InProperties: false},
	"INPUT":           {LogicalProperty: "label", InDProperties: true, InProperties: false},
	"FETCHURL":        {LogicalProperty: "$current_path", InDProperties: false, InProperties: false},
	"USERDEVICE":      {LogicalProperty: "user_device", InDProperties: true, InProperties: false},
	"FETCHSTATUSCODE": {LogicalProperty: "status", IsNumeric: true, InDProperties: true, InProperties: false},
	//	For some reason, the code is looking for property-name 'url_path' like event name
	"URL_PATH": {LogicalProperty: "$current_path", InDProperties: false, InProperties: false},
	"TAGID":    {LogicalProperty: "tag_id", IsNumeric: true, InDProperties: true, InProperties: false},
	"TAG_ID":   {LogicalProperty: "tag_id", IsNumeric: true, InDProperties: true, InProperties: false},
}

// The list of event filters that are represented by columns in the events table
var eventPropertyColumns = map[string]string{
	"issue_type": "issue_type",
}

// filterConfig holds configuration for a filter type
type filterConfig struct {
	LogicalProperty string
	IsNumeric       bool
	InDProperties   bool // in $properties or not
	InProperties    bool // in properties or not
}

// out: column accessor ; column nature (singleColumn/arrayColumn)
func getColumnAccessor(logical string, isNumeric bool, inDProperties, inProperties bool, opts BuildConditionsOptions, qp *Params) (string, string) {
	// helper: wrap names starting with $ in quotes
	quote := func(name string) string {
		prefix := opts.MainTableAlias + "."
		if strings.HasPrefix(name, prefix) {
			suffix := strings.TrimPrefix(name, prefix)
			if strings.HasPrefix(suffix, "$") {
				return fmt.Sprintf("%s.\"%s\"", opts.MainTableAlias, suffix)
			}
		}
		if strings.HasPrefix(name, "$") {
			return fmt.Sprintf("\"%s\"", name)
		}
		return name
	}
	// explicit column mapping
	if col, ok := opts.DefinedColumns[logical]; ok {
		quoted := quote(col[0])
		if opts.MainTableAlias != "" {
			if strings.Contains(quoted, ".") {
				return quoted, col[1]
			}
			return fmt.Sprintf("%s.%s", opts.MainTableAlias, quoted), col[1]
		}
		return quoted, col[1]
	}

	// determine property key
	var propKey filterConfig = filterConfig{logical, isNumeric, inDProperties, inProperties}
	if cfg, ok := propertyKeyMap[strings.ToUpper(logical)]; ok {
		propKey = cfg
	}

	// build properties column reference
	var colName string
	if inDProperties {
		colName = opts.PropertiesColumnName
	} else if inProperties {
		colName = opts.CustomPropertiesColumnName
	}

	if opts.MainTableAlias != "" {
		colName = fmt.Sprintf("%s.%s", opts.MainTableAlias, colName)
	}
	colName = quote(colName)

	if propKey.InDProperties || propKey.InProperties {
		// The properties columns are native JSON-typed, so values are read
		// through getSubcolumn (JSONExtract* only accepts JSON strings).
		// The property name is bound as a parameter.
		prop := qp.Add(propKey.LogicalProperty)
		if isNumeric {
			return fmt.Sprintf("toFloat64OrNull(toString(getSubcolumn(%s, %s)))", colName, prop), "singleColumn"
		}
		return fmt.Sprintf("toString(getSubcolumn(%s, %s))", colName, prop), "singleColumn"
	} else {
		return fmt.Sprintf("%s.\"%s\"", opts.MainTableAlias, propKey.LogicalProperty), "singleColumn"
	}
}

// out: []eventConditions, []eventNameConditions, []sessionConditions with the same alias as eventConditions
func BuildEventConditions(filters []model.Filter, option BuildConditionsOptions, qp *Params) ([]string, []string, []string) {
	var finalEventConditions []string = make([]string, 0)
	var finalOtherConditions []string = make([]string, 0)

	if option.EventsOrder == "" {
		option.EventsOrder = "then"
	}

	opts := BuildConditionsOptions{
		MainTableAlias:             "e",
		PropertiesColumnName:       "\"$properties\"",
		CustomPropertiesColumnName: "properties",
		DefinedColumns:             make(map[string][]string),
		EventsOrder:                "then",
	}

	if option.MainTableAlias != "" {
		opts.MainTableAlias = option.MainTableAlias
	}
	if option.PropertiesColumnName != "" {
		opts.PropertiesColumnName = option.PropertiesColumnName
	}
	if option.CustomPropertiesColumnName != "" {
		opts.CustomPropertiesColumnName = option.CustomPropertiesColumnName
	}
	if option.DefinedColumns != nil {
		opts.DefinedColumns = option.DefinedColumns
	}
	if option.EventsOrder != "" {
		opts.EventsOrder = option.EventsOrder
	}
	var eventNames []string

	// A map so it can be used to ensure unique conditions
	var eventConds map[string]any = make(map[string]any)
	var otherConds map[string]any = make(map[string]any)
	for _, f := range filters {
		if f.AutoCaptured && !f.IsEvent {
			f.Name = CamelToSnake(f.Name)
		}
		if f.Name == string(FilterDuration) {
			continue
		}
		conds, nameCondition := addFilter(f, opts, f.IsEvent, qp)
		if !slices.Contains(eventNames, nameCondition) && nameCondition != "" {
			eventNames = append(eventNames, nameCondition)
		}
		isSessionProperty := false
		_, isSessionProperty = sessionProperties[f.Name]
		isSessionProperty = isSessionProperty || IsMetadataColumn(f.Name) && f.AutoCaptured
		if f.IsEvent || !isSessionProperty {
			if option.EventsOrder == "then" {
				//for "then" order, we can have duplicate conditions
				finalEventConditions = append(finalEventConditions, conds...)
			} else {
				for _, c := range conds {
					eventConds[c] = 0
				}
			}
		} else {
			for _, c := range conds {
				otherConds[c] = 0
			}
		}
	}

	for k := range eventConds {
		finalEventConditions = append(finalEventConditions, k)
	}

	for k := range otherConds {
		finalOtherConditions = append(finalOtherConditions, k)
	}
	return finalEventConditions, eventNames, finalOtherConditions
}

// out: []conditions, nameCondition
func addFilter(f model.Filter, opts BuildConditionsOptions, isEventProperty bool, qp *Params) ([]string, string) {
	alias := opts.MainTableAlias
	if alias != "" && !strings.HasSuffix(alias, ".") {
		alias += "."
	}
	var nameCondition string = ""
	if f.IsEvent {
		nameCondition = fmt.Sprintf("%s\"$event_name\" = %s", alias, qp.Add(f.Name))
		var parts []string
		parts = append(parts, nameCondition)

		if f.AutoCaptured {
			parts = append(parts, fmt.Sprintf("%s\"$auto_captured\"", alias))
		}

		// TODO(analytics): Nested sub-filters are always joined with AND.
		// The parent filter's PropertyOrder ("or"/"and") is not applied here.
		// To fix: when PropertyOrder == "or", join subConds with " OR " instead of " AND ".
		// See: query_test.go TestBuildEventConditions "Events filters with multiple properties"
		for _, sub := range f.Filters {
			subConds, _ := addFilter(sub, opts, true, qp)
			if len(subConds) > 0 {
				parts = append(parts, "("+strings.Join(subConds, " AND ")+")")
			}
		}
		return []string{"(" + strings.Join(parts, " AND ") + ")"}, nameCondition
	}
	if f.AutoCaptured {
		f.Name = CamelToSnake(f.Name)
	}
	// for event's properties that are represented by columns
	if isEventProperty {
		if col, ok := eventPropertyColumns[f.Name]; ok {
			accessor := fmt.Sprintf("%s%s", alias, col)
			cond := buildCond(accessor, f.Value, f.Operator, false, "singleColumn", qp)
			if cond != "" {
				return []string{cond}, ""
			}
		}
	}
	if IsMetadataColumn(f.Name) {
		cond := buildCond(f.Name, f.Value, f.Operator, false, "singleColumn", qp)
		if cond != "" {
			return []string{cond}, ""
		}
	}

	cfg, ok := propertyKeyMap[strings.ToUpper(f.Name)]
	isNumeric := cfg.IsNumeric || f.DataType == "float" || f.DataType == "number" || f.DataType == "int"
	if !ok {
		cfg = filterConfig{LogicalProperty: f.Name, IsNumeric: isNumeric, InDProperties: f.AutoCaptured, InProperties: !f.AutoCaptured}
	}
	acc, nature := getColumnAccessor(cfg.LogicalProperty, cfg.IsNumeric, cfg.InDProperties, cfg.InProperties, opts, qp)
	if strings.Contains(acc, `"$device"`) {
		// The filter arrives in the sessions user_device_type vocabulary
		// (desktop/mobile) but the events "$device" column stores
		// web/ios/android.
		f.Value = TranslateDeviceValuesForEvents(f.Value)
	}
	switch f.Operator {
	case "isAny", "onAny":
		//This part is unreachable, because you already have if f.IsEvent&return above
		if f.IsEvent {
			return []string{fmt.Sprintf("%s\"$event_name\" = %s", alias, qp.Add(f.Name))}, ""
		}
	default:
		if c := buildCond(acc, f.Value, f.Operator, cfg.IsNumeric, nature, qp); c != "" {
			return []string{c}, ""
		}
	}
	return []string{}, ""
}

var compOps = map[string]string{
	"equals": "=", "is": "=", "on": "=",
	"notEquals": "<>", "not": "<>", "off": "<>",
	"greaterThan": ">", "gt": ">",
	"greaterThanOrEqual": ">=", "gte": ">=",
	"lessThan": "<", "lt": "<",
	"lessThanOrEqual": "<=", "lte": "<=",
}
var compOpsArrays = map[string]string{
	"equals": "hasAny", "is": "hasAny", "on": "hasAny",
	"notEquals": "NOT hasAny", "not": "NOT hasAny", "off": "NOT hasAny",
}

func buildCond(expr string, values []string, operator string, isNumeric bool, nature string, qp *Params) string {
	if len(values) == 0 && operator != "isAny" && operator != "isUndefined" {
		return ""
	}
	switch operator {
	case "isAny":
		if nature == "arrayColumn" {
			return fmt.Sprintf("notEmpty(%s)", expr)
		}
		return fmt.Sprintf("isNotNull(%s)", expr)
	case "isUndefined":
		if nature == "arrayColumn" {
			return fmt.Sprintf("empty(%s)", expr)
		}
		return fmt.Sprintf("(isNull(%s) OR %s = '')", expr, expr)
	case "isNot", "not":
		//TODO: find how to process array column
		if len(values) == 1 {
			return formatCondition(expr, "%s != %s", values[0], isNumeric, qp)
		}
		return inClause(expr, values, true, isNumeric, qp)
	case "contains":
		// wrap values with % on both sides and escape LIKE pattern
		wrapped := make([]string, len(values))
		for i, v := range values {
			wrapped[i] = fmt.Sprintf("%%%s%%", filterspkg.EscapeLikePattern(v))
		}
		return multiValCond(expr, wrapped, "%s ILIKE %s", false, qp)
	case "notContains", "doesNotContain":
		wrapped := make([]string, len(values))
		for i, v := range values {
			wrapped[i] = fmt.Sprintf("%%%s%%", filterspkg.EscapeLikePattern(v))
		}
		cond := multiValCond(expr, wrapped, "%s ILIKE %s", false, qp)
		return "NOT (" + cond + ")"
	case "startsWith":
		wrapped := make([]string, len(values))
		for i, v := range values {
			wrapped[i] = filterspkg.EscapeLikePattern(v) + "%"
		}
		return multiValCond(expr, wrapped, "%s ILIKE %s", false, qp)
	case "endsWith":
		wrapped := make([]string, len(values))
		for i, v := range values {
			wrapped[i] = "%" + filterspkg.EscapeLikePattern(v)
		}
		return multiValCond(expr, wrapped, "%s ILIKE %s", false, qp)
	case "regex":
		const maxRegexLen = 256
		var parts []string
		for _, v := range values {
			if runes := []rune(v); len(runes) > maxRegexLen {
				v = string(runes[:maxRegexLen])
			}
			if _, err := regexp.Compile(v); err != nil {
				continue
			}
			parts = append(parts, fmt.Sprintf("match(%s, %s)", expr, qp.Add(v)))
		}
		if len(parts) == 0 {
			return ""
		}
		if len(parts) > 1 {
			return "(" + strings.Join(parts, " OR ") + ")"
		}
		return parts[0]
	case "in", "notIn":
		neg := operator == "notIn"
		return inClause(expr, values, neg, isNumeric, qp)
	case ">=", ">", "<=", "<":
		return multiValCond(expr, values, "%s "+operator+" %s", isNumeric, qp)
	default:
		if nature == "arrayColumn" {
			if op, ok := compOpsArrays[operator]; ok {
				// a []string parameter is rendered as a ClickHouse array literal
				return fmt.Sprintf("%s(%s,%s)", op, expr, qp.Add(append([]string(nil), values...)))
			}
		} else {
			if op, ok := compOps[operator]; ok {
				tmpl := "%s " + op + " %s"
				return multiValCond(expr, values, tmpl, isNumeric, qp)
			}
		}
		// fallback equals
		tmpl := "%s = %s"
		return multiValCond(expr, values, tmpl, isNumeric, qp)
	}
}

// formatCondition applies a template to a single value, binding it as a query parameter
func formatCondition(expr, tmpl, value string, isNumeric bool, qp *Params) string {
	return fmt.Sprintf(tmpl, expr, bindScalar(qp, value, isNumeric))
}

// multiValCond applies a template to one or multiple values, using formatCondition
func multiValCond(expr string, values []string, tmpl string, isNumeric bool, qp *Params) string {
	if len(values) == 1 {
		return formatCondition(expr, tmpl, values[0], isNumeric, qp)
	}
	parts := make([]string, len(values))
	for i, v := range values {
		parts[i] = formatCondition(expr, tmpl, v, isNumeric, qp)
	}
	return "(" + strings.Join(parts, " OR ") + ")"
}

// inClause constructs IN/NOT IN clauses with bound parameters
func inClause(expr string, values []string, negate, isNumeric bool, qp *Params) string {
	op := "IN"
	if negate {
		op = "NOT IN"
	}
	bound := make([]string, len(values))
	for i, v := range values {
		bound[i] = bindScalar(qp, v, isNumeric)
	}
	return fmt.Sprintf("%s %s (%s)", expr, op, strings.Join(bound, ", "))
}

func buildStaticEventWhere(p *Payload, qp *Params) string {
	conditions := []string{
		"main.project_id = @projectId",
		"main.created_at >= toDateTime(@startTimestamp / 1000)",
		"main.created_at <= toDateTime(@endTimestamp / 1000)",
	}
	if p.SampleRate > 0 && p.SampleRate < 100 {
		qp.Set("sampleRate", p.SampleRate)
		conditions = append(conditions, "main.sample_key < @sampleRate")
	}
	return strings.Join(conditions, " AND ")
}

func getStepSize(startTimestamp uint64, endTimestamp uint64, density int, factor int) uint64 {
	factorInt64 := int64(factor)
	stepSize := (int64(endTimestamp) / factorInt64) - (int64(startTimestamp) / factorInt64)

	if density <= 1 {
		return uint64(stepSize)
	}

	return uint64(stepSize) / uint64(density)
}

func isNegativeOperator(op string) bool {
	return op == "isNot" || op == "not" || op == "notIn" || op == "notContains"
}
func isNegativeEventFilter(f model.Filter) bool {
	// a negative event filter is one that has negative operators for all its properties
	var count int = 0
	for _, prop := range f.Filters {
		if isNegativeOperator(prop.Operator) {
			count++
		}
	}
	return count == len(f.Filters) && count > 0
}
func reverseOperator(op string) string {
	switch op {
	case "and":
		return "or"
	case "or":
		return "and"
	case "is":
		return "isNot"
	case "isNot":
		return "is"
	case "on":
		return "notOn"
	case "notOn":
		return "on"
	case "contains":
		return "notContains"
	case "notContains":
		return "contains"
	default:
		return op
	}
}
func reverseNegativeFilter(f model.Filter) model.Filter {
	// reverse the operators of all properties
	for i, prop := range f.Filters {
		f.Filters[i].Operator = reverseOperator(prop.Operator)
	}
	return f
}

// BuildWhere splits filters into per-table condition groups. The generated
// SQL only carries "@pN" placeholders; the values accumulate in qp and are
// bound when the query is executed.
//
// When preferEventColumns is true, session-level filters that have an
// equivalent column on product_analytics.events (see sessionColumnsOnEvents)
// are rendered on eventsAlias and returned in eventFilters, so queries whose
// main table is the events table do not need a join with
// experimental.sessions for them. Only session-only filters (duration,
// platform, user_device, rev_id, metadata, issue, ...) are then returned in
// sessionFilters.
func BuildWhere(filters []model.Filter, eventsOrder string, eventsAlias, sessionsAlias string, qp *Params, preferEventColumns ...bool) (events, eventFilters, negativeEventFilters, sessionFilters []string) {
	events = make([]string, 0)
	eventFilters = make([]string, 0)
	negativeEventFilters = make([]string, 0)
	sessionFilters = make([]string, 0)
	sessionFiltersOnEvents := len(preferEventColumns) > 0 && preferEventColumns[0]

	var sessionFiltersList, sessionFiltersOnEventsList, eventFiltersList, negativeEvents []model.Filter
	for _, f := range filters {
		// Not all !f.IsEvent are from sessions, because UI can send a $properties filter without specifying an event (global properties filters)
		var isEvent bool = f.IsEvent
		if !f.IsEvent {
			filterName := sessionFilterName(f)

			if _, ok := SessionColumns[filterName]; ok || f.AutoCaptured && IsMetadataColumn(filterName) {
				if sessionFiltersOnEvents && CanRunOnEventsTable(f) {
					sessionFiltersOnEventsList = append(sessionFiltersOnEventsList, f)
				} else {
					sessionFiltersList = append(sessionFiltersList, f)
				}
			} else {
				isEvent = true
			}
		}
		if isEvent {
			if isNegativeEventFilter(f) {
				negativeEvents = append(negativeEvents, f)
			} else {
				eventFiltersList = append(eventFiltersList, f)
			}
		}
	}
	for i, f := range negativeEvents {
		negativeEvents[i] = reverseNegativeFilter(f)
	}
	evConds, _, misc := BuildEventConditions(eventFiltersList, BuildConditionsOptions{
		DefinedColumns: mainColumns,
		MainTableAlias: eventsAlias,
		EventsOrder:    eventsOrder,
	}, qp)
	events = append(events, evConds...)
	eventFilters = append(eventFilters, misc...)
	eventFilters = append(eventFilters, BuildSessionConditionsOnEvents(sessionFiltersOnEventsList, eventsAlias, qp)...)

	nevConds, _, _ := BuildEventConditions(negativeEvents, BuildConditionsOptions{
		DefinedColumns: mainColumns,
		MainTableAlias: eventsAlias,
		EventsOrder:    eventsOrder,
	}, qp)
	_, _, sConds := BuildEventConditions(sessionFiltersList, BuildConditionsOptions{
		DefinedColumns: SessionColumns,
		MainTableAlias: sessionsAlias,
	}, qp)
	durConds, _ := BuildDurationWhere(filters, qp, sessionsAlias)
	sessionFilters = append(sessionFilters, durConds...)
	sessionFilters = append(sessionFilters, sConds...)
	negativeEventFilters = append(negativeEventFilters, nevConds...)

	return
}

func BuildJoinClause(order string, eventsWhere []string, tableAlias ...string) string {
	ta := "e"
	if len(tableAlias) > 0 && tableAlias[0] != "" {
		ta = tableAlias[0]
	}

	switch order {
	case "then":
		if len(eventsWhere) > 1 {
			var pat strings.Builder
			for i := range eventsWhere {
				pat.WriteString(fmt.Sprintf("(?%d)", i+1))
			}
			return fmt.Sprintf(
				"GROUP BY %s.session_id\nHAVING sequenceMatch('%s')(\n    toDateTime(%s.created_at),\n    %s\n)",
				ta,
				pat.String(),
				ta,
				strings.Join(eventsWhere, ",\n    "),
			)
		}
	case "and":
		if len(eventsWhere) > 1 {
			// Build each condition: countIf(col, 1) > 0
			parts := make([]string, len(eventsWhere))
			for i, col := range eventsWhere {
				parts[i] = fmt.Sprintf("countIf(%s) > 0", col)
			}
			// Concise join in one go
			return fmt.Sprintf(
				"GROUP BY %s.session_id\nHAVING %s",
				ta,
				strings.Join(parts, " AND "),
			)
		}
	case "or":
		if len(eventsWhere) > 1 {
			parts := make([]string, len(eventsWhere))
			for i, col := range eventsWhere {
				parts[i] = fmt.Sprintf("countIf(%s) > 0", col)
			}
			// Concise join in one go
			return fmt.Sprintf(
				"GROUP BY %s.session_id\nHAVING %s",
				ta,
				strings.Join(parts, " OR "),
			)
		}
	}
	return ""
}

func BuildDurationWhere(filters []model.Filter, qp *Params, tableAlias ...string) ([]string, []model.Filter) {
	alias := "sessions"
	if len(tableAlias) > 0 && tableAlias[0] != "" {
		alias = tableAlias[0]
	}

	var conds []string
	var rest []model.Filter
	for _, f := range filters {
		if string(f.Name) == "duration" && f.AutoCaptured {
			v := f.Value
			if len(v) == 1 {
				if v[0] != "" {
					if d, err := strconv.ParseInt(v[0], 10, 64); err == nil {
						conds = append(conds, fmt.Sprintf("%s.duration >= %s", alias, qp.Add(d)))
					}
				}
			} else if len(v) >= 2 {
				if v[0] != "" {
					if d, err := strconv.ParseInt(v[0], 10, 64); err == nil {
						conds = append(conds, fmt.Sprintf("%s.duration >= %s", alias, qp.Add(d)))
					}
				}
				if v[1] != "" {
					if d, err := strconv.ParseInt(v[1], 10, 64); err == nil {
						conds = append(conds, fmt.Sprintf("%s.duration <= %s", alias, qp.Add(d)))
					}
				}
			}
		} else {
			rest = append(rest, f)
		}
	}
	return conds, rest
}

// buildLocationConditions extracts the url_path properties of LOCATION filters
// and turns them into `$current_path` conditions on the given table alias.
func buildLocationConditions(filters []model.Filter, tableAlias string, qp *Params) []string {
	var conds []string
	for _, f := range filters {
		if f.Name != "LOCATION" {
			continue
		}
		for _, nested := range f.Filters {
			name := nested.Name
			if nested.AutoCaptured {
				name = CamelToSnake(name)
			}
			if name != "url_path" || len(nested.Value) == 0 || nested.Value[0] == "" {
				continue
			}
			expr := fmt.Sprintf("%s.\"$current_path\"", tableAlias)
			if c := buildCond(expr, nested.Value, nested.Operator, false, "singleColumn", qp); c != "" {
				conds = append(conds, c)
			}
		}
	}
	return conds
}

func FilterOutTypes(filters []model.Filter, typesToRemove []string) (kept []model.Filter, removed []model.Filter) {
	removeMap := make(map[string]struct{}, len(typesToRemove))
	for _, t := range typesToRemove {
		removeMap[t] = struct{}{}
	}
	for _, f := range filters {
		if _, ok := removeMap[f.Name]; ok {
			removed = append(removed, f)
		} else {
			kept = append(kept, f)
		}
	}
	return
}

// convertParams converts a name -> value map into clickhouse driver arguments.
func convertParams(params map[string]any) []interface{} {
	chParams := make([]interface{}, 0, len(params))
	for k, v := range params {
		chParams = append(chParams, clickhouse.Named(k, v))
	}
	return chParams
}

func BuildEventsJoinClause(eventsOrder model.EventOrder, eventConditions []string, tableAlias string) (string, []string, error) {
	if len(eventConditions) == 0 && eventsOrder != "" {
		return "", nil, nil
	}

	switch eventsOrder {
	case EventOrderThen:
		havingClause, whereClause := BuildSequenceJoinClause(eventConditions, tableAlias)
		return havingClause, whereClause, nil
	case EventOrderAnd:
		havingClause, whereClause := BuildCountJoinClause(eventConditions, "AND", tableAlias)
		return havingClause, whereClause, nil
	case EventOrderOr:
		havingClause, whereClause := BuildCountJoinClause(eventConditions, "OR", tableAlias)
		return havingClause, whereClause, nil
	case "":
		return "", nil, nil
	default:
		return "", nil, fmt.Errorf("unknown events order: %s", eventsOrder)
	}
}

func BuildSequenceJoinClause(eventConditions []string, tableAlias string) (string, []string) {
	if len(eventConditions) == 0 {
		return "", nil
	}

	if len(eventConditions) == 1 {
		return "HAVING countIf(" + eventConditions[0] + ") > 0", nil
	}

	patterns := make([]string, len(eventConditions))
	for i := range eventConditions {
		patterns[i] = fmt.Sprintf("(?%d)", i+1)
	}

	havingClause := fmt.Sprintf(
		"HAVING sequenceMatch('%s')(\n    toDateTime(%s.created_at),\n    %s\n)",
		strings.Join(patterns, ""),
		tableAlias,
		strings.Join(eventConditions, ",\n    "),
	)

	return havingClause, nil
}

func BuildCountJoinClause(eventConditions []string, operator string, tableAlias string) (string, []string) {
	if len(eventConditions) == 0 {
		return "", nil
	}

	if operator == "OR" {
		whereClause := []string{strings.Join(eventConditions, " OR ")}
		return "", whereClause
	}

	countConds := make([]string, len(eventConditions))
	for i, condition := range eventConditions {
		countConds[i] = fmt.Sprintf("countIf(%s) > 0", condition)
	}

	havingClause := fmt.Sprintf("HAVING %s", strings.Join(countConds, fmt.Sprintf(" %s ", operator)))
	return havingClause, nil
}

var SessionColumns = map[string][]string{
	"user_browser":          {"user_browser", "singleColumn"},
	"user_browser_version":  {"user_browser_version", "singleColumn"},
	"user_device":           {"user_device", "singleColumn"},
	"user_device_type":      {"user_device_type", "singleColumn"},
	"platform":              {"platform", "singleColumn"},
	"user_id":               {"user_id", "singleColumn"},
	"user_anonymous_id":     {"user_anonymous_id", "singleColumn"},
	"referrer":              {"referrer", "singleColumn"},
	"userDeviceIos":         {"user_device", "singleColumn"},
	"user_id_ios":           {"user_id", "singleColumn"},
	"user_anonymous_id_ios": {"user_anonymous_id", "singleColumn"},
	"duration":              {"duration", "singleColumn"},
	"issue_type":            {"issue_types", "arrayColumn"},
	"user_country":          {"user_country", "singleColumn"},
	"user_city":             {"user_city", "singleColumn"},
	"user_state":            {"user_state", "singleColumn"},
	"user_os":               {"user_os", "singleColumn"},
	"user_os_version":       {"user_os_version", "singleColumn"},
	"metadata":              {"metadata", "singleColumn"},
	"utm_source":            {"utm_source", "singleColumn"},
	"utm_medium":            {"utm_medium", "singleColumn"},
	"utm_campaign":          {"utm_campaign", "singleColumn"},
	"rev_id":                {"rev_id", "singleColumn"},
	"issue":                 {"issue_types", "arrayColumn"},
	"screen_width":          {"screen_width", "singleColumn"},
	"screen_height":         {"screen_height", "singleColumn"},
}

func reverseSqlOperator(op string) string {
	switch op {
	case "=":
		return "!="
	case "!=":
		return "="
	case "ILIKE":
		return "NOT ILIKE"
	case "NOT ILIKE":
		return "ILIKE"
	default:
		return op
	}
}

func hasEventFilter(filters []model.Filter) bool {
	for _, f := range filters {
		if f.IsEvent {
			return true
		}
	}
	return false
}

func CamelToSnake(s string) string {
	snake := camelToSnakeRe.ReplaceAllString(s, "${1}_${2}")
	return strings.ToLower(snake)
}
