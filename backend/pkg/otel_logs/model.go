package otel_logs

type AttributeFilter struct {
	Scope  string   `json:"scope"`
	Key    string   `json:"key"`
	Op     string   `json:"op"`
	Values []string `json:"values"`
}

type Filter struct {
	StartTime  int64             `json:"startTime"`
	EndTime    int64             `json:"endTime"`
	Query      string            `json:"query"`
	Services   []string          `json:"services"`
	Severities []string          `json:"severities"`
	Attributes []AttributeFilter `json:"attributes"`
}

type SearchRequest struct {
	Filter
	Limit  int    `json:"limit"`
	Cursor string `json:"cursor"`
}

type HistogramRequest struct {
	Filter
	// TzOffset is the viewer's UTC offset in minutes, positive east of UTC
	// (in JS: -new Date().getTimezoneOffset()). Buckets are aligned to local
	// time, so day bars start at local midnight and hour bars on local hours.
	TzOffset int64 `json:"tzOffset"`
}

type FacetsRequest struct {
	Filter
	Key   string `json:"key"`
	Scope string `json:"scope"`
}

type Log struct {
	ID                 string            `json:"id"`
	Timestamp          int64             `json:"timestamp,string"`
	SeverityText       string            `json:"severityText"`
	SeverityNumber     uint8             `json:"severityNumber"`
	ServiceName        string            `json:"serviceName"`
	Body               string            `json:"body"`
	TraceID            string            `json:"traceId"`
	SpanID             string            `json:"spanId"`
	LogAttributes      map[string]string `json:"logAttributes"`
	ResourceAttributes map[string]string `json:"resourceAttributes"`
	ScopeName          string            `json:"scopeName"`
	ScopeAttributes    map[string]string `json:"scopeAttributes"`
}

type SearchResponse struct {
	Logs       []Log   `json:"logs"`
	NextCursor *string `json:"nextCursor"`
}

type Bucket struct {
	Time       int64             `json:"time"`
	Total      uint64            `json:"total"`
	BySeverity map[string]uint64 `json:"bySeverity"`
}

type HistogramResponse struct {
	Step    int64    `json:"step"`
	Buckets []Bucket `json:"buckets"`
}

// AutocompleteRow is one suggestion. Source and Key are only set by the
// cross-attribute search, where each row may come from a different attribute;
// its key suggestions have no Value. Rows of source "view" are saved views:
// Key is the view id, Value its name, and they have no Count.
type AutocompleteRow struct {
	Source string `json:"source,omitempty"`
	Key    string `json:"key,omitempty"`
	Value  string `json:"value,omitempty"`
	Count  uint64 `json:"count,omitempty"`
}

type ValueCount struct {
	Value string `json:"value"`
	Count uint64 `json:"count"`
}

type KeyCount struct {
	Key   string `json:"key"`
	Count uint64 `json:"count"`
}

type FacetsResponse struct {
	Services      []ValueCount          `json:"services"`
	Severities    []ValueCount          `json:"severities"`
	AttributeKeys map[string][]KeyCount `json:"attributeKeys"`
	Sampled       bool                  `json:"sampled"`
}

type FacetValuesResponse struct {
	Key     string       `json:"key"`
	Values  []ValueCount `json:"values"`
	Sampled bool         `json:"sampled"`
}

type Facet struct {
	Source         string `json:"source"`
	Key            string `json:"key"`
	DistinctValues uint64 `json:"distinctValues"`
}
