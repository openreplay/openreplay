package main

import (
	"context"

	spotConfig "openreplay/backend/internal/config/spot"
	"openreplay/backend/pkg/db/postgres/pool"
	"openreplay/backend/pkg/health"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/metrics"
	databaseMetrics "openreplay/backend/pkg/metrics/database"
	objMetrics "openreplay/backend/pkg/metrics/objectstorage"
	spotMetrics "openreplay/backend/pkg/metrics/spot"
	"openreplay/backend/pkg/metrics/web"
	"openreplay/backend/pkg/server"
	"openreplay/backend/pkg/server/api"
	"openreplay/backend/pkg/server/middleware"
	"openreplay/backend/pkg/spot"
	"openreplay/backend/pkg/spot/keys"
)

func main() {
	ctx := context.Background()
	log := logger.New()
	cfg := spotConfig.New(log)

	h := health.New()

	webMetrics := web.New("spot")
	spotMetric := spotMetrics.New("spot")
	dbMetric := databaseMetrics.New("spot")
	storageMetrics := objMetrics.New("spot")
	metrics.New(log, append(append(webMetrics.List(), append(spotMetric.List(), dbMetric.List()...)...), storageMetrics.List()...))

	pgPool, err := pool.New(dbMetric, cfg.Postgres.String())
	if err != nil {
		log.Fatal(ctx, "can't init postgres connection: %s", err)
	}
	defer pgPool.Close()
	h.Register("postgres", func(ctx context.Context) error {
		return pgPool.Ping(ctx)
	})

	keys := keys.NewKeys(log, pgPool)
	services, err := spot.NewServiceBuilder(log, cfg, webMetrics, spotMetric, storageMetrics, pgPool, keys)
	if err != nil {
		log.Fatal(ctx, "can't init services: %s", err)
	}

	prefix := api.NoPrefix

	middlewares, err := middleware.NewMiddlewareBuilder(log, cfg.JWTSecret, &cfg.HTTP, &cfg.RateLimiter, prefix, pgPool, dbMetric, services.Handlers(), nil, nil, &cfg.JWTSpotSecret, keys)
	if err != nil {
		log.Fatal(ctx, "can't init middlewares: %s", err)
	}

	router, err := api.NewRouter(log, &cfg.HTTP, prefix, services.Handlers(), middlewares.Middlewares())
	if err != nil {
		log.Fatal(ctx, "failed while creating router: %s", err)
	}

	server.Run(ctx, log, &cfg.HTTP, router)
}
