package model

import (
	"encoding/json"
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/go-playground/validator/v10"
)

type Table string
type Column string
type MetricType string
type FilterType string
type EventType string
type EventOrder string

type FilterGroup struct {
	Filters     []Filter   `json:"filters" validate:"dive"`
	EventsOrder EventOrder `json:"eventsOrder,omitempty" validate:"omitempty,oneof=then or and" default:"then"`
}

type Series struct {
	Name      string      `json:"name" db:"name"`
	Filter    FilterGroup `json:"filter" db:"filter"`
	CreatedAt time.Time   `json:"createdAt" validate:"omitempty" db:"created_at"`
	SeriesID  *int64      `json:"seriesId,omitempty" validate:"omitempty" db:"series_id"` // Optional, used for updates
	MetricID  *int64      `json:"metricId,omitempty" validate:"omitempty" db:"metric_id"` // Optional, used for updates
	Index     *int16      `json:"index,omitempty" validate:"omitempty" db:"index"`        // Optional, used for ordering
}

type SeriesFilter struct {
	EventsOrder string   `json:"eventsOrder,omitempty" validate:"omitempty,oneof=then or and" default:"then"`
	Filters     []Filter `json:"filters"`
}

var OperatorsSearchEvent []string = []string{"is", "isAny", "on", "onAny", "isNot", "isUndefined", "notOn", "contains", "notContains", "startsWith", "endsWith", "regex"}
var OperatorsClickEvent []string = []string{"selectorIs", "selectorIsAny", "selectorIsNot", "selectorIsUndefined", "selectorContains", "selectorNotContains", "selectorStartsWith", "selectorEndsWith"}
var OperatorsMath []string = []string{"=", "<", ">", "<=", ">="}

type Filter struct {
	Name          string   `json:"name" validate:"required_without=Type"` // excluded_with=Type
	Operator      string   `json:"operator" validate:"required,oneof=is isAny on onAny isNot isUndefined notOn contains notContains startsWith endsWith regex selectorIs selectorIsAny selectorIsNot selectorIsUndefined selectorContains selectorNotContains selectorStartsWith selectorEndsWith = < > <= >= true false"`
	PropertyOrder string   `json:"propertyOrder" validate:"omitempty,oneof=or and"`
	Value         []string `json:"value" validate:"required_with=Type,max=10,dive"`
	IsEvent       bool     `json:"isEvent"` // validate:"required" doesn't work with 'false' value
	DataType      string   `json:"dataType" validate:"omitempty,oneof=string number boolean integer"`
	AutoCaptured  bool     `json:"autoCaptured"`      // Indicates if the filter is auto-captured
	Filters       []Filter `json:"filters,omitempty"` // Nested filters for complex conditions
	IsAction      bool     `json:"isAction"`
	ActionId      string   `json:"actionId,omitempty" validate:"omitempty,max=36"`
	IsSegment     bool     `json:"isSegment"`
	SearchId      string   `json:"searchId,omitempty" validate:"omitempty,max=36"`
}

var ViewTypeTimeseries []string = []string{"lineChart", "areaChart", "barChart", "progressChart", "pieChart", "metric", "table"}
var ViewTypeTable []string = []string{"table"}
var ViewTypeOther []string = []string{"chart", "columnChart", "metric", "table", "list", "sunburst"}

var MetricOfTimeseries []string = []string{"sessionCount", "userCount", "eventCount"}
var MetricOfTable []string = []string{"userBrowser", "userDevice", "userCountry", "userId", "ISSUE", "LOCATION", "sessions", "jsException", "referrer", "REQUEST", "screenResolution"}
var MetricOfFunnel []string = []string{"sessionCount", "userCount", "eventCount"}
var MetricOfHeatMap []string = []string{"heatMapUrl", "scrollMapUrl"}
var MetricOfPathAnalysis []string = []string{"sessionCount"}
var MetricOfWebVital []string = []string{"webVitalUrl"}
var MetricOfRetention []string = []string{"userCount"}
var MetricOfTags []string = []string{"userCount"}
var MetricOfFeatures []string = []string{"userCount", "eventCount"}

// MetricValueFeatures are the kinds of events of a features metric, the
// values of its metricValue: the clicks, the page visits and the custom
// events. An empty metricValue means all of them.
var MetricValueFeatures []string = []string{"click", "location", "custom"}

// CleanMetricValue removes the empty values ("" or spaces only) of a
// metricValue. It is applied to the chart payloads and to the cards when they
// are created or updated, so an empty value is never stored nor validated.
func CleanMetricValue(metricValue []string) []string {
	if metricValue == nil {
		return nil
	}
	cleaned := make([]string, 0, len(metricValue))
	for _, v := range metricValue {
		if strings.TrimSpace(v) != "" {
			cleaned = append(cleaned, v)
		}
	}
	return cleaned
}

// ValidFeaturesMetricValue reports whether all the values of metricValue are
// kinds of events of the features metric. The empty values are ignored, they
// are removed from the payload (CleanMetricValue); an empty metricValue is
// valid.
func ValidFeaturesMetricValue(metricValue []string) bool {
	for _, v := range CleanMetricValue(metricValue) {
		if !slices.Contains(MetricValueFeatures, strings.ToLower(strings.TrimSpace(v))) {
			return false
		}
	}
	return true
}

// ViewTypeTags are the views of a tags metric, ViewTypeFeatures the ones of a
// features metric; ViewTypeScatterPlot is only for these two metrics
// (MetricTypesScatterPlot).
const ViewTypeScatterPlot = "scatterPlot"

var ViewTypeTags []string = []string{ViewTypeScatterPlot, "barChart"}
var ViewTypeFeatures []string = []string{ViewTypeScatterPlot, "barChart"}
var MetricTypesScatterPlot []string = []string{"tags", "features"}

// MaxRetentionRangeMs is the longest time range a retention metric accepts.
// ViewTypeCohort is the default view of a retention metric: a cohort table,
// one row per date. ViewTypeLineChart pools the users on their first day
// instead. Any other view type of a retention metric falls back to the cohort.
const (
	ViewTypeCohort    = "cohort"
	ViewTypeLineChart = "lineChart"
)

const MaxRetentionRangeMs uint64 = 20 * 24 * 60 * 60 * 1000

// For a retention metric, density is the number of days after a date we look
// for returning users (day+1 .. day+density).
const (
	MinRetentionDays = 2
	MaxRetentionDays = 14
)

type Breakdown struct {
	Name         string `json:"name" validate:"required,max=200"`
	IsEvent      bool   `json:"isEvent"`
	AutoCaptured bool   `json:"autoCaptured"`
	DataType     string `json:"dataType" validate:"omitempty,max=32"`
}

func (b Breakdown) MarshalJSON() ([]byte, error) {
	if !b.IsEvent && !b.AutoCaptured && b.DataType == "" {
		return json.Marshal(b.Name)
	}
	type breakdownAlias Breakdown
	return json.Marshal(breakdownAlias(b))
}

func (b *Breakdown) UnmarshalJSON(data []byte) error {
	var name string
	if err := json.Unmarshal(data, &name); err == nil {
		*b = Breakdown{Name: name}
		return nil
	}
	type breakdownAlias Breakdown
	var raw breakdownAlias
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	*b = Breakdown(raw)
	return nil
}

type MetricPayload struct {
	StartTimestamp   uint64      `json:"startTimestamp" validate:"required,min=946684800000"`
	EndTimestamp     uint64      `json:"endTimestamp" validate:"required,min=946684800000,gtfield=StartTimestamp"`
	Density          int         `json:"density" validate:"required,min=1,max=720"`
	MetricOf         string      `json:"metricOf" validate:"required,oneof=sessionCount userCount eventCount LOCATION userBrowser userDevice userCountry userId ISSUE sessions jsException referrer REQUEST screenResolution heatMapUrl scrollMapUrl webVitalUrl"`
	MetricType       MetricType  `json:"metricType"`
	MetricValue      []string    `json:"metricValue"`
	MetricFormat     string      `json:"metricFormat" validate:"oneof=sessionCount userCount screenResolution eventCount"`
	ViewType         string      `json:"viewType" validate:"oneof=lineChart areaChart barChart progressChart pieChart metric table chart columnChart list sunburst cohort scatterPlot"`
	Name             string      `json:"name"`
	Series           []Series    `json:"series" validate:"max=5,dive"`
	Limit            int         `json:"limit" validate:"required,min=1,max=200"`
	Page             int         `json:"page" validate:"required,min=1"`
	StartPoint       []Filter    `json:"startPoint" validate:"omitempty,dive"`
	Exclude          []Filter    `json:"excludes" validate:"omitempty,dive"`
	Rows             uint64      `json:"rows" validate:"omitempty,min=1,max=50"`
	Columns          uint64      `json:"stepsAfter"`
	PreviousColumns  uint64      `json:"stepsBefore"`
	SortBy           string      `json:"sortBy"`
	SortOrder        string      `json:"sortOrder"`
	IncludeClickRage bool        `json:"includeClickRage"`
	HeatmapSeed      uint32      `json:"heatmapSeed,omitempty"`
	StartType        string      `json:"startType" validate:"omitempty,oneof=start end"`
	HideExcess       bool        `json:"hideExcess" default:"true"`
	SampleRate       int         `json:"sampleRate,omitempty" validate:"omitempty,min=0,max=100"`
	Breakdowns       []Breakdown `json:"breakdowns" validate:"omitempty,max=3,unique=Name,dive"`
}

func ValidateMetricFields(sl validator.StructLevel) {
	in := sl.Current().Interface().(MetricPayload)
	switch in.MetricType {
	case "timeseries":
		if !slices.Contains(MetricOfTimeseries, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfTimeseries, ",")), "")
		}
	case "table":
		if !slices.Contains(MetricOfTable, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfTable, ",")), "")
		}
	case "funnel":
		if !slices.Contains(MetricOfFunnel, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfFunnel, ",")), "")
		}
	case "heatMap", "heatmaps_session":
		if !slices.Contains(MetricOfHeatMap, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfHeatMap, ",")), "")
		}
	case "pathAnalysis":
		if !slices.Contains(MetricOfPathAnalysis, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfPathAnalysis, ",")), "")
		}
	case "webVital":
		if !slices.Contains(MetricOfWebVital, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfWebVital, ",")), "")
		}
	case "retention":
		if !slices.Contains(MetricOfRetention, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfRetention, ",")), "")
		}
		if in.EndTimestamp > in.StartTimestamp && in.EndTimestamp-in.StartTimestamp > MaxRetentionRangeMs {
			sl.ReportError(in.EndTimestamp, "EndTimestamp", "endTimestamp", "max_range_20_days", "")
		}
		if in.Density < MinRetentionDays || in.Density > MaxRetentionDays {
			sl.ReportError(in.Density, "Density", "density", fmt.Sprintf("between_%d_and_%d", MinRetentionDays, MaxRetentionDays), "")
		}
	case "tags":
		if !slices.Contains(MetricOfTags, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfTags, ",")), "")
		}
		if !slices.Contains(ViewTypeTags, in.ViewType) {
			sl.ReportError(in.ViewType, "ViewType", "viewType", fmt.Sprintf("oneof:%s", strings.Join(ViewTypeTags, ",")), "")
		}
	case "features":
		if !slices.Contains(MetricOfFeatures, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(MetricOfFeatures, ",")), "")
		}
		if !slices.Contains(ViewTypeFeatures, in.ViewType) {
			sl.ReportError(in.ViewType, "ViewType", "viewType", fmt.Sprintf("oneof:%s", strings.Join(ViewTypeFeatures, ",")), "")
		}
		if !ValidFeaturesMetricValue(in.MetricValue) {
			sl.ReportError(in.MetricValue, "MetricValue", "metricValue", fmt.Sprintf("oneof:%s", strings.Join(MetricValueFeatures, ",")), "")
		}
	default:
		sl.ReportError(in.MetricType, "MetricType", "metricType", "unsupported", "")
	}
	if in.ViewType == ViewTypeScatterPlot && !slices.Contains(MetricTypesScatterPlot, string(in.MetricType)) {
		sl.ReportError(in.ViewType, "ViewType", "viewType", "tags_or_features_only", "")
	}
	if in.ViewType == ViewTypeCohort && in.MetricType != "retention" {
		sl.ReportError(in.ViewType, "ViewType", "viewType", "retention_only", "")
	}

}

func ValidateFilterFields(sl validator.StructLevel) {
	filter := sl.Current().Interface().(Filter)
	if filter.IsEvent && filter.PropertyOrder == "" {
		sl.ReportError(filter.PropertyOrder, "PropertyOrder", "propertyOrder", "required", "")
	}
}

type Session struct {
	Duration              uint32             `json:"duration" ch:"duration" db:"duration"`
	ErrorsCount           uint16             `json:"errorsCount" ch:"errors_count" db:"errors_count"`
	EventsCount           uint16             `json:"eventsCount" ch:"events_count" db:"events_count"`
	IssueTypes            []string           `json:"issueTypes" ch:"issue_types" db:"issue_types"`
	PagesCount            uint16             `json:"pagesCount" ch:"pages_count" db:"pages_count"`
	Platform              string             `json:"platform" ch:"platform" db:"platform"`
	ProjectId             uint16             `json:"projectId" ch:"project_id" db:"project_id"`
	SessionId             string             `json:"sessionId" ch:"session_id" db:"session_id"`
	StartTs               uint64             `json:"startTs" ch:"start_ts" db:"start_ts"`
	Timezone              string             `json:"timezone" ch:"timezone" db:"timezone"`
	UserAnonymousId       *string            `json:"userAnonymousId" ch:"user_anonymous_id" db:"user_anonymous_id"`
	UserBrowser           string             `json:"userBrowser" ch:"user_browser" db:"user_browser"`
	UserCity              string             `json:"userCity" ch:"user_city" db:"user_city"`
	UserCountry           string             `json:"userCountry" ch:"user_country" db:"user_country"`
	UserDevice            *string            `json:"userDevice" ch:"user_device" db:"user_device"`
	UserDeviceType        string             `json:"userDeviceType" ch:"user_device_type" db:"user_device_type"`
	UserId                string             `json:"userId" ch:"user_id" db:"user_id"`
	UserOs                string             `json:"userOs" ch:"user_os" db:"user_os"`
	UserState             string             `json:"userState" ch:"user_state" db:"user_state"`
	UserUuid              string             `json:"userUuid" ch:"user_uuid" db:"user_uuid"`
	ScreenWidth           int16              `json:"screenWidth" ch:"screen_width" db:"screen_width"`
	ScreenHeight          int16              `json:"screenHeight" ch:"screen_height" db:"screen_height"`
	Viewed                bool               `json:"viewed" ch:"viewed" db:"viewed"`
	TotalNumberOfSessions uint64             `json:"-" ch:"total_number_of_sessions" db:"total_number_of_sessions"`
	Metadata              map[string]*string `json:"metadata" ch:"metadata" db:"-"`
	Metadata1             *string            `json:"-" ch:"metadata_1" db:"metadata_1"`
	Metadata2             *string            `json:"-" ch:"metadata_2" db:"metadata_2"`
	Metadata3             *string            `json:"-" ch:"metadata_3" db:"metadata_3"`
	Metadata4             *string            `json:"-" ch:"metadata_4" db:"metadata_4"`
	Metadata5             *string            `json:"-" ch:"metadata_5" db:"metadata_5"`
	Metadata6             *string            `json:"-" ch:"metadata_6" db:"metadata_6"`
	Metadata7             *string            `json:"-" ch:"metadata_7" db:"metadata_7"`
	Metadata8             *string            `json:"-" ch:"metadata_8" db:"metadata_8"`
	Metadata9             *string            `json:"-" ch:"metadata_9" db:"metadata_9"`
	Metadata10            *string            `json:"-" ch:"metadata_10" db:"metadata_10"`
}

type SessionsSearchRequest struct {
	Filters     []Filter `json:"filters" validate:"omitempty,dive"`
	StartDate   int64    `json:"startTimestamp" validate:"required,min=946684800000"`
	EndDate     int64    `json:"endTimestamp" validate:"required,min=946684800000,gtfield=StartDate"`
	Sort        string   `json:"sort"`
	Order       string   `json:"order" validate:"omitempty,oneof=asc desc"`
	EventsOrder string   `json:"eventsOrder,omitempty" validate:"omitempty,oneof=then or and" default:"then"`
	Limit       int      `json:"limit" validate:"required,min=1,max=200"`
	Page        int      `json:"page" validate:"required,min=1"`
	Series      []Series `json:"series" validate:"omitempty,max=5,dive"`
	Bookmarked  bool     `json:"bookmarked"`
}

type GetSessionsResponse struct {
	Total    uint64    `json:"total" ch:"count"`
	Sessions []Session `json:"sessions" ch:"sessions"`
}

type SessionIdData struct {
	SessionId string `json:"sessionId" ch:"session_id"`
}

type PaginationParams struct {
	Limit  int
	Offset int
}

// SeriesSessionsResponse represents grouped sessions response for series queries
type SeriesSessionsResponse struct {
	Series []SeriesSessionData `json:"series"`
}

// SeriesSessionData represents sessions data for a single series
type SeriesSessionData struct {
	SeriesId   *int64    `json:"seriesId"`
	Total      uint64    `json:"total"`
	SeriesName string    `json:"seriesName"`
	Sessions   []Session `json:"sessions"`
}

// SavedSearchRequestOf, SavedSearchOf and SavedSearchResponseOf are shared by
// every saved-search scope; D is the scope's search payload.
type SavedSearchRequestOf[D any] struct {
	Name     *string `json:"name" validate:"omitempty,max=255"`
	IsPublic *bool   `json:"isPublic"`
	IsShare  *bool   `json:"isShare"`
	Data     D       `json:"data" validate:"required"`
}

type (
	SavedSearchRequest  = SavedSearchRequestOf[SavedSearchData]
	SavedSearch         = SavedSearchOf[SavedSearchData]
	SavedSearchResponse = SavedSearchResponseOf[SavedSearchData]
)

type SavedSearchData struct {
	Filters     []Filter `json:"filters" validate:"required,dive"`
	StartDate   int64    `json:"startTimestamp,omitempty" validate:"omitempty,min=946684800000"`
	EndDate     int64    `json:"endTimestamp,omitempty" validate:"omitempty,min=946684800000"`
	Sort        string   `json:"sort,omitempty"`
	Order       string   `json:"order,omitempty"`
	EventsOrder string   `json:"eventsOrder,omitempty" validate:"omitempty,oneof=then or and"`
	Limit       int      `json:"limit,omitempty" validate:"omitempty,min=1,max=1000"`
	Page        int      `json:"page,omitempty" validate:"omitempty,min=1"`
}

type SavedSearchOf[D any] struct {
	SearchID      string     `json:"searchId"`
	ProjectID     int        `json:"projectId"`
	UserID        uint64     `json:"userId"`
	UserName      string     `json:"userName,omitempty"`
	Name          *string    `json:"name,omitempty"`
	IsPublic      bool       `json:"isPublic"`
	IsShare       bool       `json:"isShare"`
	Data          D          `json:"data"`
	CreatedAt     time.Time  `json:"createdAt"`
	SessionsCount int64      `json:"sessionsCount"`
	UsersCount    int64      `json:"usersCount"`
	ExpiresAt     *time.Time `json:"-"`
	DeletedAt     *time.Time `json:"-"`
}

type SavedSearchResponseOf[D any] struct {
	SearchID  string    `json:"searchId"`
	Name      *string   `json:"name,omitempty"`
	IsPublic  bool      `json:"isPublic"`
	IsShare   bool      `json:"isShare"`
	Data      D         `json:"data"`
	CreatedAt time.Time `json:"createdAt"`
}
