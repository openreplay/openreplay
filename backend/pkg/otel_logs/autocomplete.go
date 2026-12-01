package otel_logs

import (
	"context"
	"fmt"
	"strings"

	"openreplay/backend/pkg/analytics/filters"
)

const (
	autocompleteLimit = 20
	// attributes with more distinct values than this are not offered as facets
	facetMaxDistinctValues = 500
	facetMaxkeys           = 100
	// words of q taken into account by the cross-attribute search
	autocompleteMaxWords = 8
	// saved views returned by the cross-attribute search, on top of
	// autocompleteLimit
	autocompleteViewsLimit = 5
	// Source of the rows that are saved views rather than attributes
	autocompleteSourceView = "view"
)

// autocompleteSources maps the request source to the Source enum of
// otel.logs_attribute_values; its AttributeKey column holds the bare column
// name or attribute key.
var autocompleteSources = map[string]string{
	"":           "log_global",
	"log_global": "log_global",
	"log":        "log",
	"resource":   "resource",
	"scope":      "scope",
}

var likeEscaper = strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`)

// Autocomplete suggests the most frequent values of one property matching q:
// first the values starting with q, then, if those do not fill
// autocompleteLimit, the values merely containing it. An empty source targets
// the native columns (ServiceName, ScopeName, ...); log / resource / scope
// target the attribute with that key.
//
// With neither source nor propertyName, it searches q across the saved views
// of the user and the keys and values of every attribute instead, see
// searchAll.
func (l *logsImpl) Autocomplete(ctx context.Context, projectID uint32, userID uint64, propertyName, source, q string) ([]AutocompleteRow, error) {
	if len(q) > maxQueryLength {
		return nil, invalid("q must not exceed %d characters", maxQueryLength)
	}
	if source == "" && propertyName == "" {
		return l.searchAll(ctx, projectID, userID, q)
	}
	src, ok := autocompleteSources[source]
	if !ok {
		return nil, invalid("unknown source %q", source)
	}
	if propertyName == "" || len(propertyName) > maxKeyLength {
		return nil, invalid("propertyName must be 1..%d characters", maxKeyLength)
	}

	qp := filters.NewParams()
	qp.Set("projectId", projectID)
	qp.Set("source", src)
	qp.Set("key", propertyName)
	qp.Set("limit", autocompleteLimit)
	where := "av.ProjectId = @projectId AND av.Source = @source AND av.AttributeKey = @key"
	order := "Occurrences DESC"
	if q != "" {
		escaped := likeEscaper.Replace(q)
		qp.Set("prefix", escaped+"%")
		qp.Set("contains", "%"+escaped+"%")
		where += " AND av.AttributeValue ILIKE @contains"
		// values starting with q come first, the others only fill what is left
		order = "av.AttributeValue ILIKE @prefix DESC, " + order
	}
	query := `
		SELECT '', '', av.AttributeValue, sum(av.Count) AS Occurrences
		FROM otel.logs_attribute_values AS av
		WHERE ` + where + `
		GROUP BY av.AttributeValue
		ORDER BY ` + order + `
		LIMIT @limit`
	return l.autocompleteRows(ctx, query, qp)
}

// searchTerms splits q into the terms to search for: its words, or, when q is
// wrapped in double or single quotes, the quoted text as a single term.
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

// searchAll searches the terms of q (see searchTerms), case-insensitively, and
// returns the matching saved views followed by the matching attributes.
func (l *logsImpl) searchAll(ctx context.Context, projectID uint32, userID uint64, q string) ([]AutocompleteRow, error) {
	words := searchTerms(q)
	if len(words) == 0 {
		return nil, invalid("q is required when propertyName is empty")
	}
	if len(words) > autocompleteMaxWords {
		return nil, invalid("q must not exceed %d words", autocompleteMaxWords)
	}
	views, err := l.searchViews(ctx, projectID, userID, words)
	if err != nil {
		return nil, err
	}
	attributes, err := l.searchAttributes(ctx, projectID, words)
	if err != nil {
		return nil, err
	}
	return append(views, attributes...), nil
}

// searchViews returns the saved views visible to the user whose name contains
// every word, as rows of source "view": Key is the view id, Value its name.
func (l *logsImpl) searchViews(ctx context.Context, projectID uint32, userID uint64, words []string) ([]AutocompleteRow, error) {
	if l.views == nil {
		return nil, nil
	}
	views, err := l.views.SearchByName(ctx, int(projectID), userID, words, autocompleteViewsLimit)
	if err != nil {
		return nil, err
	}
	out := make([]AutocompleteRow, len(views))
	for i, v := range views {
		out[i] = AutocompleteRow{Source: autocompleteSourceView, Key: v.SearchID, Value: v.Name}
	}
	return out, nil
}

// searchAttributes searches the words across every attribute of the project
// and returns two sections, each ordered by occurrences and together capped at
// autocompleteLimit. Each section gets half of the limit; when one has fewer
// matches than its half, the other takes the unused room.
//
//  1. the attribute keys containing every word of q (rows without value);
//  2. the (source, key, value) triples whose value contains every word of q,
//     whatever the key.
//
// Matching is case-insensitive.
func (l *logsImpl) searchAttributes(ctx context.Context, projectID uint32, words []string) ([]AutocompleteRow, error) {
	qp := filters.NewParams()
	qp.Set("projectId", projectID)
	qp.Set("limit", autocompleteLimit)
	keyWhere, valueWhere := "av.ProjectId = @projectId", "av.ProjectId = @projectId"
	for i, w := range words {
		name := fmt.Sprintf("w%d", i)
		qp.Set(name, "%"+likeEscaper.Replace(w)+"%")
		keyWhere += fmt.Sprintf(" AND av.AttributeKey ILIKE @%s", name)
		valueWhere += fmt.Sprintf(" AND av.AttributeValue ILIKE @%s", name)
	}

	keys, err := l.autocompleteRows(ctx, `
		SELECT toString(av.Source), toString(av.AttributeKey), '', sum(av.Count) AS Occurrences
		FROM otel.logs_attribute_values AS av
		WHERE `+keyWhere+`
		GROUP BY av.Source, av.AttributeKey
		ORDER BY Occurrences DESC
		LIMIT @limit`, qp)
	if err != nil {
		return nil, err
	}
	values, err := l.autocompleteRows(ctx, `
		SELECT toString(av.Source), toString(av.AttributeKey), av.AttributeValue, sum(av.Count) AS Occurrences
		FROM otel.logs_attribute_values AS av
		WHERE `+valueWhere+`
		GROUP BY av.Source, av.AttributeKey, av.AttributeValue
		ORDER BY Occurrences DESC
		LIMIT @limit`, qp)
	if err != nil {
		return nil, err
	}
	keys, values = splitLimit(keys, values, autocompleteLimit)
	return append(keys, values...), nil
}

// splitLimit trims a and b so that together they hold at most limit items:
// half each, unless one is shorter than its half, in which case the other
// keeps the room left over.
func splitLimit[T any](a, b []T, limit int) ([]T, []T) {
	half := limit / 2
	maxA := max(limit-half, limit-len(b))
	maxB := max(half, limit-len(a))
	return a[:min(len(a), maxA)], b[:min(len(b), maxB)]
}

func (l *logsImpl) autocompleteRows(ctx context.Context, query string, qp *filters.Params) ([]AutocompleteRow, error) {
	rows, err := l.conn.Query(facetContext(ctx), query, qp.Args()...)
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

// FacetsList returns the attributes of a project that have few enough distinct
// values to be offered as facets, most diverse first.
func (l *logsImpl) FacetsList(ctx context.Context, projectID uint32) ([]Facet, error) {
	qp := filters.NewParams()
	qp.Set("projectId", projectID)
	qp.Set("maxDistinct", facetMaxDistinctValues)
	qp.Set("maxkeys", facetMaxkeys)
	query := `
		SELECT toString(av.Source),
		       toString(av.AttributeKey),
		       uniq(av.AttributeValue) AS DistinctValues
		FROM otel.logs_attribute_values AS av
		WHERE av.ProjectId = @projectId
		GROUP BY av.Source, av.AttributeKey
		HAVING DistinctValues < @maxDistinct
		ORDER BY DistinctValues DESC
		LIMIT @maxkeys`

	rows, err := l.conn.Query(facetContext(ctx), query, qp.Args()...)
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
