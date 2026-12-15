package api

import (
	"time"

	"openreplay/backend/internal/config/common"
	"openreplay/backend/internal/config/configurator"
	"openreplay/backend/internal/config/objectstorage"
	"openreplay/backend/internal/config/redis"
	"openreplay/backend/pkg/env"
	"openreplay/backend/pkg/logger"
)

type Config struct {
	common.Config
	common.Postgres
	common.Clickhouse
	common.Canvas
	redis.Redis
	objectstorage.ObjectsConfig
	common.HTTP
	common.RateLimiter
	common.SMTP
	FSDir                     string        `env:"FS_DIR,required"`
	SpotsDir                  string        `env:"SPOTS_DIR,default=spots"`
	ProjectExpiration         time.Duration `env:"PROJECT_EXPIRATION,default=10m"`
	MetadataCacheTTL          int           `env:"METADATA_CACHE_TTL,default=300"`        // seconds
	SessionExistsCacheTTL     int           `env:"SESSION_EXISTS_CACHE_TTL,default=3600"` // seconds
	SessionWindowCacheTTL     int           `env:"SESSION_WINDOW_CACHE_TTL,default=60"`   // seconds
	MinimumStreamDuration     int           `env:"MINIMUM_STREAM_DURATION,default=15000"` // 15s
	AssistUrl                 string        `env:"ASSIST_URL"`
	AssistKey                 string        `env:"ASSIST_KEY,default=assist-secret-key"`
	AssistLiveSuffix          string        `env:"ASSIST_LIVE_SUFFIX,default=/sockets-live"`
	AssistListSuffix          string        `env:"ASSIST_LIST_SUFFIX,default=/sockets-list"`
	AssistRequestTimeout      time.Duration `env:"ASSIST_REQUEST_TIMEOUT,default=5s"`
	AssistJwtSecret           string        `env:"ASSIST_JWT_SECRET,default=secret"`
	AssistJwtAlgorithm        string        `env:"JWT_ALGORITHM,default=HS512"`
	AssistJwtIssuer           string        `env:"JWT_ISSUER,default=openreplay"`
	AssistJwtExpiration       int64         `env:"ASSIST_JWT_EXPIRATION,default=144000"`
	AssistSecret              string        `env:"ASSIST_SECRET"`
	AssistTTL                 int           `env:"ASSIST_TTL"`
	IceServers                string        `env:"ICE_SERVERS"`
	SiteURL                   string        `env:"SITE_URL"`
	InvitationLink            string        `env:"INVITATION_LINK,default=/api/users/invitation?token=%s"`
	AssistCacheTTL            time.Duration `env:"REDIS_CACHE_TTL,default=5s"`
	AssistBatchSize           int           `env:"REDIS_BATCH_SIZE,default=1000"`
	AssistScanSize            int64         `env:"REDIS_SCAN_SIZE,default=1000"`
	ReplayExportEnabled       bool          `env:"REPLAY_EXPORT_ENABLED,default=false"`
	AuditsEnabled             bool          `env:"AUDITS_ENABLED,default=true"`
	AuditsAI                  bool          `env:"AUDITS_AI,default=true"`
	AuditsBucket              string        `env:"AUDITS_BUCKET"`
	AuditsRunner              string        `env:"AUDITS_RUNNER,default=stub"`
	AuditsECSCluster          string        `env:"AUDITS_ECS_CLUSTER"`
	AuditsECSTaskDefinition   string        `env:"AUDITS_ECS_TASK_DEFINITION"`
	AuditsECSSubnets          string        `env:"AUDITS_ECS_SUBNETS"`
	AuditsECSSecurityGroups   string        `env:"AUDITS_ECS_SECURITY_GROUPS"`
	AuditsECSCapacityProvider string        `env:"AUDITS_ECS_CAPACITY_PROVIDER,default=FARGATE"`
	AuditsECSRegion           string        `env:"AUDITS_ECS_REGION"`
	WorkerID                  uint16
}

func New(log logger.Logger) *Config {
	cfg := &Config{WorkerID: env.WorkerID()}
	configurator.Process(log, cfg)
	return cfg
}
