package audits

import (
	"encoding/json"
	"errors"
	"net/url"
	"testing"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
)

func validCreate() *CreateRequest {
	return &CreateRequest{
		Name:       "Checkout & billing — July",
		PeriodDays: 30,
		SampleSize: 2000,
		Filter: analyticsmodel.FilterGroup{
			Filters:     []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/checkout"}}},
			EventsOrder: "then",
		},
	}
}

func TestValidateCreateAcceptsValidConfig(t *testing.T) {
	if err := ValidateCreate(validCreate()); err != nil {
		t.Fatalf("expected valid config, got %v", err)
	}
}

func TestValidateCreateRejectsBadEnums(t *testing.T) {
	cases := map[string]func(*CreateRequest){
		"period 14":   func(r *CreateRequest) { r.PeriodDays = 14 },
		"period 90":   func(r *CreateRequest) { r.PeriodDays = 90 },
		"sample 1234": func(r *CreateRequest) { r.SampleSize = 1234 },
		"sample zero": func(r *CreateRequest) { r.Type, r.SampleSize = TypeHealth, 0 },
	}
	for name, mutate := range cases {
		req := validCreate()
		mutate(req)
		if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: expected ErrInvalidConfig, got %v", name, err)
		}
	}
}

func TestValidateCreateRequiresSegmentOrFilters(t *testing.T) {
	req := validCreate()
	req.Type = TypePage
	req.Filter = analyticsmodel.FilterGroup{}
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for empty config, got %v", err)
	}
	req.SegmentID = "11111111-1111-1111-1111-111111111111"
	if err := ValidateCreate(req); err != nil {
		t.Fatalf("segment alone must be a valid config, got %v", err)
	}
}

func TestValidateCreateAllowsFullTrafficOnlyForAnalytics(t *testing.T) {
	req := validCreate()
	req.Filter, req.SegmentID = analyticsmodel.FilterGroup{}, ""
	req.Type = TypeAnalytics
	if err := ValidateCreate(req); err != nil {
		t.Fatalf("an Analytics report over the whole traffic must be valid, got %v", err)
	}
	for _, typ := range []ReportType{TypeHealth, TypePage} {
		req.Type = typ
		if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("type %q without a scope: expected ErrInvalidConfig, got %v", typ, err)
		}
	}
}

func TestValidateCreateRejectsOverlongName(t *testing.T) {
	req := validCreate()
	for i := 0; i < 300; i++ {
		req.Name += "x"
	}
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for overlong name, got %v", err)
	}
}

func TestValidateCreateRejectsMalformedFilters(t *testing.T) {
	cases := map[string]analyticsmodel.Filter{
		"unknown operator": {Name: "location", Operator: "pwn", Value: []string{"/checkout"}},
		"no operator":      {Name: "location", Value: []string{"/checkout"}},
		"unknown dataType": {Name: "location", Operator: "is", Value: []string{"x"}, DataType: "blob"},
		"event without propertyOrder": {
			Name: "CLICK", Operator: "is", Value: []string{"Buy"}, IsEvent: true,
		},
	}
	for name, f := range cases {
		req := validCreate()
		req.Filter.Filters = []analyticsmodel.Filter{f}
		if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: expected ErrInvalidConfig, got %v", name, err)
		}
	}
}

func TestValidateCreateRejectsMalformedNestedFilter(t *testing.T) {
	req := validCreate()
	req.Filter.Filters = []analyticsmodel.Filter{{
		Name: "CLICK", Operator: "is", Value: []string{"Buy"}, IsEvent: true, PropertyOrder: "and",
		Filters: []analyticsmodel.Filter{{Name: "location", Operator: "pwn", Value: []string{"/x"}}},
	}}
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected a nested filter to be validated too, got %v", err)
	}
}

func TestValidateCreateRejectsBadEventsOrder(t *testing.T) {
	req := validCreate()
	req.Filter.EventsOrder = "sideways"
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for bad eventsOrder, got %v", err)
	}
}

func TestValidateCreateRejectsOversizedFilterGroup(t *testing.T) {
	req := validCreate()
	req.Filter.Filters = nil
	for i := 0; i <= maxFilters; i++ {
		req.Filter.Filters = append(req.Filter.Filters,
			analyticsmodel.Filter{Name: "location", Operator: "contains", Value: []string{"/x"}})
	}
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for %d filters, got %v", maxFilters+1, err)
	}
}

func TestValidateCreateRejectsDeeplyNestedFilters(t *testing.T) {
	leaf := analyticsmodel.Filter{Name: "location", Operator: "contains", Value: []string{"/x"}}
	for i := 0; i < maxFilterDepth; i++ {
		leaf = analyticsmodel.Filter{
			Name: "CLICK", Operator: "is", Value: []string{"Buy"}, IsEvent: true, PropertyOrder: "and",
			Filters: []analyticsmodel.Filter{leaf},
		}
	}
	req := validCreate()
	req.Filter.Filters = []analyticsmodel.Filter{leaf}
	if err := ValidateCreate(req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig past %d levels, got %v", maxFilterDepth, err)
	}
}

func TestValidateCreateAcceptsNestedEventFilter(t *testing.T) {
	req := validCreate()
	req.Filter.Filters = []analyticsmodel.Filter{{
		Name: "CLICK", Operator: "is", Value: []string{"Buy"}, IsEvent: true, PropertyOrder: "and",
		Filters: []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/checkout"}}},
	}}
	if err := ValidateCreate(req); err != nil {
		t.Fatalf("expected a well-formed nested event filter to pass, got %v", err)
	}
}

func TestStatusMachine(t *testing.T) {
	legal := []struct{ from, to Status }{
		{StatusQueued, StatusRunning},
		{StatusQueued, StatusCancelled},
		{StatusQueued, StatusFailed},
		{StatusRunning, StatusReady},
		{StatusRunning, StatusFailed},
		{StatusRunning, StatusCancelled},
	}
	for _, c := range legal {
		if !CanTransition(c.from, c.to) {
			t.Errorf("expected %s -> %s to be legal", c.from, c.to)
		}
	}
	illegal := []struct{ from, to Status }{
		{StatusReady, StatusRunning},
		{StatusReady, StatusCancelled},
		{StatusFailed, StatusRunning},
		{StatusCancelled, StatusRunning},
		{StatusCancelled, StatusReady},
		{StatusQueued, StatusReady},
		{StatusQueued, StatusQueued},
	}
	for _, c := range illegal {
		if CanTransition(c.from, c.to) {
			t.Errorf("expected %s -> %s to be illegal", c.from, c.to)
		}
	}
}

func TestValidatePatchRejectsImmutableFields(t *testing.T) {
	raw := map[string]json.RawMessage{"periodDays": json.RawMessage(`7`)}
	if err := ValidatePatch(&PatchRequest{}, raw); !errors.Is(err, ErrImmutableField) {
		t.Fatalf("expected ErrImmutableField, got %v", err)
	}
}

func TestValidatePatchRequiresAField(t *testing.T) {
	if err := ValidatePatch(&PatchRequest{}, map[string]json.RawMessage{}); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for empty patch, got %v", err)
	}
	name := "renamed"
	if err := ValidatePatch(&PatchRequest{Name: &name}, map[string]json.RawMessage{"name": json.RawMessage(`"renamed"`)}); err != nil {
		t.Fatalf("expected rename to be valid, got %v", err)
	}
}

func TestParseListParams(t *testing.T) {
	q, _ := url.ParseQuery("status=running&search=checkout&limit=500&offset=20&sortField=health&sortOrder=asc")
	p := ParseListParams(q)
	if p.Status != "running" || p.Search != "checkout" || p.Offset != 20 {
		t.Errorf("unexpected params: %#v", p)
	}
	if p.Limit != maxLimit {
		t.Errorf("limit must clamp to %d, got %d", maxLimit, p.Limit)
	}
	if p.SortField != "health" || p.SortOrder != "asc" {
		t.Errorf("unexpected sort: %#v", p)
	}
	def := ParseListParams(url.Values{})
	if def.Limit != defaultLimit || def.SortField != "created_at" || def.SortOrder != "desc" {
		t.Errorf("unexpected defaults: %#v", def)
	}
}
