package main

import (
	"context"

	sessionConfig "openreplay/backend/internal/config/api"
	apiService "openreplay/backend/pkg/api"
	"openreplay/backend/pkg/canvas"
	"openreplay/backend/pkg/db/clickhouse"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/health"
	"openreplay/backend/pkg/license"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/metrics"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
	"openreplay/backend/pkg/metrics/database"
	objMetrics "openreplay/backend/pkg/metrics/objectstorage"
	"openreplay/backend/pkg/metrics/web"
	"openreplay/backend/pkg/objectstorage/store"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/server"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/middleware"
	"openreplay/backend/pkg/server/tenant"
)

func main() {
	ctx := context.Background()
	log := logger.New()
	cfg := sessionConfig.New(log)
	license.CheckLicense()

	h := health.New()

	webMetrics := web.New("api")
	dbMetric := database.New("api")
	assistMetric := assistMetrics.New("assist")
	storageMetrics := objMetrics.New("api")
	metrics.New(log, append(append(append(webMetrics.List(), dbMetric.List()...), assistMetric.List()...), storageMetrics.List()...))

	pgPool, err := pool.New(dbMetric, cfg.Postgres.String())
	if err != nil {
		log.Fatal(ctx, "can't init postgres connection pool: %s", err)
	}
	defer pgPool.Close()

	h.Register("postgres", func(ctx context.Context) error {
		return pgPool.Ping(ctx)
	})

	redisClient, err := redis.New(&cfg.Redis)
	if err != nil {
		log.Warn(ctx, "can't init redis connection: %s", err)
	}
	defer redisClient.Close()

	h.Register("redis", func(ctx context.Context) error {
		return redisClient.Ping(ctx)
	})

	chConnection, err := clickhouse.NewConnection(cfg.Clickhouse)
	if err != nil {
		log.Fatal(ctx, "can't init clickhouse connection: %s", err)
	}
	h.Register("clickhouse", func(ctx context.Context) error {
		return chConnection.Ping(ctx)
	})

	chSessionFactory, err := clickhouse.NewSessionFactory(cfg.Clickhouse)
	if err != nil {
		log.Fatal(ctx, "can't init clickhouse session factory: %s", err)
	}

	objStore, err := store.NewStore(&cfg.ObjectsConfig, storageMetrics)
	if err != nil {
		log.Fatal(ctx, "can't init object storage: %s", err)
	}

	projects := projects.New(log, pgPool, redisClient, dbMetric)
	if err != nil {
		log.Fatal(ctx, "can't init project service: %s", err)
	}

	canvases, err := canvas.New(log, pgPool, dbMetric, cfg.MaxCanvasesPerSession)
	if err != nil {
		log.Fatal(ctx, "can't init project service: %s", err)
	}

	services, err := apiService.NewServiceBuilder(log, cfg, webMetrics, assistMetric, dbMetric, pgPool, redisClient, chConnection, chSessionFactory, objStore, projects, canvases)
	if err != nil {
		log.Fatal(ctx, "can't init services and handlers: %s", err)
	}

	tenants := tenant.New(pgPool)
	prefix := api.NoPrefix

	middlewares, err := middleware.NewMiddlewareBuilder(log, cfg.JWTSecret, &cfg.HTTP, &cfg.RateLimiter, prefix, pgPool, dbMetric, services.Handlers(), tenants, projects, nil, nil)
	if err != nil {
		log.Fatal(ctx, "can't init middlewares: %s", err)
	}

	router, err := api.NewRouter(log, &cfg.HTTP, prefix, services.Handlers(), middlewares.Middlewares())
	if err != nil {
		log.Fatal(ctx, "failed while creating router: %s", err)
	}

	services.Run()
	server.Run(ctx, log, &cfg.HTTP, router)
	services.Close()
}
