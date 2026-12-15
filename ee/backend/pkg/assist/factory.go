package assist

import (
	"errors"

	config "openreplay/backend/internal/config/api"
	"openreplay/backend/pkg/db/redis"
	"openreplay/backend/pkg/logger"
	assistMetrics "openreplay/backend/pkg/metrics/assist"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/sessionmanager"
)

func NewAssist(log logger.Logger, cfg *config.Config, redisClient *redis.Client, projects projects.Projects, metrics assistMetrics.Assist) (Assist, error) {
	if redisClient == nil || redisClient.Redis == nil {
		return nil, errors.New("redis connection is required for assist")
	}
	sessManager, err := sessionmanager.New(log, cfg.AssistCacheTTL, cfg.AssistBatchSize, cfg.AssistScanSize, redisClient.Redis, metrics)
	if err != nil {
		return nil, err
	}
	sessManager.Start()
	return newDirect(log, cfg, projects, sessManager), nil
}
