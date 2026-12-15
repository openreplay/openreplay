package audits

import (
	"errors"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/service/ecs"

	"openreplay/backend/pkg/logger"
)

// fakeStore records the transitions the runner drives, and enforces the same
// status machine the real store does — a runner that skips `running` should
// fail here, not in production. setReportErr lets a test force SetReport to
// fail so the runner's Fail fallback can be exercised. transitionSignal, when
// set, is closed the first time Transition is called, letting a test wait for
// that call deterministically instead of sleeping and hoping.
type fakeStore struct {
	Audits
	mu               sync.Mutex
	audit            Audit
	report           *Report
	moves            []Status
	setReportErr     error
	failCalled       bool
	failCause        string
	transitionSignal chan struct{}
	transitionOnce   sync.Once
	// progress records every SetProgress value, and progressAtReady how many
	// had landed when SetReport ran. cancelAfter, when > 0, moves the audit to
	// cancelled after that many progress calls, as a user cancelling mid-run
	// would.
	progress        []int
	progressAtReady int
	cancelAfter     int
}

func (f *fakeStore) SetProgress(projectID int, auditID string, processed int) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.audit.Status != StatusRunning {
		return ErrInvalidStatusTransition
	}
	f.progress = append(f.progress, processed)
	if f.cancelAfter > 0 && len(f.progress) == f.cancelAfter {
		f.audit.Status = StatusCancelled
		f.moves = append(f.moves, StatusCancelled)
	}
	return nil
}

func (f *fakeStore) progressInfo() ([]int, int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]int(nil), f.progress...), f.progressAtReady
}

func (f *fakeStore) Transition(projectID int, auditID string, to Status) (*Audit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	defer f.signalTransition()
	if !CanTransition(f.audit.Status, to) {
		return nil, ErrInvalidStatusTransition
	}
	f.audit.Status = to
	f.moves = append(f.moves, to)
	return &f.audit, nil
}

// signalTransition closes transitionSignal (if the test supplied one) the
// first time it's called. Must be called while f.mu is already held so the
// close happens strictly after any state mutation Transition made above.
func (f *fakeStore) signalTransition() {
	if f.transitionSignal == nil {
		return
	}
	f.transitionOnce.Do(func() { close(f.transitionSignal) })
}

func (f *fakeStore) SetReport(projectID int, auditID string, rep *Report) (*Audit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.setReportErr != nil {
		return nil, f.setReportErr
	}
	if !CanTransition(f.audit.Status, StatusReady) {
		return nil, ErrInvalidStatusTransition
	}
	f.audit.Status = StatusReady
	f.report = rep
	f.progressAtReady = len(f.progress)
	f.moves = append(f.moves, StatusReady)
	return &f.audit, nil
}

func (f *fakeStore) Fail(projectID int, auditID string, cause string) (*Audit, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !CanTransition(f.audit.Status, StatusFailed) {
		return nil, ErrInvalidStatusTransition
	}
	f.audit.Status = StatusFailed
	f.failCalled = true
	f.failCause = cause
	f.moves = append(f.moves, StatusFailed)
	return &f.audit, nil
}

func (f *fakeStore) snapshot() ([]Status, *Report) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return append([]Status(nil), f.moves...), f.report
}

func (f *fakeStore) failInfo() (called bool, cause string, status Status) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.failCalled, f.failCause, f.audit.Status
}

func TestStubRunnerDrivesQueuedToReadyWithAReport(t *testing.T) {
	store := &fakeStore{audit: Audit{Status: StatusQueued, SampleSize: 2000}}
	r := NewStubRunner(logger.New(), store).(*stubRunner)
	r.delay = 0

	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued, SampleSize: 2000})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if moves, rep := store.snapshot(); len(moves) == 2 && rep != nil {
			if moves[0] != StatusRunning || moves[1] != StatusReady {
				t.Fatalf("unexpected transitions: %v", moves)
			}
			if rep.SchemaVersion != ReportSchemaVersion {
				t.Fatalf("report schemaVersion = %d", rep.SchemaVersion)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	moves, _ := store.snapshot()
	t.Fatalf("runner did not finish; transitions were %v", moves)
}

// The list's status bar reads processed_sessions, so the runner has to report
// it on the way to ready, climbing to the full sample before the report lands.
func TestStubRunnerReportsProgressBeforeReady(t *testing.T) {
	store := &fakeStore{audit: Audit{Status: StatusQueued, SampleSize: 2000}}
	r := NewStubRunner(logger.New(), store).(*stubRunner)
	r.delay = 0

	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued, SampleSize: 2000})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if _, rep := store.snapshot(); rep != nil {
			progress, atReady := store.progressInfo()
			if len(progress) != stubSteps || atReady != stubSteps {
				t.Fatalf("progress = %v (%d before ready), want %d steps before the report", progress, atReady, stubSteps)
			}
			for i := 1; i < len(progress); i++ {
				if progress[i] <= progress[i-1] {
					t.Fatalf("progress must climb: %v", progress)
				}
			}
			if progress[len(progress)-1] != 2000 {
				t.Fatalf("last progress = %d, want the full sample 2000", progress[len(progress)-1])
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("runner did not finish")
}

// A user cancelling mid-run makes SetProgress fail; the runner must stop there
// rather than write a report (which would fail) and then try to Fail a
// cancelled audit.
func TestStubRunnerStopsWhenCancelledMidRun(t *testing.T) {
	store := &fakeStore{audit: Audit{Status: StatusQueued, SampleSize: 2000}, cancelAfter: 2}
	r := NewStubRunner(logger.New(), store).(*stubRunner)
	r.delay = 0

	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued, SampleSize: 2000})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if progress, _ := store.progressInfo(); len(progress) >= 2 {
			// Give the goroutine a moment to (wrongly) carry on, then check it
			// did not.
			time.Sleep(20 * time.Millisecond)
			moves, rep := store.snapshot()
			called, _, _ := store.failInfo()
			if rep != nil || called {
				t.Fatalf("runner kept going after cancel: moves=%v report=%v failCalled=%v", moves, rep != nil, called)
			}
			if progress, _ := store.progressInfo(); len(progress) != 2 {
				t.Fatalf("runner kept reporting progress after cancel: %v", progress)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("runner never reported progress")
}

// TestStubRunnerStopsWhenTheAuditWasCancelled asserts the runner never writes
// after a cancelled audit's Transition-to-running is rejected. The cancelled
// path returns synchronously right after that failed Transition call, so the
// test synchronizes on transitionSignal (closed inside Transition's critical
// section, after any state mutation would have happened) rather than sleeping
// and hoping the goroutine is done by then.
func TestStubRunnerStopsWhenTheAuditWasCancelled(t *testing.T) {
	store := &fakeStore{
		audit:            Audit{Status: StatusCancelled},
		transitionSignal: make(chan struct{}),
	}
	r := NewStubRunner(logger.New(), store).(*stubRunner)
	r.delay = 0

	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued})

	select {
	case <-store.transitionSignal:
	case <-time.After(2 * time.Second):
		t.Fatal("runner never attempted the Transition call")
	}

	moves, rep := store.snapshot()
	if len(moves) != 0 || rep != nil {
		t.Fatalf("a cancelled audit must not be written to: moves=%v report=%v", moves, rep)
	}
}

// TestStubRunnerFailsTheAuditWhenTheReportCannotBeStored is the regression
// test for the fix: without it, a SetReport error left the audit stuck in
// running forever, since nothing else in the system retries or reaps it.
func TestStubRunnerFailsTheAuditWhenTheReportCannotBeStored(t *testing.T) {
	store := &fakeStore{
		audit:        Audit{Status: StatusQueued, SampleSize: 2000},
		setReportErr: errors.New("db unavailable"),
	}
	r := NewStubRunner(logger.New(), store).(*stubRunner)
	r.delay = 0

	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued, SampleSize: 2000})

	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if called, cause, status := store.failInfo(); called {
			if status != StatusFailed {
				t.Fatalf("audit status = %s, want %s", status, StatusFailed)
			}
			if !strings.Contains(cause, "report") {
				t.Fatalf("fail cause = %q, want it to mention the report", cause)
			}
			if !strings.Contains(cause, "db unavailable") {
				t.Fatalf("fail cause = %q, want it to include the underlying error", cause)
			}
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	called, cause, status := store.failInfo()
	t.Fatalf("runner did not call Fail after SetReport failed; failCalled=%v cause=%q status=%s", called, cause, status)
}

// AUDITS_RUNNER=queue hands the audit to the report job by leaving it queued:
// Start must not touch the store, or the job and the API would race for it.
func TestQueueRunnerLeavesTheAuditQueued(t *testing.T) {
	store := &fakeStore{audit: Audit{Status: StatusQueued, SampleSize: 500}}
	r, err := NewRunner(RunnerQueue, logger.New(), store, ECSConfig{})
	if err != nil {
		t.Fatal(err)
	}
	r.Start(7, &Audit{AuditID: "abc", Status: StatusQueued, SampleSize: 500})
	time.Sleep(20 * time.Millisecond)
	if moves, rep := store.snapshot(); len(moves) != 0 || rep != nil {
		t.Fatalf("queue runner changed the audit: moves=%v report=%v", moves, rep)
	}
	if len(store.progress) != 0 {
		t.Fatalf("queue runner recorded progress %v", store.progress)
	}
}

func TestNewRunnerModes(t *testing.T) {
	store := &fakeStore{}
	for mode, want := range map[string]string{"": "*audits.stubRunner", RunnerStub: "*audits.stubRunner", RunnerQueue: "*audits.queueRunner"} {
		r, err := NewRunner(mode, logger.New(), store, ECSConfig{})
		if err != nil {
			t.Fatalf("mode %q: %v", mode, err)
		}
		if got := fmt.Sprintf("%T", r); got != want {
			t.Errorf("mode %q gave %s, want %s", mode, got, want)
		}
	}
	if _, err := NewRunner("melonade", logger.New(), store, ECSConfig{}); err == nil {
		t.Error("an unknown mode must be a configuration error")
	}
}

// fakeStarter records the RunTask calls and answers each from results (the
// last one repeats).
type fakeStarter struct {
	mu      sync.Mutex
	inputs  []*ecs.RunTaskInput
	results []func() (*ecs.RunTaskOutput, error)
}

func (f *fakeStarter) RunTask(in *ecs.RunTaskInput) (*ecs.RunTaskOutput, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.inputs = append(f.inputs, in)
	i := len(f.inputs) - 1
	if i >= len(f.results) {
		i = len(f.results) - 1
	}
	return f.results[i]()
}

func started() (*ecs.RunTaskOutput, error) {
	return &ecs.RunTaskOutput{Tasks: []*ecs.Task{{TaskArn: aws.String("arn:aws:ecs:eu-central-1:1:task/audit-reports/abc")}}}, nil
}

func testECSRunner(f *fakeStarter) *ecsRunner {
	return &ecsRunner{log: logger.New(), ecs: f, attempts: 3, cfg: ECSConfig{
		Cluster: "audit-reports", TaskDefinition: "melonade-audits", CapacityProvider: "FARGATE_SPOT",
		Subnets: []string{"subnet-1", "subnet-2"}, SecurityGroups: []string{"sg-1"}}}
}

// AUDITS_RUNNER=ecs leaves the audit queued for the report job and starts one
// task of the job's task definition in the configured network.
func TestECSRunnerStartsOneTaskForTheAudit(t *testing.T) {
	f := &fakeStarter{results: []func() (*ecs.RunTaskOutput, error){started}}
	r := testECSRunner(f)
	r.launch(7, "11111111-2222-3333-4444-555555555555", "audit-11111111-2222-3333-4444-555555555555-1")
	if len(f.inputs) != 1 {
		t.Fatalf("RunTask called %d times, want 1", len(f.inputs))
	}
	in := f.inputs[0]
	if aws.StringValue(in.Cluster) != "audit-reports" || aws.StringValue(in.TaskDefinition) != "melonade-audits" || aws.Int64Value(in.Count) != 1 {
		t.Fatalf("cluster/task definition/count = %s/%s/%d", aws.StringValue(in.Cluster), aws.StringValue(in.TaskDefinition), aws.Int64Value(in.Count))
	}
	if cp := in.CapacityProviderStrategy; len(cp) != 1 || aws.StringValue(cp[0].CapacityProvider) != "FARGATE_SPOT" {
		t.Fatalf("capacity provider strategy = %v", cp)
	}
	vpc := in.NetworkConfiguration.AwsvpcConfiguration
	if got := aws.StringValueSlice(vpc.Subnets); strings.Join(got, ",") != "subnet-1,subnet-2" {
		t.Fatalf("subnets = %v", got)
	}
	if got := aws.StringValueSlice(vpc.SecurityGroups); strings.Join(got, ",") != "sg-1" || aws.StringValue(vpc.AssignPublicIp) != ecs.AssignPublicIpDisabled {
		t.Fatalf("security groups = %v, public ip = %s", got, aws.StringValue(vpc.AssignPublicIp))
	}
	if aws.StringValue(in.StartedBy) != "audit-11111111-2222-3333-4444-555555555555" {
		t.Fatalf("startedBy = %s", aws.StringValue(in.StartedBy))
	}
	if n := len(aws.StringValue(in.ClientToken)); n == 0 || n > 64 {
		t.Fatalf("client token length %d, want 1..64", n)
	}
	if in.Overrides != nil {
		t.Fatal("the task definition's own command (audits --once) must run unchanged")
	}
}

// A failed call or a placement failure is retried with the same client token,
// so a retry of a request that did go through gets the same task back.
func TestECSRunnerRetriesWithTheSameToken(t *testing.T) {
	calls := []func() (*ecs.RunTaskOutput, error){
		func() (*ecs.RunTaskOutput, error) { return nil, errors.New("ThrottlingException") },
		func() (*ecs.RunTaskOutput, error) {
			return &ecs.RunTaskOutput{Failures: []*ecs.Failure{{Reason: aws.String("RESOURCE:CAPACITY")}}}, nil
		},
		started,
	}
	f := &fakeStarter{results: calls}
	testECSRunner(f).launch(7, "abc", "audit-abc-1")
	if len(f.inputs) != 3 {
		t.Fatalf("RunTask called %d times, want 3", len(f.inputs))
	}
	for _, in := range f.inputs {
		if aws.StringValue(in.ClientToken) != "audit-abc-1" {
			t.Fatalf("retry used token %q", aws.StringValue(in.ClientToken))
		}
	}
}

// When no task can be started the runner gives up after its attempts; the
// audit stays queued for the next task (it never fails the audit itself).
func TestECSRunnerGivesUpAfterItsAttempts(t *testing.T) {
	f := &fakeStarter{results: []func() (*ecs.RunTaskOutput, error){
		func() (*ecs.RunTaskOutput, error) { return nil, errors.New("AccessDeniedException") },
	}}
	testECSRunner(f).launch(7, "abc", "audit-abc-1")
	if len(f.inputs) != 3 {
		t.Fatalf("RunTask called %d times, want 3", len(f.inputs))
	}
}

// Start returns at once and launches in the background; the long token is cut
// to the 64 characters ECS allows, keeping its unique end.
func TestECSRunnerStartIsAsync(t *testing.T) {
	f := &fakeStarter{results: []func() (*ecs.RunTaskOutput, error){started}}
	r := testECSRunner(f)
	r.Start(7, &Audit{AuditID: "11111111-2222-3333-4444-555555555555", Status: StatusQueued})
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		f.mu.Lock()
		n := len(f.inputs)
		f.mu.Unlock()
		if n == 1 {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatal("Start did not launch a task")
}

func TestECSConfigIsRequired(t *testing.T) {
	_, err := NewRunner(RunnerECS, logger.New(), &fakeStore{}, ECSConfig{Cluster: "audit-reports"})
	if err == nil || !strings.Contains(err.Error(), "AUDITS_ECS_TASK_DEFINITION") || !strings.Contains(err.Error(), "AUDITS_ECS_SUBNETS") {
		t.Fatalf("err = %v, want the missing settings named", err)
	}
	r, err := NewRunner(RunnerECS, logger.New(), &fakeStore{}, ECSConfig{Cluster: "c", TaskDefinition: "t", Subnets: []string{"s"}, Region: "eu-central-1"})
	if err != nil {
		t.Fatal(err)
	}
	if got := fmt.Sprintf("%T", r); got != "*audits.ecsRunner" {
		t.Fatalf("got %s", got)
	}
	if cp := r.(*ecsRunner).cfg.CapacityProvider; cp != "FARGATE" {
		t.Fatalf("default capacity provider = %q, want FARGATE", cp)
	}
}

func TestSplitList(t *testing.T) {
	if got := SplitList(" subnet-1, ,subnet-2 ,"); strings.Join(got, "|") != "subnet-1|subnet-2" {
		t.Fatalf("SplitList = %q", got)
	}
	if got := SplitList(""); got != nil {
		t.Fatalf("SplitList(\"\") = %q, want nil", got)
	}
}
