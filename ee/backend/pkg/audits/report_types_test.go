package audits

import (
	"encoding/json"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
)

func prop(name, op string, values ...string) analyticsmodel.Filter {
	return analyticsmodel.Filter{Name: name, Operator: op, Value: values}
}

// The same cases are in the audit-report skill's test_audit.py (InferType), so
// the agent infers the same type for an old audit as the API stores for a new one.
func TestInferReportType(t *testing.T) {
	cases := []struct {
		name    string
		segment string
		filters []analyticsmodel.Filter
		want    ReportType
		pages   []string
	}{
		{"saved segment", "e2242c86-447f-41b8-a328-f389e30025b5", []analyticsmodel.Filter{prop("userId", "is", "a")}, TypeSegment, nil},
		{"no filter", "", nil, TypeHealth, nil},
		{"one page is", "", []analyticsmodel.Filter{prop("urlPath", "is", "/client/account")}, TypePage, []string{"/client/account"}},
		{"page contains", "", []analyticsmodel.Filter{prop("urlPath", "contains", "/onboarding/")}, TypePage, []string{"*/onboarding/*"}},
		{"page starts with", "", []analyticsmodel.Filter{prop("urlPath", "startsWith", "/spots")}, TypePage, []string{"/spots*"}},
		{"page starts with no slash", "", []analyticsmodel.Filter{prop("urlPath", "startsWith", "checkout")}, TypePage, []string{"*checkout*"}},
		{"page value too long", "", []analyticsmodel.Filter{prop("urlPath", "is", "/"+strings.Repeat("a", 250))}, TypePage, nil},
		{"location event with a path", "", []analyticsmodel.Filter{{Name: "LOCATION", IsEvent: true, Operator: "is",
			Filters: []analyticsmodel.Filter{prop("url_path", "contains", "/session/")}}}, TypePage, []string{"*/session/*"}},
		{"user id", "", []analyticsmodel.Filter{prop("userId", "endsWith", "@openreplay.com")}, TypeAccount, nil},
		{"user id and page", "", []analyticsmodel.Filter{prop("userId", "is", "x"), prop("urlPath", "is", "/a")}, TypeAccount, nil},
		{"referrer", "", []analyticsmodel.Filter{prop("referrer", "contains", "google")}, TypeAcquisition, nil},
		{"utm", "", []analyticsmodel.Filter{prop("utmSource", "is", "newsletter")}, TypeAcquisition, nil},
		{"issue", "", []analyticsmodel.Filter{prop("issue", "is", "dead_click")}, TypeReliability, nil},
		{"metadata", "", []analyticsmodel.Filter{prop("metadata_1", "is", "free")}, TypeSegment, nil},
		{"page and device", "", []analyticsmodel.Filter{prop("urlPath", "is", "/a"), prop("userDeviceType", "is", "mobile")}, TypeSegment, nil},
	}
	now := time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	for _, c := range cases {
		got, in := InferReportType(c.segment, analyticsmodel.FilterGroup{Filters: c.filters})
		if got != c.want {
			t.Errorf("%s: type %q, want %q", c.name, got, c.want)
		}
		if !reflect.DeepEqual(in.Pages, c.pages) {
			t.Errorf("%s: pages %v, want %v", c.name, in.Pages, c.pages)
		}
		// A rerun validates the stored inputs, so whatever inference stores must validate.
		if err := ValidateTypeInputs(got, &in, 30, now); err != nil {
			t.Errorf("%s: inferred inputs do not validate: %v", c.name, err)
		}
	}
}

func TestResolveReportTypeKeepsTheChoice(t *testing.T) {
	g := analyticsmodel.FilterGroup{Filters: []analyticsmodel.Filter{prop("urlPath", "is", "/client/account")}}
	typ, in := resolveReportType(TypeUIUX, nil, "", g)
	if typ != TypeUIUX || !reflect.DeepEqual(in.Pages, []string{"/client/account"}) {
		t.Errorf("chosen uiux: got %q %v", typ, in.Pages)
	}
	typ, in = resolveReportType(TypeSpeed, &TypeInputs{}, "", g)
	if typ != TypeSpeed || in.Pages != nil {
		t.Errorf("chosen speed must not get focus pages: got %q %v", typ, in.Pages)
	}
	typ, in = resolveReportType("", &TypeInputs{Pages: []string{"/x"}}, "", g)
	if typ != TypePage || !reflect.DeepEqual(in.Pages, []string{"/x"}) {
		t.Errorf("inferred page keeps given pages: got %q %v", typ, in.Pages)
	}
}

func TestValidateTypeInputs(t *testing.T) {
	now := time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	steps := []FlowStep{{Label: "Install", Match: Matcher{Pages: []string{"/:id/onboarding/installing"}}},
		{Label: "Open a replay", Match: Matcher{Events: []string{"session_opened"}}}}
	ok := []struct {
		name string
		t    ReportType
		in   *TypeInputs
	}{
		{"no type", "", nil},
		{"health", TypeHealth, nil},
		{"flow", TypeFlow, &TypeInputs{Steps: steps}},
		{"paths", TypePaths, &TypeInputs{Goal: &Goal{Name: "Replay", Matcher: Matcher{Events: []string{"session_opened"}}}}},
		{"release", TypeRelease, &TypeInputs{Compare: &CompareInput{SplitAt: "2026-10-29"}}},
		{"adoption", TypeAdoption, &TypeInputs{Features: []Feature{{Name: "Dashboards", Matcher: Matcher{Pages: []string{"/:id/dashboard*"}}}},
			Breakdown: &Breakdown{Field: "metadata_1", Label: "Plan"}}},
		{"page pattern contains", TypePage, &TypeInputs{Pages: []string{"*/session/*"}}},
		{"analytics", TypeAnalytics, nil},
		{"analytics subset", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "ux.numbers"}}},
	}
	for _, c := range ok {
		if err := ValidateTypeInputs(c.t, c.in, 30, now); err != nil {
			t.Errorf("%s: unexpected error %v", c.name, err)
		}
	}
	bad := []struct {
		name string
		t    ReportType
		in   *TypeInputs
	}{
		{"unknown type", "funnel", nil},
		{"flow without steps", TypeFlow, nil},
		{"flow with one step", TypeFlow, &TypeInputs{Steps: steps[:1]}},
		{"step without a matcher", TypeFlow, &TypeInputs{Steps: []FlowStep{steps[0], {Label: "Empty"}}}},
		{"paths without goal", TypePaths, &TypeInputs{}},
		{"release without split", TypeRelease, nil},
		{"release split not a date", TypeRelease, &TypeInputs{Compare: &CompareInput{SplitAt: "29/10/2026"}}},
		{"release split before the period", TypeRelease, &TypeInputs{Compare: &CompareInput{SplitAt: "2026-09-01"}}},
		{"release split in the future", TypeRelease, &TypeInputs{Compare: &CompareInput{SplitAt: "2026-12-01"}}},
		{"page without slash", TypePage, &TypeInputs{Pages: []string{"client/account"}}},
		{"bad breakdown", TypeAdoption, &TypeInputs{Breakdown: &Breakdown{Field: "user_id; drop"}}},
		{"feature without name", TypeAdoption, &TypeInputs{Features: []Feature{{Matcher: Matcher{Events: []string{"x"}}}}}},
		{"goal name too long", TypePaths, &TypeInputs{Goal: &Goal{Name: strings.Repeat("g", 201), Matcher: Matcher{Events: []string{"x"}}}}},
		{"flow name too long", TypeFlow, &TypeInputs{FlowName: strings.Repeat("f", 201), Steps: steps}},
		{"unknown section", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "web.nope"}}},
		{"duplicate section", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "web.numbers"}}},
		{"sections on another type", TypeHealth, &TypeInputs{Sections: []string{"web.numbers"}}},
		{"sections without a type", "", &TypeInputs{Sections: []string{"web.numbers"}}},
		{"breakdown label too long", TypeAdoption, &TypeInputs{Breakdown: &Breakdown{Field: "metadata_1", Label: strings.Repeat("l", 201)}}},
	}
	// a rerun of an old Release audit: the message names the date and the period it missed
	err := ValidateTypeInputs(TypeRelease, &TypeInputs{Compare: &CompareInput{SplitAt: "2026-09-01"}}, 30, now)
	if err == nil || !strings.Contains(err.Error(), "2026-09-01") || !strings.Contains(err.Error(), "after 2026-10-14") {
		t.Errorf("split date message = %v", err)
	}
	for _, c := range bad {
		err := ValidateTypeInputs(c.t, c.in, 30, now)
		if !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: want ErrInvalidConfig, got %v", c.name, err)
		}
	}
}

func TestEveryNeedIsATypeInput(t *testing.T) {
	known := map[string]bool{"steps": true, "goal": true, "compare": true}
	for _, i := range ReportTypes {
		for _, n := range i.Needs {
			if !known[n] {
				t.Errorf("%s needs unknown input %q", i.Key, n)
			}
		}
	}
	if len(ReportTypes) != 13 {
		t.Errorf("want 13 report types, got %d", len(ReportTypes))
	}
}

func TestSectionMessages(t *testing.T) {
	now := time.Date(2026, 11, 13, 12, 0, 0, 0, time.UTC)
	cases := []struct {
		t    ReportType
		keys []string
		want string
	}{
		{TypeAnalytics, []string{"x"}, `unknown report section "x"`},
		{TypeAnalytics, []string{"web.numbers", "web.numbers"}, `report section "web.numbers" is listed twice`},
		{"", []string{"web.numbers"}, "inputs.sections is only supported for the Analytics report for now"},
	}
	for _, c := range cases {
		err := ValidateTypeInputs(c.t, &TypeInputs{Sections: c.keys}, 30, now)
		if err == nil || !strings.Contains(err.Error(), c.want) {
			t.Errorf("%v: got %v, want %q", c.keys, err, c.want)
		}
	}
}

func TestAnalyticsPresetIsTheCatalogue(t *testing.T) {
	info, ok := LookupReportType(TypeAnalytics)
	if !ok {
		t.Fatal("analytics missing from the catalogue")
	}
	want := []string{"web.numbers", "web.tops", "product.tops", "product.features", "errors.numbers", "errors.tops", "errors.vitals", "adoption.features", "adoption.retention", "ux.numbers", "ux.frustrations", "journeys.issues"}
	if !reflect.DeepEqual(info.Sections, want) || len(ReportSections) != len(want)+4 {
		t.Errorf("preset %v, want %v", info.Sections, want)
	}
	if ReportTypes[len(ReportTypes)-1].Key != TypeAnalytics {
		t.Error("analytics must be last in the catalogue")
	}
	for _, s := range ReportSections {
		found := false
		for _, g := range ReportSectionGroups {
			found = found || g.Key == s.Group
		}
		if !found {
			t.Errorf("section %s has unknown group %q", s.Key, s.Group)
		}
	}
}

func TestSectionsRoundTripThroughJSON(t *testing.T) {
	in := TypeInputs{Sections: []string{"web.numbers", "errors.vitals"}}
	b, err := json.Marshal(in)
	if err != nil {
		t.Fatal(err)
	}
	var out TypeInputs
	if err := json.Unmarshal(b, &out); err != nil || !reflect.DeepEqual(in, out) {
		t.Errorf("round trip: %s -> %+v (%v)", b, out, err)
	}
	if b, _ := json.Marshal(TypeInputs{}); string(b) != "{}" {
		t.Errorf("empty inputs serialise as %s", b)
	}
}

func TestAISectionsAreAcceptedOnlyForAnalytics(t *testing.T) {
	in := &TypeInputs{Sections: []string{"web.numbers", "ux.quickwins", "journeys.overview", "journeys.popular", "journeys.actions"}}
	if err := ValidateTypeInputs(TypeAnalytics, in, 30, time.Now()); err != nil {
		t.Fatalf("analytics with AI sections: %v", err)
	}
	for _, typ := range []ReportType{TypeHealth, TypeFlow, TypeSegment} {
		if err := ValidateTypeInputs(typ, &TypeInputs{Sections: []string{"journeys.overview"}}, 30, time.Now()); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s with ai.summary: err = %v, want ErrInvalidConfig", typ, err)
		}
	}
}

func TestQuickWinsUsesAIAndIsAnalyticsOnly(t *testing.T) {
	in := &TypeInputs{Sections: []string{"ux.numbers", "ux.quickwins"}}
	if !UsesAI(TypeAnalytics, in) {
		t.Error("ux.quickwins should make the report use AI")
	}
	if err := ValidateTypeInputs(TypeAnalytics, in, 30, time.Now()); err != nil {
		t.Fatalf("analytics with ux.quickwins: %v", err)
	}
	for _, typ := range []ReportType{TypeHealth, TypeFlow, TypeSegment} {
		if err := ValidateTypeInputs(typ, &TypeInputs{Sections: []string{"ux.quickwins"}}, 30, time.Now()); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s with ux.quickwins: err = %v, want ErrInvalidConfig", typ, err)
		}
	}
}

func TestJourneySectionsUseAIExceptTheIssues(t *testing.T) {
	for _, k := range []string{"journeys.overview", "journeys.popular", "journeys.actions"} {
		in := &TypeInputs{Sections: []string{k}}
		if !UsesAI(TypeAnalytics, in) {
			t.Errorf("%s should make the report use AI", k)
		}
		if err := ValidateTypeInputs(TypeAnalytics, in, 30, time.Now()); err != nil {
			t.Errorf("analytics with %s: %v", k, err)
		}
	}
	if UsesAI(TypeAnalytics, &TypeInputs{Sections: []string{"journeys.issues"}}) {
		t.Error("journeys.issues is a data section")
	}
}

func TestDataOnlyChoiceDoesNotUseAI(t *testing.T) {
	in := &TypeInputs{Sections: []string{"ux.frustrations", "adoption.features", "adoption.retention", "journeys.issues"}}
	if UsesAI(TypeAnalytics, in) {
		t.Error("data-only sections must not use AI")
	}
	if err := ValidateTypeInputs(TypeAnalytics, in, 30, time.Now()); err != nil {
		t.Fatalf("analytics with new data sections: %v", err)
	}
	if UsesAI(TypeAnalytics, nil) {
		t.Error("the preset must not use AI")
	}
}

func TestAnalyticsPresetHasOnlyDataSections(t *testing.T) {
	kinds := map[string]string{}
	for _, s := range ReportSections {
		kinds[s.Key] = s.Kind
	}
	preset := analyticsSections()
	if len(preset) != 12 {
		t.Fatalf("preset has %d sections, want 12: %v", len(preset), preset)
	}
	for _, k := range preset {
		if kinds[k] != "data" {
			t.Errorf("preset section %q has kind %q", k, kinds[k])
		}
	}
}

func TestEverySectionGroupExists(t *testing.T) {
	groups := map[string]bool{}
	for _, g := range ReportSectionGroups {
		groups[g.Key] = true
	}
	for _, s := range ReportSections {
		if !groups[s.Group] {
			t.Errorf("section %q has unknown group %q", s.Key, s.Group)
		}
	}
}

func TestTheRemovedAIInsightsSectionsAreRefused(t *testing.T) {
	for _, k := range []string{"ai.summary", "ai.themes", "ai.journeys", "ai.issues"} {
		if err := ValidateTypeInputs(TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", k}}, 30, time.Now()); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: err = %v, want ErrInvalidConfig", k, err)
		}
	}
}
