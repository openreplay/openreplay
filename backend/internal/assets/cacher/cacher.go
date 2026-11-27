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
	"golang.org/x/net/http/httpproxy"
)

const MAX_CACHE_DEPTH = 5

const hostDeferDelay = 250 * time.Millisecond

type cacher struct {
	log            logger.Logger
	timeoutMap     *timeoutMap                 // Concurrency implemented
	objStorage     objectstorage.ObjectStorage // AWS Docs: "These clients are safe to use concurrently."
	httpClient     *http.Client                // Docs: "Clients are safe for concurrent use by multiple goroutines."
	rewriter       *assets.Rewriter            // Read only
	metrics        metrics.Assets
	sizeLimit      int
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
	allowPrivate   bool
	httpTimeout    time.Duration
	origins        originSet
	proxy          func(*url.URL) (*url.URL, error)
	proxyAddrs     map[string]struct{}
	samplerDone    chan struct{}
}

func (c *cacher) CanCache() bool {
	return c.workers.CanAddTask()
}

func NewCacher(log logger.Logger, cfg *config.Config, store objectstorage.ObjectStorage, metrics metrics.Assets, urlResolver *resolver.Resolver) (*cacher, error) {
	switch {
	case cfg == nil:
		return nil, errors.New("config is nil")
	case store == nil:
		return nil, errors.New("object storage is nil")
	}

	var rewriterResolver assets.Resolver
	if urlResolver != nil {
		rewriterResolver = urlResolver
	}
	rewriter, err := assets.NewRewriterWithScheme(cfg.AssetsOrigin, cfg.KeyScheme, rewriterResolver)
	if err != nil {
		return nil, errors.Wrap(err, "can't create rewriter")
	}

	tlsConfig := &tls.Config{
		InsecureSkipVerify: cfg.InsecureSkipVerify,
	}

	if cfg.ClientCertFilePath != "" && cfg.ClientKeyFilePath != "" && cfg.CaCertFilePath != "" {

		var cert tls.Certificate
		var err error

		cert, err = tls.LoadX509KeyPair(cfg.ClientCertFilePath, cfg.ClientKeyFilePath)
		if err != nil {
			return nil, fmt.Errorf("error creating x509 keypair from the client cert file %s and client key file %s , Error: %s",
				err, cfg.ClientCertFilePath, cfg.ClientKeyFilePath)
		}

		caCert, err := os.ReadFile(cfg.CaCertFilePath)
		if err != nil {
			return nil, fmt.Errorf("error opening cert file %s, Error: %s", cfg.CaCertFilePath, err)
		}
		caCertPool := x509.NewCertPool()
		caCertPool.AppendCertsFromPEM(caCert)
		tlsConfig = &tls.Config{
			InsecureSkipVerify: cfg.InsecureSkipVerify,
			Certificates:       []tls.Certificate{cert},
			RootCAs:            caCertPool,
		}

	}

	origins, err := parseOrigins(cfg.AssetsAllowedOrigins)
	if err != nil {
		return nil, errors.Wrap(err, "ASSETS_ALLOWED_GLOBAL_ORIGINS")
	}
	proxyCfg := httpproxy.FromEnvironment()
	proxyFn := proxyCfg.ProxyFunc()
	var exempt map[string]struct{}
	if !cfg.AssetsAllowPrivate {
		exempt = proxyAddrs(proxyCfg)
	}

	c := &cacher{
		log:        log,
		timeoutMap: newTimeoutMap(),
		objStorage: store,
		httpClient: &http.Client{
			Transport: &http.Transport{
				Proxy:               func(r *http.Request) (*url.URL, error) { return proxyFn(r.URL) },
				TLSClientConfig:     tlsConfig,
				DialContext:         guardedDialer(cfg.AssetsAllowPrivate, exempt),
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
		allowPrivate:   cfg.AssetsAllowPrivate,
		httpTimeout:    time.Duration(cfg.AssetsHTTPTimeout) * time.Second,
		origins:        origins,
		proxy:          proxyFn,
		proxyAddrs:     exempt,
	}
	c.httpClient.CheckRedirect = c.checkRedirect
	c.workers = NewPool(cfg.AssetsWorkerCount, cfg.AssetsQueueSize, c.CacheFile)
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

func (c *cacher) CacheFile(task *Task) {
	c.cacheURL(task)
}

func (c *cacher) cacheURL(t *Task) {
	ctx := context.WithValue(context.Background(), "sessionID", t.sessionID)

	// Per-host throttle: this is NOT a retry — the attempt counter is untouched.
	if !c.hosts.tryAcquire(t.host) {
		c.scheduleThrottle(ctx, t)
		return
	}
	defer c.hosts.release(t.host)

	crTime := c.objStorage.GetCreationTime(t.cachePath)
	if crTime != nil && crTime.After(time.Now().Add(-MAX_STORAGE_TIME)) {
		c.metrics.IncreaseTasks(metrics.TaskFreshSkip)
		c.timeoutMap.addFor(t.cachePath, time.Until(crTime.Add(MAX_STORAGE_TIME)))
		return
	}
	start := time.Now()
	reqCtx, cancel := context.WithTimeout(ctx, c.httpTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, "GET", t.requestURL, nil)
	if err != nil {
		c.permanent(ctx, t, "bad_url", err)
		return
	}
	if err := checkScheme(req.URL); err != nil {
		c.permanent(ctx, t, "bad_url", err)
		return
	}
	sendDialedHost(req)
	if !c.origins.allows(req.URL) {
		c.permanent(ctx, t, "origin_not_allowed", &originNotAllowedError{origin: originKey(req.URL)})
		return
	}
	if err := c.checkProxyTarget(req.URL); err != nil {
		c.permanent(ctx, t, "blocked_address", err)
		return
	}
	req.Header.Set("Accept-Encoding", "gzip")
	req.Header.Set("User-Agent", "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36")
	for k, v := range c.requestHeaders {
		req.Header.Set(k, v)
	}
	if err := c.checkProxiedDestination(req); err != nil {
		var blocked *blockedAddrError
		if errors.As(err, &blocked) {
			c.permanent(ctx, t, "blocked_address", err)
		} else {
			c.retry(ctx, t, 0, "network", err)
		}
		return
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
		return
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
		return
	}
	ext := strings.ToLower(filepath.Ext(res.Request.URL.Path))
	contentType, mediaType := resolveContentType(res.Header.Get("Content-Type"), ext)
	contentEncoding := res.Header.Get("Content-Encoding")

	if !isAllowedContentType(mediaType, ext, t.isJS) {
		c.permanent(ctx, t, "content_type", fmt.Errorf("content type %q is not cacheable", contentType))
		return
	}

	var body io.Reader = res.Body
	if strings.EqualFold(contentEncoding, "gzip") {
		wire := &countingReader{r: res.Body}
		zr, err := gzip.NewReader(wire)
		if err != nil {
			c.permanent(ctx, t, "bad_encoding", err)
			return
		}
		defer zr.Close()
		body = &inflateLimitReader{r: zr, wire: wire}
		contentEncoding = ""
	}
	data, err := io.ReadAll(io.LimitReader(body, int64(c.sizeLimit+1)))
	if errors.Is(err, errCompressionRatio) {
		c.permanent(ctx, t, "compression_ratio", err)
		return
	}
	if err != nil {
		c.retry(ctx, t, 0, "read_body", err)
		return
	}
	c.metrics.RecordDownloadBytes(float64(len(data)))
	if len(data) > c.sizeLimit {
		c.permanent(ctx, t, "size_exceeded", errors.New("maximum size exceeded"))
		return
	}

	isCSS := mediaType == "text/css"

	uploadBody := data
	var cssURLs []string
	if isCSS {
		var rewritten string
		rewritten, cssURLs = c.rewriter.RewriteCSSAndExtract(t.sessionID, t.requestURL, string(data))
		uploadBody = []byte(rewritten)
	}

	compression := objectstorage.NoCompression
	encoding := "identity"
	if shouldCompress(c.gzipAssets, contentType, contentEncoding, t.isJS) {
		if gzipped, err := gzipBytes(uploadBody); err == nil {
			uploadBody = gzipped
			compression = objectstorage.Gzip
			encoding = "gzip"
		} else {
			c.log.Warn(ctx, "asset gzip failed, storing uncompressed: %s", err)
		}
	}

	start = time.Now()
	puts := 1
	if c.hashKeys && !t.isJS {
		puts = 2
		hash := assets.HashBody(data)
		contentPath := assets.GetCachePathWithHash(t.requestURL, hash)
		if err := c.objStorage.Upload(bytes.NewReader(uploadBody), contentPath, contentType, contentEncoding, compression); err != nil {
			c.retry(ctx, t, 0, "upload", err)
			return
		}
		if err := c.objStorage.Upload(bytes.NewReader(uploadBody), t.cachePath, contentType, contentEncoding, compression); err != nil {
			c.retry(ctx, t, 0, "upload", err)
			return
		}
		if c.resolver != nil {
			c.resolver.Set(t.requestURL, hash)
		}
	} else {
		if err := c.objStorage.Upload(bytes.NewReader(uploadBody), t.cachePath, contentType, contentEncoding, compression); err != nil {
			c.retry(ctx, t, 0, "upload", err)
			return
		}
	}
	c.metrics.RecordUploadDuration(float64(time.Now().Sub(start).Milliseconds()))
	c.metrics.RecordStoredBytes(float64(len(uploadBody)*puts), encoding)
	c.metrics.IncreaseTasks(metrics.TaskUploaded)

	if isCSS {
		if t.depth > 0 {
			for _, extractedURL := range cssURLs {
				if fullURL, cachable := assets.GetFullCachableURL(t.requestURL, extractedURL); cachable {
					// false: we are inside a worker, enqueue must be non-blocking
					c.checkTask(&Task{
						requestURL: fullURL,
						sessionID:  t.sessionID,
						depth:      t.depth - 1,
						urlContext: t.urlContext + "\n  -> " + fullURL,
						isJS:       false,
					}, false)
				}
			}
		} else {
			c.log.Error(ctx, "Error while caching: %s", errors.Wrap(errors.New("Maximum recursion cache depth exceeded"), t.urlContext))
			return
		}
	}
	return
}

func (c *cacher) retry(ctx context.Context, t *Task, explicitDelay time.Duration, reason string, cause error) {
	t.attempt++
	if t.attempt >= c.maxAttempts {
		// final try: drop, record, and evict the dedup entry so a future asset can re-trigger the download.
		c.timeoutMap.addFor(t.cachePath, c.failureTTL)
		c.metrics.IncreaseTerminalFailures(reason)
		c.metrics.IncreaseTasks(metrics.TaskTerminal)
		c.log.Error(ctx, "Error while caching (terminal, attempts=%d, reason=%s): %s", t.attempt, reason, errors.Wrap(cause, t.urlContext))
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

func shouldCompress(gzipEnabled bool, contentType, contentEncoding string, isJS bool) bool {
	return gzipEnabled && !isJS && contentEncoding == "" && isCompressibleType(contentType)
}

var extContentTypes = map[string]string{
	".css":   "text/css",
	".js":    "text/javascript",
	".mjs":   "text/javascript",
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

func isAllowedContentType(mediaType, ext string, isJS bool) bool {
	if isGenericType(mediaType) {
		return !isJS && ext == ".ashx"
	}
	if isJS {
		switch mediaType {
		case "text/javascript", "application/javascript", "application/x-javascript",
			"text/x-javascript", "text/ecmascript", "application/ecmascript":
			return true
		}
		return false
	}
	if mediaType == "text/css" {
		return true
	}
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

func isCompressibleType(contentType string) bool {
	return strings.HasPrefix(contentType, "text/") ||
		strings.HasPrefix(contentType, "application/javascript") ||
		strings.HasPrefix(contentType, "application/json") ||
		strings.HasPrefix(contentType, "image/svg")
}

func gzipBytes(data []byte) ([]byte, error) {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	if _, err := zw.Write(data); err != nil {
		return nil, err
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

func hostOf(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err != nil {
		return ""
	}
	return u.Hostname()
}

// checkTask deduplicates and enqueues a task. blocking selects the enqueue
// strategy: external callers (consumer goroutine) pass true to apply backpressure,
// worker-originated callers (CSS recursion) pass false to avoid deadlocking the pool.
func (c *cacher) checkTask(newTask *Task, blocking bool) {
	// check if file was recently uploaded
	var cachePath string
	if newTask.isJS {
		cachePath = assets.GetCachePathForJS(newTask.requestURL)
	} else {
		cachePath = c.rewriter.CachePathForAssets(newTask.sessionID, newTask.requestURL)
	}
	if !c.timeoutMap.claim(cachePath) {
		c.metrics.IncreaseTasks(metrics.TaskDedupSkip)
		return
	}
	newTask.cachePath = cachePath
	newTask.host = hostOf(newTask.requestURL)
	if blocking {
		c.workers.AddTask(newTask)
		return
	}
	if !c.workers.tryAddTask(newTask) {
		c.timeoutMap.delete(cachePath)
		c.metrics.IncreaseTasks(metrics.TaskDropped)
		ctx := context.WithValue(context.Background(), "sessionID", newTask.sessionID)
		c.log.Warn(ctx, "cacher queue full, dropping asset task: %s", newTask.requestURL)
	}
}

func (c *cacher) CacheJSFile(sourceURL string) {
	c.checkTask(&Task{
		requestURL: sourceURL,
		sessionID:  0,
		depth:      0,
		urlContext: sourceURL,
		isJS:       true,
	}, true)
}

func (c *cacher) CacheURL(sessionID uint64, fullURL string) {
	c.checkTask(&Task{
		requestURL: fullURL,
		sessionID:  sessionID,
		depth:      MAX_CACHE_DEPTH,
		urlContext: fullURL,
		isJS:       false,
	}, true)
}

func (c *cacher) UpdateTimeouts() {
	c.timeoutMap.deleteOutdated()
}

func (c *cacher) Stop() {
	close(c.samplerDone)
	c.scheduler.stop()
	c.workers.Stop()
}

// We inflate gzip ourselves so ASSETS_SIZE_LIMIT is not reached from a tiny gzip bomb: real CSS/JS compress ~5-10x.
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
