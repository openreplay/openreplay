package assets

import (
	"context"
	"strings"

	"openreplay/backend/internal/config/common"
	"openreplay/backend/internal/config/configurator"
	"openreplay/backend/internal/config/objectstorage"
	"openreplay/backend/pkg/logger"
)

type Config struct {
	common.Config
	objectstorage.ObjectsConfig
	GroupCache           string            `env:"GROUP_CACHE,required"`
	TopicCache           string            `env:"TOPIC_CACHE,required"`
	AssetsOrigin         string            `env:"ASSETS_ORIGIN,required"`
	AssetsSizeLimit      int               `env:"ASSETS_SIZE_LIMIT,required"`
	AssetsRequestHeaders map[string]string `env:"ASSETS_REQUEST_HEADERS"`
	AssetsAllowPrivate   bool              `env:"ASSETS_ALLOW_PRIVATE_NETWORKS,default=false"`
	AssetsPrivateAllow   string            `env:"ASSETS_PRIVATE_ALLOWLIST,default="`      // comma-separated host, *.domain, IP or CIDR
	AssetsAllowedOrigins string            `env:"ASSETS_ALLOWED_GLOBAL_ORIGINS,default="` // comma-separated scheme://host[:port]; empty = any origin
	UseProfiler          bool              `env:"PROFILER_ENABLED,default=false"`
	ClientKeyFilePath    string            `env:"CLIENT_KEY_FILE_PATH"`
	CaCertFilePath       string            `env:"CA_CERT_FILE_PATH"`
	ClientCertFilePath   string            `env:"CLIENT_CERT_FILE_PATH"`
}

func New(log logger.Logger) *Config {
	cfg := &Config{}
	configurator.Process(log, cfg)
	if len(cfg.AssetsRequestHeaders) > 0 && strings.TrimSpace(cfg.AssetsAllowedOrigins) == "" {
		log.Fatal(context.Background(), "ASSETS_REQUEST_HEADERS requires ASSETS_ALLOWED_GLOBAL_ORIGINS, otherwise the headers go to every origin")
	}
	return cfg
}
