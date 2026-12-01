package assetscache

import (
	"context"
	"crypto/md5"
	"fmt"
	"io"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/cespare/xxhash/v2"

	config "openreplay/backend/internal/config/assets"
	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/messages"
	sinkMetrics "openreplay/backend/pkg/metrics/sink"
	"openreplay/backend/pkg/queue/types"
	"openreplay/backend/pkg/url/assets"
)

const cachedAssetOverhead = 128

const (
	queuedWindow    = time.Minute
	maxQueuedKeys   = 100_000
	maxQueuedPerCSS = 1000
)

type CachedAsset struct {
	msg string
	ts  time.Time
}

func (a *CachedAsset) size() int64 {
	return int64(len(a.msg)) + cachedAssetOverhead
}

type AssetsCache struct {
	log       logger.Logger
	mutex     sync.RWMutex
	cfg       *config.Cache
	rewriter  *assets.Rewriter
	producer  types.Producer
	cache     map[string]*CachedAsset
	cacheSize int64
	queuedMu  sync.Mutex
	queued    map[uint64]time.Time
	blackList []string // use "example.com" to filter all domains or ".example.com" to filter only third-level domain
	metrics   sinkMetrics.Sink
}

func New(log logger.Logger, cfg *config.Cache, rewriter *assets.Rewriter, producer types.Producer, metrics sinkMetrics.Sink) *AssetsCache {
	assetsCache := &AssetsCache{
		log:       log,
		cfg:       cfg,
		rewriter:  rewriter,
		producer:  producer,
		cache:     make(map[string]*CachedAsset, 64),
		queued:    make(map[uint64]time.Time),
		blackList: make([]string, 0),
		metrics:   metrics,
	}
	// Parse black list for cache layer
	if len(cfg.CacheBlackList) > 0 {
		blackList := strings.Split(cfg.CacheBlackList, ",")
		for _, domain := range blackList {
			if len(domain) > 0 {
				assetsCache.blackList = append(assetsCache.blackList, domain)
			}
		}
	}
	go assetsCache.cleaner()
	return assetsCache
}

func (e *AssetsCache) cleaner() {
	cleanTick := time.Tick(time.Minute * 3)
	for {
		select {
		case <-cleanTick:
			e.clearCache()
		}
	}
}

func (e *AssetsCache) clearCache() {
	e.mutex.Lock()
	defer e.mutex.Unlock()

	now := time.Now()
	cacheSize := len(e.cache)
	deleted := 0

	for id, cache := range e.cache {
		if int64(now.Sub(cache.ts).Minutes()) > e.cfg.CacheExpiration {
			deleted++
			e.remove(id, cache)
		}
	}
	e.log.Info(context.Background(), "cache cleaner: deleted %d/%d assets", deleted, cacheSize)

	e.queuedMu.Lock()
	for key, until := range e.queued {
		if !now.Before(until) {
			delete(e.queued, key)
		}
	}
	e.queuedMu.Unlock()
}

func (e *AssetsCache) claimQueued(key uint64) bool {
	now := time.Now()
	e.queuedMu.Lock()
	defer e.queuedMu.Unlock()
	if until, ok := e.queued[key]; ok && now.Before(until) {
		return false
	}
	if len(e.queued) >= maxQueuedKeys {
		for k, until := range e.queued {
			if !now.Before(until) {
				delete(e.queued, k)
			}
		}
		if len(e.queued) >= maxQueuedKeys {
			clear(e.queued)
		}
	}
	e.queued[key] = now.Add(queuedWindow)
	return true
}

func (e *AssetsCache) remove(id string, asset *CachedAsset) {
	delete(e.cache, id)
	e.cacheSize -= asset.size()
	e.metrics.DecreaseCachedAssets()
}

func (e *AssetsCache) store(id string, asset *CachedAsset) {
	limit := e.cfg.CacheMaxSize << 20
	e.mutex.Lock()
	defer e.mutex.Unlock()
	if old, ok := e.cache[id]; ok {
		e.remove(id, old)
	}
	if asset.size() > limit {
		return
	}
	for oldID, old := range e.cache {
		if e.cacheSize+asset.size() <= limit {
			break
		}
		e.remove(oldID, old)
	}
	e.cache[id] = asset
	e.cacheSize += asset.size()
	e.metrics.IncreaseCachedAssets()
}

func (e *AssetsCache) shouldSkipAsset(baseURL string) bool {
	if len(e.blackList) == 0 {
		return false
	}
	u, err := url.Parse(baseURL)
	if err != nil {
		return false
	}
	host := u.Hostname()
	for _, blackHost := range e.blackList {
		if matchesBlackHost(host, blackHost) {
			return true
		}
	}
	return false
}

func matchesBlackHost(host, blackHost string) bool {
	if strings.HasPrefix(blackHost, ".") {
		return strings.HasSuffix(host, blackHost)
	}
	return host == blackHost || strings.HasSuffix(host, "."+blackHost)
}

func (e *AssetsCache) ParseAssets(msg messages.Message) messages.Message {
	switch m := msg.(type) {
	case *messages.SetNodeAttributeURLBased:
		if m.Name == "src" || m.Name == "href" {
			newMsg := &messages.SetNodeAttribute{
				ID:    m.ID,
				Name:  m.Name,
				Value: e.handleURL(m.SessionID(), m.BaseURL, m.Value),
			}
			newMsg.SetMeta(msg.Meta())
			return newMsg
		} else if m.Name == "style" {
			if e.shouldSkipAsset(m.BaseURL) {
				return msg
			}
			newMsg := &messages.SetNodeAttribute{
				ID:    m.ID,
				Name:  m.Name,
				Value: e.handleCSS(m.SessionID(), m.BaseURL, m.Value),
			}
			newMsg.SetMeta(msg.Meta())
			return newMsg
		}
	case *messages.SetCSSDataURLBased:
		if e.shouldSkipAsset(m.BaseURL) {
			return msg
		}
		newMsg := &messages.SetCSSData{
			ID:   m.ID,
			Data: e.handleCSS(m.SessionID(), m.BaseURL, m.Data),
		}
		newMsg.SetMeta(msg.Meta())
		return newMsg
	case *messages.AdoptedSSReplaceURLBased:
		if e.shouldSkipAsset(m.BaseURL) {
			return msg
		}
		newMsg := &messages.AdoptedSSReplace{
			SheetID: m.SheetID,
			Text:    e.handleCSS(m.SessionID(), m.BaseURL, m.Text),
		}
		newMsg.SetMeta(msg.Meta())
		return newMsg
	case *messages.AdoptedSSInsertRuleURLBased:
		if e.shouldSkipAsset(m.BaseURL) {
			return msg
		}
		newMsg := &messages.AdoptedSSInsertRule{
			SheetID: m.SheetID,
			Index:   m.Index,
			Rule:    e.handleCSS(m.SessionID(), m.BaseURL, m.Rule),
		}
		newMsg.SetMeta(msg.Meta())
		return newMsg
	}
	return msg
}

func (e *AssetsCache) sendAssetForCache(sessionID uint64, baseURL string, relativeURL string) bool {
	fullURL, cacheable := assets.GetFullCachableURL(baseURL, relativeURL)
	if !cacheable || !e.claimQueued(xxhash.Sum64String(e.rewriter.CachePathForAssets(sessionID, fullURL))) {
		return false
	}
	assetMessage := &messages.AssetCache{URL: fullURL}
	if err := e.producer.Produce(
		e.cfg.TopicCache,
		sessionID,
		assetMessage.Encode(),
	); err != nil {
		ctx := context.WithValue(context.Background(), "sessionID", sessionID)
		e.log.Error(ctx, "can't send asset to cache topic, sessID: %d, err: %s", sessionID, err)
	}
	return true
}

func (e *AssetsCache) rewriteCSS(sessionID uint64, baseURL string, css string) (string, []string) {
	if !e.cfg.CacheAssets {
		return assets.ResolveCSS(baseURL, css), nil
	}
	return e.rewriter.RewriteCSSAndExtract(sessionID, baseURL, css)
}

func (e *AssetsCache) handleURL(sessionID uint64, baseURL string, urlVal string) string {
	if e.cfg.CacheAssets {
		e.sendAssetForCache(sessionID, baseURL, urlVal)
		return e.rewriter.RewriteURL(sessionID, baseURL, urlVal)
	} else {
		return assets.ResolveURL(baseURL, urlVal)
	}
}

func (e *AssetsCache) handleCSS(sessionID uint64, baseURL string, css string) string {
	e.metrics.IncreaseTotalAssets()
	// Try to find asset in cache
	h := md5.New()
	sessionKey := ""
	if e.cfg.CacheAssets {
		sessionKey = e.rewriter.CachePathForAssets(sessionID, "")
	}
	base := strings.Split(baseURL, "#")[0]
	fmt.Fprintf(h, "%s %d %s", sessionKey, len(base), base)
	io.WriteString(h, css)
	hash := string(h.Sum(nil))
	// Check the resulting hash in cache
	e.mutex.RLock()
	cachedAsset, ok := e.cache[hash]
	e.mutex.RUnlock()
	if ok {
		if int64(time.Now().Sub(cachedAsset.ts).Minutes()) < e.cfg.CacheExpiration {
			e.metrics.IncreaseSkippedAssets()
			return cachedAsset.msg
		}
	}
	// Rewrite the CSS and queue its referenced assets for download in one pass.
	start := time.Now()
	res, urls := e.rewriteCSS(sessionID, baseURL, css)
	duration := time.Now().Sub(start).Milliseconds()
	sent, capped := 0, false
	for _, u := range urls {
		if sent >= maxQueuedPerCSS {
			capped = true
			break
		}
		if e.sendAssetForCache(sessionID, baseURL, u) {
			sent++
		}
	}
	e.metrics.RecordAssetSize(float64(len(res)))
	e.metrics.RecordProcessAssetDuration(float64(duration))
	// Save asset to cache if we spent more than threshold
	if duration > e.cfg.CacheThreshold && !capped {
		e.store(hash, &CachedAsset{
			msg: res,
			ts:  time.Now(),
		})
	}
	// Return rewritten asset
	return res
}
