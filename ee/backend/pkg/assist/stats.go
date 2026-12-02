package assist

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"strconv"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/redis/go-redis/v9"

	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
)

type FlexUint32 uint32

func (f *FlexUint32) UnmarshalJSON(data []byte) error {
	var num float64
	if err := json.Unmarshal(data, &num); err == nil {
		*f = FlexUint32(num)
		return nil
	}
	var str string
	if err := json.Unmarshal(data, &str); err != nil {
		return err
	}
	n, err := strconv.ParseUint(str, 10, 32)
	if err != nil {
		return err
	}
	*f = FlexUint32(n)
	return nil
}

const (
	statsQueue           = "assist:stats"
	statsProcessing      = "assist:stats:processing:"
	statsConsumers       = "assist:stats:consumers"
	statsConsumerAlive   = "assist:stats:consumer:"
	statsBatchSize       = 1000
	statsMaxRetries      = 5
	statsHeartbeatTTL    = 3 * time.Minute
	statsHeartbeatPeriod = 30 * time.Second
)

var errStartEventNotFound = errors.New("start event not found")

type assistStatsImpl struct {
	log         logger.Logger
	pgClient    pool.Pool
	redisClient redis.Cmdable
	metrics     assistMetrics.Assist
	ticker      *time.Ticker
	stopChan    chan struct{}
	instanceID  string
	lastBeat    time.Time
}

type AssistStats interface {
	Stop()
}

func NewAssistStats(log logger.Logger, pgClient pool.Pool, redisClient *redis.Client, metrics assistMetrics.Assist) (AssistStats, error) {
	switch {
	case log == nil:
		return nil, errors.New("logger is empty")
	case pgClient == nil:
		return nil, errors.New("pg client is empty")
	case redisClient == nil:
		return nil, errors.New("redis client is empty")
	case metrics == nil:
		return nil, errors.New("metrics is empty")
	}
	stats := &assistStatsImpl{
		log:         log,
		pgClient:    pgClient,
		redisClient: redisClient,
		metrics:     metrics,
		ticker:      time.NewTicker(time.Minute),
		stopChan:    make(chan struct{}),
		instanceID:  uuid.New().String(),
	}
	stats.init()
	return stats, nil
}

func (as *assistStatsImpl) init() {
	as.log.Debug(context.Background(), "Starting assist stats")
	as.heartbeat(context.Background())

	go func() {
		for {
			select {
			case <-as.ticker.C:
				as.loadData()
			case <-as.stopChan:
				as.log.Debug(context.Background(), "Stopping assist stats")
				return
			}
		}
	}()
}

type AssistStatsEvent struct {
	ProjectID  FlexUint32 `json:"project_id"`
	SessionID  string     `json:"session_id"`
	AgentID    FlexUint32 `json:"agent_id"`
	EventID    string     `json:"event_id"`
	EventType  string     `json:"event_type"`
	EventState string     `json:"event_state"`
	Timestamp  int64      `json:"timestamp"`
	Retries    int        `json:"retries,omitempty"`
}

func (as *assistStatsImpl) loadData() {
	ctx := context.Background()
	processing := statsProcessing + as.instanceID

	as.heartbeat(ctx)
	as.recoverProcessing(ctx)

	if depth, err := as.redisClient.LLen(ctx, statsQueue).Result(); err == nil {
		as.metrics.RecordStatsQueueDepth(float64(depth))
	}

	var (
		loaded int
		retry  []interface{}
	)
	for loaded < statsBatchSize {
		if time.Since(as.lastBeat) > statsHeartbeatPeriod {
			as.heartbeat(ctx)
		}
		// Events stay in this instance's processing list until written, so a crash mid-batch doesn't lose them
		event, err := as.redisClient.LMove(ctx, statsQueue, processing, "LEFT", "RIGHT").Result()
		if err != nil {
			if !errors.Is(err, redis.Nil) {
				as.log.Error(ctx, "Failed to load data from redis: %v", err)
			}
			break
		}
		loaded++
		if next, ok := as.processEvent(ctx, event); ok {
			retry = append(retry, next)
		}
	}
	if loaded == 0 {
		as.log.Debug(ctx, "No data to load from redis")
		return
	}
	as.log.Debug(ctx, "Loaded %d events from redis", loaded)

	if len(retry) > 0 {
		// LPUSH in reverse keeps the original order at the head of the queue
		for i, j := 0, len(retry)-1; i < j; i, j = i+1, j-1 {
			retry[i], retry[j] = retry[j], retry[i]
		}
		if err := as.redisClient.LPush(ctx, statsQueue, retry...).Err(); err != nil {
			// Keep the processing list; the next tick puts it back on the queue
			as.log.Error(ctx, "Failed to requeue events: %v", err)
			return
		}
	}
	if err := as.redisClient.Del(ctx, processing).Err(); err != nil {
		as.log.Error(ctx, "Failed to clear processing list: %v", err)
	}
}

// heartbeat marks this instance as alive, so other instances leave its processing list alone.
func (as *assistStatsImpl) heartbeat(ctx context.Context) {
	as.lastBeat = time.Now()
	if err := as.redisClient.SAdd(ctx, statsConsumers, as.instanceID).Err(); err != nil {
		as.log.Error(ctx, "Failed to register stats consumer: %v", err)
	}
	if err := as.redisClient.Set(ctx, statsConsumerAlive+as.instanceID, 1, statsHeartbeatTTL).Err(); err != nil {
		as.log.Error(ctx, "Failed to refresh stats consumer heartbeat: %v", err)
	}
}

// recoverProcessing puts back on the queue the events left in this instance's processing list
// and in the lists of instances whose heartbeat has expired.
func (as *assistStatsImpl) recoverProcessing(ctx context.Context) {
	ids, err := as.redisClient.SMembers(ctx, statsConsumers).Result()
	if err != nil {
		as.log.Error(ctx, "Failed to list stats consumers: %v", err)
		return
	}
	for _, id := range ids {
		if id != as.instanceID {
			alive, err := as.redisClient.Exists(ctx, statsConsumerAlive+id).Result()
			if err != nil || alive > 0 {
				continue
			}
		}
		if !as.requeueList(ctx, statsProcessing+id) || id == as.instanceID {
			continue
		}
		if err := as.redisClient.SRem(ctx, statsConsumers, id).Err(); err != nil {
			as.log.Error(ctx, "Failed to remove stats consumer: %v", err)
		}
	}
}

func (as *assistStatsImpl) requeueList(ctx context.Context, list string) bool {
	for {
		_, err := as.redisClient.LMove(ctx, list, statsQueue, "RIGHT", "LEFT").Result()
		if err != nil {
			if errors.Is(err, redis.Nil) {
				return true
			}
			as.log.Error(ctx, "Failed to requeue processing events: %v", err)
			return false
		}
	}
}

// processEvent writes the event and returns the form to put back on the queue when it should be retried.
func (as *assistStatsImpl) processEvent(ctx context.Context, event string) (string, bool) {
	e := &AssistStatsEvent{}
	if err := json.Unmarshal([]byte(event), &e); err != nil {
		as.metrics.IncreaseStatsDropped(assistMetrics.DropParse)
		as.log.Error(ctx, "Failed to unmarshal event: %v", err)
		return "", false
	}
	if e.Retries == 0 {
		as.metrics.IncreaseStatsEvents(e.EventType, e.EventState)
	}
	var (
		err    error
		reason string
	)
	switch e.EventState {
	case "start":
		reason = assistMetrics.DropInsert
		err = as.insertEvent(e)
	case "end":
		reason = assistMetrics.DropUpdate
		if e.EventID == "" {
			err = errors.New("end event without event_id")
			break
		}
		err = as.updateEvent(e)
		if errors.Is(err, errStartEventNotFound) {
			reason = assistMetrics.DropNoStartEvent
		}
	default:
		as.metrics.IncreaseStatsDropped(assistMetrics.DropUnknownState)
		as.log.Warn(ctx, "Unknown event type: %s", e.EventType)
		return "", false
	}
	if err == nil {
		return "", false
	}
	// The start row may still arrive from another instance or a retried insert
	retriable := reason == assistMetrics.DropNoStartEvent || isTransientError(err)
	if !retriable || e.Retries >= statsMaxRetries {
		as.metrics.IncreaseStatsDropped(reason)
		as.log.Error(ctx, "Failed to write %s event %s after %d retries: %v", e.EventState, e.EventID, e.Retries, err)
		return "", false
	}
	e.Retries++
	data, mErr := json.Marshal(e)
	if mErr != nil {
		as.metrics.IncreaseStatsDropped(reason)
		as.log.Error(ctx, "Failed to marshal event: %v", mErr)
		return "", false
	}
	as.metrics.IncreaseStatsRetried(reason)
	as.log.Warn(ctx, "Failed to write %s event %s, will retry: %v", e.EventState, e.EventID, err)
	return string(data), true
}

func isTransientError(err error) bool {
	var pgErr *pgconn.PgError
	if errors.As(err, &pgErr) {
		if len(pgErr.Code) < 2 {
			return false
		}
		// connection exception, transaction rollback, insufficient resources, operator intervention
		switch pgErr.Code[:2] {
		case "08", "40", "53", "57":
			return true
		}
		return false
	}
	var netErr net.Error
	return pgconn.Timeout(err) || pgconn.SafeToRetry(err) || errors.As(err, &netErr) ||
		errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF)
}

func (as *assistStatsImpl) insertEvent(event *AssistStatsEvent) error {
	insertQuery := `INSERT INTO assist_events (event_id, project_id, session_id, agent_id, event_type, timestamp) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (event_id) DO NOTHING`
	return as.pgClient.Exec(insertQuery, event.EventID, uint32(event.ProjectID), event.SessionID, int(event.AgentID), event.EventType, event.Timestamp)
}

func (as *assistStatsImpl) updateEvent(event *AssistStatsEvent) error {
	updateQuery := `UPDATE assist_events SET duration = $1 - timestamp WHERE event_id = $2 RETURNING event_id`
	var eventID string
	err := as.pgClient.QueryRow(updateQuery, event.Timestamp, event.EventID).Scan(&eventID)
	if errors.Is(err, pgx.ErrNoRows) {
		return errStartEventNotFound
	}
	return err
}

func (as *assistStatsImpl) Stop() {
	close(as.stopChan)
	as.ticker.Stop()
}
