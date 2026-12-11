package otel_traces

import (
	"context"
	"fmt"
	"strings"
	"time"

	"openreplay/backend/pkg/analytics/filters"
)

const (
	facetLimit             = 50
	facetSampleRows        = 3_000_000
	facetMaxDistinctValues = 500
	facetMaxKeys           = 100
	suggestWindow          = 24 * time.Hour
	suggestSampleRows      = 1_000_000
	autocompleteLimit      = 20
	autocompleteMaxWords   = 8
	autocompleteViewsLimit = 5
	sourceGlobal           = "span_global"
	sourceView             = "view"
)

var (
	nativeColumns = map[string]bool{"ServiceName": true, "SpanName": true, "SpanKind": true, "StatusCode": true, "ScopeName": true}
	likeEscaper   = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)
)

const suggestTriples = `arrayConcat(
	[('span_global', 'ServiceName', toString(ServiceName)), ('span_global', 'SpanName', toString(SpanName)),
	 ('span_global', 'SpanKind', toString(SpanKind)), ('span_global', 'StatusCode', toString(StatusCode)),
	 ('span_global', 'ScopeName', ScopeName)],
	arrayMap((k, v) -> ('span', toString(k), v), mapKeys(SpanAttributes), mapValues(SpanAttributes)),
	arrayMap((k, v) -> ('resource', toString(k), v), mapKeys(ResourceAttributes), mapValues(ResourceAttributes)))`

const suggestColumns = `ServiceName, SpanName, SpanKind, StatusCode, ScopeName, SpanAttributes, ResourceAttributes`

func suggestRange(projectID uint32, qp *filters.Params) string {
	qp.Set("projectId", projectID)
	qp.Set("since", time.Now().Add(-suggestWindow).UnixMilli())
	qp.Set("sample", suggestSampleRows)
	return "ProjectId = @projectId AND Timestamp >= fromUnixTimestamp64Milli(@since)"
}

func (t *tracesImpl) Facets(ctx context.Context, projectID uint32, req *FacetsRequest) (any, error) {
	if err := req.validate(); err != nil {
		return nil, err
	}
	sampled, err := t.sampled(ctx, projectID, &req.Filter)
	if err != nil {
		return nil, err
	}
	if req.Key != "" {
		if err := validateScopeKey(req.Scope, req.Key); err != nil {
			return nil, err
		}
		values, err := t.attributeValues(ctx, projectID, req)
		if err != nil {
			return nil, err
		}
		return &FacetValuesResponse{Key: req.Key, Values: values, Sampled: sampled}, nil
	}

	resp := &FacetsResponse{AttributeKeys: map[string][]KeyCount{}, Sampled: sampled}
	for column, dst := range map[string]*[]ValueCount{
		"ServiceName": &resp.Services,
		"SpanName":    &resp.SpanNames,
		"SpanKind":    &resp.SpanKinds,
		"StatusCode":  &resp.StatusCodes,
	} {
		if *dst, err = t.nativeFacet(ctx, projectID, &req.Filter, column); err != nil {
			return nil, err
		}
	}
	for _, scope := range []string{"span", "resource"} {
		if resp.AttributeKeys[scope], err = t.attributeKeys(ctx, projectID, &req.Filter, scope); err != nil {
			return nil, err
		}
	}
	return resp, nil
}

func (t *tracesImpl) sampled(ctx context.Context, projectID uint32, f *Filter) (bool, error) {
	qp := filters.NewParams()
	where := buildConditions(projectID, f, f.StartTime, f.EndTime, exclusion{}, qp)
	qp.Set("sample", facetSampleRows)
	var rows uint64
	query := `SELECT count() FROM (SELECT 1 FROM otel.traces WHERE ` + where + ` LIMIT @sample)`
	if err := t.conn.QueryRow(facetContext(ctx), query, qp.Args()...).Scan(&rows); err != nil {
		return false, wrapErr(err)
	}
	return rows >= facetSampleRows, nil
}

func (t *tracesImpl) nativeFacet(ctx context.Context, projectID uint32, f *Filter, column string) ([]ValueCount, error) {
	qp := filters.NewParams()
	where := buildConditions(projectID, f, f.StartTime, f.EndTime, exclusion{column: column}, qp)
	qp.Set("sample", facetSampleRows)
	qp.Set("facetLimit", facetLimit)
	query := fmt.Sprintf(`SELECT v, count() AS c
		FROM (SELECT toString(%s) AS v FROM otel.traces WHERE %s LIMIT @sample)
		WHERE notEmpty(v)
		GROUP BY v ORDER BY c DESC LIMIT @facetLimit`, column, where)
	return t.valueCounts(ctx, query, qp)
}

func (t *tracesImpl) attributeKeys(ctx context.Context, projectID uint32, f *Filter, scope string) ([]KeyCount, error) {
	qp := filters.NewParams()
	where := buildConditions(projectID, f, f.StartTime, f.EndTime, exclusion{}, qp)
	qp.Set("sample", facetSampleRows)
	qp.Set("facetLimit", facetLimit)
	qp.Set("internalKeyPrefix", internalKeyPrefix)
	query := fmt.Sprintf(`SELECT k, count() AS c
		FROM (SELECT mapKeys(%s) AS keys FROM otel.traces WHERE %s LIMIT @sample)
		ARRAY JOIN keys AS k
		WHERE NOT startsWith(k, @internalKeyPrefix)
		GROUP BY k ORDER BY c DESC LIMIT @facetLimit`, attributeColumn(scope), where)
	values, err := t.valueCounts(ctx, query, qp)
	if err != nil {
		return nil, err
	}
	keys := make([]KeyCount, len(values))
	for i, v := range values {
		keys[i] = KeyCount{Key: v.Value, Count: v.Count}
	}
	return keys, nil
}

func (t *tracesImpl) attributeValues(ctx context.Context, projectID uint32, req *FacetsRequest) ([]ValueCount, error) {
	mapCol := attributeColumn(req.Scope)
	qp := filters.NewParams()
	where := buildConditions(projectID, &req.Filter, req.StartTime, req.EndTime, exclusion{attrScope: req.Scope, attrKey: req.Key}, qp)
	qp.Set("attrKey", req.Key)
	qp.Set("sample", facetSampleRows)
	qp.Set("facetLimit", facetLimit)
	query := fmt.Sprintf(`SELECT v, count() AS c
		FROM (SELECT %s[@attrKey] AS v FROM otel.traces WHERE %s AND mapContains(%s, @attrKey) LIMIT @sample)
		GROUP BY v ORDER BY c DESC LIMIT @facetLimit`, mapCol, where, mapCol)
	return t.valueCounts(ctx, query, qp)
}

func (t *tracesImpl) valueCounts(ctx context.Context, query string, qp *filters.Params) ([]ValueCount, error) {
	rows, err := t.conn.Query(facetContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()
	values := make([]ValueCount, 0)
	for rows.Next() {
		var v ValueCount
		if err := rows.Scan(&v.Value, &v.Count); err != nil {
			return nil, err
		}
		values = append(values, v)
	}
	return values, wrapErr(rows.Err())
}

func (t *tracesImpl) FacetsList(ctx context.Context, projectID uint32) ([]Facet, error) {
	qp := filters.NewParams()
	where := suggestRange(projectID, qp)
	qp.Set("internalKeyPrefix", internalKeyPrefix)
	qp.Set("maxDistinct", facetMaxDistinctValues)
	qp.Set("maxKeys", facetMaxKeys)
	query := `SELECT a.1, a.2, uniq(a.3) AS DistinctValues
		FROM (SELECT ` + suggestColumns + ` FROM otel.traces WHERE ` + where + ` LIMIT @sample)
		ARRAY JOIN ` + suggestTriples + ` AS a
		WHERE notEmpty(a.3) AND NOT startsWith(a.2, @internalKeyPrefix)
		GROUP BY a.1, a.2
		HAVING DistinctValues < @maxDistinct
		ORDER BY DistinctValues DESC
		LIMIT @maxKeys`

	rows, err := t.conn.Query(facetContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()
	out := make([]Facet, 0)
	for rows.Next() {
		var f Facet
		if err := rows.Scan(&f.Source, &f.Key, &f.DistinctValues); err != nil {
			return nil, err
		}
		out = append(out, f)
	}
	return out, wrapErr(rows.Err())
}

func (t *tracesImpl) Autocomplete(ctx context.Context, projectID uint32, userID uint64, propertyName, source, q string) ([]AutocompleteRow, error) {
	if len(q) > maxQueryLength {
		return nil, invalid("q must not exceed %d characters", maxQueryLength)
	}
	if source == "" && propertyName == "" {
		return t.searchAll(ctx, projectID, userID, q)
	}

	qp := filters.NewParams()
	where := suggestRange(projectID, qp)
	var expr string
	switch source {
	case "", sourceGlobal:
		if !nativeColumns[propertyName] {
			return nil, invalid("unknown column %q", propertyName)
		}
		expr = "toString(" + propertyName + ")"
	case "span", "resource":
		if err := validateScopeKey(source, propertyName); err != nil {
			return nil, err
		}
		qp.Set("key", propertyName)
		expr = attributeColumn(source) + "[@key]"
		where += " AND mapContains(" + attributeColumn(source) + ", @key)"
	default:
		return nil, invalid("unknown source %q", source)
	}
	order := "c DESC"
	if q != "" {
		escaped := likeEscaper.Replace(q)
		qp.Set("prefix", escaped+"%")
		qp.Set("contains", "%"+escaped+"%")
		where += " AND " + expr + " ILIKE @contains"
		order = "v ILIKE @prefix DESC, " + order
	}
	qp.Set("limit", autocompleteLimit)
	query := `SELECT '', '', v, count() AS c
		FROM (SELECT ` + expr + ` AS v FROM otel.traces WHERE ` + where + ` LIMIT @sample)
		WHERE notEmpty(v)
		GROUP BY v ORDER BY ` + order + ` LIMIT @limit`
	return t.autocompleteRows(ctx, query, qp)
}

func searchTerms(q string) []string {
	q = strings.TrimSpace(q)
	if n := len(q); n >= 2 && (q[0] == '"' || q[0] == '\'') && q[n-1] == q[0] {
		if q = q[1 : n-1]; strings.TrimSpace(q) == "" {
			return nil
		}
		return []string{q}
	}
	return strings.Fields(q)
}

func (t *tracesImpl) searchAll(ctx context.Context, projectID uint32, userID uint64, q string) ([]AutocompleteRow, error) {
	words := searchTerms(q)
	if len(words) == 0 {
		return nil, invalid("q is required when propertyName is empty")
	}
	if len(words) > autocompleteMaxWords {
		return nil, invalid("q must not exceed %d words", autocompleteMaxWords)
	}
	var out []AutocompleteRow
	if t.views != nil {
		views, err := t.views.SearchByName(ctx, int(projectID), userID, words, autocompleteViewsLimit)
		if err != nil {
			return nil, err
		}
		for _, v := range views {
			out = append(out, AutocompleteRow{Source: sourceView, Key: v.SearchID, Value: v.Name})
		}
	}
	attributes, err := t.searchAttributes(ctx, projectID, words)
	if err != nil {
		return nil, err
	}
	return append(out, attributes...), nil
}

func (t *tracesImpl) searchAttributes(ctx context.Context, projectID uint32, words []string) ([]AutocompleteRow, error) {
	qp := filters.NewParams()
	where := suggestRange(projectID, qp)
	qp.Set("internalKeyPrefix", internalKeyPrefix)
	qp.Set("limit", autocompleteLimit)
	keyWhere, valueWhere := "NOT startsWith(a.2, @internalKeyPrefix)", "NOT startsWith(a.2, @internalKeyPrefix) AND notEmpty(a.3)"
	for i, w := range words {
		name := fmt.Sprintf("w%d", i)
		qp.Set(name, "%"+likeEscaper.Replace(w)+"%")
		keyWhere += fmt.Sprintf(" AND a.2 ILIKE @%s", name)
		valueWhere += fmt.Sprintf(" AND a.3 ILIKE @%s", name)
	}
	from := `FROM (SELECT ` + suggestColumns + ` FROM otel.traces WHERE ` + where + ` LIMIT @sample)
		ARRAY JOIN ` + suggestTriples + ` AS a`

	keys, err := t.autocompleteRows(ctx, `SELECT a.1, a.2, '', count() AS c `+from+`
		WHERE `+keyWhere+` GROUP BY a.1, a.2 ORDER BY c DESC LIMIT @limit`, qp)
	if err != nil {
		return nil, err
	}
	values, err := t.autocompleteRows(ctx, `SELECT a.1, a.2, a.3, count() AS c `+from+`
		WHERE `+valueWhere+` GROUP BY a.1, a.2, a.3 ORDER BY c DESC LIMIT @limit`, qp)
	if err != nil {
		return nil, err
	}
	keys, values = splitLimit(keys, values, autocompleteLimit)
	return append(keys, values...), nil
}

func splitLimit[T any](a, b []T, limit int) ([]T, []T) {
	half := limit / 2
	maxA := max(limit-half, limit-len(b))
	maxB := max(half, limit-len(a))
	return a[:min(len(a), maxA)], b[:min(len(b), maxB)]
}

func (t *tracesImpl) autocompleteRows(ctx context.Context, query string, qp *filters.Params) ([]AutocompleteRow, error) {
	rows, err := t.conn.Query(facetContext(ctx), query, qp.Args()...)
	if err != nil {
		return nil, wrapErr(err)
	}
	defer rows.Close()
	out := make([]AutocompleteRow, 0)
	for rows.Next() {
		var r AutocompleteRow
		if err := rows.Scan(&r.Source, &r.Key, &r.Value, &r.Count); err != nil {
			return nil, err
		}
		out = append(out, r)
	}
	return out, wrapErr(rows.Err())
}
