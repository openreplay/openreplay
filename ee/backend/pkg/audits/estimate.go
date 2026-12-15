package audits

import (
	"context"
	"fmt"
	"strings"
	"time"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
)

// countTimeout bounds the estimate. The modal blocks on this call, and a slow
// count is worth abandoning: "no estimate" is an honest answer, a hung request
// is not.
const countTimeout = 10 * time.Second

// Counter counts sessions matching a search request. Satisfied by the existing
// analytics search service; declared narrowly here so the estimator can be
// tested without one.
type Counter interface {
	GetCounts(ctx context.Context, projectId int, req *analyticsmodel.SessionsSearchRequest) (sessions, users int64, err error)
}

// UnionCounter counts the sessions matching any of several search requests,
// each session once: an audit over several segments. The search service has
// it; with a Counter that lacks it, a several-segment audit has no estimate.
type UnionCounter interface {
	GetUnionCounts(ctx context.Context, projectId int, reqs []*analyticsmodel.SessionsSearchRequest) (sessions, users int64, err error)
}

// Segments reads a saved search. Satisfied by the saved-searches service.
type Segments interface {
	Get(projectID int, userID uint64, searchID string) (*analyticsmodel.SavedSearch, error)
}

// ProjectAI says whether a project may use AI report sections. Satisfied by
// NewProjectAI, which reads public.projects.melonade.
type ProjectAI interface {
	AIAvailable(projectID int) (bool, error)
}

type projectAI struct{ conn pool.Pool }

// NewProjectAI reads a project's AI access from its row. An unknown project has none.
func NewProjectAI(conn pool.Pool) ProjectAI { return &projectAI{conn: conn} }

func (p *projectAI) AIAvailable(projectID int) (bool, error) {
	var ok bool
	err := p.conn.QueryRow(`SELECT melonade FROM public.projects WHERE project_id=$1 AND deleted_at IS NULL`, projectID).Scan(&ok)
	if err != nil {
		if isNoRows(err) {
			return false, nil
		}
		return false, fmt.Errorf("read project ai access: %w", err)
	}
	return ok, nil
}

// Estimate is what the New audit modal shows before the audit exists:
// "~8,140 sessions (~14% of traffic) in the last 90 days — the agent reads
// 2,000". MatchedSessions is nil, never zero, when the count could not be
// produced: zero would read as "no traffic".
//
// ReportType is the report the audit will produce, so the modal can say so
// before the audit exists: the caller's choice, or the type inferred from the
// scope when none was chosen. In segments mode the scope is the sessions in
// any of the segments: MatchedSessions counts each of them once, and Segments
// carries each segment's own counts.
type Estimate struct {
	MatchedSessions *int       `json:"matchedSessions"`
	MatchedUsers    *int       `json:"matchedUsers"`
	TrafficPct      *float64   `json:"trafficPct"`
	PeriodDays      int        `json:"periodDays"`
	PeriodStart     time.Time  `json:"periodStart"`
	PeriodEnd       time.Time  `json:"periodEnd"`
	SampleSize      int        `json:"sampleSize"`
	ReportType      ReportType `json:"reportType"`
	// UsesAI is whether the report will send a sample of sessions to a model;
	// SampleSize only matters when it does.
	UsesAI bool `json:"usesAI"`
	// AIAvailable is whether the project may use AI sections at all, and
	// Chapters the chapters the report will have.
	AIAvailable bool              `json:"aiAvailable"`
	Chapters    []string          `json:"chapters"`
	Segments    []SegmentEstimate `json:"segments"`
}

// SegmentEstimate is one chosen segment counted over the audit's window. The
// counts are nil when they could not be produced.
type SegmentEstimate struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Sessions *int   `json:"sessions"`
	Users    *int   `json:"users"`
}

type Estimator struct {
	log      logger.Logger
	counter  Counter
	segments Segments
	ai       ProjectAI
	noAI     bool
	members  Members
	now      func() time.Time
}

func NewEstimator(log logger.Logger, counter Counter, segments Segments) *Estimator {
	return &Estimator{log: log, counter: counter, segments: segments, now: time.Now}
}

// WithAI sets where a project's AI access is read from. Without it no project
// has AI access.
func (e *Estimator) WithAI(ai ProjectAI) *Estimator {
	e.ai = ai
	return e
}

func (e *Estimator) WithoutAI() *Estimator {
	e.ai, e.noAI = nil, true
	return e
}

// WithMembers sets who may be emailed a report. Without it only the caller
// can be a recipient.
func (e *Estimator) WithMembers(m Members) *Estimator {
	e.members = m
	return e
}

// Recipients checks an audit's email list. self (the user the request acts
// for) is always allowed: the route's permission check already covers them.
// Anyone else must pass Members. keepValid drops the others instead of failing,
// for a rerun's copied list. The order of ids is kept.
func (e *Estimator) Recipients(projectID int, self uint64, ids []uint64, keepValid bool) ([]uint64, error) {
	out := make([]uint64, 0, len(ids))
	var others []uint64
	for _, id := range ids {
		if id != self {
			others = append(others, id)
		}
	}
	allowed := map[uint64]bool{}
	if len(others) > 0 && e.members != nil {
		var err error
		if allowed, err = e.members.Allowed(projectID, others); err != nil {
			return nil, err
		}
	}
	var refused []string
	for _, id := range ids {
		switch {
		case id == self || allowed[id]:
			out = append(out, id)
		case !keepValid:
			refused = append(refused, fmt.Sprint(id))
		}
	}
	if len(refused) > 0 {
		return nil, fmt.Errorf("%w: notifyUserIds %s cannot receive this project's audits", ErrInvalidConfig, strings.Join(refused, ", "))
	}
	return out, nil
}

// WithClock replaces the clock the period window is computed from.
func (e *Estimator) WithClock(now func() time.Time) *Estimator {
	e.now = now
	return e
}

// Resolve turns a create request into the configuration that will be stored,
// plus the estimate shown to the user.
//
// The saved-search session counts cannot be reused: they are measured over a
// fixed rolling window (7 days), while an audit has its own window. So every
// count is taken here over exactly that window.
func (e *Estimator) Resolve(ctx context.Context, projectID int, userID uint64, req *CreateRequest) (ResolvedConfig, Estimate, error) {
	req.normalize()
	if req.SampleSize == 0 && req.Type == TypeAnalytics {
		req.SampleSize = DefaultAnalyticsSample
	}
	out := ResolvedConfig{
		Filter:              analyticsmodel.FilterGroup{Filters: append([]analyticsmodel.Filter(nil), req.Filter.Filters...), EventsOrder: req.Filter.EventsOrder},
		SampleSize:          req.SampleSize,
		RequestedSampleSize: req.SampleSize,
	}
	// Nobody is emailed unless asked. The list wins; without one, the legacy
	// notify: true means the creator alone.
	ids := req.NotifyUserIDs
	if ids == nil && req.Notify != nil && *req.Notify {
		ids = []uint64{userID}
	}
	recipients, err := e.Recipients(projectID, userID, ids, req.KeepValidRecipients)
	if err != nil {
		return out, Estimate{}, err
	}
	out.NotifyUserIDs, out.Notify = recipients, len(recipients) > 0

	win, err := e.window(req)
	if err != nil {
		return out, Estimate{}, err
	}
	out.PeriodDays, out.PeriodStart, out.PeriodEnd, out.PeriodCustom = win.Days, win.Start, win.End, win.Custom

	ai := false
	if e.ai != nil {
		if ai, err = e.ai.AIAvailable(projectID); err != nil {
			return out, Estimate{}, err
		}
	}

	if req.SegmentID != "" {
		if e.segments == nil {
			return out, Estimate{}, fmt.Errorf("%w: segments are unavailable", ErrInvalidConfig)
		}
		seg, err := e.segments.Get(projectID, userID, req.SegmentID)
		if err != nil || seg == nil {
			return out, Estimate{}, fmt.Errorf("%w: unknown segment %s", ErrInvalidConfig, req.SegmentID)
		}
		if seg.Name != nil {
			out.SegmentName = *seg.Name
		}
		// The segment prefills; filters sent explicitly win, matching how the
		// modal reads (picking a segment fills the box, the box is the input).
		if len(out.Filter.Filters) == 0 {
			out.Filter = analyticsmodel.FilterGroup{
				Filters:     append([]analyticsmodel.Filter(nil), seg.Data.Filters...),
				EventsOrder: analyticsmodel.EventOrder(seg.Data.EventsOrder),
			}
		}
	}

	// Segments mode: the audit reads the sessions in any of the chosen
	// segments, frozen here so a later edit or deletion of a saved search
	// changes nothing. Each id is read as the caller, so a private segment of
	// someone else is as unknown as a deleted one. A rerun brings the segments
	// its audit froze and reads none of them again.
	for _, s := range req.Frozen {
		out.Segments = append(out.Segments, AuditSegment{ID: s.ID, Name: s.Name, Filter: analyticsmodel.FilterGroup{
			Filters:     append([]analyticsmodel.Filter(nil), s.Filter.Filters...),
			EventsOrder: s.Filter.EventsOrder,
		}})
	}
	for _, id := range req.SegmentIDs {
		if len(req.Frozen) > 0 {
			break // a rerun: the frozen segments above are the audit's
		}
		if e.segments == nil {
			return out, Estimate{}, fmt.Errorf("%w: segments are unavailable", ErrInvalidConfig)
		}
		seg, err := e.segments.Get(projectID, userID, id)
		if err != nil || seg == nil {
			return out, Estimate{}, fmt.Errorf("%w: unknown segment %s", ErrInvalidConfig, id)
		}
		name := "Untitled segment"
		if seg.Name != nil && *seg.Name != "" {
			name = *seg.Name
		}
		out.Segments = append(out.Segments, AuditSegment{ID: id, Name: name, Filter: analyticsmodel.FilterGroup{
			Filters:     append([]analyticsmodel.Filter(nil), seg.Data.Filters...),
			EventsOrder: analyticsmodel.EventOrder(seg.Data.EventsOrder),
		}})
	}
	if len(out.Segments) > 0 {
		names := make([]string, len(out.Segments))
		for i, s := range out.Segments {
			names[i] = s.Name
		}
		out.SegmentName = strings.Join(names, ", ")
	}

	out.ReportType, out.TypeInputs = resolveReportType(req.Type, req.Inputs, req.SegmentID, out.Filter)
	chapters, err := resolveChapters(out.ReportType, req.Chapters, &out.TypeInputs, ai)
	if err != nil {
		return out, Estimate{}, err
	}
	if e.noAI {
		if err := requireNoAI(out.ReportType, &out.TypeInputs); err != nil {
			return out, Estimate{}, err
		}
	}

	est := Estimate{PeriodDays: win.Days, PeriodStart: win.Start, PeriodEnd: win.End, SampleSize: req.SampleSize,
		ReportType: out.ReportType, UsesAI: UsesAI(out.ReportType, &out.TypeInputs), AIAvailable: ai,
		Chapters: chapters, Segments: []SegmentEstimate{}}
	for _, s := range out.Segments {
		se := SegmentEstimate{ID: s.ID, Name: s.Name}
		if sessions, users, ok := e.count(ctx, projectID, win, s.Filter); ok {
			ss, uu := int(sessions), int(users)
			se.Sessions, se.Users = &ss, &uu
		}
		est.Segments = append(est.Segments, se)
	}

	matched, users, ok := e.scopeCount(ctx, projectID, win, out, est.Segments)
	if !ok {
		// No estimate. The audit is still creatable; matched_sessions stays null
		// and the report header will omit the "of N matching" clause.
		return out, est, nil
	}

	m, u := int(matched), int(users)
	out.MatchedSessions, out.MatchedUsers = &m, &u
	est.MatchedSessions, est.MatchedUsers = &m, &u
	if out.SampleSize > m || (out.ReportType == TypeAnalytics && !est.UsesAI) {
		// Clamped to what matched; and an Analytics report with no AI section
		// samples nothing: its data sections count every session in scope, so
		// its sample is all of them (the progress bar and sample share follow).
		out.SampleSize = m
	}
	est.SampleSize = out.SampleSize

	if len(out.Filter.Filters) == 0 && len(out.Segments) == 0 {
		// The scope is all traffic, so the share is whole by definition.
		if matched > 0 {
			pct := 100.0
			est.TrafficPct = &pct
		}
	} else if total, _, ok := e.count(ctx, projectID, win, analyticsmodel.FilterGroup{}); ok && total > 0 {
		pct := float64(matched) * 100 / float64(total)
		est.TrafficPct = &pct
	}
	return out, est, nil
}

// window is the period the audit reads: the one a rerun carries over, else
// computed from the request at the estimator's clock.
func (e *Estimator) window(req *CreateRequest) (PeriodWindow, error) {
	if req.Window != nil {
		return *req.Window, nil
	}
	return ComputeWindow(req.PeriodDays, req.Custom, e.now())
}

// resolveChapters settles an Analytics report's chapters and sets in.Chapters
// and in.Sections from them. Naming none means every chapter the project may
// use, unless sections were chosen directly (older audits and callers), which
// are kept as they are. Other report types have no chapters.
func resolveChapters(t ReportType, chosen []string, in *TypeInputs, ai bool) ([]string, error) {
	if t != TypeAnalytics {
		return []string{}, nil
	}
	if len(chosen) == 0 && len(in.Sections) > 0 {
		in.Chapters = nil
		return ChaptersOf(in.Sections), nil
	}
	chapters := sortChapters(chosen)
	if len(chapters) == 0 {
		chapters = ChaptersFor(ai)
	}
	for _, c := range chapters {
		if c == "journeys" && !ai {
			return nil, ErrJourneysNeedAI
		}
	}
	in.Chapters = chapters
	in.Sections = ExpandChapters(chapters, ai)
	return chapters, nil
}

// scopeCount counts the sessions the audit reads: the filter's, or in
// segments mode those in any of the segments, each once. One segment is its
// own count, already taken for the estimate's segments.
func (e *Estimator) scopeCount(ctx context.Context, projectID int, win PeriodWindow, out ResolvedConfig, segs []SegmentEstimate) (sessions, users int64, ok bool) {
	switch {
	case len(out.Segments) == 0:
		return e.count(ctx, projectID, win, out.Filter)
	case len(out.Segments) == 1:
		if len(segs) != 1 || segs[0].Sessions == nil || segs[0].Users == nil {
			return 0, 0, false
		}
		return int64(*segs[0].Sessions), int64(*segs[0].Users), true
	}
	uc, can := e.counter.(UnionCounter)
	if !can {
		return 0, 0, false
	}
	reqs := make([]*analyticsmodel.SessionsSearchRequest, 0, len(out.Segments))
	for _, s := range out.Segments {
		reqs = append(reqs, searchRequest(win, s.Filter))
	}
	qctx, cancel := context.WithTimeout(ctx, countTimeout)
	defer cancel()

	sessions, users, err := uc.GetUnionCounts(qctx, projectID, reqs)
	if err != nil {
		e.log.Warn(ctx, "audit estimate union count: %.200s", err)
		return 0, 0, false
	}
	return sessions, users, true
}

func searchRequest(win PeriodWindow, f analyticsmodel.FilterGroup) *analyticsmodel.SessionsSearchRequest {
	return &analyticsmodel.SessionsSearchRequest{
		Filters:     append([]analyticsmodel.Filter(nil), f.Filters...),
		EventsOrder: string(f.EventsOrder),
		StartDate:   win.Start.UnixMilli(),
		EndDate:     win.End.UnixMilli(),
	}
}

// count runs one bounded count over the audit's window. ok is false when the
// count could not be produced, which the caller must not confuse with zero.
func (e *Estimator) count(ctx context.Context, projectID int, win PeriodWindow, f analyticsmodel.FilterGroup) (sessions, users int64, ok bool) {
	if e.counter == nil {
		return 0, 0, false
	}
	qctx, cancel := context.WithTimeout(ctx, countTimeout)
	defer cancel()

	sessions, users, err := e.counter.GetCounts(qctx, projectID, searchRequest(win, f))
	if err != nil {
		e.log.Warn(ctx, "audit estimate count: %.200s", err)
		return 0, 0, false
	}
	return sessions, users, true
}
