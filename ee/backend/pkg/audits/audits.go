package audits

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/jackc/pgx/v5"

	analyticsmodel "openreplay/backend/pkg/analytics/model"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
)

// ResolvedConfig is what the caller has already worked out about a create
// request: the segment resolved to a name and a filter group, the matched
// session count (nil when the estimate was unavailable) and the clamped sample
// size. The store persists it verbatim — resolution is the estimator's job, not
// the store's.
type ResolvedConfig struct {
	// SegmentName is the legacy segment's name, or in segments mode the chosen
	// names joined with ", ".
	SegmentName string
	Filter      analyticsmodel.FilterGroup
	// Segments are the frozen segments of segments mode, the audit's scope.
	Segments []AuditSegment
	// PeriodDays is the stored day count (a custom range's length) and
	// PeriodStart and PeriodEnd the window computed at create time.
	PeriodDays      int
	PeriodStart     time.Time
	PeriodEnd       time.Time
	PeriodCustom    bool
	MatchedSessions *int
	MatchedUsers    *int
	// SampleSize is the effective sample size: the requested value, clamped
	// down to MatchedSessions when fewer sessions matched than requested.
	SampleSize int
	// RequestedSampleSize is the caller's original enum choice, kept distinct
	// from SampleSize so a clamped audit can still be rebuilt into a request
	// that passes ValidateCreate on rerun (see rerunAudit).
	RequestedSampleSize int
	// Notify is whether NotifyUserIDs, the users emailed when the report is
	// ready (checked by Estimator.Recipients), has anyone in it.
	Notify        bool
	NotifyUserIDs []uint64
	// ReportType and TypeInputs are the report the audit will produce: the
	// caller's choice, or inferred from the scope (see InferReportType).
	ReportType ReportType
	TypeInputs TypeInputs
}

type Audits interface {
	Create(projectID int, userID uint64, req *CreateRequest, resolved ResolvedConfig) (*Audit, error)
	Get(projectID int, auditID string) (*Audit, error)
	List(projectID int, p ListParams) (*ListResult, error)
	Counts(projectID int, p ListParams) (*Counts, error)
	Patch(projectID int, auditID string, req *PatchRequest) (*Audit, error)
	Delete(projectID int, auditID string) error
	Transition(projectID int, auditID string, to Status) (*Audit, error)
	Fail(projectID int, auditID string, cause string) (*Audit, error)
	SetProgress(projectID int, auditID string, processed int) error
	SetReport(projectID int, auditID string, rep *Report) (*Audit, error)
	// Report returns the stored report exactly as the producer wrote it. The
	// report job writes newer schema versions than Report describes (report
	// types, lead section, measured modules), so decoding into Report here
	// would silently drop them.
	Report(projectID int, auditID string) (json.RawMessage, error)
	SetArtifact(projectID int, auditID string, kind ArtifactKind, key string) error
	ArtifactKey(projectID int, auditID string, kind ArtifactKind) (string, error)
}

type auditsImpl struct {
	log    logger.Logger
	pgconn pool.Pool
}

func New(log logger.Logger, conn pool.Pool) Audits {
	return &auditsImpl{log: log, pgconn: conn}
}

// storedSegment is the jsonb form of an AuditSegment, which keeps its filter
// out of the API's JSON but must persist it.
type storedSegment struct {
	ID     string                     `json:"id"`
	Name   string                     `json:"name"`
	Filter analyticsmodel.FilterGroup `json:"filter"`
}

func isNoRows(err error) bool { return errors.Is(err, pgx.ErrNoRows) }

// scanAudit reads one row in auditCols order, then any extra columns a query
// selects after them into extra.
func scanAudit(row pgx.Row, extra ...interface{}) (*Audit, error) {
	var (
		a            Audit
		userName     *string
		name         *string
		segmentID    *string
		segmentName  *string
		filterJSON   []byte
		failure      *string
		reportType   *string
		inputsJSON   []byte
		segmentsJSON []byte
		notifyIDs    []int64
	)
	dest := []interface{}{&a.AuditID, &a.ProjectID, &a.UserID, &userName, &name, &segmentID, &segmentName,
		&filterJSON, &a.PeriodDays, &a.SampleSize, &a.RequestedSampleSize, &a.MatchedSessions,
		&a.ProcessedSessions, &a.Status, &failure, &a.Health, &a.Notify,
		&a.Artifacts.PDF, &a.Artifacts.Slides, &a.Artifacts.HTML, &reportType, &inputsJSON,
		&a.CreatedAt, &a.StartedAt, &a.FinishedAt,
		&segmentsJSON, &a.PeriodStart, &a.PeriodEnd, &a.PeriodCustom, &a.MatchedUsers, &notifyIDs}
	if err := row.Scan(append(dest, extra...)...); err != nil {
		return nil, err
	}
	a.NotifyUserIDs = make([]uint64, 0, len(notifyIDs))
	for _, id := range notifyIDs {
		a.NotifyUserIDs = append(a.NotifyUserIDs, uint64(id))
	}
	a.Segments = []AuditSegment{}
	if len(segmentsJSON) > 0 {
		var rows []storedSegment
		if err := json.Unmarshal(segmentsJSON, &rows); err != nil {
			return nil, fmt.Errorf("decode segments: %w", err)
		}
		for _, r := range rows {
			a.Segments = append(a.Segments, AuditSegment(r))
		}
	}
	if userName != nil {
		a.UserName = *userName
	}
	if name != nil {
		a.Name = *name
	}
	if segmentID != nil {
		a.SegmentID = *segmentID
	}
	if segmentName != nil {
		a.SegmentName = *segmentName
	}
	if failure != nil {
		a.Error = *failure
	}
	if len(filterJSON) > 0 {
		if err := json.Unmarshal(filterJSON, &a.Filter); err != nil {
			return nil, fmt.Errorf("decode filter group: %w", err)
		}
	}
	if reportType != nil {
		a.ReportType = ReportType(*reportType)
	}
	if len(inputsJSON) > 0 {
		if err := json.Unmarshal(inputsJSON, &a.TypeInputs); err != nil {
			return nil, fmt.Errorf("decode type inputs: %w", err)
		}
	}
	a.Chapters = a.TypeInputs.Chapters
	if len(a.Chapters) == 0 {
		a.Chapters = ChaptersOf(a.TypeInputs.Sections)
	}
	if a.Chapters == nil {
		a.Chapters = []string{}
	}
	a.AI = a.ReportType != "" && UsesAI(a.ReportType, &a.TypeInputs)
	a.Progress = progressOf(a.Status, a.ProcessedSessions, a.SampleSize)
	a.SamplePct = samplePctOf(a.SampleSize, a.MatchedSessions)
	return &a, nil
}

func (s *auditsImpl) Create(projectID int, userID uint64, req *CreateRequest, resolved ResolvedConfig) (*Audit, error) {
	filterJSON, err := json.Marshal(resolved.Filter)
	if err != nil {
		return nil, fmt.Errorf("encode filter group: %w", err)
	}
	inputsJSON, err := json.Marshal(resolved.TypeInputs)
	if err != nil {
		return nil, fmt.Errorf("encode type inputs: %w", err)
	}
	stored := make([]storedSegment, len(resolved.Segments))
	for i, s := range resolved.Segments {
		stored[i] = storedSegment(s)
	}
	segmentsJSON, err := json.Marshal(stored)
	if err != nil {
		return nil, fmt.Errorf("encode segments: %w", err)
	}
	name := req.Name
	if name == "" {
		name = GeneratedName(resolved.SegmentName, resolved.PeriodDays, time.Now().UTC())
	}
	// Audits resolved without a window (none today) keep a NULL one rather than
	// a zero time.
	var start, end *time.Time
	if !resolved.PeriodStart.IsZero() {
		start, end = &resolved.PeriodStart, &resolved.PeriodEnd
	}
	row := s.pgconn.QueryRow(returningAudit(`
		INSERT INTO public.audits
			(project_id, user_id, name, segment_id, segment_name, filter_group,
			 period_days, sample_size, requested_sample_size, matched_sessions, status, notify,
			 report_type, type_inputs, segments, period_start, period_end, period_custom, matched_users, notify_user_ids)
		VALUES ($1,$2,$3,NULLIF($4,''),NULLIF($5,''),$6,$7,$8,$9,$10,$11,$12,NULLIF($13,''),$14,$15,$16,$17,$18,$19,$20::integer[])`),
		projectID, userID, name, req.SegmentID, resolved.SegmentName, filterJSON,
		resolved.PeriodDays, resolved.SampleSize, resolved.RequestedSampleSize, resolved.MatchedSessions, string(StatusQueued), resolved.Notify,
		string(resolved.ReportType), inputsJSON, segmentsJSON, start, end, resolved.PeriodCustom, resolved.MatchedUsers,
		userIDs(resolved.NotifyUserIDs))
	a, err := scanAudit(row)
	if err != nil {
		return nil, fmt.Errorf("create audit: %w", err)
	}
	return a, nil
}

// getAuditQuery reads one audit. The run metadata the report job records is
// not read: no response carries it.
const getAuditQuery = `SELECT ` + auditCols + `
		FROM ` + auditsFrom + `
		WHERE a.project_id=$1 AND a.audit_id=$2 AND a.deleted_at IS NULL`

func (s *auditsImpl) Get(projectID int, auditID string) (*Audit, error) {
	a, err := scanAudit(s.pgconn.QueryRow(getAuditQuery, projectID, auditID))
	if err != nil {
		if isNoRows(err) {
			return nil, ErrAuditNotFound
		}
		return nil, fmt.Errorf("get audit: %w", err)
	}
	return a, nil
}

func (s *auditsImpl) List(projectID int, p ListParams) (*ListResult, error) {
	where, args, orderBy, err := buildListQuery(projectID, p)
	if err != nil {
		return nil, err
	}
	var total int
	if err := s.pgconn.QueryRow(`SELECT COUNT(1) FROM public.audits a WHERE `+where, args...).Scan(&total); err != nil {
		return nil, fmt.Errorf("count audits: %w", err)
	}
	pageArgs := append(append([]interface{}{}, args...), p.Limit, p.Offset)
	q := fmt.Sprintf(`SELECT %s FROM %s WHERE %s %s LIMIT $%d OFFSET $%d`,
		auditCols, auditsFrom, where, orderBy, len(pageArgs)-1, len(pageArgs))
	rows, err := s.pgconn.Query(q, pageArgs...)
	if err != nil {
		return nil, fmt.Errorf("list audits: %w", err)
	}
	defer rows.Close()

	out := &ListResult{Items: []*Audit{}, Total: total}
	for rows.Next() {
		a, err := scanAudit(rows)
		if err != nil {
			return nil, fmt.Errorf("scan audit: %w", err)
		}
		out.Items = append(out.Items, a)
	}
	return out, rows.Err()
}

// Counts returns the three tab badges in one pass rather than three list calls.
// It applies the same search and date range as the list, so a badge always
// equals the total the table shows when that tab is selected. The status filter
// is ignored: each badge is its own status filter.
func (s *auditsImpl) Counts(projectID int, p ListParams) (*Counts, error) {
	p.Status = ""
	where, args, err := buildFilter(projectID, p)
	if err != nil {
		return nil, err
	}
	out := &Counts{}
	err = s.pgconn.QueryRow(`
		SELECT COUNT(1),
		       COUNT(1) FILTER (WHERE a.status IN ('queued','running')),
		       COUNT(1) FILTER (WHERE a.status = 'ready')
		FROM public.audits a
		WHERE `+where, args...).
		Scan(&out.All, &out.Running, &out.Ready)
	if err != nil {
		return nil, fmt.Errorf("count audits: %w", err)
	}
	return out, nil
}

// patchAssignments builds the SET fragments for the mutable fields. start is
// the number of args already bound (the WHERE clause binds project and audit
// id first).
func (s *auditsImpl) patchAssignments(req *PatchRequest, start int) ([]string, []interface{}) {
	var (
		set  []string
		args []interface{}
	)
	if req.Name != nil {
		args = append(args, *req.Name)
		set = append(set, fmt.Sprintf("name=$%d", start+len(args)))
	}
	switch {
	case req.NotifyUserIDs != nil:
		args = append(args, userIDs(*req.NotifyUserIDs))
		n := start + len(args)
		set = append(set, fmt.Sprintf("notify_user_ids=$%d::integer[]", n), fmt.Sprintf("notify=(cardinality($%d::integer[]) > 0)", n))
	case req.Notify != nil && *req.Notify:
		// The legacy flag: on means the creator, unless someone is already listed.
		set = append(set, "notify_user_ids=CASE WHEN cardinality(notify_user_ids) = 0 THEN ARRAY[user_id] ELSE notify_user_ids END", "notify=TRUE")
	case req.Notify != nil:
		set = append(set, "notify_user_ids='{}'", "notify=FALSE")
	}
	return set, args
}

// userIDs binds a recipients list as a Postgres integer array.
func userIDs(ids []uint64) []int64 {
	out := make([]int64, 0, len(ids))
	for _, id := range ids {
		out = append(out, int64(id))
	}
	return out
}

func (s *auditsImpl) Patch(projectID int, auditID string, req *PatchRequest) (*Audit, error) {
	set, extra := s.patchAssignments(req, 2)
	if len(set) == 0 {
		return nil, fmt.Errorf("%w: nothing to update", ErrInvalidConfig)
	}
	args := append([]interface{}{projectID, auditID}, extra...)
	q := returningAudit(fmt.Sprintf(`UPDATE public.audits SET %s
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL`, strings.Join(set, ", ")))
	a, err := scanAudit(s.pgconn.QueryRow(q, args...))
	if err != nil {
		if isNoRows(err) {
			return nil, ErrAuditNotFound
		}
		return nil, fmt.Errorf("patch audit: %w", err)
	}
	return a, nil
}

func (s *auditsImpl) Delete(projectID int, auditID string) error {
	var id string
	// A queued or running audit is cancelled in the same statement: the report
	// job sees it is no longer running at its next heartbeat and stops, and the
	// row never stays "running" behind the deletion. SET expressions read the
	// row as it was, so every CASE tests the old status.
	err := s.pgconn.QueryRow(`
		UPDATE public.audits SET deleted_at=(now() at time zone 'utc'),
			status=CASE WHEN status IN ('queued', 'running') THEN 'cancelled' ELSE status END,
			finished_at=CASE WHEN status IN ('queued', 'running') THEN (now() at time zone 'utc') ELSE finished_at END,
			heartbeat_at=CASE WHEN status IN ('queued', 'running') THEN NULL ELSE heartbeat_at END
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL
		RETURNING audit_id`, projectID, auditID).Scan(&id)
	if err != nil {
		if isNoRows(err) {
			return ErrAuditNotFound
		}
		return fmt.Errorf("delete audit: %w", err)
	}
	return nil
}

// applyTransition is the guard, split out so the status machine can be tested
// without a database.
func (s *auditsImpl) applyTransition(a *Audit, to Status) (*Audit, error) {
	if !CanTransition(a.Status, to) {
		return nil, fmt.Errorf("%w: %s -> %s", ErrInvalidStatusTransition, a.Status, to)
	}
	return a, nil
}

// transitionAssignments returns the SET fragments for a legal transition:
// entering running stamps started_at, entering a terminal state stamps
// finished_at.
func (s *auditsImpl) transitionAssignments(a *Audit, to Status) ([]string, []interface{}, error) {
	if _, err := s.applyTransition(a, to); err != nil {
		return nil, nil, err
	}
	args := []interface{}{string(to)}
	set := []string{"status=$3"}
	switch to {
	case StatusRunning:
		set = append(set, "started_at=(now() at time zone 'utc')")
	case StatusReady, StatusFailed, StatusCancelled:
		set = append(set, "finished_at=(now() at time zone 'utc')")
	}
	return set, args, nil
}

// noRowsOutcome disambiguates a zero-row optimistic-concurrency UPDATE: the
// WHERE clause carries both deleted_at IS NULL and a status guard, so zero rows
// can mean either the audit was soft-deleted or the status guard lost a race.
// Re-reading tells which: gone means ErrAuditNotFound, still there means the
// transition was stale. Shared by Transition, Fail, SetProgress and SetReport
// so the disambiguation logic exists exactly once.
func (s *auditsImpl) noRowsOutcome(projectID int, auditID string) error {
	if _, err := s.Get(projectID, auditID); err != nil {
		if errors.Is(err, ErrAuditNotFound) {
			return ErrAuditNotFound
		}
		return err
	}
	return ErrInvalidStatusTransition
}

func (s *auditsImpl) Transition(projectID int, auditID string, to Status) (*Audit, error) {
	current, err := s.Get(projectID, auditID)
	if err != nil {
		return nil, err
	}
	set, args, err := s.transitionAssignments(current, to)
	if err != nil {
		return nil, err
	}
	// status=$4 makes the update lose harmlessly if something else moved the
	// audit between the read and the write.
	q := returningAudit(fmt.Sprintf(`UPDATE public.audits SET %s
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL AND status=$4`, strings.Join(set, ", ")))
	full := append(append([]interface{}{projectID, auditID}, args...), string(current.Status))
	updated, err := scanAudit(s.pgconn.QueryRow(q, full...))
	if err != nil {
		if isNoRows(err) {
			return nil, s.noRowsOutcome(projectID, auditID)
		}
		return nil, fmt.Errorf("transition audit: %w", err)
	}
	return updated, nil
}

// failQuery builds the UPDATE for Fail, guarded by the previously-read status
// (from) so a lost race against a concurrent transition (e.g. SetReport
// landing running->ready first) cannot silently overwrite it — mirroring the
// optimistic-concurrency guard already used by Transition and SetReport.
// Split out so the guard's presence can be asserted without a database.
func (s *auditsImpl) failQuery(projectID int, auditID, cause string, from Status) (string, []interface{}) {
	q := returningAudit(`UPDATE public.audits
		SET status=$3, error=$4, finished_at=(now() at time zone 'utc')
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL AND status=$5`)
	return q, []interface{}{projectID, auditID, string(StatusFailed), cause, string(from)}
}

// Fail moves an audit to failed and records why.
func (s *auditsImpl) Fail(projectID int, auditID string, cause string) (*Audit, error) {
	current, err := s.Get(projectID, auditID)
	if err != nil {
		return nil, err
	}
	if _, err := s.applyTransition(current, StatusFailed); err != nil {
		return nil, err
	}
	q, args := s.failQuery(projectID, auditID, cause, current.Status)
	updated, err := scanAudit(s.pgconn.QueryRow(q, args...))
	if err != nil {
		if isNoRows(err) {
			return nil, s.noRowsOutcome(projectID, auditID)
		}
		return nil, fmt.Errorf("fail audit: %w", err)
	}
	return updated, nil
}

// progressQuery builds SetProgress's UPDATE. Only a running audit moves, the
// count never goes backwards (a late, out-of-order report from the runner is
// harmless) and never past the sample size. Split out so those guards can be
// asserted without a database.
func progressQuery(projectID int, auditID string, processed int) (string, []interface{}) {
	q := `UPDATE public.audits
		SET processed_sessions = LEAST(GREATEST($3, processed_sessions), sample_size)
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL AND status='running'
		RETURNING audit_id`
	return q, []interface{}{projectID, auditID, processed}
}

// SetProgress records how many sampled sessions the runner has read so far.
// It fails with ErrInvalidStatusTransition when the audit is no longer running
// (cancelled under the runner), which is the runner's cue to stop.
func (s *auditsImpl) SetProgress(projectID int, auditID string, processed int) error {
	q, args := progressQuery(projectID, auditID, processed)
	var id string
	if err := s.pgconn.QueryRow(q, args...).Scan(&id); err != nil {
		if isNoRows(err) {
			return s.noRowsOutcome(projectID, auditID)
		}
		return fmt.Errorf("set audit progress: %w", err)
	}
	return nil
}

// SetReport writes the report and moves the audit to ready in one statement, so
// a ready audit always has a report to serve. health is denormalized here — the
// list renders it per row and must not parse jsonb to do so — and
// processed_sessions is completed so the row's counts agree with its status.
func (s *auditsImpl) SetReport(projectID int, auditID string, rep *Report) (*Audit, error) {
	current, err := s.Get(projectID, auditID)
	if err != nil {
		return nil, err
	}
	if _, err := s.applyTransition(current, StatusReady); err != nil {
		return nil, err
	}
	body, err := json.Marshal(rep)
	if err != nil {
		return nil, fmt.Errorf("encode report: %w", err)
	}
	q := returningAudit(`UPDATE public.audits
		SET report=$3, health=$4, status=$5, processed_sessions=sample_size,
		    finished_at=(now() at time zone 'utc')
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL AND status=$6`)
	updated, err := scanAudit(s.pgconn.QueryRow(q, projectID, auditID, body, rep.Health,
		string(StatusReady), string(current.Status)))
	if err != nil {
		if isNoRows(err) {
			return nil, s.noRowsOutcome(projectID, auditID)
		}
		return nil, fmt.Errorf("set report: %w", err)
	}
	return updated, nil
}

func (s *auditsImpl) Report(projectID int, auditID string) (json.RawMessage, error) {
	var (
		status Status
		body   []byte
	)
	err := s.pgconn.QueryRow(`SELECT status, report FROM public.audits
		WHERE project_id=$1 AND audit_id=$2 AND deleted_at IS NULL`, projectID, auditID).
		Scan(&status, &body)
	if err != nil {
		if isNoRows(err) {
			return nil, ErrAuditNotFound
		}
		return nil, fmt.Errorf("get report: %w", err)
	}
	if status != StatusReady || len(body) == 0 {
		return nil, fmt.Errorf("%w: audit is %s", ErrReportNotReady, status)
	}
	if !json.Valid(body) {
		return nil, fmt.Errorf("decode report: stored report is not valid JSON")
	}
	return json.RawMessage(body), nil
}
