package audits

import (
	"context"
	"errors"
	"testing"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

type fakeCounter struct {
	matched, total int64
	err            error
	calls          []*analyticsmodel.SessionsSearchRequest
}

func (f *fakeCounter) GetCounts(ctx context.Context, projectID int, req *analyticsmodel.SessionsSearchRequest) (int64, int64, error) {
	f.calls = append(f.calls, req)
	if f.err != nil {
		return 0, 0, f.err
	}
	if len(req.Filters) == 0 {
		return f.total, 0, nil
	}
	return f.matched, 0, nil
}

type fakeSegments struct {
	search *analyticsmodel.SavedSearch
	err    error
}

func (f *fakeSegments) Get(projectID int, userID uint64, searchID string) (*analyticsmodel.SavedSearch, error) {
	return f.search, f.err
}

func newTestEstimator(c Counter, s Segments) *Estimator {
	return NewEstimator(logger.New(), c, s)
}

func TestResolveCountsOverTheAuditPeriodNotTheStatsWindow(t *testing.T) {
	c := &fakeCounter{matched: 8140, total: 60000}
	req := validCreate()
	req.PeriodDays = 90
	_, est, err := newTestEstimator(c, &fakeSegments{}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if est.MatchedSessions == nil || *est.MatchedSessions != 8140 {
		t.Fatalf("matched = %v, want 8140", est.MatchedSessions)
	}
	if est.TrafficPct == nil || *est.TrafficPct < 13.5 || *est.TrafficPct > 13.6 {
		t.Errorf("trafficPct = %v, want ~13.57", est.TrafficPct)
	}
	// Both counts must span the audit's own 90 days, not the saved-search
	// stats window: that mismatch is the reason this estimator exists.
	if len(c.calls) != 2 {
		t.Fatalf("expected a matched count and a total count, got %d calls", len(c.calls))
	}
	for i, call := range c.calls {
		spanDays := (call.EndDate - call.StartDate) / (24 * 3600 * 1000)
		if spanDays != 90 {
			t.Errorf("call %d spans %d days, want 90", i, spanDays)
		}
	}
}

func TestResolveTreatsCountFailureAsNoEstimate(t *testing.T) {
	c := &fakeCounter{err: errors.New("clickhouse timeout")}
	resolved, est, err := newTestEstimator(c, &fakeSegments{}).Resolve(context.Background(), 7, 1, validCreate())
	if err != nil {
		t.Fatalf("a failed count must not fail the request: %v", err)
	}
	if est.MatchedSessions != nil || resolved.MatchedSessions != nil {
		t.Errorf("unavailable estimate must be nil, not zero: %v", est.MatchedSessions)
	}
	if est.TrafficPct != nil {
		t.Errorf("trafficPct = %v, want nil alongside a nil count", *est.TrafficPct)
	}
	// The requested sample survives when there is nothing to clamp against.
	if resolved.SampleSize != 2000 {
		t.Errorf("sampleSize = %d, want the requested 2000", resolved.SampleSize)
	}
}

func TestResolveClampsSampleToMatchedSessions(t *testing.T) {
	c := &fakeCounter{matched: 900, total: 60000}
	resolved, _, err := newTestEstimator(c, &fakeSegments{}).Resolve(context.Background(), 7, 1, validCreate())
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.SampleSize != 900 {
		t.Errorf("sampleSize = %d, want it clamped to the 900 matching sessions", resolved.SampleSize)
	}
}

func TestResolveExpandsSegmentIntoFilters(t *testing.T) {
	name := "Billing & checkout"
	seg := &analyticsmodel.SavedSearch{}
	seg.Name = &name
	seg.Data.Filters = []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}}
	c := &fakeCounter{matched: 5000, total: 60000}

	req := validCreate()
	req.SegmentID = "22222222-2222-2222-2222-222222222222"
	req.Filter = analyticsmodel.FilterGroup{}

	resolved, _, err := newTestEstimator(c, &fakeSegments{search: seg}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.SegmentName != "Billing & checkout" {
		t.Errorf("segment name not carried: %q", resolved.SegmentName)
	}
	if len(resolved.Filter.Filters) != 1 || resolved.Filter.Filters[0].Name != "location" {
		t.Errorf("segment filters not resolved into the audit: %#v", resolved.Filter)
	}
}

func TestResolveRejectsUnknownSegment(t *testing.T) {
	req := validCreate()
	req.SegmentID = "33333333-3333-3333-3333-333333333333"
	segs := &fakeSegments{err: errors.New("not found")}
	if _, _, err := newTestEstimator(&fakeCounter{}, segs).Resolve(context.Background(), 7, 1, req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for an unknown segment, got %v", err)
	}
}

func TestResolveRejectsNilSegmentWithNoError(t *testing.T) {
	req := validCreate()
	req.SegmentID = "44444444-4444-4444-4444-444444444444"
	// Zero-value fakeSegments: Get returns (nil, nil). The real
	// saved_searches.Get never does this, but the nil guard in Resolve exists
	// and must stay covered so it cannot silently rot into a nil dereference.
	segs := &fakeSegments{}
	if _, _, err := newTestEstimator(&fakeCounter{}, segs).Resolve(context.Background(), 7, 1, req); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("expected ErrInvalidConfig for a nil segment, got %v", err)
	}
}

func TestResolveHandlesSegmentWithNilName(t *testing.T) {
	seg := &analyticsmodel.SavedSearch{} // Name left nil
	seg.Data.Filters = []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}}
	c := &fakeCounter{matched: 5000, total: 60000}

	req := validCreate()
	req.SegmentID = "22222222-2222-2222-2222-222222222222"
	req.Filter = analyticsmodel.FilterGroup{}

	resolved, _, err := newTestEstimator(c, &fakeSegments{search: seg}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.SegmentName != "" {
		t.Errorf("segment name = %q, want empty for a nil Name", resolved.SegmentName)
	}
	if len(resolved.Filter.Filters) != 1 || resolved.Filter.Filters[0].Name != "location" {
		t.Errorf("segment filters not resolved into the audit: %#v", resolved.Filter)
	}
}

func TestResolveExplicitFiltersWinOverAValidSegment(t *testing.T) {
	name := "Billing & checkout"
	seg := &analyticsmodel.SavedSearch{}
	seg.Name = &name
	seg.Data.Filters = []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}}
	c := &fakeCounter{matched: 5000, total: 60000}

	req := validCreate()
	req.SegmentID = "22222222-2222-2222-2222-222222222222"
	req.Filter = analyticsmodel.FilterGroup{
		Filters: []analyticsmodel.Filter{{Name: "referrer", Operator: "contains", Value: []string{"google"}}},
	}

	resolved, _, err := newTestEstimator(c, &fakeSegments{search: seg}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.SegmentName != "Billing & checkout" {
		t.Errorf("segment name not carried: %q", resolved.SegmentName)
	}
	if len(resolved.Filter.Filters) != 1 || resolved.Filter.Filters[0].Name != "referrer" {
		t.Errorf("explicit filters were not preserved, segment filters wrongly substituted: %#v", resolved.Filter)
	}
}

func TestResolveTrafficPctNilWhenTotalCountFails(t *testing.T) {
	c := &fakeFailingTotalCounter{matched: 8140}
	_, est, err := newTestEstimator(c, &fakeSegments{}).Resolve(context.Background(), 7, 1, validCreate())
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if est.MatchedSessions == nil || *est.MatchedSessions != 8140 {
		t.Fatalf("matched = %v, want 8140", est.MatchedSessions)
	}
	if est.TrafficPct != nil {
		t.Errorf("trafficPct = %v, want nil when the total count fails", *est.TrafficPct)
	}
}

// fakeFailingTotalCounter succeeds on the matched (filtered) count but fails
// on the total (unfiltered) count, so a matched estimate can exist alongside
// an unavailable traffic percentage.
type fakeFailingTotalCounter struct {
	matched int64
}

func (f *fakeFailingTotalCounter) GetCounts(ctx context.Context, projectID int, req *analyticsmodel.SessionsSearchRequest) (int64, int64, error) {
	if len(req.Filters) == 0 {
		return 0, 0, errors.New("clickhouse timeout")
	}
	return f.matched, 0, nil
}

func TestResolveSetsUsesAI(t *testing.T) {
	cases := []struct {
		name string
		typ  ReportType
		in   *TypeInputs
		want bool
	}{
		{"other type", TypeHealth, nil, true},
		{"analytics preset", TypeAnalytics, nil, false},
		{"analytics with an AI section", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "ux.quickwins"}}, true},
	}
	for _, c := range cases {
		req := validCreate()
		req.Type, req.Inputs = c.typ, c.in
		_, est, err := newTestEstimator(&fakeCounter{matched: 100, total: 1000}, &fakeSegments{}).Resolve(context.Background(), 7, 1, req)
		if err != nil {
			t.Fatalf("%s: resolve: %v", c.name, err)
		}
		if est.UsesAI != c.want {
			t.Errorf("%s: UsesAI = %v, want %v", c.name, est.UsesAI, c.want)
		}
	}
}

func TestResolveDataOnlyAnalyticsCountsEverySession(t *testing.T) {
	cases := []struct {
		name string
		in   *TypeInputs
		want int
	}{
		{"preset: every session in scope is counted", nil, 2400},
		{"with an AI section: the requested sample", &TypeInputs{Sections: []string{"web.numbers", "ux.quickwins"}}, 1000},
	}
	for _, c := range cases {
		req := validCreate()
		req.Type, req.Inputs, req.SampleSize = TypeAnalytics, c.in, 1000
		resolved, est, err := newTestEstimator(&fakeCounter{matched: 2400, total: 9000}, &fakeSegments{}).Resolve(context.Background(), 7, 1, req)
		if err != nil {
			t.Fatalf("%s: resolve: %v", c.name, err)
		}
		if resolved.SampleSize != c.want || est.SampleSize != c.want {
			t.Errorf("%s: sample %d (estimate %d), want %d", c.name, resolved.SampleSize, est.SampleSize, c.want)
		}
		if resolved.RequestedSampleSize != 1000 {
			t.Errorf("%s: requested sample %d, want the enum value 1000 kept for reruns", c.name, resolved.RequestedSampleSize)
		}
	}
}

func TestResolveFullTrafficAnalytics(t *testing.T) {
	req := validCreate()
	req.Type, req.Filter = TypeAnalytics, analyticsmodel.FilterGroup{}
	c := &fakeCounter{matched: 5, total: 9000}
	resolved, est, err := newTestEstimator(c, &fakeSegments{}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.MatchedSessions == nil || *resolved.MatchedSessions != 9000 || est.TrafficPct == nil || *est.TrafficPct != 100 {
		t.Errorf("full traffic: matched %v, traffic %v; want every session (9000, 100%%)", resolved.MatchedSessions, est.TrafficPct)
	}
	if resolved.ReportType != TypeAnalytics || resolved.SampleSize != 9000 {
		t.Errorf("type %q, sample %d; want analytics counting all 9000 sessions", resolved.ReportType, resolved.SampleSize)
	}
}

func TestAnalyticsNeedsNoSampleSize(t *testing.T) {
	req := validCreate()
	req.Type, req.SampleSize = TypeAnalytics, 0
	if err := ValidateCreate(req); err != nil {
		t.Fatalf("analytics without a sample size must be valid, got %v", err)
	}
	req.Inputs = &TypeInputs{Sections: []string{"web.numbers", "journeys.popular"}}
	resolved, _, err := newTestEstimator(&fakeCounter{matched: 2400, total: 9000}, &fakeSegments{}).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("resolve: %v", err)
	}
	if resolved.SampleSize != DefaultAnalyticsSample || resolved.RequestedSampleSize != DefaultAnalyticsSample {
		t.Errorf("sample %d (requested %d), want the default %d for the AI sections", resolved.SampleSize, resolved.RequestedSampleSize, DefaultAnalyticsSample)
	}
	other := validCreate()
	other.Type, other.SampleSize = TypeHealth, 0
	if err := ValidateCreate(other); !errors.Is(err, ErrInvalidConfig) {
		t.Errorf("health without a sample size: err = %v, want ErrInvalidConfig", err)
	}
}

func TestResolveRerunUsesFrozenSegmentsWithoutReadingThem(t *testing.T) {
	// The segment was deleted (or made private) after the audit was created: a
	// rerun must still compare against the segment as it was frozen.
	frozen := AuditSegment{ID: "22222222-2222-2222-2222-222222222222", Name: "Billing & checkout",
		Filter: analyticsmodel.FilterGroup{Filters: []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}}, EventsOrder: "then"}}
	req := &CreateRequest{Type: TypeAnalytics, PeriodDays: 7, SegmentIDs: []string{frozen.ID}, Frozen: []AuditSegment{frozen}}
	segs := &fakeSegments{err: errors.New("not found")}
	resolved, est, err := newTestEstimator(&fakeCounter{matched: 40, total: 900}, segs).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatalf("a rerun with frozen segments must not read them again, got %v", err)
	}
	if len(resolved.Segments) != 1 || resolved.Segments[0].Name != "Billing & checkout" || len(resolved.Segments[0].Filter.Filters) != 1 {
		t.Fatalf("frozen segment not carried: %#v", resolved.Segments)
	}
	if len(resolved.Filter.Filters) != 0 {
		t.Errorf("segments mode keeps its scope in the segments, not in a filter, got %#v", resolved.Filter)
	}
	if len(est.Segments) != 1 || est.Segments[0].Sessions == nil || *est.Segments[0].Sessions != 40 {
		t.Errorf("frozen segment not counted: %#v", est.Segments)
	}
}

func TestResolveWithoutAI(t *testing.T) {
	cases := []struct {
		name     string
		typ      ReportType
		in       *TypeInputs
		chapters []string
		wantErr  bool
	}{
		{"typed report", TypeHealth, nil, nil, true},
		{"empty type is analytics", "", nil, nil, false},
		{"analytics with an AI section", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "ux.quickwins"}}, nil, true},
		{"analytics with a melonade section", TypeAnalytics, &TypeInputs{Sections: []string{"ux.numbers", "ux.frustrations"}}, nil, true},
		{"analytics with the impactful issues", TypeAnalytics, &TypeInputs{Sections: []string{"journeys.issues"}}, nil, true},
		{"journeys chapter", TypeAnalytics, nil, []string{"journeys"}, true},
		{"analytics data sections", TypeAnalytics, &TypeInputs{Sections: []string{"web.numbers", "ux.numbers"}}, nil, false},
		{"analytics chapters", TypeAnalytics, nil, []string{"web", "ux"}, false},
		{"analytics preset", TypeAnalytics, nil, nil, false},
	}
	for _, c := range cases {
		req := validCreate()
		req.Type, req.Inputs, req.Chapters = c.typ, c.in, c.chapters
		est := newTestEstimator(&fakeCounter{matched: 100, total: 1000}, &fakeSegments{}).WithoutAI()
		resolved, e, err := est.Resolve(context.Background(), 7, 1, req)
		if c.wantErr {
			if !errors.Is(err, ErrInvalidConfig) {
				t.Errorf("%s: err = %v, want ErrInvalidConfig", c.name, err)
			}
			continue
		}
		if err != nil {
			t.Fatalf("%s: resolve: %v", c.name, err)
		}
		if e.AIAvailable || e.UsesAI {
			t.Errorf("%s: aiAvailable %v, usesAI %v; want neither", c.name, e.AIAvailable, e.UsesAI)
		}
		for _, k := range resolved.TypeInputs.Sections {
			if k == "ux.frustrations" || k == "ux.quickwins" || k == "journeys.issues" || sectionGroup(k) == "journeys" {
				t.Errorf("%s: section %q must not run without AI", c.name, k)
			}
		}
	}
}

func sectionGroup(key string) string {
	for _, s := range ReportSections {
		if s.Key == key {
			return s.Group
		}
	}
	return ""
}
