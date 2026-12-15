package audits

import (
	"context"
	"errors"
	"fmt"
	"strings"
	"time"

	"github.com/aws/aws-sdk-go/aws"
	"github.com/aws/aws-sdk-go/aws/session"
	"github.com/aws/aws-sdk-go/service/ecs"

	"openreplay/backend/pkg/logger"
)

// ECSConfig says where AUDITS_RUNNER=ecs starts the report job: an ECS task
// definition running the report job (ee/audits) with `--once` (it
// claims every queued audit, requeues runs whose worker died, and exits once the
// queue is empty), on a cluster, in subnets and security groups that reach
// Postgres, ClickHouse and Bedrock.
type ECSConfig struct {
	Cluster          string
	TaskDefinition   string   // family or family:revision; the family alone runs the latest revision
	Subnets          []string // awsvpc subnets; no public IP is assigned
	SecurityGroups   []string
	CapacityProvider string // FARGATE (default) or FARGATE_SPOT
	Region           string // empty: the SDK's default (AWS_REGION / AWS_DEFAULT_REGION)
}

func (c ECSConfig) validate() error {
	var missing []string
	if c.Cluster == "" {
		missing = append(missing, "AUDITS_ECS_CLUSTER")
	}
	if c.TaskDefinition == "" {
		missing = append(missing, "AUDITS_ECS_TASK_DEFINITION")
	}
	if len(c.Subnets) == 0 {
		missing = append(missing, "AUDITS_ECS_SUBNETS")
	}
	if len(missing) > 0 {
		return fmt.Errorf("AUDITS_RUNNER=ecs needs %s", strings.Join(missing, ", "))
	}
	return nil
}

// SplitList turns a comma-separated setting into its non-empty, trimmed items.
func SplitList(s string) []string {
	var out []string
	for _, p := range strings.Split(s, ",") {
		if p = strings.TrimSpace(p); p != "" {
			out = append(out, p)
		}
	}
	return out
}

// taskStarter is the one ECS call the runner makes; *ecs.ECS satisfies it.
type taskStarter interface {
	RunTask(*ecs.RunTaskInput) (*ecs.RunTaskOutput, error)
}

// ecsRunner leaves the audit queued, exactly like queueRunner, and starts one
// report-job task to pick it up, so the job runs only while there is work. A
// task drains the whole queue, so several audits created together are safe:
// whichever task claims an audit first runs it (FOR UPDATE SKIP LOCKED) and the
// others find less to do and exit. If no task can be started the audit stays
// queued for the next task: the next audit's, a rerun's, or the scheduled
// safety-net run of the same task definition.
type ecsRunner struct {
	log      logger.Logger
	cfg      ECSConfig
	ecs      taskStarter
	attempts int
	backoff  time.Duration
}

func newECSRunner(log logger.Logger, cfg ECSConfig) (Runner, error) {
	if err := cfg.validate(); err != nil {
		return nil, err
	}
	if cfg.CapacityProvider == "" {
		cfg.CapacityProvider = "FARGATE"
	}
	awsCfg := &aws.Config{}
	if cfg.Region != "" {
		awsCfg.Region = aws.String(cfg.Region)
	}
	sess, err := session.NewSession(awsCfg)
	if err != nil {
		return nil, fmt.Errorf("AUDITS_RUNNER=ecs: aws session: %w", err)
	}
	return &ecsRunner{log: log, cfg: cfg, ecs: ecs.New(sess), attempts: 3, backoff: 2 * time.Second}, nil
}

// Start returns at once; the task is started in the background.
func (r *ecsRunner) Start(projectID int, a *Audit) {
	auditID := a.AuditID
	// One token per Start, reused by its retries: a retry after a timeout whose
	// request did go through gets the same task back instead of a second one,
	// while a later rerun of the same audit still starts a new task.
	token := fmt.Sprintf("audit-%s-%d", auditID, time.Now().UnixNano())
	go r.launch(projectID, auditID, token)
}

func (r *ecsRunner) input(auditID, token string) *ecs.RunTaskInput {
	if len(token) > 64 {
		token = token[len(token)-64:]
	}
	return &ecs.RunTaskInput{
		Cluster:        aws.String(r.cfg.Cluster),
		TaskDefinition: aws.String(r.cfg.TaskDefinition),
		Count:          aws.Int64(1),
		CapacityProviderStrategy: []*ecs.CapacityProviderStrategyItem{
			{CapacityProvider: aws.String(r.cfg.CapacityProvider), Weight: aws.Int64(1)},
		},
		NetworkConfiguration: &ecs.NetworkConfiguration{AwsvpcConfiguration: &ecs.AwsVpcConfiguration{
			Subnets:        aws.StringSlice(r.cfg.Subnets),
			SecurityGroups: aws.StringSlice(r.cfg.SecurityGroups),
			AssignPublicIp: aws.String(ecs.AssignPublicIpDisabled),
		}},
		StartedBy:   aws.String("audit-" + auditID),
		ClientToken: aws.String(token),
	}
}

// launch starts the task, retrying a failed call or a placement failure (no
// capacity, throttling) a few times with a growing pause.
func (r *ecsRunner) launch(projectID int, auditID, token string) {
	ctx := context.Background()
	var last error
	for attempt := 1; attempt <= r.attempts; attempt++ {
		out, err := r.ecs.RunTask(r.input(auditID, token))
		switch {
		case err != nil:
			last = err
		case len(out.Failures) > 0:
			f := out.Failures[0]
			last = fmt.Errorf("%s %s", aws.StringValue(f.Reason), aws.StringValue(f.Detail))
		case len(out.Tasks) == 0:
			last = errors.New("RunTask started no task")
		default:
			r.log.Info(ctx, "audit %s (project %d): report task %s started", auditID, projectID, aws.StringValue(out.Tasks[0].TaskArn))
			return
		}
		if attempt < r.attempts {
			time.Sleep(r.backoff * time.Duration(attempt))
		}
	}
	r.log.Error(ctx, "audit %s (project %d) stays queued: no report task could be started: %.300s", auditID, projectID, last)
}
