package cards

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/go-playground/validator/v10"

	"openreplay/backend/pkg/analytics/model"
)

// CardBase Common fields for the Card entity
// The db tags map PostgreSQL column names for pgx struct scanning; db:"-"
// marks fields that never come from a query.
type CardBase struct {
	WidgetId      *int64         `json:"widgetId,omitempty" validate:"omitempty" db:"-"`
	MetricId      int64          `json:"metricId" validate:"omitempty" db:"-"`
	Name          string         `json:"name" validate:"required" db:"name"`
	IsPublic      *bool          `json:"isPublic" validate:"omitempty" db:"is_public"`
	DefaultConfig map[string]any `json:"defaultConfig" db:"-"`
	Config        map[string]any `json:"config" db:"-"`
	Thumbnail     *string        `json:"thumbnail" validate:"omitempty,url" db:"thumbnail"`
	MetricType    string         `json:"metricType" validate:"required,oneof=timeseries table funnel pathAnalysis heatMap webVital retention tags features" db:"metric_type"`
	MetricOf      string         `json:"metricOf" validate:"required" db:"metric_of"`
	MetricFormat  string         `json:"metricFormat" validate:"required,oneof=default sessionCount userCount eventCount percentage" db:"metric_format"`
	ViewType      string         `json:"viewType" validate:"required,oneof=lineChart areaChart barChart progressChart pieChart metric tableView table chart sunburst cohort scatterPlot" db:"view_type"`
	MetricValue   []string       `json:"metricValue" validate:"omitempty" db:"metric_value"`
	Series        []model.Series `json:"series" validate:"required,dive" db:"-"`
	// The db tag makes pgx treat the embedded struct as a single field, so
	// the card_info JSON column decodes directly into it.
	CardInfo CardInfo `json:"card_info" db:"card_info"`
}

// ValidateCardFields checks the fields of a card that depend on each other,
// with the same rules as the chart payload (model.ValidateMetricFields): a
// tags card counts users and is a scatterPlot or a barChart, a features card
// counts users or events, has the same views and its metricValue only holds
// kinds of events (click, location, custom), and the scatterPlot is only for
// these two cards.
// It runs on the creation and the update of a card.
func ValidateCardFields(sl validator.StructLevel) {
	in := sl.Current().Interface().(CardBase)
	if in.MetricType == "tags" {
		if !slices.Contains(model.MetricOfTags, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(model.MetricOfTags, ",")), "")
		}
		if !slices.Contains(model.ViewTypeTags, in.ViewType) {
			sl.ReportError(in.ViewType, "ViewType", "viewType", fmt.Sprintf("oneof:%s", strings.Join(model.ViewTypeTags, ",")), "")
		}
	}
	if in.MetricType == "features" {
		if !slices.Contains(model.MetricOfFeatures, in.MetricOf) {
			sl.ReportError(in.MetricOf, "MetricOf", "metricOf", fmt.Sprintf("oneof:%s", strings.Join(model.MetricOfFeatures, ",")), "")
		}
		if !slices.Contains(model.ViewTypeFeatures, in.ViewType) {
			sl.ReportError(in.ViewType, "ViewType", "viewType", fmt.Sprintf("oneof:%s", strings.Join(model.ViewTypeFeatures, ",")), "")
		}
		if !model.ValidFeaturesMetricValue(in.MetricValue) {
			sl.ReportError(in.MetricValue, "MetricValue", "metricValue", fmt.Sprintf("oneof:%s", strings.Join(model.MetricValueFeatures, ",")), "")
		}
	}
	if in.ViewType == model.ViewTypeScatterPlot && !slices.Contains(model.MetricTypesScatterPlot, in.MetricType) {
		sl.ReportError(in.ViewType, "ViewType", "viewType", "tags_or_features_only", "")
	}
}

type CardInfo struct {
	Rows        *int64            `json:"rows"`
	StepsBefore *int64            `json:"stepsBefore"`
	StepsAfter  *int64            `json:"stepsAfter"`
	StartPoint  []model.Filter    `json:"startPoint"`
	Excludes    []model.Filter    `json:"excludes"`
	Breakdowns  []model.Breakdown `json:"breakdowns" validate:"omitempty,max=3,unique=Name,dive"`
}

// Card Fields specific to database operations
type Card struct {
	CardBase
	ProjectID  int64      `json:"projectId" validate:"required" db:"project_id"`
	UserID     int64      `json:"userId" validate:"required" db:"user_id"`
	CardID     int64      `json:"metricId" db:"metric_id"`
	CreatedAt  time.Time  `json:"createdAt" db:"created_at"`
	DeletedAt  *time.Time `json:"deletedAt,omitempty" db:"deleted_at"`
	EditedAt   *time.Time `json:"updatedAt,omitempty" db:"edited_at"`
	OwnerEmail *string    `json:"ownerEmail,omitempty" db:"email"`    // Email of the user who created the card
	OwnerName  *string    `json:"ownerName,omitempty" db:"user_name"` // Name of the user who created the card
}

type CardSeriesBase struct {
	Name      string             `json:"name" validate:"required"`
	CreatedAt time.Time          `json:"createdAt" validate:"omitempty"`
	DeletedAt *time.Time         `json:"deletedAt" validate:"omitempty"`
	Index     *int64             `json:"index" validate:"omitempty"`
	Filter    model.SeriesFilter `json:"filter"`
}

type CardSeries struct {
	SeriesID int64 `json:"seriesId" validate:"omitempty"`
	MetricID int64 `json:"metricId" validate:"omitempty"`
	CardSeriesBase
}

// CardCreateRequest Fields required for creating a card (from the frontend)
type CardCreateRequest struct {
	CardBase
}

type CardGetResponse struct {
	Card
	Series []model.Series `json:"series" db:"-"`
}

type CardUpdateRequest struct {
	CardBase
}

type CardListItem struct {
	CardID       int64      `json:"metricId" db:"metric_id"`
	ProjectID    int64      `json:"projectId" db:"project_id"`
	UserID       int64      `json:"userId" db:"user_id"`
	OwnerEmail   *string    `json:"ownerEmail,omitempty" db:"email"`
	OwnerName    *string    `json:"ownerName,omitempty" db:"user_name"`
	Name         string     `json:"name" db:"name"`
	MetricType   string     `json:"metricType" db:"metric_type"`
	ViewType     string     `json:"viewType" db:"view_type"`
	MetricOf     string     `json:"metricOf" db:"metric_of"`
	MetricValue  []string   `json:"metricValue" db:"metric_value"`
	MetricFormat string     `json:"metricFormat" db:"metric_format"`
	IsPublic     bool       `json:"isPublic" db:"is_public"`
	CreatedAt    time.Time  `json:"createdAt" db:"created_at"`
	EditedAt     *time.Time `json:"updatedAt,omitempty" db:"edited_at"`
	DeletedAt    *time.Time `json:"deletedAt,omitempty" db:"deleted_at"`
}

type CardListCounts struct {
	All  int `json:"all"`
	Mine int `json:"mine"`
}

type GetCardsResponsePaginated struct {
	Cards  []CardListItem `json:"list"`
	Total  int            `json:"total"`
	Counts CardListCounts `json:"counts"`
}

/************************************************************
 * CardListFilter and Sorter
 */

// Supported filters, fields, and orders
var (
	SupportedFilterKeys = map[string]bool{
		"name":          true,
		"metric_type":   true,
		"dashboard_ids": true,
		"mine":          true,
		"team":          true,
	}
	SupportedSortFields = map[string]string{
		"name":        "m.name",
		"created_at":  "m.created_at",
		"edited_at":   "m.edited_at",
		"owner_email": "user_name",
		"metric_type": "m.metric_type",
	}
	SupportedSortOrders = map[string]bool{
		"asc":  true,
		"desc": true,
	}
)

// CardListFilter holds filtering criteria for listing cards.
type CardListFilter struct {
	Filters map[string]interface{} `validate:"supportedFilters"`
}

// CardListSort holds sorting criteria.
type CardListSort struct {
	Field string `validate:"required,supportedSortField"`
	Order string `validate:"required,supportedSortOrder"`
}

// Validator singleton
var validate *validator.Validate

func GetValidator() *validator.Validate {
	if validate == nil {
		validate = validator.New()
		// Register custom validations
		_ = validate.RegisterValidation("supportedFilters", supportedFiltersValidator)
		_ = validate.RegisterValidation("supportedSortField", supportedSortFieldValidator)
		_ = validate.RegisterValidation("supportedSortOrder", supportedSortOrderValidator)
	}
	return validate
}

func ValidateStruct(obj interface{}) error {
	return GetValidator().Struct(obj)
}

// Custom validations
func supportedFiltersValidator(fl validator.FieldLevel) bool {
	filters, ok := fl.Field().Interface().(map[string]interface{})
	if !ok {
		return false
	}
	for k := range filters {
		if !SupportedFilterKeys[k] {
			return false
		}
	}
	return true
}

func supportedSortFieldValidator(fl validator.FieldLevel) bool {
	field := strings.ToLower(fl.Field().String())
	_, ok := SupportedSortFields[field]
	return ok
}

func supportedSortOrderValidator(fl validator.FieldLevel) bool {
	order := strings.ToLower(fl.Field().String())
	return SupportedSortOrders[order]
}

// Filter helpers
func (f *CardListFilter) GetNameFilter() *string {
	if val, ok := f.Filters["name"].(string); ok && val != "" {
		return &val
	}
	return nil
}

func (f *CardListFilter) GetMetricTypeFilter() *string {
	if val, ok := f.Filters["metric_type"].(string); ok && val != "" {
		return &val
	}
	return nil
}

func (f *CardListFilter) GetDashboardIDs() []int {
	if val, ok := f.Filters["dashboard_ids"].([]int); ok && len(val) > 0 {
		return val
	}
	return nil
}

func (f *CardListFilter) IsMine() bool {
	val, ok := f.Filters["mine"].(bool)
	return ok && val
}

func (f *CardListFilter) IsTeam() bool {
	val, ok := f.Filters["team"].(bool)
	return ok && val
}

// Sort helpers
func (s *CardListSort) GetSQLField() string {
	return SupportedSortFields[strings.ToLower(s.Field)]
}

func (s *CardListSort) GetSQLOrder() string {
	return strings.ToUpper(s.Order)
}
