package assist

import (
	"context"
	"errors"
	"fmt"
	"net"
	"testing"
	"time"

	"github.com/jackc/pgx/v5"
	"github.com/redis/go-redis/v9"

	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/logger"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
)

type fakeRedis struct {
	redis.Cmdable
	lists map[string][]string
	sets  map[string]map[string]bool
	keys  map[string]bool
}

func newFakeRedis(queue ...string) *fakeRedis {
	return &fakeRedis{
		lists: map[string][]string{statsQueue: queue},
		sets:  map[string]map[string]bool{},
		keys:  map[string]bool{},
	}
}

func (r *fakeRedis) LLen(ctx context.Context, key string) *redis.IntCmd {
	return redis.NewIntResult(int64(len(r.lists[key])), nil)
}

func (r *fakeRedis) LMove(ctx context.Context, source, destination, srcpos, destpos string) *redis.StringCmd {
	src := r.lists[source]
	if len(src) == 0 {
		return redis.NewStringResult("", redis.Nil)
	}
	var v string
	if srcpos == "LEFT" {
		v, r.lists[source] = src[0], src[1:]
	} else {
		v, r.lists[source] = src[len(src)-1], src[:len(src)-1]
	}
	if destpos == "LEFT" {
		r.lists[destination] = append([]string{v}, r.lists[destination]...)
	} else {
		r.lists[destination] = append(r.lists[destination], v)
	}
	return redis.NewStringResult(v, nil)
}

func (r *fakeRedis) LPush(ctx context.Context, key string, values ...interface{}) *redis.IntCmd {
	for _, v := range values {
		r.lists[key] = append([]string{v.(string)}, r.lists[key]...)
	}
	return redis.NewIntResult(int64(len(r.lists[key])), nil)
}

func (r *fakeRedis) Del(ctx context.Context, keys ...string) *redis.IntCmd {
	for _, k := range keys {
		delete(r.lists, k)
		delete(r.keys, k)
	}
	return redis.NewIntResult(int64(len(keys)), nil)
}

func (r *fakeRedis) Set(ctx context.Context, key string, value interface{}, expiration time.Duration) *redis.StatusCmd {
	r.keys[key] = true
	return redis.NewStatusResult("OK", nil)
}

func (r *fakeRedis) Exists(ctx context.Context, keys ...string) *redis.IntCmd {
	var n int64
	for _, k := range keys {
		if r.keys[k] {
			n++
		}
	}
	return redis.NewIntResult(n, nil)
}

func (r *fakeRedis) SAdd(ctx context.Context, key string, members ...interface{}) *redis.IntCmd {
	if r.sets[key] == nil {
		r.sets[key] = map[string]bool{}
	}
	for _, m := range members {
		r.sets[key][m.(string)] = true
	}
	return redis.NewIntResult(int64(len(members)), nil)
}

func (r *fakeRedis) SMembers(ctx context.Context, key string) *redis.StringSliceCmd {
	var res []string
	for m := range r.sets[key] {
		res = append(res, m)
	}
	return redis.NewStringSliceResult(res, nil)
}

func (r *fakeRedis) SRem(ctx context.Context, key string, members ...interface{}) *redis.IntCmd {
	for _, m := range members {
		delete(r.sets[key], m.(string))
	}
	return redis.NewIntResult(int64(len(members)), nil)
}

type fakeStatsRow struct {
	eventID string
	err     error
}

func (r fakeStatsRow) Scan(dest ...interface{}) error {
	if r.err != nil {
		return r.err
	}
	*dest[0].(*string) = r.eventID
	return nil
}

type fakeStatsPool struct {
	failInserts int
	timestamps  map[string]int64
	durations   map[string]int64
	updates     int
}

func newFakeStatsPool() *fakeStatsPool {
	return &fakeStatsPool{timestamps: map[string]int64{}, durations: map[string]int64{}}
}

func (p *fakeStatsPool) Query(sql string, args ...interface{}) (pgx.Rows, error) { return nil, nil }
func (p *fakeStatsPool) QueryRow(sql string, args ...interface{}) pgx.Row {
	p.updates++
	id := args[1].(string)
	ts, ok := p.timestamps[id]
	if !ok {
		return fakeStatsRow{err: pgx.ErrNoRows}
	}
	p.durations[id] = args[0].(int64) - ts
	return fakeStatsRow{eventID: id}
}
func (p *fakeStatsPool) Exec(sql string, arguments ...interface{}) error {
	if p.failInserts > 0 {
		p.failInserts--
		return &net.OpError{Op: "read", Net: "tcp", Err: errors.New("connection reset")}
	}
	if _, ok := p.timestamps[arguments[0].(string)]; !ok {
		p.timestamps[arguments[0].(string)] = arguments[5].(int64)
	}
	return nil
}
func (p *fakeStatsPool) ExecContext(ctx context.Context, sql string, arguments ...interface{}) error {
	return nil
}
func (p *fakeStatsPool) SendBatch(b *pgx.Batch) pgx.BatchResults { return nil }
func (p *fakeStatsPool) Begin() (*pool.Tx, error)                { return nil, nil }
func (p *fakeStatsPool) Ping(ctx context.Context) error          { return nil }
func (p *fakeStatsPool) Close()                                  {}

func statsEventID(id, state string, ts int64) string {
	return fmt.Sprintf(`{"project_id":1,"session_id":"s1","agent_id":2,"event_id":"%s","event_type":"call","event_state":"%s","timestamp":%d}`, id, state, ts)
}

func statsEvent(state string, ts int64) string {
	return statsEventID("e1", state, ts)
}

func newTestStats(rdb *fakeRedis, pg *fakeStatsPool, id string) *assistStatsImpl {
	return &assistStatsImpl{
		log:         logger.New(),
		pgClient:    pg,
		redisClient: rdb,
		metrics:     assistMetrics.New("test"),
		ticker:      time.NewTicker(time.Hour),
		stopChan:    make(chan struct{}),
		instanceID:  id,
	}
}

func TestLoadData_FailedWritesAreRetried(t *testing.T) {
	rdb := newFakeRedis(statsEvent("start", 1000), statsEvent("end", 5000))
	pg := newFakeStatsPool()
	pg.failInserts = 1
	as := newTestStats(rdb, pg, "a")
	defer as.ticker.Stop()

	// First pass: the INSERT fails, so the end event finds no row to update
	as.loadData()
	as.loadData()

	if d, ok := pg.durations["e1"]; !ok || d != 4000 {
		t.Fatalf("expected duration 4000 for e1 after retry, got %d (set=%v)", d, ok)
	}
	if len(rdb.lists[statsQueue]) != 0 || len(rdb.lists[statsProcessing+"a"]) != 0 {
		t.Fatalf("expected empty queues, got queue=%v processing=%v", rdb.lists[statsQueue], rdb.lists[statsProcessing+"a"])
	}
}

func TestLoadData_EndWithoutStartIsDroppedAfterRetries(t *testing.T) {
	rdb := newFakeRedis(statsEventID("orphan", "end", 5000))
	pg := newFakeStatsPool()
	as := newTestStats(rdb, pg, "a")
	defer as.ticker.Stop()

	for i := 0; i < statsMaxRetries+5; i++ {
		as.loadData()
	}

	if pg.updates != statsMaxRetries+1 {
		t.Fatalf("expected %d update attempts, got %d", statsMaxRetries+1, pg.updates)
	}
	if len(rdb.lists[statsQueue]) != 0 || len(rdb.lists[statsProcessing+"a"]) != 0 {
		t.Fatalf("expected empty queues, got queue=%v processing=%v", rdb.lists[statsQueue], rdb.lists[statsProcessing+"a"])
	}
}

func TestLoadData_ProcessingListOfOtherInstance(t *testing.T) {
	rdb := newFakeRedis()
	pg := newFakeStatsPool()
	a := newTestStats(rdb, pg, "a")
	b := newTestStats(rdb, pg, "b")
	defer a.ticker.Stop()
	defer b.ticker.Stop()

	// Instance a took the event and is still working on it
	a.heartbeat(context.Background())
	rdb.lists[statsProcessing+"a"] = []string{statsEvent("start", 1000)}

	b.loadData()
	if len(pg.timestamps) != 0 || len(rdb.lists[statsProcessing+"a"]) != 1 {
		t.Fatalf("live instance's events were taken: processing=%v", rdb.lists[statsProcessing+"a"])
	}

	// Instance a crashes and its heartbeat expires
	delete(rdb.keys, statsConsumerAlive+"a")
	b.loadData()
	if _, ok := pg.timestamps["e1"]; !ok {
		t.Fatalf("expected the crashed instance's event to be written")
	}
	if len(rdb.lists[statsProcessing+"a"]) != 0 || rdb.sets[statsConsumers]["a"] {
		t.Fatalf("expected crashed instance to be cleaned up, got processing=%v", rdb.lists[statsProcessing+"a"])
	}
}
