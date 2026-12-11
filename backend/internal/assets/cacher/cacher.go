package cacher

import (
	"bytes"
	"compress/gzip"
	"context"
	"crypto/tls"
	"crypto/x509"
	"fmt"
	"io"
	"math/rand"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"openreplay/backend/internal/assets/resolver"
	config "openreplay/backend/internal/config/assets"
	"openreplay/backend/pkg/logger"
	metrics "openreplay/backend/pkg/metrics/assets"
	"openreplay/backend/pkg/objectstorage"
	"openreplay/backend/pkg/url/assets"

	"github.com/pkg/errors"
)

const MAX_CACHE_DEPTH = 5

const hostDeferDelay = 250 * time.Millisecond

const maxNestedPerCSS = 1000

type cacher struct {
	log            logger.Logger
	timeoutMap     *timeoutMap                 // Concurrency implemented
	objStorage     objectstorage.ObjectStorage // AWS Docs: "These clients are safe to use concurrently."
	httpClient     *http.Client                // Docs: "Clients are safe for concurrent use by multiple goroutines."
	rewriter       *assets.Rewriter            // Read only
	metrics        metrics.Assets
	sizeLimit      int
	memory         *memoryBudget
	maxAttempts    int
	retryBase      time.Duration
	retryCap       time.Duration
	retryAfterCap  time.Duration
	failureTTL     time.Duration
	requestHeaders map[string]string
	workers        *WorkerPool
	scheduler      *scheduler
	hosts          *hostLimiter
	hashKeys       bool
	resolver       *resolver.Resolver
	gzipAssets     bool
	httpTimeout    time.Duration
	origins        originSet
	samplerDone    chan struct{}
}

func newTLSConfig(cfg *config.Config) (*tls.Config, error) {
	tlsConfig := &tls.Config{InsecureSkipVerify: cfg.InsecureSkipVerify}
	if cfg.ClientCertFilePath == "" || cfg.ClientKeyFilePath == "" || cfg.CaCertFilePath == "" {
		return tlsConfig, nil
	}
	cert, err := tls.LoadX509KeyPair(cfg.ClientCertFilePath, cfg.ClientKeyFilePath)
	if err != nil {
		return nil, fmt.Errorf("error creating x509 keypair from the client cert file %s and client key file %s , Error: %s",
			cfg.ClientCertFilePath, cfg.ClientKeyFilePath, err)
	}
	caCert, err := os.ReadFile(cfg.CaCertFilePath)
	if err != nil {
		return nil, fmt.Errorf("error opening cert file %s, Error: %s", cfg.CaCertFilePath, err)
	}
	tlsConfig.Certificates = []tls.Certificate{cert}
	tlsConfig.RootCAs = x509.NewCertPool()
	tlsConfig.RootCAs.AppendCertsFromPEM(caCert)
	return tlsConfig, nil
}

func NewCacher(log logger.Logger, cfg *config.Config, store objectstorage.ObjectStorage, metrics metrics.Assets, rewriter *assets.Rewriter, urlResolver *resolver.Resolver) (*cacher, error) {
	switch {
	case cfg == nil:
		return nil, errors.New("config is nil")
	case store == nil:
		return nil, errors.New("object storage is nil")
	case rewriter == nil:
		return nil, errors.New("rewriter is nil")
	}
	tlsConfig, err := newTLSConfig(cfg)
	if err != nil {
		return nil, err
	}
	origins, err := parseOrigins(cfg.AssetsAllowedOrigins)
	if err != nil {
		return nil, errors.Wrap(err, "ASSETS_ALLOWED_GLOBAL_ORIGINS")
	}
	privateAllow, err := parsePrivateAllowlist(cfg.AssetsPrivateAllow)
	if err != nil {
		return nil, errors.Wrap(err, "ASSETS_PRIVATE_ALLOWLIST")
	}
	c := &cacher{
		log:        log,
		timeoutMap: newTimeoutMap(),
		objStorage: store,
		httpClient: &http.Client{
			Transport: &http.Transport{
				TLSClientConfig:     tlsConfig,
				DialContext:         guardedDialer(cfg.AssetsAllowPrivate, privateAllow),
				TLSHandshakeTimeout: 5 * time.Second,
				MaxConnsPerHost:     8,
				MaxIdleConns:        100,
				MaxIdleConnsPerHost: 4,
				IdleConnTimeout:     30 * time.Second,
				DisableCompression:  true,
			},
		},
		rewriter:       rewriter,
		sizeLimit:      cfg.AssetsSizeLimit,
		memory:         &memoryBudget{limit: max(cfg.AssetsMemoryLimit, 2*int64(cfg.AssetsSizeLimit))},
		maxAttempts:    cfg.AssetsRetries,
		retryBase:      time.Duration(cfg.AssetsRetryBaseMs) * time.Millisecond,
		retryCap:       time.Duration(cfg.AssetsRetryMaxMs) * time.Millisecond,
		retryAfterCap:  time.Duration(cfg.AssetsRetryAfterCap) * time.Millisecond,
		failureTTL:     time.Duration(cfg.AssetsFailureSuppMin) * time.Minute,
		requestHeaders: cfg.AssetsRequestHeaders,
		metrics:        metrics,
		hosts:          newHostLimiter(cfg.AssetsPerHostLimit),
		hashKeys:       cfg.KeyScheme == assets.KeySchemeHash,
		resolver:       urlResolver,
		gzipAssets:     cfg.AssetsCompression == config.CompressionGzip,
		httpTimeout:    time.Duration(cfg.AssetsHTTPTimeout) * time.Second,
		origins:        origins,
	}
	c.httpClient.CheckRedirect = c.checkRedirect
	c.workers = NewPool(cfg.AssetsWorkerCount, cfg.AssetsQueueSize, c.cacheURL)
	c.scheduler = newScheduler(cfg.AssetsRetryHeapLimit, c.workers.tryAddTask, func(n int) {
		c.metrics.RecordRetryQueueSize(float64(n))
	})
	c.samplerDone = make(chan struct{})
	go c.samplePoolQueue()
	return c, nil
}

func (c *cacher) samplePoolQueue() {
	ticker := time.NewTicker(5 * time.Second)
	defer ticker.Stop()
	for {
		select {
		case <-c.samplerDone:
			return
		case <-ticker.C:
			c.metrics.RecordPoolQueueSize(float64(c.workers.QueueLen()))
		}
	}
}

func (c *cacher) cacheURL(t *Task) {
	ctx := context.WithValue(context.Background(), "sessionID", t.sessionID)

	if !t.freshnessChecked {
		t.freshnessChecked = true
		crTime := c.objStorage.GetCreationTime(t.cachePath)
		if crTime != nil && crTime.After(time.Now().Add(-MAX_STORAGE_TIME)) {
			c.metrics.IncreaseTasks(metrics.TaskFreshSkip)
			c.timeoutMap.addFor(t.cachePath, time.Until(crTime.Add(MAX_STORAGE_TIME)))
			return
		}
	}

	// Per-host throttle: this is NOT a retry — the attempt counter is untouched.
	if !c.hosts.tryAcquire(t.host) {
		c.scheduleThrottle(ctx, t)
		return
	}
	mem := c.memory.reserve()
	defer mem.release()
	asset, ok := c.fetch(ctx, t, mem)
	c.hosts.release(t.host)
	if !ok {
		return
	}

	stored := asset.body
	var nested []string
	if asset.mediaType == "text/css" {
		var fits bool
		stored, nested, fits = c.rewriter.RewriteCSSAndExtract(t.sessionID, t.requestURL, asset.body, mem.grow)
		if !fits {
			c.retry(ctx, t, 0, "memory_budget", errMemoryBudget)
			return
		}
	}
	if !c.upload(ctx, t, asset, stored, mem) {
		return
	}
	c.cacheNested(ctx, t, nested)
}

type download struct {
	body            string
	contentType     string
	mediaType       string
	contentEncoding string
}

func (c *cacher) fetch(ctx context.Context, t *Task, mem *reservation) (download, bool) {
	start := time.Now()
	reqCtx, cancel := context.WithTimeout(ctx, c.httpTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, "GET", t.requestURL, nil)
	if err != nil {
		c.permanent(ctx, t, "bad_url", err)
		return download{}, false
	}
	if err := checkScheme(req.URL); err != nil {
		c.permanent(ctx, t, "bad_url", err)
		return download{}, false
	}
	sendDialedHost(req)
	if !c.origins.allows(req.URL) {
		c.permanent(ctx, t, "origin_not_allowed", &originNotAllowedError{origin: originKey(req.URL)})
		return download{}, false
	}
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36")
	for k, v := range c.requestHeaders {
		req.Header.Set(k, v)
	}
	res, err := c.httpClient.Do(req)
	if err != nil {
		var blocked *blockedAddrError
		var origin *originNotAllowedError
		var scheme *unsupportedSchemeError
		switch {
		case errors.As(err, &blocked):
			c.permanent(ctx, t, "blocked_address", err)
		case errors.As(err, &origin):
			c.permanent(ctx, t, "origin_not_allowed", err)
		case errors.As(err, &scheme):
			c.permanent(ctx, t, "bad_url", err)
		default:
			c.retry(ctx, t, 0, "network", err)
		}
		return download{}, false
	}
	c.metrics.RecordDownloadDuration(float64(time.Now().Sub(start).Milliseconds()), res.StatusCode)
	defer res.Body.Close()
	if res.StatusCode >= 400 {
		cause := fmt.Errorf("status code is %d", res.StatusCode)
		reason := "status_" + strconv.Itoa(res.StatusCode)
		if isRetryableStatus(res.StatusCode) {
			c.retry(ctx, t, c.retryAfterDelay(res), reason, cause)
		} else {
			c.permanent(ctx, t, reason, cause)
		}
		return download{}, false
	}
	if res.ContentLength > int64(c.sizeLimit) {
		c.permanent(ctx, t, "size_exceeded", fmt.Errorf("content length %d exceeds the maximum size", res.ContentLength))
		return download{}, false
	}
	ext := strings.ToLower(filepath.Ext(res.Request.URL.Path))
	asset := download{contentEncoding: res.Header.Get("Content-Encoding")}
	asset.contentType, asset.mediaType = resolveContentType(res.Header.Get("Content-Type"), ext)
	if !isAllowedContentType(asset.mediaType, ext) {
		c.permanent(ctx, t, "content_type", fmt.Errorf("content type %q is not cacheable", asset.contentType))
		return download{}, false
	}

	var body io.Reader = res.Body
	switch {
	case strings.EqualFold(asset.contentEncoding, "gzip"):
		wire := &countingReader{r: res.Body}
		zr, err := gzip.NewReader(wire)
		if err != nil {
			c.permanent(ctx, t, "bad_encoding", err)
			return download{}, false
		}
		defer zr.Close()
		body = &inflateLimitReader{r: zr, wire: wire}
		asset.contentEncoding = ""
	case strings.EqualFold(asset.contentEncoding, "identity"):
		asset.contentEncoding = ""
	case asset.contentEncoding != "" && asset.mediaType == "text/css":
		c.permanent(ctx, t, "bad_encoding", fmt.Errorf("unsupported content encoding %q", asset.contentEncoding))
		return download{}, false
	}
	var data strings.Builder
	_, err = io.Copy(&data, io.LimitReader(&reservedReader{r: body, mem: mem}, int64(c.sizeLimit)+1))
	switch {
	case err == nil:
	case errors.Is(err, errCompressionRatio):
		c.permanent(ctx, t, "compression_ratio", err)
		return download{}, false
	case errors.Is(err, errMemoryBudget):
		c.retry(ctx, t, 0, "memory_budget", err)
		return download{}, false
	case errors.Is(err, context.DeadlineExceeded):
		c.retry(ctx, t, 0, "body_timeout", err)
		return download{}, false
	default:
		c.retry(ctx, t, 0, "read_body", err)
		return download{}, false
	}
	c.metrics.RecordDownloadBytes(float64(data.Len()))
	if data.Len() > c.sizeLimit {
		c.permanent(ctx, t, "size_exceeded", errors.New("maximum size exceeded"))
		return download{}, false
	}
	asset.body = data.String()
	return asset, true
}

func (c *cacher) upload(ctx context.Context, t *Task, asset download, stored string, mem *reservation) bool {
	open := func() io.Reader { return strings.NewReader(stored) }
	size := len(stored)
	compression, encoding := objectstorage.NoCompression, "identity"
	if c.gzipAssets && asset.contentEncoding == "" && isCompressibleType(asset.mediaType) {
		if !mem.grow(gzipBound(len(stored))) {
			c.retry(ctx, t, 0, "memory_budget", errMemoryBudget)
			return false
		}
		gzipped := gzipString(stored)
		open = func() io.Reader { return bytes.NewReader(gzipped) }
		size = len(gzipped)
		compression, encoding = objectstorage.Gzip, "gzip"
	}

	paths := []string{t.cachePath}
	var hash string
	if c.hashKeys {
		hash = assets.HashBody(asset.body)
		paths = []string{assets.GetCachePathWithHash(t.requestURL, hash), t.cachePath}
	}
	start := time.Now()
	for _, path := range paths {
		if err := c.objStorage.Upload(open(), path, asset.contentType, asset.contentEncoding, compression); err != nil {
			c.retry(ctx, t, 0, "upload", err)
			return false
		}
	}
	if c.hashKeys && c.resolver != nil {
		c.resolver.Set(t.requestURL, hash)
	}
	c.metrics.RecordUploadDuration(float64(time.Now().Sub(start).Milliseconds()))
	c.metrics.RecordStoredBytes(float64(size*len(paths)), encoding)
	c.metrics.IncreaseTasks(metrics.TaskUploaded)
	return true
}

func (c *cacher) cacheNested(ctx context.Context, t *Task, urls []string) {
	if len(urls) == 0 {
		return
	}
	if t.depth == 0 {
		c.log.Error(ctx, "Error while caching: %s", errors.Wrap(errors.New("Maximum recursion cache depth exceeded"), t.urlContext))
		return
	}
	seen := make(map[string]struct{}, len(urls))
	unique := urls[:0]
	for _, u := range urls {
		if _, ok := seen[u]; !ok {
			seen[u] = struct{}{}
			unique = append(unique, u)
		}
	}
	urls = unique
	if len(urls) > maxNestedPerCSS {
		c.log.Warn(ctx, "caching the first %d of %d assets of %s", maxNestedPerCSS, len(urls), t.requestURL)
		urls = urls[:maxNestedPerCSS]
	}
	for _, nestedURL := range urls {
		c.checkTask(&Task{
			requestURL: nestedURL,
			sessionID:  t.sessionID,
			depth:      t.depth - 1,
			urlContext: t.urlContext + "\n  -> " + nestedURL,
		})
	}
}

func (c *cacher) retry(ctx context.Context, t *Task, explicitDelay time.Duration, reason string, cause error) {
	t.attempt++
	if t.attempt >= c.maxAttempts {
		c.giveUp(ctx, t, reason, cause)
		return
	}
	delay := explicitDelay
	if delay <= 0 {
		delay = c.backoff(t.attempt)
	}
	if c.scheduler.schedule(t, time.Now().Add(delay)) {
		c.metrics.IncreaseRetries(reason)
	} else {
		// retry heap is full: shed load (the entry stays deduped for now)
		c.metrics.IncreaseTerminalFailures("retry_queue_full")
		c.metrics.IncreaseTasks(metrics.TaskDropped)
		c.log.Warn(ctx, "retry queue full, dropping asset: %s", errors.Wrap(cause, t.urlContext))
	}
}

func (c *cacher) giveUp(ctx context.Context, t *Task, reason string, cause error) {
	c.timeoutMap.addFor(t.cachePath, c.failureTTL)
	c.metrics.IncreaseTerminalFailures(reason)
	c.metrics.IncreaseTasks(metrics.TaskTerminal)
	c.log.Error(ctx, "Error while caching (terminal, attempts=%d, reason=%s): %s", t.attempt, reason, errors.Wrap(cause, t.urlContext))
}

func (c *cacher) permanent(ctx context.Context, t *Task, reason string, cause error) {
	c.metrics.IncreaseTerminalFailures(reason)
	c.metrics.IncreaseTasks(metrics.TaskTerminal)
	c.log.Error(ctx, "Error while caching (permanent, reason=%s): %s", reason, errors.Wrap(cause, t.urlContext))
}

func (c *cacher) scheduleThrottle(ctx context.Context, t *Task) {
	delay := hostDeferDelay + time.Duration(rand.Int63n(int64(hostDeferDelay)))
	if c.scheduler.schedule(t, time.Now().Add(delay)) {
		c.metrics.IncreaseThrottled()
	} else {
		c.metrics.IncreaseTerminalFailures("throttle_queue_full")
		c.metrics.IncreaseTasks(metrics.TaskDropped)
		c.log.Warn(ctx, "retry queue full, dropping throttled asset: %s", t.urlContext)
	}
}

func (c *cacher) backoff(attempt int) time.Duration {
	d := c.retryCap
	if shift := attempt - 1; shift >= 0 && shift < 31 {
		if scaled := c.retryBase << uint(shift); scaled > 0 && scaled < c.retryCap {
			d = scaled
		}
	}
	if d <= 0 {
		return 0
	}
	return time.Duration(rand.Int63n(int64(d)))
}

func (c *cacher) retryAfterDelay(res *http.Response) time.Duration {
	if res.StatusCode != http.StatusTooManyRequests && res.StatusCode != http.StatusServiceUnavailable {
		return 0
	}
	d, ok := parseRetryAfter(res.Header.Get("Retry-After"))
	if !ok {
		return 0
	}
	if d > c.retryAfterCap {
		d = c.retryAfterCap
	}
	return d
}

func isRetryableStatus(code int) bool {
	switch code {
	case http.StatusForbidden, http.StatusRequestTimeout, http.StatusTooManyRequests:
		return true
	}
	return code >= 500
}

func parseRetryAfter(h string) (time.Duration, bool) {
	h = strings.TrimSpace(h)
	if h == "" {
		return 0, false
	}
	if secs, err := strconv.Atoi(h); err == nil {
		if secs < 0 {
			return 0, false
		}
		return time.Duration(secs) * time.Second, true
	}
	if t, err := http.ParseTime(h); err == nil {
		if d := time.Until(t); d > 0 {
			return d, true
		}
		return 0, true
	}
	return 0, false
}

var extContentTypes = map[string]string{
	".css":   "text/css",
	".woff":  "font/woff",
	".woff2": "font/woff2",
	".ttf":   "font/ttf",
	".otf":   "font/otf",
	".eot":   "application/vnd.ms-fontobject",
}

func typeByExtension(ext string) string {
	if ct, ok := extContentTypes[strings.ToLower(ext)]; ok {
		return ct
	}
	return mime.TypeByExtension(ext)
}

func isGenericType(mediaType string) bool {
	return mediaType == "application/octet-stream" || mediaType == "text/plain"
}

func resolveContentType(header, ext string) (contentType, mediaType string) {
	if header == "" {
		header = typeByExtension(ext)
	}
	mediaType, params, err := mime.ParseMediaType(header)
	if err != nil && !errors.Is(err, mime.ErrInvalidMediaParameter) {
		return header, ""
	}
	if isGenericType(mediaType) {
		if mapped, ok := extContentTypes[ext]; ok {
			return mapped, mapped
		}
	}
	contentType = mediaType
	if charset := params["charset"]; charset != "" {
		contentType = mime.FormatMediaType(mediaType, map[string]string{"charset": charset})
	}
	return contentType, mediaType
}

func isAllowedContentType(mediaType, ext string) bool {
	if isGenericType(mediaType) {
		return ext == ".ashx"
	}
	return mediaType == "text/css" || isFontType(mediaType)
}

func isFontType(mediaType string) bool {
	if strings.HasSuffix(mediaType, "+xml") {
		return false
	}
	if strings.HasPrefix(mediaType, "font/") || strings.HasPrefix(mediaType, "x-font/") {
		return true
	}
	if !strings.HasPrefix(mediaType, "application/") {
		return false
	}
	for _, hint := range []string{"font", "woff", "opentype", "truetype"} {
		if strings.Contains(mediaType, hint) {
			return true
		}
	}
	return false
}

func isCompressibleType(mediaType string) bool {
	return strings.HasPrefix(mediaType, "text/") ||
		(isFontType(mediaType) && !strings.Contains(mediaType, "woff"))
}

func gzipBound(n int) int {
	return n + n/1000 + 64
}

func gzipString(data string) []byte {
	var buf bytes.Buffer
	buf.Grow(gzipBound(len(data)))
	zw := gzip.NewWriter(&buf)
	io.WriteString(zw, data)
	zw.Close()
	return buf.Bytes()
}

func hostOf(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// checkTask never blocks: the consumer also forwards every session's batches and SessionEnd.
// On a full pool the task is parked in the bounded retry heap, and dropped when that is full too.
func (c *cacher) checkTask(newTask *Task) {
	cachePath := c.rewriter.CachePathForAssets(newTask.sessionID, newTask.requestURL)
	if len(cachePath) > assets.MaxCachePathLen {
		c.metrics.IncreaseTerminalFailures("url_too_long")
		c.metrics.IncreaseTasks(metrics.TaskTerminal)
		ctx := context.WithValue(context.Background(), "sessionID", newTask.sessionID)
		c.log.Warn(ctx, "asset url is too long to cache: cache path of %d bytes, limit is %d", len(cachePath), assets.MaxCachePathLen)
		return
	}
	if !c.timeoutMap.claim(cachePath) {
		c.metrics.IncreaseTasks(metrics.TaskDedupSkip)
		return
	}
	newTask.cachePath = cachePath
	newTask.host = hostOf(newTask.requestURL)
	if c.workers.tryAddTask(newTask) {
		return
	}
	if c.scheduler.schedule(newTask, time.Now().Add(poolFullRetryDelay)) {
		return
	}
	c.timeoutMap.delete(cachePath)
	c.metrics.IncreaseTasks(metrics.TaskDropped)
	ctx := context.WithValue(context.Background(), "sessionID", newTask.sessionID)
	c.log.Warn(ctx, "cacher queue full, dropping asset task: %s", newTask.requestURL)
}

func (c *cacher) CacheURL(sessionID uint64, fullURL string) {
	c.checkTask(&Task{
		requestURL: fullURL,
		sessionID:  sessionID,
		depth:      MAX_CACHE_DEPTH,
		urlContext: fullURL,
	})
}

func (c *cacher) UpdateTimeouts() {
	c.timeoutMap.deleteOutdated()
}

func (c *cacher) Stop() {
	close(c.samplerDone)
	c.scheduler.stop()
	c.workers.Stop()
}

// We inflate gzip ourselves so ASSETS_SIZE_LIMIT is not reached from a tiny gzip bomb: real CSS compresses ~5-10x.
const (
	maxInflateRatio = 100
	inflateSlack    = 64 << 10
)

var errCompressionRatio = errors.New("gzip body inflates beyond the allowed ratio")

type countingReader struct {
	r io.Reader
	n int64
}

func (c *countingReader) Read(p []byte) (int, error) {
	n, err := c.r.Read(p)
	c.n += int64(n)
	return n, err
}

type inflateLimitReader struct {
	r    io.Reader
	wire *countingReader
	n    int64
}

func (l *inflateLimitReader) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	l.n += int64(n)
	if l.n > maxInflateRatio*l.wire.n+inflateSlack {
		return n, errCompressionRatio
	}
	return n, err
}
