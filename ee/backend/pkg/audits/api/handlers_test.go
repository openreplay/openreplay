package api

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/mux"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/audits"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/user"
)

func routes(t *testing.T) []*api.Description {
	t.Helper()
	h := &handlersImpl{}
	return h.GetAll()
}

func TestEveryRouteRequiresTheAuditsPermission(t *testing.T) {
	for _, d := range routes(t) {
		if len(d.Permissions) != 1 || d.Permissions[0] != api.AUDITS {
			t.Errorf("%s %s has permissions %v, want [%s]", d.Method, d.Path, d.Permissions, api.AUDITS)
		}
	}
}

func TestReadRoutesAreNotAudited(t *testing.T) {
	for _, d := range routes(t) {
		if d.Method == "GET" && d.AuditTrail != api.DoNotTrack {
			t.Errorf("GET %s should not be tracked, got %q", d.Path, d.AuditTrail)
		}
		if d.Method != "GET" && d.AuditTrail == api.DoNotTrack {
			t.Errorf("%s %s is a write and must carry an audit trail label", d.Method, d.Path)
		}
	}
}

// "estimate" and "counts" are literals under the same prefix as {auditId}. If a
// parameterised route is registered first, mux matches it and the literal is
// parsed as an id — the same hazard already handled for versions/diff in
// browser tests.
func TestLiteralRoutesRegisterBeforeTheIdRoute(t *testing.T) {
	var idIdx, estimateIdx, countsIdx = -1, -1, -1
	for i, d := range routes(t) {
		switch d.Path {
		case "/{projectId}/audits/{auditId}":
			if d.Method == "GET" {
				idIdx = i
			}
		case "/{projectId}/audits/estimate":
			estimateIdx = i
		case "/{projectId}/audits/counts":
			countsIdx = i
		}
	}
	if idIdx < 0 || estimateIdx < 0 || countsIdx < 0 {
		t.Fatalf("missing routes: id=%d estimate=%d counts=%d", idIdx, estimateIdx, countsIdx)
	}
	if estimateIdx > idIdx || countsIdx > idIdx {
		t.Errorf("literal routes must come first: estimate=%d counts=%d id=%d", estimateIdx, countsIdx, idIdx)
	}
}

func TestRouteTableCoversTheDesignedSurface(t *testing.T) {
	want := map[string]bool{
		"GET /{projectId}/audits":                            false,
		"GET /{projectId}/audits/counts":                     false,
		"POST /{projectId}/audits/estimate":                  false,
		"POST /{projectId}/audits":                           false,
		"GET /{projectId}/audits/{auditId}":                  false,
		"PATCH /{projectId}/audits/{auditId}":                false,
		"DELETE /{projectId}/audits/{auditId}":               false,
		"POST /{projectId}/audits/{auditId}/cancel":          false,
		"POST /{projectId}/audits/{auditId}/rerun":           false,
		"GET /{projectId}/audits/{auditId}/report":           false,
		"GET /{projectId}/audits/{auditId}/artifacts/{kind}": false,
	}
	for _, d := range routes(t) {
		key := d.Method + " " + d.Path
		if _, ok := want[key]; !ok {
			t.Errorf("unexpected route %s", key)
			continue
		}
		want[key] = true
	}
	for key, seen := range want {
		if !seen {
			t.Errorf("missing route %s", key)
		}
	}
}

func TestErrCodeMapping(t *testing.T) {
	cases := map[error]int{
		audits.ErrAuditNotFound:           http.StatusNotFound,
		audits.ErrReportNotReady:          http.StatusConflict,
		audits.ErrInvalidStatusTransition: http.StatusConflict,
		audits.ErrInvalidConfig:           http.StatusBadRequest,
		audits.ErrImmutableField:          http.StatusBadRequest,
		audits.ErrForbidden:               http.StatusForbidden,
		audits.ErrArtifactNotFound:        http.StatusNotFound,
		errNoUser:                         http.StatusUnauthorized,
	}
	for err, want := range cases {
		if got := errCode(err); got != want {
			t.Errorf("errCode(%v) = %d, want %d", err, got, want)
		}
	}
	if got := errCode(errUnexpected); got != http.StatusInternalServerError {
		t.Errorf("unknown error mapped to %d, want 500", got)
	}
	// Wrapped sentinels must still map: the store wraps with %w everywhere.
	wrapped := wrapErr(audits.ErrInvalidConfig)
	if got := errCode(wrapped); got != http.StatusBadRequest {
		t.Errorf("wrapped ErrInvalidConfig mapped to %d, want 400", got)
	}
	if !strings.Contains(wrapped.Error(), "invalid audit config") {
		t.Errorf("wrap lost the sentinel message: %v", wrapped)
	}
}

var errUnexpected = errors.New("boom")

func wrapErr(err error) error { return fmt.Errorf("create audit: %w", err) }

// --- minimal local fakes for the rerun-validation test ---

// fakeRerunStore implements audits.Audits by embedding the interface (nil) so
// only the two methods rerunAudit actually calls need real bodies; anything
// else would panic on a nil-embedded call, which is fine since the test never
// exercises it.
type fakeRerunStore struct {
	audits.Audits
	toReturn     *audits.Audit
	createCalled bool
	createReq    *audits.CreateRequest
	resolved     audits.ResolvedConfig
}

func (f *fakeRerunStore) Get(projectID int, auditID string) (*audits.Audit, error) {
	return f.toReturn, nil
}

func (f *fakeRerunStore) Create(projectID int, userID uint64, req *audits.CreateRequest, resolved audits.ResolvedConfig) (*audits.Audit, error) {
	f.createCalled = true
	f.createReq = req
	f.resolved = resolved
	return &audits.Audit{}, nil
}

// TestRerunAuditKeepsTheReportType: a rerun produces the same report as the
// original (type and settings copied), and an audit made before report types
// existed gets one inferred from its scope, like a new audit without a choice.
func TestRerunAuditKeepsTheReportType(t *testing.T) {
	steps := []audits.FlowStep{
		{Label: "Install", Match: audits.Matcher{Pages: []string{"/:id/onboarding/installing"}}},
		{Label: "Open a replay", Match: audits.Matcher{Events: []string{"session_opened"}}},
	}
	page := analyticsmodel.FilterGroup{Filters: []analyticsmodel.Filter{{Name: "urlPath", Operator: "is", Value: []string{"/client/account"}}}}
	sections := []string{"web.numbers", "errors.vitals"}
	cases := []struct {
		name  string
		src   audits.Audit
		want  audits.ReportType
		steps int
		pages []string
	}{
		{"typed flow", audits.Audit{ReportType: audits.TypeFlow, TypeInputs: audits.TypeInputs{Steps: steps}, Filter: page}, audits.TypeFlow, 2, nil},
		{"made before types", audits.Audit{Filter: page}, audits.TypePage, 0, []string{"/client/account"}},
		{"analytics with sections", audits.Audit{ReportType: audits.TypeAnalytics, TypeInputs: audits.TypeInputs{Sections: sections}, Filter: page}, audits.TypeAnalytics, 0, nil},
	}
	for _, c := range cases {
		c.src.Name, c.src.PeriodDays, c.src.RequestedSampleSize = "x", 30, 1000
		store := &fakeRerunStore{toReturn: &c.src}
		resp := &fakeRerunResponser{}
		h := &handlersImpl{responser: resp, store: store, estimator: audits.NewEstimator(logger.New(), nil, nil), runner: &fakeRerunRunner{}}
		const auditID = "33333333-3333-3333-3333-333333333333"
		req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
		req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
		req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
		h.rerunAudit(httptest.NewRecorder(), req)
		if resp.errCalled || !store.createCalled {
			t.Fatalf("%s: rerun failed: %v", c.name, resp.err)
		}
		if store.resolved.ReportType != c.want {
			t.Errorf("%s: stored type %q, want %q", c.name, store.resolved.ReportType, c.want)
		}
		if len(store.resolved.TypeInputs.Steps) != c.steps {
			t.Errorf("%s: %d steps kept, want %d", c.name, len(store.resolved.TypeInputs.Steps), c.steps)
		}
		if fmt.Sprint(store.resolved.TypeInputs.Pages) != fmt.Sprint(c.pages) {
			t.Errorf("%s: pages %v, want %v", c.name, store.resolved.TypeInputs.Pages, c.pages)
		}
	}
}

type fakeRerunRunner struct{ started bool }

func (f *fakeRerunRunner) Start(projectID int, a *audits.Audit) { f.started = true }

// fakeRerunResponser implements api.Responser, recording only what the test
// asserts on.
type fakeRerunResponser struct {
	errCalled bool
	code      int
	err       error
	okCalled  bool
}

func (f *fakeRerunResponser) ResponseOK(log logger.Logger, ctx context.Context, w http.ResponseWriter, requestStart time.Time, url string, bodySize int) {
	f.okCalled = true
}

func (f *fakeRerunResponser) ResponseWithJSON(log logger.Logger, ctx context.Context, w http.ResponseWriter, res interface{}, requestStart time.Time, url string, bodySize int) {
	f.okCalled = true
}

func (f *fakeRerunResponser) ResponseWithError(log logger.Logger, ctx context.Context, w http.ResponseWriter, code int, err error, requestStart time.Time, url string, bodySize int) {
	f.errCalled = true
	f.code = code
	f.err = err
}

// TestRerunAuditValidatesTheRebuiltRequest proves rerunAudit runs
// audits.ValidateCreate on the request it rebuilds from the stored audit,
// exactly like createAudit and estimateAudit do, before ever calling Resolve
// or Create. Without that call, a source audit persisted under looser enums
// (or a shorter maxNameLen) could be rerun into a new audit whose config the
// API would refuse to create directly.
func TestRerunAuditValidatesTheRebuiltRequest(t *testing.T) {
	store := &fakeRerunStore{toReturn: &audits.Audit{
		Name:       "stale audit",
		PeriodDays: 14, // not in the allowed {7,30,90} set
		SampleSize: 500,
		SegmentID:  "seg-1",
	}}
	runner := &fakeRerunRunner{}
	resp := &fakeRerunResponser{}
	h := &handlersImpl{
		responser: resp,
		store:     store,
		// estimator is left nil: ValidateCreate must reject the request before
		// rerunAudit ever reaches estimator.Resolve, so a nil *Estimator here
		// would panic if the guard were missing or misordered.
		estimator: nil,
		runner:    runner,
	}

	const auditID = "11111111-1111-1111-1111-111111111111"
	req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	w := httptest.NewRecorder()

	h.rerunAudit(w, req)

	if !resp.errCalled {
		t.Fatal("expected rerunAudit to fail the request, got none")
	}
	if resp.code != http.StatusBadRequest {
		t.Errorf("errCode = %d, want %d", resp.code, http.StatusBadRequest)
	}
	if !errors.Is(resp.err, audits.ErrInvalidConfig) {
		t.Errorf("error = %v, want it to wrap %v", resp.err, audits.ErrInvalidConfig)
	}
	if store.createCalled {
		t.Error("store.Create was called; rerun should have been rejected before Create")
	}
	if runner.started {
		t.Error("runner.Start was called; rerun should have been rejected before Start")
	}
	if resp.okCalled {
		t.Error("ResponseWithJSON was called; expected only the error path")
	}
}

// TestRerunAuditRebuildsFromRequestedSampleSize is the regression test for I2:
// a clamped audit (sample_size persisted below any allowed enum value because
// its segment matched fewer sessions than requested) must still be rerunnable.
// rerunAudit must rebuild the CreateRequest from RequestedSampleSize (the
// caller's original enum choice), not from the clamped, possibly-non-enum
// SampleSize, or ValidateCreate would permanently reject the rerun.
func TestRerunAuditRebuildsFromRequestedSampleSize(t *testing.T) {
	store := &fakeRerunStore{toReturn: &audits.Audit{
		Name:                "stale audit",
		SegmentName:         "Billing",
		PeriodDays:          30,
		SampleSize:          900,  // clamped effective value: not a member of the allowed enum
		RequestedSampleSize: 2000, // the caller's original, still-valid enum choice
		Filter: analyticsmodel.FilterGroup{
			Filters: []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}},
		},
	}}
	runner := &fakeRerunRunner{}
	resp := &fakeRerunResponser{}
	h := &handlersImpl{
		responser: resp,
		store:     store,
		// No counter/segments: Resolve produces no estimate, so nothing here
		// re-clamps sampleSize back down — this isolates the assertion to
		// rerunAudit's own rebuild logic.
		estimator: audits.NewEstimator(logger.New(), nil, nil),
		runner:    runner,
	}

	const auditID = "22222222-2222-2222-2222-222222222222"
	req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
	w := httptest.NewRecorder()

	h.rerunAudit(w, req)

	if resp.errCalled {
		t.Fatalf("rerunAudit failed unexpectedly: %v", resp.err)
	}
	if !store.createCalled {
		t.Fatal("store.Create was not called")
	}
	if store.createReq == nil || store.createReq.SampleSize != 2000 {
		t.Errorf("rebuilt request sampleSize = %#v, want the REQUESTED 2000, not the clamped 900", store.createReq)
	}
}

// TestRerunAuditRegeneratesAnAutoGeneratedName is the regression test for M10:
// an auto-generated name must not be copied verbatim into the rerun, or a
// "Full traffic — July 2026" audit rerun in August still says July.
func TestRerunAuditRegeneratesAnAutoGeneratedName(t *testing.T) {
	created := time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC)
	generated := audits.GeneratedName("", 30, created)
	store := &fakeRerunStore{toReturn: &audits.Audit{
		Name:                generated,
		PeriodDays:          30,
		SampleSize:          2000,
		RequestedSampleSize: 2000,
		CreatedAt:           created,
		Filter: analyticsmodel.FilterGroup{
			Filters: []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}},
		},
	}}
	h := &handlersImpl{
		responser: &fakeRerunResponser{},
		store:     store,
		estimator: audits.NewEstimator(logger.New(), nil, nil),
		runner:    &fakeRerunRunner{},
	}

	const auditID = "33333333-3333-3333-3333-333333333333"
	req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
	w := httptest.NewRecorder()

	h.rerunAudit(w, req)

	if store.createReq == nil {
		t.Fatal("store.Create was not called")
	}
	if store.createReq.Name != "" {
		t.Errorf("rebuilt request name = %q, want empty so Create regenerates it", store.createReq.Name)
	}
}

// TestRerunAuditKeepsAUserGivenName proves the M10 heuristic only clears a
// name that matches what GeneratedName would have produced for this audit —
// a user-typed name is preserved verbatim.
func TestRerunAuditKeepsAUserGivenName(t *testing.T) {
	store := &fakeRerunStore{toReturn: &audits.Audit{
		Name:                "My custom audit name",
		PeriodDays:          30,
		SampleSize:          2000,
		RequestedSampleSize: 2000,
		CreatedAt:           time.Date(2026, 7, 1, 0, 0, 0, 0, time.UTC),
		Filter: analyticsmodel.FilterGroup{
			Filters: []analyticsmodel.Filter{{Name: "location", Operator: "contains", Value: []string{"/billing"}}},
		},
	}}
	h := &handlersImpl{
		responser: &fakeRerunResponser{},
		store:     store,
		estimator: audits.NewEstimator(logger.New(), nil, nil),
		runner:    &fakeRerunRunner{},
	}

	const auditID = "44444444-4444-4444-4444-444444444444"
	req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
	w := httptest.NewRecorder()

	h.rerunAudit(w, req)

	if store.createReq == nil {
		t.Fatal("store.Create was not called")
	}
	if store.createReq.Name != "My custom audit name" {
		t.Errorf("rebuilt request name = %q, want the user-given name preserved", store.createReq.Name)
	}
}

// TestIdsRejectsNonUUIDAuditID is the regression test for M5: a non-uuid
// auditId path param used to fail at pgx encode time with a non-ErrNoRows
// error, surfacing as a 500. It must now be rejected as a 404 before ever
// reaching the store.
func TestIdsRejectsNonUUIDAuditID(t *testing.T) {
	resp := &fakeRerunResponser{}
	h := &handlersImpl{responser: resp}

	req := httptest.NewRequest(http.MethodGet, "/1/audits/not-a-uuid", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": "not-a-uuid"})
	w := httptest.NewRecorder()

	_, _, ok := h.ids(w, req, time.Now())

	if ok {
		t.Fatal("expected ids() to reject a non-uuid auditId")
	}
	if !resp.errCalled {
		t.Fatal("expected an error response")
	}
	if resp.code != http.StatusNotFound {
		t.Errorf("code = %d, want %d", resp.code, http.StatusNotFound)
	}
	if !errors.Is(resp.err, audits.ErrAuditNotFound) {
		t.Errorf("error = %v, want it to wrap ErrAuditNotFound", resp.err)
	}
}

// TestIdsAcceptsAValidUUIDAuditID guards against the M5 fix over-rejecting: a
// well-formed uuid must still pass through.
func TestIdsAcceptsAValidUUIDAuditID(t *testing.T) {
	resp := &fakeRerunResponser{}
	h := &handlersImpl{responser: resp}

	const auditID = "55555555-5555-5555-5555-555555555555"
	req := httptest.NewRequest(http.MethodGet, "/1/audits/"+auditID, nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	w := httptest.NewRecorder()

	_, id, ok := h.ids(w, req, time.Now())

	if !ok {
		t.Fatalf("expected a valid uuid to pass, got error: %v", resp.err)
	}
	if id != auditID {
		t.Errorf("id = %q, want %q", id, auditID)
	}
}

// TestCreateAuditFailsWithoutAuthenticatedUser is the regression test for M6:
// api.GetUser(r) dereferencing .ID must be guarded, or adding audits to the
// auth layer's publicEndpoints allowlist would turn the documented invariant
// into a nil-pointer panic. A nil user must fail the request with 401 instead.
func TestCreateAuditFailsWithoutAuthenticatedUser(t *testing.T) {
	store := &fakeRerunStore{}
	resp := &fakeRerunResponser{}
	h := &handlersImpl{
		responser:     resp,
		store:         store,
		estimator:     audits.NewEstimator(logger.New(), nil, nil),
		runner:        &fakeRerunRunner{},
		jsonSizeLimit: 1 << 16,
	}

	body := `{"periodDays":30,"sampleSize":2000,"filter":{"filters":[{"name":"location","operator":"contains","value":["/x"]}]}}`
	req := httptest.NewRequest(http.MethodPost, "/1/audits", strings.NewReader(body))
	req = mux.SetURLVars(req, map[string]string{"projectId": "1"})
	// userData explicitly set to a typed nil, matching what a request that
	// slipped past an allowlisted-but-unauthenticated path would look like.
	req = req.WithContext(context.WithValue(req.Context(), "userData", (*user.User)(nil)))
	w := httptest.NewRecorder()

	h.createAudit(w, req)

	if !resp.errCalled {
		t.Fatal("expected createAudit to fail without a panic")
	}
	if resp.code != http.StatusUnauthorized {
		t.Errorf("code = %d, want %d", resp.code, http.StatusUnauthorized)
	}
	if store.createCalled {
		t.Error("store.Create was called; expected the nil-user guard to short-circuit first")
	}
}

// TestCreateAuditRejectsAZeroMatchSegment is the regression test for I3: a
// segment/filter combination that matched zero sessions must be rejected at
// create, not silently stored as sampleSize 0 for SampleReport to later
// paper over with a fabricated 1000-session report.
func TestCreateAuditRejectsAZeroMatchSegment(t *testing.T) {
	store := &fakeRerunStore{}
	resp := &fakeRerunResponser{}
	h := &handlersImpl{
		responser:     resp,
		store:         store,
		estimator:     audits.NewEstimator(logger.New(), &zeroCounter{}, nil),
		runner:        &fakeRerunRunner{},
		jsonSizeLimit: 1 << 16,
	}

	body := `{"periodDays":30,"sampleSize":2000,"filter":{"filters":[{"name":"location","operator":"contains","value":["/nowhere"]}]}}`
	req := httptest.NewRequest(http.MethodPost, "/1/audits", strings.NewReader(body))
	req = mux.SetURLVars(req, map[string]string{"projectId": "1"})
	req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
	w := httptest.NewRecorder()

	h.createAudit(w, req)

	if !resp.errCalled {
		t.Fatal("expected createAudit to reject a zero-match segment")
	}
	if resp.code != http.StatusBadRequest {
		t.Errorf("code = %d, want %d", resp.code, http.StatusBadRequest)
	}
	if !errors.Is(resp.err, audits.ErrInvalidConfig) {
		t.Errorf("error = %v, want it to wrap ErrInvalidConfig", resp.err)
	}
	if store.createCalled {
		t.Error("store.Create was called; a zero-match audit must never be persisted")
	}
}

// zeroCounter always reports zero matched sessions, simulating a segment that
// matches no traffic — as opposed to a Counter returning an error, which
// means "no estimate" and must remain a distinct, still-allowed case.
type zeroCounter struct{}

func (zeroCounter) GetCounts(ctx context.Context, projectID int, req *analyticsmodel.SessionsSearchRequest) (int64, int64, error) {
	return 0, 0, nil
}

// TestRejectZeroMatchAllowsNilCount proves a nil MatchedSessions (no estimate
// could be produced) is not conflated with a produced zero — that would make
// "the count timed out" fail requests the same way "definitely zero traffic"
// does.
func TestRejectZeroMatchAllowsNilCount(t *testing.T) {
	if err := rejectZeroMatch(audits.ResolvedConfig{MatchedSessions: nil}); err != nil {
		t.Errorf("nil MatchedSessions must be allowed through, got %v", err)
	}
	zero := 0
	if err := rejectZeroMatch(audits.ResolvedConfig{MatchedSessions: &zero}); !errors.Is(err, audits.ErrInvalidConfig) {
		t.Errorf("a produced zero count must be rejected, got %v", err)
	}
	eight := 8140
	if err := rejectZeroMatch(audits.ResolvedConfig{MatchedSessions: &eight}); err != nil {
		t.Errorf("a positive count must be allowed through, got %v", err)
	}
}

// --- ownership and artifacts ---

// fakeOwnedStore serves one audit owned by user 1 and records which mutating
// calls reached it, so a test can prove a forbidden request stopped before the
// write.
type fakeOwnedStore struct {
	audits.Audits
	audit       audits.Audit
	artifactKey string
	artifactErr error
	writes      []string
}

func (f *fakeOwnedStore) Get(projectID int, auditID string) (*audits.Audit, error) {
	a := f.audit
	return &a, nil
}

func (f *fakeOwnedStore) Patch(projectID int, auditID string, req *audits.PatchRequest) (*audits.Audit, error) {
	f.writes = append(f.writes, "patch")
	a := f.audit
	return &a, nil
}

func (f *fakeOwnedStore) Delete(projectID int, auditID string) error {
	f.writes = append(f.writes, "delete")
	return nil
}

func (f *fakeOwnedStore) Transition(projectID int, auditID string, to audits.Status) (*audits.Audit, error) {
	f.writes = append(f.writes, "transition:"+string(to))
	a := f.audit
	a.Status = to
	return &a, nil
}

func (f *fakeOwnedStore) ArtifactKey(projectID int, auditID string, kind audits.ArtifactKind) (string, error) {
	return f.artifactKey, f.artifactErr
}

// jsonResponser records the success body as well as errors.
type jsonResponser struct {
	fakeRerunResponser
	body interface{}
}

func (f *jsonResponser) ResponseWithJSON(log logger.Logger, ctx context.Context, w http.ResponseWriter, res interface{}, requestStart time.Time, url string, bodySize int) {
	f.okCalled = true
	f.body = res
}

const ownedAuditID = "66666666-6666-6666-6666-666666666666"

func ownedRequest(method, path, body string, u *user.User, vars map[string]string) *http.Request {
	var req *http.Request
	if body == "" {
		req = httptest.NewRequest(method, path, nil)
	} else {
		req = httptest.NewRequest(method, path, strings.NewReader(body))
	}
	all := map[string]string{"projectId": "1", "auditId": ownedAuditID}
	for k, v := range vars {
		all[k] = v
	}
	req = mux.SetURLVars(req, all)
	return req.WithContext(context.WithValue(req.Context(), "userData", u))
}

// The design shows the row menu only on the viewer's own audits; the API must
// hold the same line, with project admins and owners allowed through so an
// audit is never orphaned by its creator leaving.
func TestRowActionsAreLimitedToTheCreatorOrAnAdmin(t *testing.T) {
	type call struct {
		name   string
		invoke func(h *handlersImpl, u *user.User)
		write  string
	}
	calls := []call{
		{"patch", func(h *handlersImpl, u *user.User) {
			h.patchAudit(httptest.NewRecorder(), ownedRequest(http.MethodPatch, "/1/audits/"+ownedAuditID, `{"name":"renamed"}`, u, nil))
		}, "patch"},
		{"delete", func(h *handlersImpl, u *user.User) {
			h.deleteAudit(httptest.NewRecorder(), ownedRequest(http.MethodDelete, "/1/audits/"+ownedAuditID, "", u, nil))
		}, "delete"},
		{"cancel", func(h *handlersImpl, u *user.User) {
			h.cancelAudit(httptest.NewRecorder(), ownedRequest(http.MethodPost, "/1/audits/"+ownedAuditID+"/cancel", "", u, nil))
		}, "transition:cancelled"},
	}
	users := []struct {
		name    string
		u       *user.User
		allowed bool
	}{
		{"creator", &user.User{ID: 1, Role: "member"}, true},
		{"other member", &user.User{ID: 2, Role: "member"}, false},
		{"admin", &user.User{ID: 3, Role: "admin"}, true},
		{"owner", &user.User{ID: 4, Role: "owner"}, true},
	}
	for _, c := range calls {
		for _, who := range users {
			store := &fakeOwnedStore{audit: audits.Audit{AuditID: ownedAuditID, UserID: 1, Status: audits.StatusRunning}}
			resp := &jsonResponser{}
			h := &handlersImpl{responser: resp, store: store, jsonSizeLimit: 1 << 16}

			c.invoke(h, who.u)

			wrote := len(store.writes) == 1 && store.writes[0] == c.write
			if who.allowed {
				if resp.errCalled || !wrote {
					t.Errorf("%s by %s: want allowed, got err=%v writes=%v", c.name, who.name, resp.err, store.writes)
				}
				continue
			}
			if !resp.errCalled || resp.code != http.StatusForbidden {
				t.Errorf("%s by %s: want 403, got code=%d err=%v", c.name, who.name, resp.code, resp.err)
			}
			if len(store.writes) != 0 {
				t.Errorf("%s by %s: forbidden request reached the store: %v", c.name, who.name, store.writes)
			}
		}
	}
}

func TestGetAuditSetsCanEditForTheCaller(t *testing.T) {
	for _, tc := range []struct {
		u    *user.User
		want bool
	}{
		{&user.User{ID: 1, Role: "member"}, true},
		{&user.User{ID: 2, Role: "member"}, false},
		{&user.User{ID: 2, Role: "admin"}, true},
	} {
		store := &fakeOwnedStore{audit: audits.Audit{AuditID: ownedAuditID, UserID: 1}}
		resp := &jsonResponser{}
		h := &handlersImpl{responser: resp, store: store}

		h.getAudit(httptest.NewRecorder(), ownedRequest(http.MethodGet, "/1/audits/"+ownedAuditID, "", tc.u, nil))

		a, ok := resp.body.(*audits.AuditDetail)
		if !ok {
			t.Fatalf("response body = %#v, want *audits.AuditDetail (the detail view)", resp.body)
		}
		if a.CanEdit != tc.want {
			t.Errorf("user %d (%s): canEdit = %v, want %v", tc.u.ID, tc.u.Role, a.CanEdit, tc.want)
		}
	}
}

type fakePresigner struct {
	bucket, key string
}

func (f *fakePresigner) GetPreSignedDownloadUrlFromBucket(bucket, key string) (string, error) {
	f.bucket, f.key = bucket, key
	return "https://signed.example/" + key, nil
}

func TestGetArtifact(t *testing.T) {
	member := &user.User{ID: 2, Role: "member"}
	artifact := func(kind string, store *fakeOwnedStore, presigner audits.Presigner, bucket string) *jsonResponser {
		resp := &jsonResponser{}
		h := &handlersImpl{responser: resp, store: store, presigner: presigner, bucket: bucket}
		h.getArtifact(httptest.NewRecorder(), ownedRequest(http.MethodGet, "/1/audits/"+ownedAuditID+"/artifacts/"+kind, "", member, map[string]string{"kind": kind}))
		return resp
	}

	t.Run("serves a presigned url from the audits bucket", func(t *testing.T) {
		p := &fakePresigner{}
		resp := artifact("pdf", &fakeOwnedStore{artifactKey: "audits/1/a/report.pdf"}, p, "audits-bucket")
		if resp.errCalled {
			t.Fatalf("unexpected error: %v", resp.err)
		}
		link, ok := resp.body.(ArtifactLink)
		if !ok || link.URL != "https://signed.example/audits/1/a/report.pdf" || link.ExpiresIn != 900 {
			t.Errorf("body = %#v", resp.body)
		}
		if p.bucket != "audits-bucket" || p.key != "audits/1/a/report.pdf" {
			t.Errorf("presigned %s/%s", p.bucket, p.key)
		}
	})
	t.Run("unknown kind is a 400", func(t *testing.T) {
		resp := artifact("docx", &fakeOwnedStore{}, &fakePresigner{}, "b")
		if resp.code != http.StatusBadRequest {
			t.Errorf("code = %d, want 400", resp.code)
		}
	})
	t.Run("not produced is a 404", func(t *testing.T) {
		resp := artifact("slides", &fakeOwnedStore{artifactErr: audits.ErrArtifactNotFound}, &fakePresigner{}, "b")
		if resp.code != http.StatusNotFound {
			t.Errorf("code = %d, want 404", resp.code)
		}
	})
	t.Run("missing storage config is a 500, not a 404", func(t *testing.T) {
		resp := artifact("pdf", &fakeOwnedStore{artifactKey: "k"}, nil, "")
		if resp.code != http.StatusInternalServerError {
			t.Errorf("code = %d, want 500", resp.code)
		}
	})
}

type fakeReportStore struct {
	audits.Audits
	body json.RawMessage
	err  error
}

func (f *fakeReportStore) Report(projectID int, auditID string) (json.RawMessage, error) {
	return f.body, f.err
}

// The report job writes schema versions newer than audits.Report describes
// (report type, lead section, measured modules). The route must hand the
// stored document back byte for byte, not decode it into the old shape.
func TestGetReportServesTheStoredDocumentUnchanged(t *testing.T) {
	stored := json.RawMessage(`{"schemaVersion":3,"health":55,"reportType":{"key":"page"},"lead":{"title":"t"},"modules":{"interaction":{"clicks":10}}}`)
	resp := &jsonResponser{}
	h := &handlersImpl{responser: resp, store: &fakeReportStore{body: stored}}
	h.getReport(httptest.NewRecorder(), ownedRequest(http.MethodGet, "/1/audits/"+ownedAuditID+"/report", "", &user.User{ID: 2}, nil))
	if resp.errCalled {
		t.Fatalf("unexpected error: %v", resp.err)
	}
	got, ok := resp.body.(json.RawMessage)
	if !ok || string(got) != string(stored) {
		t.Fatalf("body = %#v, want the stored document", resp.body)
	}

	resp = &jsonResponser{}
	h = &handlersImpl{responser: resp, store: &fakeReportStore{err: fmt.Errorf("%w: audit is running", audits.ErrReportNotReady)}}
	h.getReport(httptest.NewRecorder(), ownedRequest(http.MethodGet, "/1/audits/"+ownedAuditID+"/report", "", &user.User{ID: 2}, nil))
	if !resp.errCalled || resp.code != http.StatusConflict {
		t.Fatalf("not-ready report: code=%d err=%v", resp.code, resp.err)
	}
}

func TestHTMLIsAnArtifactKind(t *testing.T) {
	if k, ok := audits.ParseArtifactKind("html"); !ok || k != audits.ArtifactHTML {
		t.Fatalf("html artifact kind not accepted: %q %v", k, ok)
	}
}

// TestRerunAuditRefusesWhileTheOriginalRuns: one run of a configuration at a
// time; a finished, failed or cancelled audit can be rerun.
func TestRerunAuditRefusesWhileTheOriginalRuns(t *testing.T) {
	page := analyticsmodel.FilterGroup{Filters: []analyticsmodel.Filter{{Name: "urlPath", Operator: "is", Value: []string{"/client/account"}}}}
	for _, c := range []struct {
		status audits.Status
		ok     bool
	}{{audits.StatusQueued, false}, {audits.StatusRunning, false}, {audits.StatusReady, true}, {audits.StatusFailed, true}, {audits.StatusCancelled, true}} {
		src := audits.Audit{Name: "x", PeriodDays: 7, RequestedSampleSize: 500, Filter: page, Status: c.status,
			ReportType: audits.TypeAnalytics}
		store := &fakeRerunStore{toReturn: &src}
		resp := &fakeRerunResponser{}
		h := &handlersImpl{responser: resp, store: store, estimator: audits.NewEstimator(logger.New(), nil, nil), runner: &fakeRerunRunner{}}
		const auditID = "33333333-3333-3333-3333-333333333333"
		req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
		req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
		req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
		h.rerunAudit(httptest.NewRecorder(), req)
		if c.ok && (resp.errCalled || !store.createCalled) {
			t.Errorf("%s: rerun refused: %v", c.status, resp.err)
		}
		if !c.ok && (!resp.errCalled || resp.code != http.StatusConflict || store.createCalled) {
			t.Errorf("%s: want 409 and no new audit, got code %d, created %v", c.status, resp.code, store.createCalled)
		}
	}
}

// rerunWith reruns src and returns what the store was asked to create.
func rerunWith(t *testing.T, src *audits.Audit) (*fakeRerunStore, *fakeRerunResponser) {
	t.Helper()
	store := &fakeRerunStore{toReturn: src}
	resp := &fakeRerunResponser{}
	h := &handlersImpl{responser: resp, store: store, estimator: audits.NewEstimator(logger.New(), nil, nil), runner: &fakeRerunRunner{}}
	const auditID = "22222222-2222-2222-2222-222222222222"
	req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", nil)
	req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
	req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
	h.rerunAudit(httptest.NewRecorder(), req)
	return store, resp
}

// A rerun keeps a custom range's stored window, and an audit made with the
// since-withdrawn 90-day period can still be rerun.
func TestRerunAuditKeepsACustomWindow(t *testing.T) {
	start := time.Date(2026, 11, 1, 0, 0, 0, 0, time.UTC)
	end := time.Date(2026, 11, 15, 0, 0, 0, 0, time.UTC)
	store, resp := rerunWith(t, &audits.Audit{PeriodDays: 14, PeriodCustom: true, PeriodStart: &start, PeriodEnd: &end,
		ReportType: audits.TypeAnalytics, RequestedSampleSize: 500})
	w := store.createReq.Window
	if resp.errCalled || w == nil || !w.Start.Equal(start) || !w.End.Equal(end) || store.createReq.PeriodDays != 14 {
		t.Errorf("custom rerun lost its window: %v %+v", resp.err, store.createReq)
	}
	if store.createReq.Custom == nil || store.createReq.Custom.From != "2026-11-01" || store.createReq.Custom.To != "2026-11-14" {
		t.Errorf("custom range rebuilt as %+v", store.createReq.Custom)
	}
}

func TestRerunAuditAcceptsALegacy90DayPeriod(t *testing.T) {
	store, resp := rerunWith(t, &audits.Audit{PeriodDays: 90, ReportType: audits.TypeAnalytics, RequestedSampleSize: 500})
	if resp.errCalled || store.createReq == nil || store.createReq.PeriodDays != 90 {
		t.Errorf("90-day rerun refused: %v", resp.err)
	}
}

// A segments-mode audit is rerun with the segments it froze. The estimator here
// has no segments service, so a rerun that read them again would be refused.
func TestRerunAuditKeepsItsFrozenSegments(t *testing.T) {
	store, resp := rerunWith(t, &audits.Audit{PeriodDays: 7, ReportType: audits.TypeAnalytics, RequestedSampleSize: 500,
		Segments: []audits.AuditSegment{{ID: "s1", Name: "Billing"}}})
	if resp.errCalled || store.createReq == nil {
		t.Fatalf("rerun with frozen segments refused: %v", resp.err)
	}
	if len(store.createReq.Frozen) != 1 || store.createReq.Frozen[0].Name != "Billing" {
		t.Errorf("frozen segments not passed on: %+v", store.createReq.Frozen)
	}
}

// allowMembers lets the ids it holds receive an audit's email.
type allowMembers map[uint64]bool

func (f allowMembers) Allowed(_ int, ids []uint64) (map[uint64]bool, error) {
	out := map[uint64]bool{}
	for _, id := range ids {
		if f[id] {
			out[id] = true
		}
	}
	return out, nil
}

func TestRerunCopiesTheRecipientsWhoStillQualify(t *testing.T) {
	const auditID = "77777777-7777-7777-7777-777777777777"
	cases := []struct {
		name string
		body string
		want string
		code int
	}{
		{"copied, minus who left", "", "[1 5]", 0},
		{"picked again in the body", `{"notifyUserIds":[5]}`, "[5]", 0},
		{"the body is checked strictly", `{"notifyUserIds":[9]}`, "", http.StatusBadRequest},
	}
	for _, c := range cases {
		src := audits.Audit{Name: "x", UserID: 1, PeriodDays: 30, RequestedSampleSize: 1000, ReportType: audits.TypeAnalytics,
			Status: audits.StatusReady, NotifyUserIDs: []uint64{1, 5, 6}}
		store := &fakeRerunStore{toReturn: &src}
		resp := &fakeRerunResponser{}
		est := audits.NewEstimator(logger.New(), nil, nil).WithMembers(allowMembers{5: true})
		h := &handlersImpl{responser: resp, store: store, estimator: est, runner: &fakeRerunRunner{}, jsonSizeLimit: 1 << 16}
		var body io.Reader
		if c.body != "" {
			body = strings.NewReader(c.body)
		}
		req := httptest.NewRequest(http.MethodPost, "/1/audits/"+auditID+"/rerun", body)
		req = mux.SetURLVars(req, map[string]string{"projectId": "1", "auditId": auditID})
		req = req.WithContext(context.WithValue(req.Context(), "userData", &user.User{ID: 7}))
		h.rerunAudit(httptest.NewRecorder(), req)
		if c.code != 0 {
			if !resp.errCalled || resp.code != c.code {
				t.Errorf("%s: code %d err %v, want %d", c.name, resp.code, resp.err, c.code)
			}
			continue
		}
		if resp.errCalled || !store.createCalled {
			t.Fatalf("%s: rerun failed: %v", c.name, resp.err)
		}
		if got := fmt.Sprint(store.resolved.NotifyUserIDs); got != c.want || !store.resolved.Notify {
			t.Errorf("%s: recipients %s notify %v, want %s", c.name, got, store.resolved.Notify, c.want)
		}
	}
}

func TestRecipientsChangeOnlyWhileTheAuditRuns(t *testing.T) {
	for _, tc := range []struct {
		status audits.Status
		body   string
		code   int
	}{
		{audits.StatusRunning, `{"notifyUserIds":[1,5]}`, 0},
		{audits.StatusQueued, `{"notify":false}`, 0},
		{audits.StatusRunning, `{"notifyUserIds":[9]}`, http.StatusBadRequest},
		{audits.StatusReady, `{"notifyUserIds":[1]}`, http.StatusConflict},
		{audits.StatusFailed, `{"notify":true}`, http.StatusConflict},
		{audits.StatusReady, `{"name":"renamed"}`, 0},
	} {
		store := &fakeOwnedStore{audit: audits.Audit{AuditID: ownedAuditID, UserID: 1, Status: tc.status}}
		resp := &jsonResponser{}
		est := audits.NewEstimator(logger.New(), nil, nil).WithMembers(allowMembers{5: true})
		h := &handlersImpl{responser: resp, store: store, estimator: est, jsonSizeLimit: 1 << 16}
		h.patchAudit(httptest.NewRecorder(), ownedRequest(http.MethodPatch, "/1/audits/"+ownedAuditID, tc.body, &user.User{ID: 1, Role: "member"}, nil))
		if tc.code == 0 {
			if resp.errCalled || len(store.writes) != 1 {
				t.Errorf("%s %s: want saved, got err=%v writes=%v", tc.status, tc.body, resp.err, store.writes)
			}
			continue
		}
		if !resp.errCalled || resp.code != tc.code || len(store.writes) != 0 {
			t.Errorf("%s %s: want %d and no write, got code=%d err=%v writes=%v", tc.status, tc.body, tc.code, resp.code, resp.err, store.writes)
		}
	}
}
