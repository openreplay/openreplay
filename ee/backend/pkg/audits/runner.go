package audits

import (
	"context"
	"errors"
	"fmt"
	"time"

	"openreplay/backend/pkg/logger"
)

// Runner executes a queued audit. Three implementations, picked by AUDITS_RUNNER
// (see NewRunner):
//
//   - queue: the API only stores the audit as queued. The report job
//     (ee/audits: `python main.py`; inside melonade `python main.py audits`) claims it from public.audits and
//     keeps the contract below with its own guarded UPDATEs.
//   - ecs: as queue, and the API also starts one report-job task on ECS for the
//     audit (runner_ecs.go), so the job runs only while there is work.
//   - stub: an in-process goroutine that produces the sample report, for
//     development and for deployments that do not run the report job.
//
// The contract a runner has to keep: move the audit to running, record
// progress as sessions are read (the list's status bar), store the report and
// move to ready in one step, fail on any error that would otherwise strand the
// audit in running, and record each rendering it stores (pdf, slides, html).
type Runner interface {
	Start(projectID int, a *Audit)
}

// Runner modes accepted by NewRunner (AUDITS_RUNNER).
const (
	RunnerQueue = "queue"
	RunnerECS   = "ecs"
	RunnerStub  = "stub"
)

// NewRunner returns the runner for mode. An empty mode means the stub, so a
// deployment without the report job keeps producing sample reports instead of
// leaving every audit queued; an unknown mode, or ecs without its settings, is
// a configuration error. ecsCfg is read only for the ecs mode.
func NewRunner(mode string, log logger.Logger, store Audits, ecsCfg ECSConfig) (Runner, error) {
	switch mode {
	case RunnerQueue:
		return &queueRunner{log: log}, nil
	case RunnerECS:
		return newECSRunner(log, ecsCfg)
	case RunnerStub, "":
		return NewStubRunner(log, store), nil
	default:
		return nil, fmt.Errorf("unknown AUDITS_RUNNER %q (want %q, %q or %q)", mode, RunnerQueue, RunnerECS, RunnerStub)
	}
}

// queueRunner leaves the audit queued for the report job. The row Create
// wrote is the queue: the job polls public.audits for the oldest queued audit,
// so there is nothing to hand over here and nothing to lose if the API
// restarts before the job picks it up.
type queueRunner struct {
	log logger.Logger
}

func (r *queueRunner) Start(projectID int, a *Audit) {
	r.log.Info(context.Background(), "audit %s queued for the report job (project %d)", a.AuditID, projectID)
}

// stubDelay makes the queued -> running -> ready progression observable in the
// UI, and stubSteps splits it so the status bar visibly advances. Without them
// an audit would appear ready the instant it is created, which would
// misrepresent the flow the real agent will have.
const (
	stubDelay = 15 * time.Second
	stubSteps = 5
)

type stubRunner struct {
	log   logger.Logger
	store Audits
	delay time.Duration
}

func NewStubRunner(log logger.Logger, store Audits) Runner {
	return &stubRunner{log: log, store: store, delay: stubDelay}
}

// Start runs the audit in the background and returns immediately. Failures are
// logged rather than propagated: nothing is waiting on this. When the initial
// Transition to running fails, the audit's own status already explains why
// (e.g. it was cancelled or deleted before we got to it), so there is nothing
// further to do. When SetReport fails, the audit would otherwise be stranded
// in running forever — there is no retry or reaper anywhere else in the
// system — so we actively move it to failed ourselves.
func (r *stubRunner) Start(projectID int, a *Audit) {
	audit := *a
	go func() {
		ctx := context.Background()
		if _, err := r.store.Transition(projectID, audit.AuditID, StatusRunning); err != nil {
			// Cancelled or deleted between create and start: nothing to do.
			r.log.Warn(ctx, "audit %s not started: %.200s", audit.AuditID, err)
			return
		}
		if !r.advance(ctx, projectID, &audit) {
			return
		}
		if _, err := r.store.SetReport(projectID, audit.AuditID, SampleReport(&audit)); err != nil {
			// Rescue the audit from a permanent running state. Fail carries its
			// own optimistic-concurrency guard (keyed off the status it reads
			// at call time), so if the audit already left running for another
			// reason — e.g. it was cancelled concurrently — Fail refuses
			// harmlessly on its own; we just log that outcome rather than
			// looping or retrying.
			cause := fmt.Sprintf("report could not be stored: %.200s", err)
			if _, failErr := r.store.Fail(projectID, audit.AuditID, cause); failErr != nil {
				r.log.Warn(ctx, "audit %s could not be marked failed after report error: %.200s", audit.AuditID, failErr)
			}
		}
	}()
}

// advance walks the progress bar to the full sample over the stub delay. It
// returns false when the audit left running underneath it (cancelled or
// deleted), in which case the runner stops without writing a report. Any other
// progress error is only logged: the bar is cosmetic, the report is not.
func (r *stubRunner) advance(ctx context.Context, projectID int, audit *Audit) bool {
	for step := 1; step <= stubSteps; step++ {
		if r.delay > 0 {
			time.Sleep(r.delay / stubSteps)
		}
		err := r.store.SetProgress(projectID, audit.AuditID, audit.SampleSize*step/stubSteps)
		switch {
		case err == nil:
		case errors.Is(err, ErrInvalidStatusTransition), errors.Is(err, ErrAuditNotFound):
			r.log.Info(ctx, "audit %s stopped while running: %.200s", audit.AuditID, err)
			return false
		default:
			r.log.Warn(ctx, "audit %s progress not recorded: %.200s", audit.AuditID, err)
		}
	}
	return true
}
