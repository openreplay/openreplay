// Package audits stores and serves UX audits: a saved audit configuration
// (what to audit, over what period, at what sample size), its lifecycle, and
// the report an audit produces once it finishes.
//
// The agent that reads sessions does not exist yet. A stub Runner produces a
// sample report that satisfies the same typed contract the real agent will
// have to satisfy — see report.go.
package audits

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"strconv"
	"sync"
	"time"

	"github.com/go-playground/validator/v10"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
)

// Sentinel errors, mapped to HTTP status codes by the api package.
var (
	ErrAuditNotFound           = errors.New("audit not found")
	ErrReportNotReady          = errors.New("audit report is not ready")
	ErrInvalidStatusTransition = errors.New("invalid status transition")
	ErrInvalidConfig           = errors.New("invalid audit config")
	ErrImmutableField          = errors.New("audit config is immutable")
	ErrForbidden               = errors.New("only the audit's creator or a project admin can change it")
	ErrArtifactNotFound        = errors.New("audit artifact not found")
)

// Status is an audit's lifecycle state.
type Status string

const (
	StatusQueued    Status = "queued"
	StatusRunning   Status = "running"
	StatusReady     Status = "ready"
	StatusFailed    Status = "failed"
	StatusCancelled Status = "cancelled"
)

// transitions is the whole status machine. Terminal states have no entry:
// a finished audit is a dated artifact and never moves again — a re-run
// creates a new audit rather than reviving this one.
var transitions = map[Status][]Status{
	StatusQueued:  {StatusRunning, StatusCancelled, StatusFailed},
	StatusRunning: {StatusReady, StatusFailed, StatusCancelled},
}

// CanTransition reports whether from -> to is legal.
func CanTransition(from, to Status) bool {
	for _, s := range transitions[from] {
		if s == to {
			return true
		}
	}
	return false
}

// IsStatus reports whether s is one of the five known statuses. Used to reject
// a bogus ?status= filter rather than silently returning an empty list.
func IsStatus(s Status) bool {
	switch s {
	case StatusQueued, StatusRunning, StatusReady, StatusFailed, StatusCancelled:
		return true
	}
	return false
}

// The modal offers a fixed set of periods and sample sizes. They are enums
// rather than free integers so a finished report's header ("2,000 sessions read
// from 8,140 matching") always describes a shape the product actually offers.
var (
	// 1 is the rolling last 24 hours. 90 is no longer offered, but audits made
	// with it can still be rerun (see ValidateRerun).
	allowedPeriods = []int{1, 7, 30}
	rerunPeriods   = []int{1, 7, 30, 90}
	// DefaultPeriodDays is used when a request names neither periodDays nor a custom range.
	DefaultPeriodDays = 7
	allowedSamples    = []int{500, 1000, 2000, 5000, 10000}
	// DefaultAnalyticsSample is the sample an Analytics report's AI sections read when the
	// request names none.
	DefaultAnalyticsSample = 500
)

const (
	maxNameLen = 255
	// maxSegments caps the saved segments a segments-mode audit reads.
	maxSegments = 3
	// maxCustomDays caps a custom range, inclusive of both ends.
	maxCustomDays = 30
	// maxRecipients caps the users an audit emails when its report is ready.
	maxRecipients = 20
)

// CreateRequest is the New audit modal's payload.
//
// SegmentID is a starting point only: the caller's chosen segment is resolved
// into Filter at create time and only the resolved group is stored, so a later
// edit to the segment cannot retroactively change what an old report claims.
//
// Type is the report the audit produces (see ReportTypes); empty means the
// Analytics report. Inputs carries what the type needs beyond the scope: a
// flow's steps, a goal, features, focus pages, a split date.
//
// The scope is either full traffic (optionally narrowed by Filter) or, in
// segments mode, SegmentIDs: 1-3 saved segments, and the audit reads the
// sessions in any of them. The two cannot be combined. Chapters (the "sections" key of the body) pick the
// report's chapters; Resolve expands them into the engine's section keys.
//
// Custom, when present, wins over PeriodDays. Window and Frozen are not part of
// the body: a rerun of a custom range sets Window so the stored start and end
// are kept, and a rerun in segments mode sets Frozen so the segments are the
// ones frozen at create time, even if a segment was edited, deleted or made
// private since.
type CreateRequest struct {
	Name       string                     `json:"name"`
	SegmentID  string                     `json:"segmentId"`
	SegmentIDs []string                   `json:"segmentIds"`
	Filter     analyticsmodel.FilterGroup `json:"filter"`
	PeriodDays int                        `json:"periodDays"`
	Custom     *CustomRange               `json:"custom"`
	Chapters   []string                   `json:"sections"`
	SampleSize int                        `json:"sampleSize"`
	Notify     *bool                      `json:"notify"`
	// NotifyUserIDs are the users emailed when the report is ready (optional,
	// at most maxRecipients, distinct). Each must be able to open the project
	// and, on an enterprise plan, have the AUDITS permission. Without it, the
	// legacy notify: true emails the creator alone.
	NotifyUserIDs []uint64       `json:"notifyUserIds"`
	Type          ReportType     `json:"type"`
	Inputs        *TypeInputs    `json:"inputs"`
	Window        *PeriodWindow  `json:"-"`
	Frozen        []AuditSegment `json:"-"`
	// KeepValidRecipients drops recipients who can no longer receive the email
	// instead of refusing the request: a rerun copies its audit's list, and a
	// user who left since must not make the rerun fail.
	KeepValidRecipients bool `json:"-"`
}

// CustomRange is a custom period as inclusive UTC days, "YYYY-MM-DD".
type CustomRange struct {
	From string `json:"from"`
	To   string `json:"to"`
}

// PeriodWindow is the span of sessions an audit reads, computed once at create
// time and stored so the report does not drift with the clock. Times are UTC.
// Days is the day count stored as period_days.
type PeriodWindow struct {
	Start  time.Time
	End    time.Time
	Days   int
	Custom bool
}

// ComputeWindow turns a period choice into the window it covers at now. One day
// is the rolling 24 hours up to now; 7 and 30 (and 90 on a rerun) are whole UTC
// days ending at the start of today; a custom range runs from its first
// midnight to the end of its last day, clamped to now when that day is today.
func ComputeWindow(periodDays int, custom *CustomRange, now time.Time) (PeriodWindow, error) {
	now = now.UTC()
	today := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, time.UTC)
	if custom != nil {
		from, err := time.Parse(splitDateFmt, custom.From)
		if err != nil {
			return PeriodWindow{}, fmt.Errorf("%w: custom.from must be a date like 2026-11-01", ErrInvalidConfig)
		}
		to, err := time.Parse(splitDateFmt, custom.To)
		if err != nil {
			return PeriodWindow{}, fmt.Errorf("%w: custom.to must be a date like 2026-11-14", ErrInvalidConfig)
		}
		if to.After(today) {
			return PeriodWindow{}, fmt.Errorf("%w: custom.to cannot be after today", ErrInvalidConfig)
		}
		if from.After(to) {
			return PeriodWindow{}, fmt.Errorf("%w: custom.from is after custom.to", ErrInvalidConfig)
		}
		days := int(to.Sub(from).Hours()/24) + 1
		if days > maxCustomDays {
			return PeriodWindow{}, fmt.Errorf("%w: a custom range covers at most %d days, got %d", ErrInvalidConfig, maxCustomDays, days)
		}
		end := to.AddDate(0, 0, 1)
		if end.After(now) {
			end = now
		}
		return PeriodWindow{Start: from, End: end, Days: days, Custom: true}, nil
	}
	if periodDays <= 0 {
		return PeriodWindow{}, fmt.Errorf("%w: periodDays must be positive", ErrInvalidConfig)
	}
	if periodDays == 1 {
		return PeriodWindow{Start: now.Add(-24 * time.Hour), End: now, Days: 1}, nil
	}
	return PeriodWindow{Start: today.AddDate(0, 0, -periodDays), End: today, Days: periodDays}, nil
}

// AuditSegment is one saved segment a segments-mode audit reads. It is frozen
// at create time: the name and filter group are copied, so editing
// the segment later cannot change what an old report claims. The filter is
// internal; the API shows only the id and name.
type AuditSegment struct {
	ID     string                     `json:"id"`
	Name   string                     `json:"name"`
	Filter analyticsmodel.FilterGroup `json:"-"`
}

// PatchRequest is the only mutable surface of an existing audit. The email
// recipients (NotifyUserIDs, or the legacy Notify flag) change only while the
// audit is queued or running: after that the email has been sent or never will be.
type PatchRequest struct {
	Name          *string   `json:"name"`
	Notify        *bool     `json:"notify"`
	NotifyUserIDs *[]uint64 `json:"notifyUserIds"`
}

// ChangesRecipients reports whether the patch touches who is emailed.
func (p *PatchRequest) ChangesRecipients() bool {
	return p.Notify != nil || p.NotifyUserIDs != nil
}

// Artifacts tells the UI which downloadable renderings exist: a flag is true
// once the producer has stored that file (see SetArtifact), and the file itself
// is fetched through the artifacts route. The list row renders the icon
// disabled while its flag is false.
type Artifacts struct {
	PDF    bool `json:"pdf"`
	Slides bool `json:"slides"`
	HTML   bool `json:"html"`
}

// Audit is one row of the audits list, and what create, patch, cancel and
// rerun return; the detail response is AuditDetail. The report itself is
// served separately: the list must not carry six reports' worth of jsonb.
type Audit struct {
	AuditID   string `json:"auditId"`
	ProjectID int    `json:"projectId"`
	UserID    uint64 `json:"userId"`
	// UserName is the creator's display name, joined from public.users so the
	// list's Created column needs no second lookup. The client shows "You"
	// when UserID is the viewer.
	UserName    string                     `json:"userName"`
	Name        string                     `json:"name"`
	SegmentID   string                     `json:"segmentId,omitempty"`
	SegmentName string                     `json:"segmentName,omitempty"`
	Filter      analyticsmodel.FilterGroup `json:"filter"`
	// Segments is set in segments mode (empty means full traffic): the saved
	// segments whose sessions the report reads.
	Segments []AuditSegment `json:"segments"`
	// ReportType is the report this audit produces, chosen at create time or
	// inferred from the scope; TypeInputs are its settings. The agent reads
	// both from the row. Empty only for audits created before types existed.
	ReportType ReportType `json:"reportType"`
	TypeInputs TypeInputs `json:"typeInputs"`
	PeriodDays int        `json:"periodDays"`
	// PeriodStart and PeriodEnd are the window the audit reads. Nil on audits
	// made before windows were stored, which read whole days back from today.
	PeriodStart  *time.Time `json:"periodStart"`
	PeriodEnd    *time.Time `json:"periodEnd"`
	PeriodCustom bool       `json:"periodCustom"`
	// Chapters are the report's chapters and AI says whether it uses AI sections.
	Chapters   []string `json:"chapters"`
	AI         bool     `json:"ai"`
	SampleSize int      `json:"sampleSize"`
	// RequestedSampleSize is the caller's original enum choice at create time,
	// kept distinct from the (possibly clamped) SampleSize above so a rerun can
	// rebuild a request that still passes ValidateCreate's enum check.
	RequestedSampleSize int  `json:"requestedSampleSize"`
	MatchedSessions     *int `json:"matchedSessions"`
	MatchedUsers        *int `json:"matchedUsers"`
	// SamplePct is SampleSize as a share of MatchedSessions — the list's
	// "~19%" Sample column. Nil when no estimate was available at create time.
	SamplePct *float64 `json:"samplePct"`
	// ProcessedSessions is how many of the SampleSize sessions the runner has
	// read so far; Progress is the same as a 0-100 percentage for the status
	// bar. A ready audit always reports 100.
	ProcessedSessions int    `json:"processedSessions"`
	Progress          int    `json:"progress"`
	Status            Status `json:"status"`
	Error             string `json:"error,omitempty"`
	Health            *int   `json:"health"`
	// Notify is whether anyone is emailed when the report is ready, that is
	// whether NotifyUserIDs has anyone in it.
	Notify        bool       `json:"notify"`
	NotifyUserIDs []uint64   `json:"notifyUserIds"`
	Artifacts     Artifacts  `json:"artifacts"`
	CreatedAt     time.Time  `json:"createdAt"`
	StartedAt     *time.Time `json:"startedAt,omitempty"`
	FinishedAt    *time.Time `json:"finishedAt,omitempty"`
	// CanEdit reports whether the caller may rename, delete or cancel this
	// audit (its creator or a project admin). It depends on who is asking, so
	// the handlers set it per request; the store always leaves it false.
	CanEdit bool `json:"canEdit"`
}

// AuditDetail is the detail response (GET /{projectId}/audits/{auditId}): only
// what the audits page reads. The run metadata the report job records stays in
// public.audits.metadata, and the sample sizes, report type, timings, health and
// recipients are left out.
type AuditDetail struct {
	AuditID         string                     `json:"auditId"`
	UserID          uint64                     `json:"userId"`
	UserName        string                     `json:"userName"`
	Name            string                     `json:"name"`
	SegmentID       string                     `json:"segmentId,omitempty"`
	SegmentName     string                     `json:"segmentName,omitempty"`
	Filter          analyticsmodel.FilterGroup `json:"filter"`
	Segments        []AuditSegment             `json:"segments"`
	TypeInputs      TypeInputs                 `json:"typeInputs"`
	PeriodDays      int                        `json:"periodDays"`
	PeriodStart     *time.Time                 `json:"periodStart"`
	PeriodEnd       *time.Time                 `json:"periodEnd"`
	Chapters        []string                   `json:"chapters"`
	AI              bool                       `json:"ai"`
	MatchedSessions *int                       `json:"matchedSessions"`
	MatchedUsers    *int                       `json:"matchedUsers"`
	Progress        int                        `json:"progress"`
	Status          Status                     `json:"status"`
	Error           string                     `json:"error,omitempty"`
	Artifacts       Artifacts                  `json:"artifacts"`
	CreatedAt       time.Time                  `json:"createdAt"`
	CanEdit         bool                       `json:"canEdit"`
}

// Detail is the audit as the detail response shows it.
func (a *Audit) Detail() *AuditDetail {
	return &AuditDetail{
		AuditID: a.AuditID, UserID: a.UserID, UserName: a.UserName, Name: a.Name,
		SegmentID: a.SegmentID, SegmentName: a.SegmentName, Filter: a.Filter, Segments: a.Segments,
		TypeInputs: a.TypeInputs, PeriodDays: a.PeriodDays, PeriodStart: a.PeriodStart, PeriodEnd: a.PeriodEnd,
		Chapters: a.Chapters, AI: a.AI, MatchedSessions: a.MatchedSessions, MatchedUsers: a.MatchedUsers,
		Progress: a.Progress, Status: a.Status, Error: a.Error, Artifacts: a.Artifacts,
		CreatedAt: a.CreatedAt, CanEdit: a.CanEdit,
	}
}

// progressOf derives the status-bar percentage. A running audit is held at 99
// until its report lands, so the bar never reads full while the row still
// says running.
func progressOf(status Status, processed, sample int) int {
	if status == StatusReady {
		return 100
	}
	if sample <= 0 || processed <= 0 {
		return 0
	}
	p := processed * 100 / sample
	if p > 99 {
		p = 99
	}
	return p
}

// samplePctOf is the share of matched sessions the audit reads. nil when the
// match count is unknown or zero, rather than a misleading 0% or +Inf.
func samplePctOf(sample int, matched *int) *float64 {
	if matched == nil || *matched <= 0 {
		return nil
	}
	pct := float64(sample) * 100 / float64(*matched)
	return &pct
}

// ListResult is the {items,total} envelope, matching browser tests.
type ListResult struct {
	Items []*Audit `json:"items"`
	Total int      `json:"total"`
}

// Counts backs the All / Running / Ready tab badges.
type Counts struct {
	All     int `json:"all"`
	Running int `json:"running"`
	Ready   int `json:"ready"`
}

const (
	defaultLimit = 50
	maxLimit     = 100
)

// ListParams holds the parsed list query string.
//
// Status is a comma-separated list, so the Running tab can ask for
// "queued,running" — the same pair its badge counts — without redefining what
// a single status means. StartDate and EndDate are epoch milliseconds bounding
// created_at (the "Past 30 days" picker); zero means unbounded.
type ListParams struct {
	Status string
	Search string
	// SegmentID keeps audits whose segments include it; "full" keeps those with
	// none. PeriodDays and UserID (the creator) are exact matches, and Chapters
	// is a comma list the audit must include every one of.
	SegmentID  string
	PeriodDays int
	UserID     uint64
	Chapters   string
	StartDate  int64
	EndDate    int64
	SortField  string
	SortOrder  string
	Limit      int
	Offset     int
}

// ParseListParams reads the list query string with safe defaults and clamping.
// An unknown sort field is not rejected here — the query builder validates it
// against its allow-list, since that is where the column names live.
func ParseListParams(q url.Values) ListParams {
	p := ListParams{
		Status:    q.Get("status"),
		Search:    q.Get("search"),
		SegmentID: q.Get("segmentId"),
		Chapters:  q.Get("chapters"),
		SortField: "created_at",
		SortOrder: "desc",
		Limit:     defaultLimit,
	}
	if v := q.Get("sortField"); v != "" {
		p.SortField = v
	}
	if v := q.Get("sortOrder"); v != "" {
		p.SortOrder = v
	}
	if n, err := strconv.Atoi(q.Get("periodDays")); err == nil && n > 0 {
		p.PeriodDays = n
	}
	if n, err := strconv.ParseUint(q.Get("userId"), 10, 64); err == nil && n > 0 {
		p.UserID = n
	}
	if n, err := strconv.ParseInt(q.Get("startDate"), 10, 64); err == nil && n > 0 {
		p.StartDate = n
	}
	if n, err := strconv.ParseInt(q.Get("endDate"), 10, 64); err == nil && n > 0 {
		p.EndDate = n
	}
	if n, err := strconv.Atoi(q.Get("limit")); err == nil && n > 0 {
		p.Limit = n
	}
	if p.Limit > maxLimit {
		p.Limit = maxLimit
	}
	if n, err := strconv.Atoi(q.Get("offset")); err == nil && n > 0 {
		p.Offset = n
	}
	return p
}

func allowed(v int, set []int) bool {
	for _, s := range set {
		if s == v {
			return true
		}
	}
	return false
}

// normalize applies the defaults a request leaves out: an empty type is the
// Analytics report, and no period is the default one.
func (req *CreateRequest) normalize() {
	if req.Type == "" {
		req.Type = TypeAnalytics
	}
	if req.PeriodDays == 0 && req.Custom == nil {
		req.PeriodDays = DefaultPeriodDays
	}
}

// ValidateCreate checks the enums and that the audit describes something.
func ValidateCreate(req *CreateRequest) error {
	return ValidateCreateAt(req, time.Now().UTC())
}

// ValidateCreateAt is ValidateCreate with the clock given, which a custom range
// is checked against.
func ValidateCreateAt(req *CreateRequest, now time.Time) error {
	return validateCreate(req, now, allowedPeriods)
}

// ValidateRerun validates a request rebuilt from a stored audit. It also
// accepts the 90-day period that audits made before it was withdrawn carry.
func ValidateRerun(req *CreateRequest) error {
	return validateCreate(req, time.Now().UTC(), rerunPeriods)
}

func validateCreate(req *CreateRequest, now time.Time, periods []int) error {
	if req == nil {
		return fmt.Errorf("%w: empty body", ErrInvalidConfig)
	}
	req.normalize()
	if len(req.Name) > maxNameLen {
		return fmt.Errorf("%w: name longer than %d characters", ErrInvalidConfig, maxNameLen)
	}
	if req.Custom != nil {
		// The custom range wins; the stored period is its day count.
		w, err := ComputeWindow(0, req.Custom, now)
		if err != nil {
			return err
		}
		req.PeriodDays = w.Days
	} else if !allowed(req.PeriodDays, periods) {
		return fmt.Errorf("%w: periodDays must be one of %v", ErrInvalidConfig, allowedPeriods)
	}
	// The Analytics report's reader chooses sections, scope and period only: a sample size is
	// optional there (DefaultAnalyticsSample sessions are read when an AI section needs them).
	if !(req.Type == TypeAnalytics && req.SampleSize == 0) && !allowed(req.SampleSize, allowedSamples) {
		return fmt.Errorf("%w: sampleSize must be one of %v", ErrInvalidConfig, allowedSamples)
	}
	if err := validateSegmentIDs(req); err != nil {
		return err
	}
	if err := validateRecipients(req.NotifyUserIDs); err != nil {
		return err
	}
	// The Analytics report reads the project's whole traffic when no segment or
	// filter narrows it; every other report is about a scope and needs one.
	if req.SegmentID == "" && len(req.Filter.Filters) == 0 && req.Type != TypeAnalytics {
		return fmt.Errorf("%w: provide a segment or at least one event or filter", ErrInvalidConfig)
	}
	if err := ValidateFilterGroup(&req.Filter); err != nil {
		return err
	}
	if err := checkChapters(req.Type, req.Chapters); err != nil {
		return err
	}
	return ValidateTypeInputs(req.Type, req.Inputs, req.PeriodDays, now)
}

// validateSegmentIDs checks segments mode: one to three distinct ids, and no
// filter, since the filter would narrow the scope the segments are read against.
func validateSegmentIDs(req *CreateRequest) error {
	if len(req.SegmentIDs) == 0 {
		return nil
	}
	if len(req.SegmentIDs) > maxSegments {
		return fmt.Errorf("%w: at most %d segments, got %d", ErrInvalidConfig, maxSegments, len(req.SegmentIDs))
	}
	if len(req.Filter.Filters) > 0 {
		return fmt.Errorf("%w: segmentIds cannot be combined with a filter", ErrInvalidConfig)
	}
	if req.SegmentID != "" {
		return fmt.Errorf("%w: segmentIds cannot be combined with segmentId", ErrInvalidConfig)
	}
	seen := map[string]bool{}
	for _, id := range req.SegmentIDs {
		if id == "" || seen[id] {
			return fmt.Errorf("%w: segmentIds must be distinct, non-empty ids", ErrInvalidConfig)
		}
		seen[id] = true
	}
	return nil
}

// validateRecipients checks the shape of a recipients list; who may be on it
// is the Estimator's Recipients check.
func validateRecipients(ids []uint64) error {
	if len(ids) > maxRecipients {
		return fmt.Errorf("%w: at most %d notifyUserIds, got %d", ErrInvalidConfig, maxRecipients, len(ids))
	}
	seen := map[uint64]bool{}
	for _, id := range ids {
		if id == 0 || seen[id] {
			return fmt.Errorf("%w: notifyUserIds must be distinct user ids", ErrInvalidConfig)
		}
		seen[id] = true
	}
	return nil
}

// maxFilters caps a group's breadth and maxFilterDepth its nesting. The
// sessions search applies neither, but an audit's group is stored once and
// replayed by every rerun, so an absurd group is a permanent cost rather than
// one slow request.
const (
	maxFilters     = 50
	maxFilterDepth = 3
)

// filterValidator carries the same registrations the API builder gives the
// sessions-search and saved-search handlers, so an audit's filter group is
// held to the rules that already govern this exact payload elsewhere. It is
// built here rather than injected because ValidateCreate is a pure function
// and the three handlers that call it must not be able to skip it.
var (
	filterValidator     *validator.Validate
	filterValidatorOnce sync.Once
)

func groupValidator() *validator.Validate {
	filterValidatorOnce.Do(func() {
		filterValidator = validator.New()
		filterValidator.RegisterStructValidation(analyticsmodel.ValidateFilterFields, analyticsmodel.Filter{})
	})
	return filterValidator
}

// ValidateFilterGroup rejects a group the session search would not accept.
//
// Without this an unknown operator is not an error anywhere: the query builder
// returns an empty condition for one it does not recognise, so the filter is
// silently dropped, the estimate counts unfiltered traffic, and the group is
// persisted as immutable config that PATCH cannot repair.
func ValidateFilterGroup(g *analyticsmodel.FilterGroup) error {
	// The group's own tags cover eventsOrder and dive into the top level; the
	// nested Filters field carries no dive tag, so sub-filters — an event's
	// property conditions, which is where most of a real group lives — are
	// walked here instead.
	if err := checkFilters(g.Filters, 1); err != nil {
		return err
	}
	if err := groupValidator().Struct(g); err != nil {
		return fmt.Errorf("%w: %s", ErrInvalidConfig, err)
	}
	return nil
}

func checkFilters(fs []analyticsmodel.Filter, depth int) error {
	if len(fs) > maxFilters {
		return fmt.Errorf("%w: at most %d filters per group, got %d", ErrInvalidConfig, maxFilters, len(fs))
	}
	if depth > maxFilterDepth && len(fs) > 0 {
		return fmt.Errorf("%w: filters nested deeper than %d levels", ErrInvalidConfig, maxFilterDepth)
	}
	for i := range fs {
		if depth > 1 {
			if err := groupValidator().Struct(fs[i]); err != nil {
				return fmt.Errorf("%w: %s", ErrInvalidConfig, err)
			}
		}
		if err := checkFilters(fs[i].Filters, depth+1); err != nil {
			return err
		}
	}
	return nil
}

// patchableFields is the whole mutable surface. Anything else in the body is a
// caller trying to edit a dated artifact's configuration.
var patchableFields = map[string]bool{"name": true, "notify": true, "notifyUserIds": true}

// ValidatePatch rejects any field outside patchableFields, and an empty patch.
// raw is the decoded body as a field map, which is how an attempt to change an
// immutable field is distinguished from a field simply being absent.
func ValidatePatch(req *PatchRequest, raw map[string]json.RawMessage) error {
	for k := range raw {
		if !patchableFields[k] {
			return fmt.Errorf("%w: %s cannot be changed after creation", ErrImmutableField, k)
		}
	}
	if req.Name == nil && !req.ChangesRecipients() {
		return fmt.Errorf("%w: nothing to update", ErrInvalidConfig)
	}
	if req.Name != nil && len(*req.Name) > maxNameLen {
		return fmt.Errorf("%w: name longer than %d characters", ErrInvalidConfig, maxNameLen)
	}
	if req.Notify != nil && req.NotifyUserIDs != nil {
		return fmt.Errorf("%w: send notifyUserIds or notify, not both", ErrInvalidConfig)
	}
	if req.NotifyUserIDs != nil {
		return validateRecipients(*req.NotifyUserIDs)
	}
	return nil
}

// GeneratedName is the fallback label for an audit created without a name:
// the segment (or "Full traffic") and the period, matching how the list rows
// read in the design.
func GeneratedName(segmentName string, periodDays int, createdAt time.Time) string {
	subject := segmentName
	if subject == "" {
		subject = "Full traffic"
	}
	return fmt.Sprintf("%s — %s", subject, createdAt.Format("January 2006"))
}
