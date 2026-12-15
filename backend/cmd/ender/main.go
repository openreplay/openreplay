package main

import (
	"context"
	"os"
	"os/signal"
	"syscall"
	"time"

	config "openreplay/backend/internal/config/ender"
	"openreplay/backend/internal/ender"
	"openreplay/backend/pkg/cleanup"
	"openreplay/backend/pkg/cleanup/registry"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/health"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/messages"
	"openreplay/backend/pkg/metrics"
	"openreplay/backend/pkg/metrics/database"
	enderMetrics "openreplay/backend/pkg/metrics/ender"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/queue"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/sessions"
)

func main() {
	ctx := context.Background()
	log := logger.New()
	cfg := config.New(log)

	h := health.New()

	dbMetric := database.New("ender")
	enderMetric := enderMetrics.New("ender")
	metrics.New(log, append(enderMetric.List(), dbMetric.List()...))

	pgConn, err := pool.New(dbMetric, cfg.Postgres.String())
	if err != nil {
		log.Fatal(ctx, "can't init postgres connection: %s", err)
	}
	defer pgConn.Close()
	h.Register("postgres", func(ctx context.Context) error {
		return pgConn.Ping(ctx)
	})

	redisClient, err := redis.New(&cfg.Redis)
	if err != nil {
		log.Warn(ctx, "can't init redis connection: %s", err)
	}
	defer redisClient.Close()
	h.Register("redis", func(ctx context.Context) error {
		return redisClient.Ping(ctx)
	})

	projManager := projects.New(log, pgConn, redisClient, dbMetric)
	sessManager := sessions.New(log, pgConn, projManager, redisClient, dbMetric, sessions.IgnoreInactiveProjects)

	cleanupRegistry := registry.New(log, redisClient)
	sessionEndGenerator, err := ender.New(log, enderMetric, cleanupRegistry, ender.EVENTS_SESSION_END_TIMEOUT, cfg.PartitionsNumber,
		cfg.SessionEndDeliveryTimeout, cfg.SessionEndCommitHold)
	if err != nil {
		log.Fatal(ctx, "can't init ender service: %s", err)
	}

	mobileMessages := []int{90, 92, 93, 94, 95, 96, 97, 98, 99, 100, 101, 102, 103, 104, 105, 107, 110, 111}

	producer := queue.NewProducer(cfg.MessageSizeLimit, true)
	h.Register("producer", func(ctx context.Context) error {
		return producer.Ping(ctx)
	})

	cleanupDispatcher, err := cleanup.NewDispatcher(log, cfg, producer, pgConn, redisClient)
	if err != nil {
		log.Fatal(ctx, "can't init cleanup dispatcher: %s", err)
	}

	consumer, err := queue.NewConsumer(
		log,
		cfg.GroupEnder,
		[]string{
			cfg.TopicRawWeb,
			cfg.TopicRawMobile,
		},
		messages.NewEnderMessageIterator(
			log,
			func(msg messages.Message) { sessionEndGenerator.UpdateSession(msg) },
			append([]int{messages.MsgTimestamp}, mobileMessages...),
			false),
		false,
		cfg.MessageSizeLimit,
		func(t types.RebalanceType, partitions []uint64) {
			if t == types.RebalanceTypeRevoke {
				sessionEndGenerator.Disable()
				cleanupDispatcher.ActivePartitions(nil)
			} else {
				sessionEndGenerator.ActivePartitions(partitions)
				sessionEndGenerator.Enable()
				cleanupDispatcher.ActivePartitions(partitions)
			}
		},
		-ender.EVENTS_BACK_COMMIT_GAP,
	)
	if err != nil {
		log.Fatal(ctx, "can't init message consumer: %s", err)
	}
	h.Register("consumer", func(ctx context.Context) error {
		return consumer.Ping(ctx)
	})

	log.Info(ctx, "Ender service started")

	sigchan := make(chan os.Signal, 1)
	signal.Notify(sigchan, syscall.SIGINT, syscall.SIGTERM)

	tick := time.Tick(ender.EVENTS_COMMIT_INTERVAL * time.Millisecond)
	lastCommit := time.Now()
	for {
		select {
		case sig := <-sigchan:
			log.Info(ctx, "Caught signal %v: terminating", sig)
			producer.Close(cfg.ProducerTimeout)
			sessionEndGenerator.ApplyDeliveries()
			if pending := sessionEndGenerator.Pending(); pending > 0 {
				log.Warn(ctx, "%d sessions wait for sessionEnd delivery, offsets are not committed on shutdown", pending)
			} else if err := consumer.CommitBack(ender.EVENTS_BACK_COMMIT_GAP); err != nil {
				log.Error(ctx, "can't commit messages with offset: %s", err)
			}
			consumer.Close()
			cleanupDispatcher.Close()
			os.Exit(0)
		case <-tick:
			details := ender.NewLogDetails()
			sessionEndGenerator.HandleEndedSessions(func(candidates map[uint64]uint64, retry map[uint64]bool) map[uint64]bool {
				return processEndedBatch(ctx, candidates, retry, sessManager, producer, cfg, log, details, sessionEndGenerator)
			})
			details.Log(log, ctx)
			details.Record(enderMetric)
			producer.Flush(cfg.ProducerTimeout)
			sessionEndGenerator.ApplyDeliveries()
			if pending := sessionEndGenerator.Pending(); pending > 0 {
				log.Warn(ctx, "%d sessions wait for sessionEnd delivery, offsets are not committed (last commit %s ago)",
					pending, time.Since(lastCommit).Round(time.Second))
			} else if err := consumer.CommitBack(ender.EVENTS_BACK_COMMIT_GAP); err != nil {
				log.Error(ctx, "can't commit messages with offset: %s", err)
			} else {
				lastCommit = time.Now()
			}
			enderMetric.SetSecondsSinceCommit(time.Since(lastCommit).Seconds())
		default:
			if err := consumer.ConsumeNext(); err != nil {
				log.Fatal(ctx, "error on consuming: %s", err)
			}
		}
	}
}

func processEndedBatch(
	ctx context.Context,
	candidates map[uint64]uint64,
	retry map[uint64]bool,
	sessManager sessions.Sessions,
	producer types.Producer,
	cfg *config.Config,
	log logger.Logger,
	details *ender.LogDetails,
	tracker ender.DeliveryTracker,
) map[uint64]bool {
	if len(candidates) == 0 {
		return map[uint64]bool{}
	}
	ids := make([]uint64, 0, len(candidates))
	for sessionID := range candidates {
		ids = append(ids, sessionID)
	}
	loaded, err := sessManager.GetManySessions(ids)
	if err != nil {
		details.LoadErrors += len(ids)
		log.Error(ctx, "can't get sessions from database: %s", err)
		return map[uint64]bool{}
	}
	return ender.ProcessEndedSessions(ctx, candidates, retry, loaded, sessManager, producer, cfg, log, details, tracker)
}
