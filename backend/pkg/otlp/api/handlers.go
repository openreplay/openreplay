package api

import (
	"bytes"
	"compress/gzip"
	"context"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/http/httputil"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/tomasen/realip"

	otlpCfg "openreplay/backend/internal/config/otlp"
	"openreplay/backend/pkg/ingest_keys"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/projects"
	"openreplay/backend/pkg/server/api"
)

const (
	projectIDHeader     = "X-Project-Id"
	tenantIDHeader      = "X-Tenant-Id"
	retentionDaysHeader = "X-Retention-Days"
	collectorLogsPath   = "/v1/logs"
	collectorTracesPath = "/v1/traces"
	maxConvertedSize    = 16 << 20
)

type requestStartKey struct{}

type handlersImpl struct {
	log           logger.Logger
	responser     api.Responser
	projects      projects.Projects
	keys          ingest_keys.Keys
	bodyLimit     int64
	retentionDays string
	limiter       *projectLimiter
	failures      *failureLimiter
	logsProxy     *httputil.ReverseProxy
	tracesProxy   *httputil.ReverseProxy
}

func NewHandlers(cfg *otlpCfg.Config, log logger.Logger, responser api.Responser, projs projects.Projects, keys ingest_keys.Keys) (api.Handlers, error) {
	target, err := url.Parse(cfg.CollectorURL)
	if err != nil {
		return nil, fmt.Errorf("invalid OTLP collector url %q: %w", cfg.CollectorURL, err)
	}
	if target.Scheme == "" || target.Host == "" {
		return nil, fmt.Errorf("invalid OTLP collector url %q: scheme and host are required", cfg.CollectorURL)
	}
	if cfg.RateLimitBytes > 0 && cfg.RateLimitBurst < cfg.BodyLimit {
		return nil, fmt.Errorf("OTLP_RATE_LIMIT_BURST (%d) must be at least OTLP_BODY_LIMIT (%d)", cfg.RateLimitBurst, cfg.BodyLimit)
	}
	h := &handlersImpl{
		log:           log,
		responser:     responser,
		projects:      projs,
		keys:          keys,
		bodyLimit:     cfg.BodyLimit,
		retentionDays: strconv.Itoa(cfg.RetentionDays),
		limiter:       newProjectLimiter(cfg.RateLimitBytes, cfg.RateLimitBurst),
		failures:      newFailureLimiter(cfg.AuthFailPerMin, cfg.AuthFailBurst, cfg.AuthFailGlobal),
	}
	if h.failures != nil {
		go h.failures.runCleanup()
	}
	h.logsProxy = h.newProxy(target, collectorLogsPath)
	h.tracesProxy = h.newProxy(target, collectorTracesPath)
	return h, nil
}

func (h *handlersImpl) newProxy(target *url.URL, path string) *httputil.ReverseProxy {
	return &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(target)
			pr.Out.URL.Path = path
			pr.Out.URL.RawPath = ""
			pr.Out.Header.Del("Authorization")
		},
		ErrorHandler: h.proxyError,
	}
}

func (h *handlersImpl) GetAll() []*api.Description {
	return []*api.Description{
		{Path: "/v1/otlp/v1/logs", Method: "POST", Handler: h.ingestLogs, Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/v1/otlp/logs/json", Method: "POST", Handler: h.ingestJSONLogs, Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
		{Path: "/v1/otlp/v1/traces", Method: "POST", Handler: h.ingestTraces, Permissions: api.NoPermissions, AuditTrail: api.DoNotTrack},
	}
}

func (h *handlersImpl) ingestLogs(w http.ResponseWriter, r *http.Request) {
	h.ingestOTLP(w, r, h.logsProxy)
}

func (h *handlersImpl) ingestTraces(w http.ResponseWriter, r *http.Request) {
	h.ingestOTLP(w, r, h.tracesProxy)
}

func (h *handlersImpl) ingestOTLP(w http.ResponseWriter, r *http.Request, proxy *httputil.ReverseProxy) {
	startTime := time.Now()
	project := h.authorize(w, r, startTime)
	if project == nil {
		return
	}
	r.Body = http.MaxBytesReader(w, r.Body, h.bodyLimit)
	h.forward(w, r, proxy, project, startTime)
}

func (h *handlersImpl) ingestJSONLogs(w http.ResponseWriter, r *http.Request) {
	startTime := time.Now()
	project := h.authorize(w, r, startTime)
	if project == nil {
		return
	}
	body, status, err := readJSONBody(w, r, h.bodyLimit)
	if err != nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, status, err, startTime, r.URL.Path, len(body))
		return
	}
	payload, err := convertJSONLogs(body, startTime)
	if err != nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusBadRequest, err, startTime, r.URL.Path, len(body))
		return
	}
	if len(payload) > maxConvertedSize {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusRequestEntityTooLarge, errors.New("too many log records in one request"), startTime, r.URL.Path, len(body))
		return
	}
	r.Body = io.NopCloser(bytes.NewReader(payload))
	r.ContentLength = int64(len(payload))
	r.TransferEncoding = nil
	r.Header.Set("Content-Type", "application/json")
	r.Header.Del("Content-Encoding")
	h.forward(w, r, h.logsProxy, project, startTime)
}

func readJSONBody(w http.ResponseWriter, r *http.Request, limit int64) ([]byte, int, error) {
	var src io.Reader = http.MaxBytesReader(w, r.Body, limit)
	switch enc := r.Header.Get("Content-Encoding"); enc {
	case "", "identity":
	case "gzip":
		zr, err := gzip.NewReader(src)
		if err != nil {
			status, err := bodyError(err, limit, "invalid gzip body")
			return nil, status, err
		}
		defer zr.Close()
		src = io.LimitReader(zr, maxConvertedSize+1)
	default:
		return nil, http.StatusUnsupportedMediaType, fmt.Errorf("content encoding %q is not supported", enc)
	}
	body, err := io.ReadAll(src)
	if err != nil {
		status, err := bodyError(err, limit, "can't read request body")
		return nil, status, err
	}
	if len(body) > maxConvertedSize {
		return nil, http.StatusRequestEntityTooLarge, fmt.Errorf("decompressed body exceeds %d bytes", maxConvertedSize)
	}
	return body, 0, nil
}

func bodyError(err error, limit int64, fallback string) (int, error) {
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		return http.StatusRequestEntityTooLarge, fmt.Errorf("body exceeds %d bytes", limit)
	}
	return http.StatusBadRequest, errors.New(fallback)
}

func (h *handlersImpl) authorize(w http.ResponseWriter, r *http.Request, startTime time.Time) *projects.Project {
	key := ingestKey(r.Header.Get("Authorization"))
	if key == "" {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnauthorized, errors.New("missing authorization header"), startTime, r.URL.Path, 0)
		return nil
	}
	clientIP := realip.FromRequest(r)
	if delay := h.failures.blocked(clientIP, startTime); delay > 0 {
		h.tooManyRequests(w, r, delay, errors.New("too many failed ingest key checks"), startTime)
		return nil
	}
	projectID, err := h.keys.Resolve(key)
	if errors.Is(err, ingest_keys.ErrNotFound) {
		h.failures.record(clientIP, startTime)
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnauthorized, errors.New("invalid ingest key"), startTime, r.URL.Path, 0)
		return nil
	}
	if err != nil {
		h.log.Error(r.Context(), "ingest key lookup failed: %s", err)
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusServiceUnavailable, errors.New("ingest key check unavailable"), startTime, r.URL.Path, 0)
		return nil
	}
	project, err := h.projects.GetProject(projectID)
	if err != nil {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusUnauthorized, errors.New("project is not active"), startTime, r.URL.Path, 0)
		return nil
	}
	if r.ContentLength > h.bodyLimit {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusRequestEntityTooLarge, fmt.Errorf("body exceeds %d bytes", h.bodyLimit), startTime, r.URL.Path, int(r.ContentLength))
		return nil
	}
	charged := r.ContentLength
	if charged < 0 {
		charged = h.bodyLimit
	}
	if delay := h.limiter.wait(project.ProjectID, charged, startTime); delay > 0 {
		h.tooManyRequests(w, r, delay, errors.New("ingest rate limit exceeded"), startTime)
		return nil
	}
	return project
}

func (h *handlersImpl) forward(w http.ResponseWriter, r *http.Request, proxy *httputil.ReverseProxy, project *projects.Project, startTime time.Time) {
	r.Header.Set(projectIDHeader, strconv.FormatUint(uint64(project.ProjectID), 10))
	r.Header.Del(tenantIDHeader)
	if project.TenantID > 0 {
		r.Header.Set(tenantIDHeader, strconv.Itoa(project.TenantID))
	}
	r.Header.Set(retentionDaysHeader, h.retentionDays)
	proxy.ServeHTTP(w, r.WithContext(context.WithValue(r.Context(), requestStartKey{}, startTime)))
}

func (h *handlersImpl) tooManyRequests(w http.ResponseWriter, r *http.Request, delay time.Duration, err error, startTime time.Time) {
	w.Header().Set("Retry-After", strconv.Itoa(int(math.Ceil(delay.Seconds()))))
	h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusTooManyRequests, err, startTime, r.URL.Path, 0)
}

func (h *handlersImpl) proxyError(w http.ResponseWriter, r *http.Request, err error) {
	startTime, _ := r.Context().Value(requestStartKey{}).(time.Time)
	var tooLarge *http.MaxBytesError
	if errors.As(err, &tooLarge) {
		h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusRequestEntityTooLarge, fmt.Errorf("body exceeds %d bytes", h.bodyLimit), startTime, r.URL.Path, 0)
		return
	}
	h.log.Error(r.Context(), "otlp collector request failed: %s", err)
	h.responser.ResponseWithError(h.log, r.Context(), w, http.StatusServiceUnavailable, errors.New("collector unavailable"), startTime, r.URL.Path, 0)
}

func ingestKey(authHeader string) string {
	value := strings.TrimSpace(authHeader)
	if token, ok := strings.CutPrefix(value, "Bearer "); ok {
		return strings.TrimSpace(token)
	}
	return value
}
