package api

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"time"

	"github.com/google/uuid"

	config "openreplay/backend/internal/config/api"
	"openreplay/backend/pkg/audits"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/user"
)

type handlersImpl struct {
	log           logger.Logger
	responser     api.Responser
	jsonSizeLimit int64
	store         audits.Audits
	estimator     *audits.Estimator
	runner        audits.Runner
	// presigner and bucket serve the artifact downloads. Either may be unset
	// on a deployment without audit storage; only the artifacts route needs
	// them, and it says so instead of failing the whole API.
	presigner audits.Presigner
	bucket    string
}

func NewHandlers(log logger.Logger, cfg *config.Config, responser api.Responser, store audits.Audits,
	estimator *audits.Estimator, runner audits.Runner, presigner audits.Presigner, bucket string) (api.Handlers, error) {
	return &handlersImpl{
		log:           log,
		responser:     responser,
		jsonSizeLimit: cfg.JsonSizeLimit,
		store:         store,
		estimator:     estimator,
		runner:        runner,
		presigner:     presigner,
		bucket:        bucket,
	}, nil
}

// GetAll lists the routes. "counts" and "estimate" are literals sharing the
// prefix of the {auditId} routes, so they are registered first — otherwise mux
// matches the parameterised route and parses "counts" as an audit id.
func (e *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{Path: "/{projectId}/audits", Method: "GET", Handler: e.listAudits, Permissions: []string{api.AUDITS}, AuditTrail: api.DoNotTrack},
		{Path: "/{projectId}/audits/counts", Method: "GET", Handler: e.auditCounts, Permissions: []string{api.AUDITS}, AuditTrail: api.DoNotTrack},
		{Path: "/{projectId}/audits/estimate", Method: "POST", Handler: e.estimateAudit, Permissions: []string{api.AUDITS}, AuditTrail: "estimate_audit"},
		{Path: "/{projectId}/audits", Method: "POST", Handler: e.createAudit, Permissions: []string{api.AUDITS}, AuditTrail: "create_audit"},
		{Path: "/{projectId}/audits/{auditId}", Method: "GET", Handler: e.getAudit, Permissions: []string{api.AUDITS}, AuditTrail: api.DoNotTrack},
		{Path: "/{projectId}/audits/{auditId}", Method: "PATCH", Handler: e.patchAudit, Permissions: []string{api.AUDITS}, AuditTrail: "update_audit"},
		{Path: "/{projectId}/audits/{auditId}", Method: "DELETE", Handler: e.deleteAudit, Permissions: []string{api.AUDITS}, AuditTrail: "delete_audit"},
		{Path: "/{projectId}/audits/{auditId}/cancel", Method: "POST", Handler: e.cancelAudit, Permissions: []string{api.AUDITS}, AuditTrail: "cancel_audit"},
		{Path: "/{projectId}/audits/{auditId}/rerun", Method: "POST", Handler: e.rerunAudit, Permissions: []string{api.AUDITS}, AuditTrail: "rerun_audit"},
		{Path: "/{projectId}/audits/{auditId}/report", Method: "GET", Handler: e.getReport, Permissions: []string{api.AUDITS}, AuditTrail: api.DoNotTrack},
		{Path: "/{projectId}/audits/{auditId}/artifacts/{kind}", Method: "GET", Handler: e.getArtifact, Permissions: []string{api.AUDITS}, AuditTrail: api.DoNotTrack},
	}
}

func (e *handlersImpl) listAudits(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, ok := e.projectID(w, r, start)
	if !ok {
		return
	}
	res, err := e.store.List(pid, audits.ParseListParams(r.URL.Query()))
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	decorate(api.GetUser(r), res.Items...)
	e.ok(w, r, start, res)
}

// auditCounts takes the list's query string, so the badges follow the same
// search and date range as the table under them.
func (e *handlersImpl) auditCounts(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, ok := e.projectID(w, r, start)
	if !ok {
		return
	}
	res, err := e.store.Counts(pid, audits.ParseListParams(r.URL.Query()))
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.ok(w, r, start, res)
}

func (e *handlersImpl) estimateAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, ok := e.projectID(w, r, start)
	if !ok {
		return
	}
	var req audits.CreateRequest
	if !e.decode(w, r, start, &req) {
		return
	}
	if err := audits.ValidateCreate(&req); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	user := api.GetUser(r)
	if user == nil {
		e.fail(w, r, start, errCode(errNoUser), errNoUser)
		return
	}
	_, est, err := e.estimator.Resolve(r.Context(), pid, user.ID, &req)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.ok(w, r, start, est)
}

func (e *handlersImpl) createAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, ok := e.projectID(w, r, start)
	if !ok {
		return
	}
	var req audits.CreateRequest
	if !e.decode(w, r, start, &req) {
		return
	}
	if err := audits.ValidateCreate(&req); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	// api.GetUser(r) is nil-guarded here (and in rerunAudit) as a defensive
	// backstop: audits routes are permission-gated and must never be added to
	// the auth layer's publicEndpoints allowlist — an API-key request on an
	// allowlisted path sets tenantData but never userData, and also bypasses
	// the permissions middleware that otherwise guarantees a non-nil user by
	// this point. That invariant is real but enforced elsewhere, so a nil
	// user here fails the request instead of panicking.
	user := api.GetUser(r)
	if user == nil {
		e.fail(w, r, start, errCode(errNoUser), errNoUser)
		return
	}
	resolved, _, err := e.estimator.Resolve(r.Context(), pid, user.ID, &req)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	if err := rejectZeroMatch(resolved); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	a, err := e.store.Create(pid, user.ID, &req, resolved)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.runner.Start(pid, a)
	decorate(user, a)
	e.ok(w, r, start, a)
}

func (e *handlersImpl) getAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	a, err := e.store.Get(pid, id)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	decorate(api.GetUser(r), a)
	e.ok(w, r, start, a.Detail())
}

func (e *handlersImpl) patchAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	body, err := api.ReadBody(e.log, w, r, e.jsonSizeLimit)
	if err != nil {
		e.fail(w, r, start, http.StatusRequestEntityTooLarge, err)
		return
	}
	// Decoded twice: once as a field map to catch an attempt to edit an
	// immutable field, once into the typed patch.
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(body, &raw); err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return
	}
	var req audits.PatchRequest
	if err := json.Unmarshal(body, &req); err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return
	}
	if err := audits.ValidatePatch(&req, raw); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	u, cur, err := e.authorizeAudit(r, pid, id)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	if req.ChangesRecipients() {
		// Once the audit has finished, its email has been sent or never will be.
		if cur.Status != audits.StatusQueued && cur.Status != audits.StatusRunning {
			err := fmt.Errorf("%w: the audit is %s; its email recipients can change only while it is queued or running",
				audits.ErrInvalidStatusTransition, cur.Status)
			e.fail(w, r, start, errCode(err), err)
			return
		}
		if req.NotifyUserIDs != nil {
			ids, err := e.estimator.Recipients(pid, cur.UserID, *req.NotifyUserIDs, false)
			if err != nil {
				e.fail(w, r, start, errCode(err), err)
				return
			}
			req.NotifyUserIDs = &ids
		}
	}
	a, err := e.store.Patch(pid, id, &req)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	decorate(u, a)
	e.ok(w, r, start, a)
}

func (e *handlersImpl) deleteAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	if _, err := e.authorize(r, pid, id); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	if err := e.store.Delete(pid, id); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.ok(w, r, start, map[string]string{"auditId": id})
}

func (e *handlersImpl) cancelAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	u, err := e.authorize(r, pid, id)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	a, err := e.store.Transition(pid, id, audits.StatusCancelled)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	decorate(u, a)
	e.ok(w, r, start, a)
}

// rerunAudit clones the original's configuration into a new audit. The original
// is left alone: a finished audit is a dated artifact. Anyone who can see the
// audit may rerun it — the copy belongs to the caller, so it changes nothing
// the original's creator owns.
func (e *handlersImpl) rerunAudit(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	// An optional body picks the rerun's email recipients; without one the
	// original's are copied, minus anyone who can no longer receive them.
	var body struct {
		NotifyUserIDs *[]uint64 `json:"notifyUserIds"`
	}
	raw, err := api.ReadBody(e.log, w, r, e.jsonSizeLimit)
	if err != nil {
		e.fail(w, r, start, http.StatusRequestEntityTooLarge, err)
		return
	}
	if len(bytes.TrimSpace(raw)) > 0 {
		if err := json.Unmarshal(raw, &body); err != nil {
			e.fail(w, r, start, http.StatusBadRequest, err)
			return
		}
	}
	src, err := e.store.Get(pid, id)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	// One run of a configuration at a time: a rerun while the original is still
	// queued or running would only produce the same report twice.
	if src.Status == audits.StatusQueued || src.Status == audits.StatusRunning {
		err := fmt.Errorf("%w: the audit is still %s; cancel it or wait for it to finish before rerunning",
			audits.ErrInvalidStatusTransition, src.Status)
		e.fail(w, r, start, errCode(err), err)
		return
	}
	// Name is left empty when the source name looks auto-generated, so Create
	// regenerates it against the current month instead of copying a stale
	// label (e.g. an August rerun of "Full traffic — July 2026" should not
	// still say July). The schema does not distinguish a generated name from
	// a user-typed one, so this is a best-effort heuristic: it compares the
	// stored name against what GeneratedName would have produced for this
	// audit's own segment/period/createdAt. A user who happens to type
	// exactly that string is the one false positive this accepts.
	name := src.Name
	if name == audits.GeneratedName(src.SegmentName, src.PeriodDays, src.CreatedAt) {
		name = ""
	}
	req := &audits.CreateRequest{
		Name:       name,
		SegmentID:  src.SegmentID,
		SegmentIDs: segmentIDs(src.Segments),
		Frozen:     src.Segments,
		Chapters:   src.TypeInputs.Chapters,
		Filter:     src.Filter,
		PeriodDays: src.PeriodDays,
		// The REQUESTED sample size, not the (possibly clamped) effective one:
		// rebuilding from src.SampleSize would permanently 400 any audit whose
		// segment matched fewer sessions than was originally asked for, since
		// the clamped value need not be one of the enum's allowed sizes.
		SampleSize:          src.RequestedSampleSize,
		NotifyUserIDs:       append([]uint64(nil), src.NotifyUserIDs...),
		KeepValidRecipients: true,
		// The same report as the original. An audit made before types existed
		// has none and gets one inferred, like a new audit without a choice.
		Type:   src.ReportType,
		Inputs: &src.TypeInputs,
	}
	if body.NotifyUserIDs != nil {
		req.NotifyUserIDs, req.KeepValidRecipients = *body.NotifyUserIDs, false
	}
	if req.Type == "" {
		// An empty type now means Analytics, so the scope's inferred type is made
		// explicit here to keep such an audit the report it was.
		req.Type, _ = audits.InferReportType(src.SegmentID, src.Filter)
	}
	// A custom range keeps its stored window; a preset is recomputed from now.
	if src.PeriodCustom && src.PeriodStart != nil && src.PeriodEnd != nil {
		req.Custom = &audits.CustomRange{
			From: src.PeriodStart.UTC().Format("2006-01-02"),
			To:   src.PeriodEnd.UTC().Add(-time.Nanosecond).Format("2006-01-02"),
		}
		req.Window = &audits.PeriodWindow{Start: *src.PeriodStart, End: *src.PeriodEnd, Days: src.PeriodDays, Custom: true}
	}
	// Validate the rebuilt request like createAudit and estimateAudit do: a
	// stored audit's config was legal when created, but enums (or maxNameLen)
	// can narrow later, and store.Create would otherwise persist a config the
	// API would refuse to create directly. Only the withdrawn 90-day period
	// is still accepted here.
	if err := audits.ValidateRerun(req); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	resolved, _, err := e.estimator.Resolve(r.Context(), pid, src.UserID, req)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	if err := rejectZeroMatch(resolved); err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	user := api.GetUser(r)
	if user == nil {
		e.fail(w, r, start, errCode(errNoUser), errNoUser)
		return
	}
	a, err := e.store.Create(pid, user.ID, req, resolved)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.runner.Start(pid, a)
	decorate(user, a)
	e.ok(w, r, start, a)
}

func (e *handlersImpl) getReport(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	rep, err := e.store.Report(pid, id)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	e.ok(w, r, start, rep)
}

// ArtifactLink is the artifacts route's response: a presigned URL the browser
// follows directly, so the file never streams through the API.
type ArtifactLink struct {
	URL       string `json:"url"`
	ExpiresIn int    `json:"expiresIn"`
}

// presignTTL mirrors the expiry objectstorage applies to every presigned GET.
const presignTTL = 15 * time.Minute

func (e *handlersImpl) getArtifact(w http.ResponseWriter, r *http.Request) {
	start := time.Now()
	pid, id, ok := e.ids(w, r, start)
	if !ok {
		return
	}
	raw, err := api.GetPathParam(r, "kind", api.ParseString)
	if err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return
	}
	kind, ok := audits.ParseArtifactKind(raw)
	if !ok {
		err := fmt.Errorf("%w: unknown artifact kind %q", audits.ErrInvalidConfig, raw)
		e.fail(w, r, start, errCode(err), err)
		return
	}
	key, err := e.store.ArtifactKey(pid, id, kind)
	if err != nil {
		e.fail(w, r, start, errCode(err), err)
		return
	}
	// A stored key with no bucket to resolve it against is a deployment
	// mistake, not a missing file: say so rather than 404.
	if e.presigner == nil || e.bucket == "" {
		e.fail(w, r, start, http.StatusInternalServerError, errors.New("audit artifact storage is not configured (AUDITS_BUCKET)"))
		return
	}
	url, err := e.presigner.GetPreSignedDownloadUrlFromBucket(e.bucket, key)
	if err != nil {
		e.fail(w, r, start, http.StatusInternalServerError, fmt.Errorf("presign audit artifact: %w", err))
		return
	}
	e.ok(w, r, start, ArtifactLink{URL: url, ExpiresIn: int(presignTTL.Seconds())})
}

// --- helpers ---

// errNoUser fails a request that reached a handler without an authenticated
// user; see createAudit for why that is guarded rather than assumed.
var errNoUser = errors.New("no authenticated user")

// canEdit reports whether u may rename, delete or cancel a: its creator, or a
// project admin or owner, so an audit is not orphaned when its creator leaves.
func canEdit(u *user.User, a *audits.Audit) bool {
	return u != nil && a != nil && (u.ID == a.UserID || u.IsAdmin())
}

// decorate sets the per-caller CanEdit flag the list row uses to decide
// whether to show its "…" menu.
func decorate(u *user.User, items ...*audits.Audit) {
	for _, a := range items {
		if a != nil {
			a.CanEdit = canEdit(u, a)
		}
	}
}

// authorize loads the audit and checks the caller may change it. The creator
// is fixed at create time, so checking before the write cannot race with a
// change of owner.
func (e *handlersImpl) authorize(r *http.Request, pid int, id string) (*user.User, error) {
	u, _, err := e.authorizeAudit(r, pid, id)
	return u, err
}

// authorizeAudit is authorize that also returns the audit as it was read.
func (e *handlersImpl) authorizeAudit(r *http.Request, pid int, id string) (*user.User, *audits.Audit, error) {
	u := api.GetUser(r)
	if u == nil {
		return nil, nil, errNoUser
	}
	a, err := e.store.Get(pid, id)
	if err != nil {
		return nil, nil, err
	}
	if !canEdit(u, a) {
		return nil, nil, audits.ErrForbidden
	}
	return u, a, nil
}

func (e *handlersImpl) projectID(w http.ResponseWriter, r *http.Request, start time.Time) (int, bool) {
	id, err := api.GetPathParam(r, "projectId", api.ParseInt)
	if err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return 0, false
	}
	return id, true
}

func (e *handlersImpl) ids(w http.ResponseWriter, r *http.Request, start time.Time) (int, string, bool) {
	pid, ok := e.projectID(w, r, start)
	if !ok {
		return 0, "", false
	}
	auditID, err := api.GetPathParam(r, "auditId", api.ParseString)
	if err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return 0, "", false
	}
	// audit_id is a uuid column: a non-uuid path param would otherwise fail at
	// pgx encode time with a non-ErrNoRows error, turning a bad id into a 500
	// instead of a 404.
	if _, err := uuid.Parse(auditID); err != nil {
		e.fail(w, r, start, errCode(audits.ErrAuditNotFound), audits.ErrAuditNotFound)
		return 0, "", false
	}
	return pid, auditID, true
}

// segmentIDs lists the ids of a segments-mode audit's segments, for a rerun.
func segmentIDs(segs []audits.AuditSegment) []string {
	var ids []string
	for _, s := range segs {
		ids = append(ids, s.ID)
	}
	return ids
}

// rejectZeroMatch refuses to create an audit whose segment matched zero
// sessions over the selected period. A nil MatchedSessions (no estimate could
// be produced) is a different, still-allowed case: it must not be conflated
// with a produced count that happens to be zero, or "the count timed out"
// would start rejecting requests the same way "definitely no traffic" does.
func rejectZeroMatch(resolved audits.ResolvedConfig) error {
	if resolved.MatchedSessions != nil && *resolved.MatchedSessions == 0 {
		return fmt.Errorf("%w: no sessions match this audit's filters over the selected period", audits.ErrInvalidConfig)
	}
	return nil
}

func (e *handlersImpl) decode(w http.ResponseWriter, r *http.Request, start time.Time, dst interface{}) bool {
	body, err := api.ReadBody(e.log, w, r, e.jsonSizeLimit)
	if err != nil {
		e.fail(w, r, start, http.StatusRequestEntityTooLarge, err)
		return false
	}
	if err := json.Unmarshal(body, dst); err != nil {
		e.fail(w, r, start, http.StatusBadRequest, err)
		return false
	}
	return true
}

func (e *handlersImpl) fail(w http.ResponseWriter, r *http.Request, start time.Time, code int, err error) {
	e.responser.ResponseWithError(e.log, r.Context(), w, code, err, start, r.URL.Path, 0)
}

func (e *handlersImpl) ok(w http.ResponseWriter, r *http.Request, start time.Time, body interface{}) {
	e.responser.ResponseWithJSON(e.log, r.Context(), w, body, start, r.URL.Path, 0)
}

// errCode maps package sentinels to HTTP status codes.
func errCode(err error) int {
	switch {
	case errors.Is(err, errNoUser):
		return http.StatusUnauthorized
	case errors.Is(err, audits.ErrForbidden):
		return http.StatusForbidden
	case errors.Is(err, audits.ErrAuditNotFound), errors.Is(err, audits.ErrArtifactNotFound):
		return http.StatusNotFound
	case errors.Is(err, audits.ErrReportNotReady), errors.Is(err, audits.ErrInvalidStatusTransition):
		return http.StatusConflict
	case errors.Is(err, audits.ErrInvalidConfig), errors.Is(err, audits.ErrImmutableField):
		return http.StatusBadRequest
	default:
		return http.StatusInternalServerError
	}
}
