package common

import (
	"strings"
	"time"
)

// Common config for all services

type Config struct {
	ConfigFilePath   string `env:"CONFIG_FILE_PATH"`
	MessageSizeLimit int    `env:"QUEUE_MESSAGE_SIZE_LIMIT,default=1048576"`
}

type Configer interface {
	GetConfigPath() string
}

func (c *Config) GetConfigPath() string {
	return c.ConfigFilePath
}

type Postgres struct {
	Postgres        string `env:"POSTGRES_STRING,required"`
	ApplicationName string `env:"SERVICE_NAME,default='worker'"`
}

func (cfg *Postgres) String() string {
	str := cfg.Postgres
	if !strings.Contains(cfg.Postgres, "application_name") {
		if strings.Contains(cfg.Postgres, "?") {
			str += "&"
		} else {
			str += "?"
		}
		str += "application_name=" + cfg.ApplicationName
	}
	return str
}

type Redshift struct {
	ConnectionString string `env:"REDSHIFT_STRING"`
	Host             string `env:"REDSHIFT_HOST"`
	Port             int    `env:"REDSHIFT_PORT"`
	User             string `env:"REDSHIFT_USER"`
	Password         string `env:"REDSHIFT_PASSWORD"`
	Database         string `env:"REDSHIFT_DATABASE"`
	Bucket           string `env:"REDSHIFT_BUCKET,default=rdshftbucket"`
}

type Clickhouse struct {
	URL                  string        `env:"CLICKHOUSE_STRING"`
	UrlHTTP              string        `env:"CLICKHOUSE_HTTP_STRING"`
	Database             string        `env:"CLICKHOUSE_DATABASE,default=default"`
	UserName             string        `env:"CLICKHOUSE_USERNAME,default=default"`
	Password             string        `env:"CLICKHOUSE_PASSWORD,default="`
	LegacyUserName       string        `env:"CH_USERNAME,default=default"`
	LegacyPassword       string        `env:"CH_PASSWORD,default="`
	MaxOpenConns         int           `env:"CH_MAX_OPEN_CONNS,default=20"`
	MaxIdleConns         int           `env:"CH_MAX_IDLE_CONNS,default=15"`
	ConnMaxLifetime      time.Duration `env:"CH_CONN_MAX_LIFETIME,default=3m"`
	CompressionAlgo      string        `env:"CH_COMPRESSION_ALGO,default=lz4"` // lz4, none
	DEBUG                bool          `env:"CH_DEBUG,default=false"`
	MaxExecutionTime     int           `env:"CH_MAX_EXECUTION_TIME_S,default=30"`
	UseTLS               bool          `env:"CLICKHOUSE_USE_TLS,default=false"`
	TLSSkipVerify        bool          `env:"CLICKHOUSE_TLS_SKIP_VERIFY,default=false"`
	TLSCertificatePath   string        `env:"CLICKHOUSE_TLS_CERT_PATH,default="`
	TLSKeyPath           string        `env:"CLICKHOUSE_TLS_KEY_PATH,default="`
	TLSCACertificatePath string        `env:"CLICKHOUSE_TLS_CA_PATH,default="`
}

func (cfg *Clickhouse) GetTrimmedURL() string {
	chUrl := strings.TrimPrefix(cfg.URL, "tcp://")
	chUrl = strings.TrimSuffix(chUrl, "/default")
	return chUrl
}

func (cfg *Clickhouse) GetTrimmedUrlHTTP() string {
	chUrl := strings.TrimPrefix(cfg.UrlHTTP, "tcp://")
	chUrl = strings.TrimSuffix(chUrl, "/default")
	return chUrl
}

type ElasticSearch struct {
	URLs   string `env:"ELASTICSEARCH_URLS"`
	UseAWS bool   `env:"ELASTICSEARCH_IN_AWS,default=false"`
}

func (cfg *ElasticSearch) GetURLs() []string {
	return strings.Split(cfg.URLs, ",")
}

type HTTP struct {
	HTTPHost                string        `env:"HTTP_HOST,default="`
	HTTPPort                string        `env:"HTTP_PORT,required"`
	HTTPTimeout             time.Duration `env:"HTTP_TIMEOUT,default=60s"`
	JsonSizeLimit           int64         `env:"JSON_SIZE_LIMIT,default=131072"`            // 128KB, 1000 for HTTP service
	JsonWithDataSizeLimit   int64         `env:"JSON_WITH_DATA_SIZE_LIMIT,default=5242880"` // 5mb
	UseAccessControlHeaders bool          `env:"USE_CORS,default=false"`
	JWTSecret               string        `env:"JWT_SECRET"`
	JWTSpotSecret           string        `env:"JWT_SPOT_SECRET"`
	JWTExpiration           time.Duration `env:"JWT_EXPIRATION,default=3600s"`
	JWTIssuer               string        `env:"JWT_ISSUER,default=openreplay"`
	FileSizeLimit           int64         `env:"FILE_SIZE_LIMIT,default=10000000"`
	MCP                     MCPConfig
}

type MCPConfig struct {
	Secret    string `env:"JWT_MCP_SECRET"`
	Algorithm string `env:"JWT_MCP_ALGORITHM,default=HS256"`
}

type RateLimiter struct {
	Rate            int           `env:"RT_RATE,default=10"`             // number of tokens added per second
	Burst           int           `env:"RT_BURST,default=30"`            // maximum number of tokens in the bucket
	CleanupInterval time.Duration `env:"RT_CLEANUP_INTERVAL,default=1m"` // interval for cleaning up unused limiters
	MaxIdleTime     time.Duration `env:"RT_MAX_IDLE_TIME,default=5m"`    // how long a limiter can remain unused before being removed
}

// SMTP holds the outgoing e-mail settings. Env names match the Python API/alerts services
// and the helm `global.email.*` values.
type SMTP struct {
	Host     string `env:"EMAIL_HOST,default="`
	Port     int    `env:"EMAIL_PORT,default=587"`
	User     string `env:"EMAIL_USER,default="`
	Password string `env:"EMAIL_PASSWORD,default="`
	UseTLS   bool   `env:"EMAIL_USE_TLS,default=true"`  // STARTTLS after connecting
	UseSSL   bool   `env:"EMAIL_USE_SSL,default=false"` // implicit TLS on connect
	SSLKey   string `env:"EMAIL_SSL_KEY,default="`
	SSLCert  string `env:"EMAIL_SSL_CERT,default="`
	From     string `env:"EMAIL_FROM,default=OpenReplay<do-not-reply@openreplay.com>"`
}

// Configured reports whether an SMTP host is set (mirrors the Python `has_smtp`).
func (cfg *SMTP) Configured() bool {
	return strings.TrimSpace(cfg.Host) != ""
}

type Canvas struct {
	MaxCanvasesPerSession int `env:"MAX_CANVASES_PER_SESSION,default=2000"`
}
