package audits

import (
	"context"
	"errors"
	"reflect"
	"testing"
	"time"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/logger"
)

var testNow = time.Date(2026, 11, 25, 14, 30, 0, 0, time.UTC)

func TestComputeWindow(t *testing.T) {
	day := func(d int) time.Time { return time.Date(2026, 11, d, 0, 0, 0, 0, time.UTC) }
	cases := []struct {
		name       string
		days       int
		custom     *CustomRange
		start, end time.Time
		wantDays   int
		wantCustom bool
	}{
		{"last 24 hours rolls up to now", 1, nil, testNow.Add(-24 * time.Hour), testNow, 1, false},
		{"7 days are whole days ending today 00:00", 7, nil, day(18), day(25), 7, false},
		{"30 days", 30, nil, time.Date(2026, 10, 26, 0, 0, 0, 0, time.UTC), day(25), 30, false},
		{"90 days (rerun)", 90, nil, time.Date(2026, 8, 27, 0, 0, 0, 0, time.UTC), day(25), 90, false},
		{"custom past range ends at the next midnight", 7, &CustomRange{"2026-11-01", "2026-11-14"}, day(1), day(15), 14, true},
		{"custom range ending today clamps to now", 7, &CustomRange{"2026-11-20", "2026-11-25"}, day(20), testNow, 6, true},
		{"custom single day", 7, &CustomRange{"2026-11-10", "2026-11-10"}, day(10), day(11), 1, true},
		{"custom 30 days", 7, &CustomRange{"2026-10-27", "2026-11-25"}, time.Date(2026, 10, 27, 0, 0, 0, 0, time.UTC), testNow, 30, true},
	}
	for _, c := range cases {
		w, err := ComputeWindow(c.days, c.custom, testNow)
		if err != nil {
			t.Fatalf("%s: %v", c.name, err)
		}
		if !w.Start.Equal(c.start) || !w.End.Equal(c.end) || w.Days != c.wantDays || w.Custom != c.wantCustom {
			t.Errorf("%s: got %v..%v days %d custom %v, want %v..%v days %d custom %v",
				c.name, w.Start, w.End, w.Days, w.Custom, c.start, c.end, c.wantDays, c.wantCustom)
		}
	}
}

func TestComputeWindowRejectsBadCustomRanges(t *testing.T) {
	cases := map[string]CustomRange{
		"in the future":  {"2026-11-20", "2026-11-26"},
		"inverted":       {"2026-11-14", "2026-11-01"},
		"31 days":        {"2026-10-26", "2026-11-25"},
		"bad from":       {"yesterday", "2026-11-14"},
		"bad to":         {"2026-11-01", "14/11"},
		"long ago, long": {"2026-01-01", "2026-03-01"},
	}
	for name, c := range cases {
		c := c
		if _, err := ComputeWindow(7, &c, testNow); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: err = %v, want ErrInvalidConfig", name, err)
		}
	}
}

func TestValidateCreatePeriods(t *testing.T) {
	req := validCreate()
	req.PeriodDays = 0
	if err := ValidateCreateAt(req, testNow); err != nil || req.PeriodDays != DefaultPeriodDays {
		t.Errorf("no period: err %v, periodDays %d, want the default %d", err, req.PeriodDays, DefaultPeriodDays)
	}
	req = validCreate()
	req.PeriodDays = 1
	if err := ValidateCreateAt(req, testNow); err != nil {
		t.Errorf("24 hours: %v", err)
	}
	// The custom range wins over periodDays, which becomes its day count.
	req = validCreate()
	req.PeriodDays, req.Custom = 7, &CustomRange{"2026-11-01", "2026-11-14"}
	if err := ValidateCreateAt(req, testNow); err != nil || req.PeriodDays != 14 {
		t.Errorf("custom: err %v, periodDays %d, want 14", err, req.PeriodDays)
	}
	req = validCreate()
	req.Custom = &CustomRange{"2026-10-01", "2026-11-25"}
	if err := ValidateCreateAt(req, testNow); !errors.Is(err, ErrInvalidConfig) {
		t.Errorf("over 30 days: err = %v, want ErrInvalidConfig", err)
	}
	// 90 is only for a rerun.
	req = validCreate()
	req.PeriodDays = 90
	if err := ValidateCreateAt(req, testNow); !errors.Is(err, ErrInvalidConfig) {
		t.Errorf("90 on create: err = %v, want ErrInvalidConfig", err)
	}
	if err := ValidateRerun(req); err != nil {
		t.Errorf("90 on rerun: %v", err)
	}
}

func TestValidateCreateSegmentsMode(t *testing.T) {
	base := func() *CreateRequest {
		r := validCreate()
		r.Filter = analyticsmodel.FilterGroup{}
		r.Type, r.SampleSize = TypeAnalytics, 0
		r.SegmentIDs = []string{"a", "b"}
		return r
	}
	if err := ValidateCreate(base()); err != nil {
		t.Fatalf("two segments: %v", err)
	}
	cases := map[string]func(*CreateRequest){
		"four segments":      func(r *CreateRequest) { r.SegmentIDs = []string{"a", "b", "c", "d"} },
		"with a filter":      func(r *CreateRequest) { r.Filter = validCreate().Filter },
		"duplicate ids":      func(r *CreateRequest) { r.SegmentIDs = []string{"a", "a"} },
		"with segmentId":     func(r *CreateRequest) { r.SegmentID = "x" },
		"non-analytics type": func(r *CreateRequest) { r.Type, r.SampleSize = TypeHealth, 500 },
	}
	for name, mutate := range cases {
		r := base()
		mutate(r)
		if err := ValidateCreate(r); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: err = %v, want ErrInvalidConfig", name, err)
		}
	}
}

func TestValidateCreateChapters(t *testing.T) {
	for name, keys := range map[string][]string{"unknown": {"web", "nope"}, "duplicate": {"web", "web"}} {
		r := validCreate()
		r.Type, r.Filter, r.SampleSize = TypeAnalytics, analyticsmodel.FilterGroup{}, 0
		r.Chapters = keys
		if err := ValidateCreate(r); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s: err = %v, want ErrInvalidConfig", name, err)
		}
	}
	r := validCreate()
	r.Type, r.Chapters = TypeHealth, []string{"web"}
	if err := ValidateCreate(r); !errors.Is(err, ErrInvalidConfig) {
		t.Errorf("chapters on a health report: err = %v, want ErrInvalidConfig", err)
	}
}

type fakeAI bool

func (f fakeAI) AIAvailable(int) (bool, error) { return bool(f), nil }

func chaptersReq(chapters ...string) *CreateRequest {
	return &CreateRequest{Type: TypeAnalytics, PeriodDays: 7, Chapters: chapters}
}

func clockEstimator(c Counter, s Segments, ai bool) *Estimator {
	return NewEstimator(logger.New(), c, s).WithAI(fakeAI(ai)).WithClock(func() time.Time { return testNow })
}

func TestResolveChaptersExpandInReportOrder(t *testing.T) {
	c := &fakeCounter{matched: 100, total: 1000}
	// Asked out of order, stored in report order.
	resolved, est, err := clockEstimator(c, &fakeSegments{}, true).Resolve(context.Background(), 7, 1, chaptersReq("ux", "web", "retention"))
	if err != nil {
		t.Fatal(err)
	}
	wantCh := []string{"web", "retention", "ux"}
	wantSec := []string{"web.numbers", "web.tops", "adoption.features", "adoption.retention", "ux.numbers", "ux.frustrations", "ux.quickwins"}
	if !reflect.DeepEqual(resolved.TypeInputs.Chapters, wantCh) || !reflect.DeepEqual(resolved.TypeInputs.Sections, wantSec) {
		t.Errorf("chapters %v sections %v", resolved.TypeInputs.Chapters, resolved.TypeInputs.Sections)
	}
	if !est.AIAvailable || !est.UsesAI || !reflect.DeepEqual(est.Chapters, wantCh) {
		t.Errorf("estimate %+v", est)
	}
	// Without AI the UX chapter is its numbers alone.
	resolved, est, err = clockEstimator(c, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, chaptersReq("ux"))
	if err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(resolved.TypeInputs.Sections, []string{"ux.numbers"}) || est.UsesAI || est.AIAvailable {
		t.Errorf("no-AI ux: sections %v est %+v", resolved.TypeInputs.Sections, est)
	}
}

func TestResolveDefaultChaptersFollowAIAccess(t *testing.T) {
	c := &fakeCounter{matched: 100, total: 1000}
	_, est, err := clockEstimator(c, &fakeSegments{}, true).Resolve(context.Background(), 7, 1, chaptersReq())
	if err != nil || !reflect.DeepEqual(est.Chapters, []string{"web", "usage", "errors", "retention", "ux", "journeys"}) {
		t.Errorf("with AI: %v %v", est.Chapters, err)
	}
	_, est, err = clockEstimator(c, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, chaptersReq())
	if err != nil || !reflect.DeepEqual(est.Chapters, []string{"web", "usage", "errors", "retention", "ux"}) {
		t.Errorf("without AI: %v %v", est.Chapters, err)
	}
}

func TestResolveJourneysNeedAI(t *testing.T) {
	_, _, err := clockEstimator(&fakeCounter{}, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, chaptersReq("web", "journeys"))
	if !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("err = %v, want ErrInvalidConfig", err)
	}
}

func TestResolveCountsOverTheStoredWindow(t *testing.T) {
	c := &fakeCounter{matched: 100, total: 1000}
	req := chaptersReq("web")
	req.PeriodDays = 1
	resolved, est, err := clockEstimator(c, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatal(err)
	}
	wantStart := testNow.Add(-24 * time.Hour)
	if !resolved.PeriodStart.Equal(wantStart) || !resolved.PeriodEnd.Equal(testNow) || resolved.PeriodDays != 1 || resolved.PeriodCustom {
		t.Errorf("window %v..%v days %d", resolved.PeriodStart, resolved.PeriodEnd, resolved.PeriodDays)
	}
	if !est.PeriodStart.Equal(wantStart) || !est.PeriodEnd.Equal(testNow) {
		t.Errorf("estimate window %v..%v", est.PeriodStart, est.PeriodEnd)
	}
	for _, call := range c.calls {
		if call.StartDate != wantStart.UnixMilli() || call.EndDate != testNow.UnixMilli() {
			t.Errorf("counted over %d..%d, want %d..%d", call.StartDate, call.EndDate, wantStart.UnixMilli(), testNow.UnixMilli())
		}
	}
	// A rerun of a custom range keeps its stored window.
	kept := PeriodWindow{Start: wantStart.Add(-72 * time.Hour), End: wantStart, Days: 3, Custom: true}
	req = chaptersReq("web")
	req.Window = &kept
	resolved, _, err = clockEstimator(c, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, req)
	if err != nil || !resolved.PeriodStart.Equal(kept.Start) || !resolved.PeriodEnd.Equal(kept.End) || !resolved.PeriodCustom || resolved.PeriodDays != 3 {
		t.Errorf("kept window: %+v err %v", resolved, err)
	}
}

type segmentsByID map[string]*analyticsmodel.SavedSearch

func (m segmentsByID) Get(_ int, _ uint64, id string) (*analyticsmodel.SavedSearch, error) {
	if s, ok := m[id]; ok {
		return s, nil
	}
	return nil, errors.New("not found")
}

func savedSegment(name, path string) *analyticsmodel.SavedSearch {
	s := &analyticsmodel.SavedSearch{Name: &name}
	s.Data.Filters = []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{path}}}
	return s
}

// unionCounter is a fakeCounter that can also count the union of several requests.
type unionCounter struct {
	fakeCounter
	union, unionUsers int64
	reqs              []*analyticsmodel.SessionsSearchRequest
}

func (u *unionCounter) GetUnionCounts(_ context.Context, _ int, reqs []*analyticsmodel.SessionsSearchRequest) (int64, int64, error) {
	u.reqs = reqs
	return u.union, u.unionUsers, nil
}

func TestResolveSegmentsModeCountsTheSessionsInAnySegmentOnce(t *testing.T) {
	segs := segmentsByID{"a": savedSegment("Billing", "/billing"), "b": savedSegment("Checkout", "/checkout")}
	c := &unionCounter{fakeCounter: fakeCounter{matched: 300, total: 9000}, union: 450, unionUsers: 120}
	req := chaptersReq("usage")
	req.SegmentIDs = []string{"a", "b"}
	resolved, est, err := clockEstimator(c, segs, false).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatal(err)
	}
	if len(resolved.Filter.Filters) != 0 || resolved.SegmentName != "Billing, Checkout" {
		t.Errorf("scope filter %v name %q", resolved.Filter, resolved.SegmentName)
	}
	if len(resolved.Segments) != 2 || resolved.Segments[0].ID != "a" || len(resolved.Segments[0].Filter.Filters) != 1 {
		t.Errorf("frozen segments %+v", resolved.Segments)
	}
	// 300 + 300 overlap: the scope is the 450 sessions in either, each once
	if resolved.MatchedSessions == nil || *resolved.MatchedSessions != 450 || resolved.MatchedUsers == nil || *resolved.MatchedUsers != 120 {
		t.Errorf("scope count %v users %v, want the union 450 / 120", resolved.MatchedSessions, resolved.MatchedUsers)
	}
	if est.TrafficPct == nil || *est.TrafficPct != 5 {
		t.Errorf("traffic %v, want 450 of 9000 = 5%%", est.TrafficPct)
	}
	if len(c.reqs) != 2 || c.reqs[1].Filters[0].Value[0] != "/checkout" || c.reqs[0].StartDate != resolved.PeriodStart.UnixMilli() {
		t.Errorf("union requests %+v", c.reqs)
	}
	if len(est.Segments) != 2 || est.Segments[1].Name != "Checkout" || est.Segments[1].Sessions == nil || *est.Segments[1].Sessions != 300 {
		t.Errorf("segment estimates %+v", est.Segments)
	}
	if got := GeneratedName(resolved.SegmentName, 7, testNow); got != "Billing, Checkout — November 2026" {
		t.Errorf("generated name %q", got)
	}
}

func TestResolveOneSegmentIsItsOwnCount(t *testing.T) {
	req := chaptersReq("usage")
	req.SegmentIDs = []string{"a"}
	c := &unionCounter{fakeCounter: fakeCounter{matched: 300, total: 9000}, union: 1}
	resolved, est, err := clockEstimator(c, segmentsByID{"a": savedSegment("Billing", "/billing")}, false).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatal(err)
	}
	if resolved.MatchedSessions == nil || *resolved.MatchedSessions != 300 || c.reqs != nil {
		t.Errorf("matched %v (union asked: %v), want the segment's own 300", resolved.MatchedSessions, c.reqs != nil)
	}
	if est.TrafficPct == nil || *est.TrafficPct < 3.33 || *est.TrafficPct > 3.34 {
		t.Errorf("traffic %v, want 300 of 9000", est.TrafficPct)
	}
}

func TestResolveSeveralSegmentsWithoutAUnionCountHaveNoEstimate(t *testing.T) {
	segs := segmentsByID{"a": savedSegment("Billing", "/billing"), "b": savedSegment("Checkout", "/checkout")}
	req := chaptersReq("usage")
	req.SegmentIDs = []string{"a", "b"}
	resolved, est, err := clockEstimator(&fakeCounter{matched: 300, total: 9000}, segs, false).Resolve(context.Background(), 7, 1, req)
	if err != nil {
		t.Fatal(err)
	}
	if resolved.MatchedSessions != nil || est.MatchedSessions != nil {
		t.Errorf("summing overlapping segments would overstate the scope; want no estimate, got %v", *resolved.MatchedSessions)
	}
	if len(est.Segments) != 2 || est.Segments[0].Sessions == nil {
		t.Errorf("each segment is still counted: %+v", est.Segments)
	}
}

func TestResolveSegmentsModeRejectsAnInvisibleSegment(t *testing.T) {
	req := chaptersReq("web")
	req.SegmentIDs = []string{"a", "gone"}
	_, _, err := clockEstimator(&fakeCounter{}, segmentsByID{"a": savedSegment("Billing", "/billing")}, false).Resolve(context.Background(), 7, 1, req)
	if !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("err = %v, want ErrInvalidConfig", err)
	}
}

func TestResolveNotifyDefaultsOff(t *testing.T) {
	resolved, _, err := clockEstimator(&fakeCounter{matched: 1, total: 1}, &fakeSegments{}, false).Resolve(context.Background(), 7, 1, chaptersReq("web"))
	if err != nil || resolved.Notify {
		t.Errorf("notify %v err %v, want off", resolved.Notify, err)
	}
}

func TestPeriodLabel(t *testing.T) {
	at := func(y int, m time.Month, d int) *time.Time { v := time.Date(y, m, d, 0, 0, 0, 0, time.UTC); return &v }
	cases := []struct {
		a    Audit
		want string
	}{
		{Audit{PeriodDays: 1}, "Last 24 hours"},
		{Audit{PeriodDays: 30}, "Last 30 days"},
		{Audit{PeriodDays: 14, PeriodCustom: true, PeriodStart: at(2026, 11, 1), PeriodEnd: at(2026, 11, 15)}, "1-14 Nov 2026"},
		{Audit{PeriodDays: 7, PeriodCustom: true, PeriodStart: at(2026, 10, 28), PeriodEnd: at(2026, 11, 4)}, "28 Oct - 3 Nov 2026"},
		{Audit{PeriodDays: 5, PeriodCustom: true, PeriodStart: at(2026, 12, 29), PeriodEnd: at(2027, 1, 3)}, "29 Dec 2026 - 2 Jan 2027"},
		{Audit{PeriodDays: 1, PeriodCustom: true, PeriodStart: at(2026, 11, 10), PeriodEnd: at(2026, 11, 11)}, "10 Nov 2026"},
	}
	for _, c := range cases {
		if got := PeriodLabel(&c.a); got != c.want {
			t.Errorf("got %q, want %q", got, c.want)
		}
	}
}

func TestListFiltersSegmentsPeriodCreatorAndChapters(t *testing.T) {
	where, args, order, err := buildListQuery(7, ListParams{SegmentID: "abc", PeriodDays: 7, UserID: 3, Chapters: "web, ux", SortField: "sessions", SortOrder: "asc"})
	if err != nil {
		t.Fatal(err)
	}
	for _, frag := range []string{"a.segments @> $2::jsonb", "a.period_days = $3", "a.user_id = $4", "a.type_inputs->'chapters' @> $5::jsonb"} {
		if !contains(where, frag) {
			t.Errorf("where %q lacks %q", where, frag)
		}
	}
	if args[1] != `[{"id":"abc"}]` || args[4] != `["web","ux"]` || !contains(order, "a.matched_sessions ASC") {
		t.Errorf("args %v order %q", args, order)
	}
	where, _, _, err = buildListQuery(7, ListParams{SegmentID: "full", SortField: "created_at"})
	if err != nil || !contains(where, "a.segments = '[]'::jsonb") {
		t.Errorf("full: %q %v", where, err)
	}
	if _, _, _, err = buildListQuery(7, ListParams{Chapters: "nope", SortField: "created_at"}); !errors.Is(err, ErrInvalidConfig) {
		t.Errorf("unknown chapter: %v", err)
	}
}

func contains(s, sub string) bool {
	for i := 0; i+len(sub) <= len(s); i++ {
		if s[i:i+len(sub)] == sub {
			return true
		}
	}
	return false
}
