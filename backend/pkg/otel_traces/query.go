package otel_traces

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strconv"
	"strings"
	"time"

	"openreplay/backend/pkg/analytics/filters"
)

const (
	maxRange          = 30 * 24 * time.Hour
	maxQueryLength    = 500
	maxListValues     = 50
	maxAttributes     = 20
	maxKeyLength      = 256
	defaultLimit      = 100
	maxLimit          = 500
	maxTokensPerCheck = 64
	histogramBuckets  = 60
	minTzOffset       = -12 * 60
	maxTzOffset       = 14 * 60
	internalKeyPrefix = "openreplay."
	sessionAttr       = "openreplay.session.id"
)

var (
	windowSizes    = []time.Duration{15 * time.Minute, 6 * time.Hour, 6 * time.Hour, 12 * time.Hour, 24 * time.Hour}
	histogramSteps = []int64{15, 30, 60, 300, 900, 1800, 3600, 7200, 21600, 43200, 86400}

	statusCodes = canonical("Unset", "Ok", "Error")
	spanKinds   = canonical("Unspecified", "Internal", "Server", "Client", "Producer", "Consumer")
)

func canonical(values ...string) map[string]string {
	m := make(map[string]string, len(values))
	for _, v := range values {
		m[strings.ToLower(v)] = v
	}
	return m
}

func normalize(name string, values []string, known map[string]string) error {
	for i, v := range values {
		c, ok := known[strings.ToLower(v)]
		if !ok {
			return invalid("unknown %s %q", name, v)
		}
		values[i] = c
	}
	return nil
}

type ValidationError struct{ msg string }

func (e *ValidationError) Error() string { return e.msg }

func invalid(format string, args ...any) error {
	return &ValidationError{msg: fmt.Sprintf(format, args...)}
}

func IsValidationError(err error) bool {
	var v *ValidationError
	return errors.As(err, &v)
}

func (r *HistogramRequest) validate() error {
	if r.TzOffset < minTzOffset || r.TzOffset > maxTzOffset {
		return invalid("tzOffset must be between %d and %d minutes", minTzOffset, maxTzOffset)
	}
	return r.Filter.validate()
}

func (f *Filter) validate() error {
	if f.StartTime <= 0 || f.EndTime <= f.StartTime {
		return invalid("startTime must be positive and less than endTime")
	}
	if time.Duration(f.EndTime-f.StartTime)*time.Millisecond > maxRange {
		return invalid("time range must not exceed %d days", int(maxRange.Hours()/24))
	}
	if len(f.Query) > maxQueryLength {
		return invalid("query must not exceed %d characters", maxQueryLength)
	}
	for _, list := range [][]string{f.Services, f.SpanNames, f.SpanKinds, f.StatusCodes} {
		if len(list) > maxListValues {
			return invalid("services, spanNames, spanKinds and statusCodes accept at most %d values", maxListValues)
		}
	}
	if err := normalize("status code", f.StatusCodes, statusCodes); err != nil {
		return err
	}
	if err := normalize("span kind", f.SpanKinds, spanKinds); err != nil {
		return err
	}
	if f.MinDurationNs < 0 || f.MaxDurationNs < 0 || (f.MaxDurationNs > 0 && f.MaxDurationNs < f.MinDurationNs) {
		return invalid("minDurationNs and maxDurationNs must be non-negative and min must not exceed max")
	}
	if len(f.Attributes) > maxAttributes {
		return invalid("at most %d attribute conditions are allowed", maxAttributes)
	}
	for _, a := range f.Attributes {
		if err := validateScopeKey(a.Scope, a.Key); err != nil {
			return err
		}
		switch a.Op {
		case "exists":
		case "is", "isNot", "contains":
			if len(a.Values) == 0 || len(a.Values) > maxListValues {
				return invalid("attribute %q needs between 1 and %d values", a.Key, maxListValues)
			}
		default:
			return invalid("unknown attribute op %q", a.Op)
		}
	}
	return nil
}

func validateScopeKey(scope, key string) error {
	if scope != "span" && scope != "resource" {
		return invalid("unknown attribute scope %q", scope)
	}
	if key == "" || len(key) > maxKeyLength {
		return invalid("attribute key must be 1..%d characters", maxKeyLength)
	}
	if strings.HasPrefix(key, internalKeyPrefix) {
		return invalid("attribute key %q is reserved", key)
	}
	return nil
}

func attributeColumn(scope string) string {
	if scope == "resource" {
		return "ResourceAttributes"
	}
	return "SpanAttributes"
}

// exclusion leaves the filter of the facet being computed out of its own query.
type exclusion struct {
	column    string
	attrScope string
	attrKey   string
}

func buildConditions(projectID uint32, f *Filter, startMs, endMs int64, ex exclusion, qp *filters.Params) string {
	qp.Set("projectId", projectID)
	qp.Set("startMs", startMs)
	qp.Set("endMs", endMs)
	conds := []string{
		"ProjectId = @projectId",
		"Timestamp >= fromUnixTimestamp64Milli(@startMs)",
		"Timestamp < fromUnixTimestamp64Milli(@endMs)",
	}
	lists := []struct {
		column string
		values []string
	}{
		{"ServiceName", f.Services},
		{"SpanName", f.SpanNames},
		{"SpanKind", f.SpanKinds},
		{"StatusCode", f.StatusCodes},
	}
	for _, l := range lists {
		if len(l.values) > 0 && l.column != ex.column {
			conds = append(conds, l.column+" IN "+qp.Add(filters.GroupSetOf(l.values)))
		}
	}
	if f.MinDurationNs > 0 {
		conds = append(conds, "Duration >= "+qp.Add(f.MinDurationNs))
	}
	if f.MaxDurationNs > 0 {
		conds = append(conds, "Duration <= "+qp.Add(f.MaxDurationNs))
	}
	if f.RootOnly {
		conds = append(conds, "ParentSpanId = ''")
	}
	if f.SessionID > 0 {
		conds = append(conds, "SessionId = "+qp.Add(f.SessionID))
	}
	for _, a := range f.Attributes {
		if a.Scope == ex.attrScope && a.Key == ex.attrKey {
			continue
		}
		conds = append(conds, attributeCondition(a, qp))
	}
	conds = append(conds, textConditions(f.Query, qp)...)
	return strings.Join(conds, " AND ")
}

func attributeCondition(a AttributeFilter, qp *filters.Params) string {
	mapCol := attributeColumn(a.Scope)
	key := qp.Add(a.Key)
	switch a.Op {
	case "exists":
		return fmt.Sprintf("mapContains(%s, %s)", mapCol, key)
	case "contains":
		return fmt.Sprintf("(mapContains(%s, %s) AND multiSearchAnyCaseInsensitiveUTF8(%s[%s], %s))",
			mapCol, key, mapCol, key, qp.Add(a.Values))
	case "isNot":
		return fmt.Sprintf("%s[%s] NOT IN %s", mapCol, key, qp.Add(filters.GroupSetOf(a.Values)))
	}
	return fmt.Sprintf("%s[%s] IN %s", mapCol, key, qp.Add(filters.GroupSetOf(a.Values)))
}

// Mirrors the splitByNonAlpha tokenizer and ASCII-only lower() behind idx_lower_span_name.
func tokenize(s string) []string {
	var tokens []string
	start := -1
	for i := 0; i <= len(s); i++ {
		if i < len(s) && !isASCIISeparator(s[i]) {
			if start < 0 {
				start = i
			}
			continue
		}
		if start >= 0 {
			tokens = append(tokens, asciiLower(s[start:i]))
			start = -1
		}
	}
	return tokens
}

func isASCIISeparator(b byte) bool {
	if b >= 0x80 {
		return false
	}
	return !(b >= 'a' && b <= 'z' || b >= 'A' && b <= 'Z' || b >= '0' && b <= '9')
}

func asciiLower(s string) string {
	b := []byte(s)
	for i, c := range b {
		if c >= 'A' && c <= 'Z' {
			b[i] = c + ('a' - 'A')
		}
	}
	return string(b)
}

func textConditions(query string, qp *filters.Params) []string {
	var conds []string
	var tokens []string
	seen := map[string]bool{}
	for _, word := range strings.Fields(query) {
		wordTokens := tokenize(word)
		for _, t := range wordTokens {
			if !seen[t] {
				seen[t] = true
				tokens = append(tokens, t)
			}
		}
		if len(wordTokens) != 1 || wordTokens[0] != asciiLower(word) {
			conds = append(conds, "lower(SpanName) LIKE "+qp.Add("%"+escapeLike(asciiLower(word))+"%"))
		}
	}
	for i := 0; i < len(tokens); i += maxTokensPerCheck {
		end := min(i+maxTokensPerCheck, len(tokens))
		conds = append(conds, "hasAllTokens(lower(SpanName), "+qp.Add(tokens[i:end])+")")
	}
	return conds
}

func escapeLike(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

// window returns the idx-th search window, walking back from endMs.
func window(startMs, endMs int64, idx int) (int64, int64, bool) {
	hi := endMs
	for i := 0; ; i++ {
		if hi <= startMs {
			return 0, 0, false
		}
		size := windowSizes[min(i, len(windowSizes)-1)].Milliseconds()
		lo := max(hi-size, startMs)
		if i == idx {
			return lo, hi, true
		}
		hi = lo
	}
}

type cursor struct {
	Window int `json:"w"`
	Offset int `json:"o"`
}

func encodeCursor(c cursor) string {
	b, _ := json.Marshal(c)
	return base64.RawURLEncoding.EncodeToString(b)
}

func decodeCursor(s string) (cursor, error) {
	var c cursor
	if s == "" {
		return c, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(s)
	if err != nil || json.Unmarshal(b, &c) != nil || c.Window < 0 || c.Offset < 0 {
		return c, invalid("invalid cursor")
	}
	return c, nil
}

func histogramStep(startMs, endMs int64) int64 {
	rangeSec := (endMs - startMs + 999) / 1000
	target := (rangeSec + histogramBuckets - 1) / histogramBuckets
	for _, s := range histogramSteps {
		if s >= target {
			return s
		}
	}
	return histogramSteps[len(histogramSteps)-1]
}

func fillBuckets(startMs, endMs, step, off int64, counts map[int64]map[string]uint64) []Bucket {
	stepMs, offMs := step*1000, off*1000
	first := (startMs+offMs)/stepMs*stepMs - offMs
	buckets := make([]Bucket, 0, (endMs-first)/stepMs+1)
	for t := first; t < endMs; t += stepMs {
		b := Bucket{Time: t, ByStatus: map[string]uint64{}}
		for status, c := range counts[t/1000] {
			b.ByStatus[status] = c
			b.Total += c
		}
		buckets = append(buckets, b)
	}
	return buckets
}

func isTraceID(s string) bool {
	if len(s) != 32 {
		return false
	}
	for i := 0; i < len(s); i++ {
		c := s[i]
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	return true
}

func publicAttributes(attrs map[string]string, sessionID uint64) map[string]string {
	for k := range attrs {
		if strings.HasPrefix(k, internalKeyPrefix) {
			delete(attrs, k)
		}
	}
	if sessionID != 0 {
		if attrs == nil {
			attrs = map[string]string{}
		}
		attrs[sessionAttr] = strconv.FormatUint(sessionID, 10)
	}
	return attrs
}
