package otel_traces

type AttributeFilter struct {
	Scope  string   `json:"scope"`
	Key    string   `json:"key"`
	Op     string   `json:"op"`
	Values []string `json:"values"`
}

type Filter struct {
	StartTime     int64             `json:"startTime"`
	EndTime       int64             `json:"endTime"`
	Query         string            `json:"query"`
	Services      []string          `json:"services"`
	SpanNames     []string          `json:"spanNames"`
	SpanKinds     []string          `json:"spanKinds"`
	StatusCodes   []string          `json:"statusCodes"`
	MinDurationNs int64             `json:"minDurationNs"`
	MaxDurationNs int64             `json:"maxDurationNs"`
	RootOnly      bool              `json:"rootOnly"`
	SessionID     uint64            `json:"sessionId,string,omitempty"`
	Attributes    []AttributeFilter `json:"attributes"`
}

type SearchRequest struct {
	Filter
	Limit  int    `json:"limit"`
	Cursor string `json:"cursor"`
}

type HistogramRequest struct {
	Filter
	TzOffset int64 `json:"tzOffset"`
}

type FacetsRequest struct {
	Filter
	Key   string `json:"key"`
	Scope string `json:"scope"`
}

type Event struct {
	Timestamp  int64             `json:"timestamp,string"`
	Name       string            `json:"name"`
	Attributes map[string]string `json:"attributes"`
}

type Link struct {
	TraceID    string            `json:"traceId"`
	SpanID     string            `json:"spanId"`
	TraceState string            `json:"traceState"`
	Attributes map[string]string `json:"attributes"`
}

type Span struct {
	Timestamp          int64             `json:"timestamp,string"`
	TraceID            string            `json:"traceId"`
	SpanID             string            `json:"spanId"`
	ParentSpanID       string            `json:"parentSpanId"`
	TraceState         string            `json:"traceState"`
	SpanName           string            `json:"spanName"`
	SpanKind           string            `json:"spanKind"`
	ServiceName        string            `json:"serviceName"`
	DurationNs         int64             `json:"durationNs"`
	StatusCode         string            `json:"statusCode"`
	StatusMessage      string            `json:"statusMessage"`
	SpanAttributes     map[string]string `json:"spanAttributes"`
	ResourceAttributes map[string]string `json:"resourceAttributes"`
	ScopeName          string            `json:"scopeName"`
	ScopeVersion       string            `json:"scopeVersion"`
	Events             []Event           `json:"events,omitempty"`
	Links              []Link            `json:"links,omitempty"`
}

type SearchResponse struct {
	Spans      []Span  `json:"spans"`
	NextCursor *string `json:"nextCursor"`
}

type Bucket struct {
	Time     int64             `json:"time"`
	Total    uint64            `json:"total"`
	ByStatus map[string]uint64 `json:"byStatus"`
}

type HistogramResponse struct {
	Step    int64    `json:"step"`
	Buckets []Bucket `json:"buckets"`
}

type TraceLog struct {
	Timestamp     int64             `json:"timestamp,string"`
	SeverityText  string            `json:"severityText"`
	ServiceName   string            `json:"serviceName"`
	Body          string            `json:"body"`
	SpanID        string            `json:"spanId"`
	LogAttributes map[string]string `json:"logAttributes"`
}

type Trace struct {
	TraceID        string     `json:"traceId"`
	Spans          []Span     `json:"spans"`
	SpansTruncated bool       `json:"spansTruncated"`
	Logs           []TraceLog `json:"logs"`
	LogsTruncated  bool       `json:"logsTruncated"`
}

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
	SpanNames     []ValueCount          `json:"spanNames"`
	SpanKinds     []ValueCount          `json:"spanKinds"`
	StatusCodes   []ValueCount          `json:"statusCodes"`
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
