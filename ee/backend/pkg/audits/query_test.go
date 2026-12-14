package audits

import (
	"encoding/json"
	"errors"
	"net/url"
	"reflect"
	"strconv"
	"strings"
	"testing"
	"time"
)

func mustQuery(raw string) url.Values {
	v, err := url.ParseQuery(raw)
	if err != nil {
		panic(err)
	}
	return v
}

func TestBuildListQueryScopesAndFilters(t *testing.T) {
	p := ParseListParams(mustQuery("status=ready&search=check%25out&sortField=health&sortOrder=asc"))
	where, args, orderBy, err := buildListQuery(7, p)
	if err != nil {
		t.Fatalf("expected a valid query, got %v", err)
	}
	for _, want := range []string{"a.project_id = $1", "a.deleted_at IS NULL", "a.status = ANY($2)", "a.name ILIKE $3", "a.segment_name ILIKE $3", `ESCAPE '\'`} {
		if !strings.Contains(where, want) {
			t.Errorf("where missing %q: %s", want, where)
		}
	}
	if orderBy != "ORDER BY a.health ASC NULLS LAST, a.audit_id" {
		t.Errorf("orderBy = %q", orderBy)
	}
	if len(args) != 3 || args[0] != 7 || !reflect.DeepEqual(args[1], []string{"ready"}) {
		t.Fatalf("args = %#v", args)
	}
	// The user's literal % must be escaped, not treated as a wildcard.
	if s, _ := args[2].(string); !strings.Contains(s, `check\%out`) {
		t.Errorf("search arg not escaped: %#v", args[2])
	}
}

// The Running tab's badge counts queued and running together; the list must be
// able to ask for exactly that pair, or the tab shows fewer rows than its badge.
func TestBuildListQueryAcceptsAStatusList(t *testing.T) {
	p := ParseListParams(mustQuery("status=queued,%20running,"))
	_, args, _, err := buildListQuery(7, p)
	if err != nil {
		t.Fatalf("expected a valid query, got %v", err)
	}
	if len(args) != 2 || !reflect.DeepEqual(args[1], []string{"queued", "running"}) {
		t.Fatalf("args = %#v, want the trimmed status pair", args)
	}
}

func TestBuildListQueryRejectsUnknownSortField(t *testing.T) {
	p := ParseListParams(mustQuery("sortField=health%29%3BDROP%20TABLE%20audits%3B--"))
	if _, _, _, err := buildListQuery(7, p); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("unknown sort field must fail with ErrInvalidConfig, got %v", err)
	}
}

func TestBuildListQueryRejectsUnknownStatus(t *testing.T) {
	for _, raw := range []string{"status=bogus", "status=ready,bogus"} {
		p := ParseListParams(mustQuery(raw))
		if _, _, _, err := buildListQuery(7, p); !errors.Is(err, ErrInvalidConfig) {
			t.Errorf("%s must fail with ErrInvalidConfig, got %v", raw, err)
		}
	}
}

func TestBuildListQueryOmitsAbsentFilters(t *testing.T) {
	where, args, _, err := buildListQuery(7, ParseListParams(url.Values{}))
	if err != nil {
		t.Fatalf("expected a valid query, got %v", err)
	}
	if strings.Contains(where, "a.status") || strings.Contains(where, "ILIKE") || strings.Contains(where, "created_at") {
		t.Errorf("absent filters must not appear: %s", where)
	}
	if len(args) != 1 {
		t.Errorf("args = %#v, want just the project id", args)
	}
}

func TestBuildListQueryBoundsCreatedAt(t *testing.T) {
	start := time.Date(2026, 10, 10, 0, 0, 0, 0, time.UTC)
	end := time.Date(2026, 11, 9, 0, 0, 0, 0, time.UTC)
	p := ParseListParams(mustQuery("startDate=" + itoa(start.UnixMilli()) + "&endDate=" + itoa(end.UnixMilli())))
	where, args, _, err := buildListQuery(7, p)
	if err != nil {
		t.Fatalf("expected a valid query, got %v", err)
	}
	if !strings.Contains(where, "a.created_at >= $2") || !strings.Contains(where, "a.created_at <= $3") {
		t.Errorf("date range missing from where: %s", where)
	}
	// created_at is a UTC timestamp without time zone: the bound values must be
	// UTC wall-clock times, or pgx shifts them by the server's local offset.
	from, _ := args[1].(time.Time)
	to, _ := args[2].(time.Time)
	if !from.Equal(start) || from.Location() != time.UTC || !to.Equal(end) || to.Location() != time.UTC {
		t.Errorf("range args = %v, %v; want %v, %v in UTC", args[1], args[2], start, end)
	}
}

func TestBuildListQueryRejectsAnInvertedDateRange(t *testing.T) {
	p := ParseListParams(mustQuery("startDate=2000&endDate=1000"))
	if _, _, _, err := buildListQuery(7, p); !errors.Is(err, ErrInvalidConfig) {
		t.Fatalf("endDate before startDate must fail with ErrInvalidConfig, got %v", err)
	}
}

// Counts drops the status filter (each badge is its own) but keeps search and
// the date range, so a badge matches the table under its tab.
func TestCountsFilterIgnoresStatusButKeepsSearchAndRange(t *testing.T) {
	p := ParseListParams(mustQuery("status=ready&search=billing&startDate=1000"))
	p.Status = ""
	where, args, err := buildFilter(7, p)
	if err != nil {
		t.Fatalf("expected a valid filter, got %v", err)
	}
	if strings.Contains(where, "a.status") {
		t.Errorf("counts must not filter on status: %s", where)
	}
	if !strings.Contains(where, "ILIKE") || !strings.Contains(where, "a.created_at >=") || len(args) != 3 {
		t.Errorf("counts must keep search and date range: %s %#v", where, args)
	}
}

func TestBuildListQuerySortOrderIsAllowListed(t *testing.T) {
	p := ParseListParams(mustQuery("sortOrder=asc%3BDROP"))
	_, _, orderBy, err := buildListQuery(7, p)
	if err != nil {
		t.Fatalf("a bogus order falls back, it does not fail: %v", err)
	}
	if !strings.HasPrefix(orderBy, "ORDER BY a.created_at DESC ") {
		t.Errorf("bogus sort order must fall back to DESC, got %q", orderBy)
	}
}

func TestEscapeILIKEEscapesBackslashItself(t *testing.T) {
	// Search for a literal string containing backslash and percent: a\%c
	// In query string: a%5C%25c (where %5C = \ and %25 = %)
	p := ParseListParams(mustQuery("search=a%5C%25c"))
	_, args, _, err := buildListQuery(7, p)
	if err != nil {
		t.Fatalf("expected a valid query, got %v", err)
	}
	if len(args) != 2 {
		t.Fatalf("expected 2 args (projectID + search), got %#v", args)
	}
	searchArg := args[1].(string)
	// The backslash and percent should both be escaped:
	// a\%c -> a\\\%c (backslash escaped to \\, percent escaped to \%)
	// wrapped with wildcards: %a\\\%c%
	expected := `%a\\\%c%`
	if searchArg != expected {
		t.Errorf("search arg = %q, expected %q", searchArg, expected)
	}
}

func TestTransitionRejectsIllegalTargetBeforeTouchingTheDatabase(t *testing.T) {
	// A store with a nil pool proves the guard runs before any query: if the
	// transition were attempted, this would panic instead of returning.
	s := New(nil, nil).(*auditsImpl)
	if _, err := s.applyTransition(&Audit{Status: StatusReady}, StatusRunning); !errorsIs(err, ErrInvalidStatusTransition) {
		t.Fatalf("expected ErrInvalidStatusTransition, got %v", err)
	}
}

func TestApplyTransitionStampsTimestamps(t *testing.T) {
	s := New(nil, nil).(*auditsImpl)
	set, args, err := s.transitionAssignments(&Audit{Status: StatusQueued}, StatusRunning)
	if err != nil {
		t.Fatalf("queued -> running must be legal: %v", err)
	}
	joined := strings.Join(set, ",")
	if !strings.Contains(joined, "started_at") || strings.Contains(joined, "finished_at") {
		t.Errorf("running must stamp started_at only: %q", joined)
	}
	set, _, err = s.transitionAssignments(&Audit{Status: StatusRunning}, StatusReady)
	if err != nil {
		t.Fatalf("running -> ready must be legal: %v", err)
	}
	if !strings.Contains(strings.Join(set, ","), "finished_at") {
		t.Errorf("ready must stamp finished_at: %q", set)
	}
	_ = args
}

func TestBuildPatchAssignments(t *testing.T) {
	s := New(nil, nil).(*auditsImpl)
	name := "renamed"
	notify := false
	set, args := s.patchAssignments(&PatchRequest{Name: &name}, 1)
	if len(set) != 1 || !strings.Contains(set[0], "name=") || len(args) != 1 || args[0] != "renamed" {
		t.Errorf("name-only patch: set=%v args=%#v", set, args)
	}
	// The legacy notify flag rewrites the recipients list along with itself.
	set, args = s.patchAssignments(&PatchRequest{Name: &name, Notify: &notify}, 1)
	if len(set) != 3 || len(args) != 1 || set[1] != "notify_user_ids='{}'" || set[2] != "notify=FALSE" {
		t.Errorf("name and notify off: set=%v args=%#v", set, args)
	}
	ids := []uint64{2, 5}
	set, args = s.patchAssignments(&PatchRequest{NotifyUserIDs: &ids}, 2)
	if len(set) != 2 || len(args) != 1 || set[0] != "notify_user_ids=$3::integer[]" || set[1] != "notify=(cardinality($3::integer[]) > 0)" {
		t.Errorf("recipients patch: set=%v args=%#v", set, args)
	}
	if got, ok := args[0].([]int64); !ok || len(got) != 2 || got[1] != 5 {
		t.Errorf("recipients bind as an integer array: %#v", args[0])
	}
	// Sibling columns must never appear: config is immutable.
	for _, s := range set {
		if strings.Contains(s, "filter_group") || strings.Contains(s, "period_days") || strings.Contains(s, "sample_size") {
			t.Errorf("patch must not touch config columns: %q", s)
		}
	}
}

func errorsIs(err, target error) bool { return errors.Is(err, target) }

func itoa(n int64) string { return strconv.FormatInt(n, 10) }

// TestAuditColsMatchScanAudit pins auditCols to scanAudit's Scan destinations:
// a column added to one and not the other only fails against a live database.
func TestAuditColsMatchScanAudit(t *testing.T) {
	if n := len(strings.Split(auditCols, ",")); n != auditColCount {
		t.Errorf("auditCols has %d columns, want %d matching scanAudit's Scan args", n, auditColCount)
	}
}

// No read selects the run metadata, and the detail response carries exactly
// what the audits page reads (segmentId, segmentName and error only when set).
func TestDetailCarriesOnlyWhatThePageReads(t *testing.T) {
	if strings.Contains(getAuditQuery, "metadata") || strings.Contains(auditCols, "metadata") {
		t.Errorf("no read may select the run metadata: %s", getAuditQuery)
	}
	n := 40
	a := &Audit{AuditID: "a1", ProjectID: 7, Name: "Checkout", SegmentID: "s1", SegmentName: "Pros", Error: "boom",
		MatchedSessions: &n, SampleSize: 500, RequestedSampleSize: 500, ProcessedSessions: 12, Notify: true,
		NotifyUserIDs: []uint64{1}, ReportType: "analytics", PeriodCustom: true, CanEdit: true, Status: StatusFailed}
	b, err := json.Marshal(a.Detail())
	if err != nil {
		t.Fatal(err)
	}
	var got map[string]json.RawMessage
	if err := json.Unmarshal(b, &got); err != nil {
		t.Fatal(err)
	}
	want := []string{"auditId", "userId", "userName", "name", "segmentId", "segmentName", "filter", "segments", "typeInputs", "periodDays", "periodStart", "periodEnd", "chapters", "ai", "matchedSessions", "matchedUsers", "progress", "status", "error", "artifacts", "createdAt", "canEdit"}
	for _, k := range want {
		if _, ok := got[k]; !ok {
			t.Errorf("detail is missing %q: %s", k, b)
		}
	}
	if len(got) != len(want) {
		t.Errorf("detail has %d keys, want %d: %s", len(got), len(want), b)
	}
	if string(got["matchedSessions"]) != "40" || string(got["canEdit"]) != "true" || string(got["status"]) != `"failed"` {
		t.Errorf("values must pass through: %s", b)
	}
}

// Writes return their row through a CTE named a joined to users, so the
// creator's name comes back from INSERT and UPDATE as well as from reads.
func TestReturningAuditJoinsTheCreator(t *testing.T) {
	q := returningAudit("UPDATE public.audits SET name=$3 WHERE project_id=$1 AND audit_id=$2")
	for _, want := range []string{"WITH a AS (UPDATE public.audits", "RETURNING *)", "LEFT JOIN public.users u ON u.user_id = a.user_id", "u.name"} {
		if !strings.Contains(q, want) {
			t.Errorf("query missing %q: %s", want, q)
		}
	}
}

// TestFailQueryGuardsOnPreviouslyReadStatus is the regression test for the
// lost-update bug: Fail must reassert the status it read (like
// Transition/SetReport already do) so a concurrent SetReport landing first
// cannot be silently overwritten by a stale Fail.
func TestFailQueryGuardsOnPreviouslyReadStatus(t *testing.T) {
	s := New(nil, nil).(*auditsImpl)
	q, args := s.failQuery(7, "audit-1", "boom", StatusRunning)
	if !strings.Contains(q, "status=$5") {
		t.Errorf("fail query missing status guard in WHERE clause: %q", q)
	}
	if len(args) != 5 {
		t.Fatalf("fail query args = %#v, want 5", args)
	}
	if args[4] != string(StatusRunning) {
		t.Errorf("fail query guard arg = %#v, want %q", args[4], string(StatusRunning))
	}
}

// SetProgress must only move a running audit, never backwards, never past the
// sample size.
func TestProgressQueryGuards(t *testing.T) {
	q, args := progressQuery(7, "audit-1", 400)
	for _, want := range []string{"status='running'", "GREATEST($3, processed_sessions)", "LEAST(", "sample_size)", "deleted_at IS NULL"} {
		if !strings.Contains(q, want) {
			t.Errorf("progress query missing %q: %s", want, q)
		}
	}
	if len(args) != 3 || args[2] != 400 {
		t.Errorf("progress args = %#v", args)
	}
}

func TestProgressOf(t *testing.T) {
	cases := []struct {
		status            Status
		processed, sample int
		want              int
	}{
		{StatusQueued, 0, 2000, 0},
		{StatusRunning, 1000, 2000, 50},
		{StatusRunning, 2000, 2000, 99}, // full count, report not landed yet
		{StatusReady, 0, 2000, 100},     // ready is always complete
		{StatusRunning, 10, 0, 0},       // no sample, no division
		{StatusCancelled, 600, 2000, 30},
	}
	for _, c := range cases {
		if got := progressOf(c.status, c.processed, c.sample); got != c.want {
			t.Errorf("progressOf(%s, %d, %d) = %d, want %d", c.status, c.processed, c.sample, got, c.want)
		}
	}
}

func TestSamplePctOf(t *testing.T) {
	if samplePctOf(2000, nil) != nil {
		t.Error("unknown match count must give nil, not a number")
	}
	zero := 0
	if samplePctOf(2000, &zero) != nil {
		t.Error("zero matches must give nil, not +Inf")
	}
	matched := 8000
	if got := samplePctOf(2000, &matched); got == nil || *got != 25 {
		t.Errorf("samplePctOf(2000, 8000) = %v, want 25", got)
	}
}

func TestParseArtifactKind(t *testing.T) {
	for _, ok := range []string{"pdf", "slides"} {
		if _, valid := ParseArtifactKind(ok); !valid {
			t.Errorf("%q must be a valid kind", ok)
		}
	}
	for _, bad := range []string{"", "PDF", "pdf_key", "report"} {
		if _, valid := ParseArtifactKind(bad); valid {
			t.Errorf("%q must be rejected", bad)
		}
	}
}
