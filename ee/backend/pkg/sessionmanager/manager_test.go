package sessionmanager

import (
	"context"
	"errors"
	"sync"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"

	"openreplay/backend/pkg/logger"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
)

// fakeNodesHook answers redis commands in place of a server: one node n2 with session s2
type fakeNodesHook struct {
	failGet bool
}

func (h *fakeNodesHook) DialHook(next redis.DialHook) redis.DialHook { return next }

func (h *fakeNodesHook) ProcessPipelineHook(next redis.ProcessPipelineHook) redis.ProcessPipelineHook {
	return next
}

func (h *fakeNodesHook) ProcessHook(next redis.ProcessHook) redis.ProcessHook {
	return func(ctx context.Context, cmd redis.Cmder) error {
		switch c := cmd.(type) {
		case *redis.ScanCmd:
			if c.Name() == "scan" {
				c.SetVal([]string{"assist:nodes:n2"}, 0)
			} else {
				c.SetVal(nil, 0)
			}
		case *redis.StringCmd:
			if h.failGet {
				c.SetErr(errors.New("i/o timeout"))
			} else {
				c.SetVal(`["s2"]`)
			}
		case *redis.SliceCmd:
			c.SetVal([]interface{}{`{"projectID":"1","sessionID":"s2"}`})
		case *redis.IntCmd:
			c.SetVal(0)
		}
		return cmd.Err()
	}
}

func newTestManager(hook *fakeNodesHook) *sessionManagerImpl {
	client := redis.NewClient(&redis.Options{Addr: "127.0.0.1:0"})
	client.AddHook(hook)
	return &sessionManagerImpl{
		ctx:       context.Background(),
		log:       logger.New(),
		client:    client,
		ticker:    time.NewTicker(time.Hour),
		wg:        &sync.WaitGroup{},
		stopChan:  make(chan struct{}),
		mutex:     &sync.RWMutex{},
		cache:     make(map[string]*SessionData),
		sorted:    make([]*SessionData, 0),
		batchSize: 10,
		scanSize:  10,
		metrics:   assistMetrics.New("test"),
	}
}

func TestUpdateSessions_FailedNodeReadKeepsCachedSessions(t *testing.T) {
	hook := &fakeNodesHook{}
	sm := newTestManager(hook)
	defer sm.ticker.Stop()

	sm.loadSessions()
	if _, err := sm.GetByID("1", "s2"); err != nil {
		t.Fatalf("expected s2 to be loaded, got %v", err)
	}

	// Reading n2's session list fails for one cycle
	hook.failGet = true
	sm.updateSessions()

	if _, err := sm.GetByID("1", "s2"); err != nil {
		t.Fatalf("expected s2 to stay cached after a failed node read, got %v", err)
	}
	if _, total, _, _ := sm.GetAll("1", nil, Asc, 1, 10); total != 1 {
		t.Fatalf("expected s2 in the live list, got %d sessions", total)
	}
}
