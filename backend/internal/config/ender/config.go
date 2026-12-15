package ender

import (
	"openreplay/backend/internal/config/common"
	"openreplay/backend/internal/config/configurator"
	"openreplay/backend/internal/config/redis"
	"openreplay/backend/pkg/logger"
	"time"
)

type Config struct {
	common.Config
	common.Postgres
	redis.Redis
	ProjectExpiration         time.Duration `env:"PROJECT_EXPIRATION,default=10m"`
	GroupEnder                string        `env:"GROUP_ENDER,required"`
	LoggerTimeout             int           `env:"LOG_QUEUE_STATS_INTERVAL_SEC,required"`
	TopicRawWeb               string        `env:"TOPIC_RAW_WEB,required"`
	TopicRawMobile            string        `env:"TOPIC_RAW_IOS,required"`
	TopicCanvasImages         string        `env:"TOPIC_CANVAS_IMAGES,required"`
	TopicRawImages            string        `env:"TOPIC_RAW_IMAGES,required"`
	TopicTrigger              string        `env:"TOPIC_TRIGGER,required"`
	TopicRawAssets            string        `env:"TOPIC_RAW_ASSETS,required"`
	GroupCleanup              string        `env:"GROUP_CLEANUP,required"`
	CleanupReadGap            time.Duration `env:"CLEANUP_READ_GAP,default=24h"`
	CleanupReaperTick         time.Duration `env:"CLEANUP_REAPER_TICK,default=2m"`
	ProducerTimeout           int           `env:"PRODUCER_TIMEOUT,default=2000"`
	PartitionsNumber          int           `env:"PARTITIONS_NUMBER,required"`
	UseEncryption             bool          `env:"USE_ENCRYPTION,default=false"`
	UseProfiler               bool          `env:"PROFILER_ENABLED,default=false"`
	SessionEndDeliveryTimeout time.Duration `env:"SESSION_END_DELIVERY_TIMEOUT,default=12m"`
	SessionEndCommitHold      time.Duration `env:"SESSION_END_COMMIT_HOLD,default=30m"`
}

func New(log logger.Logger) *Config {
	cfg := &Config{}
	configurator.Process(log, cfg)
	return cfg
}
