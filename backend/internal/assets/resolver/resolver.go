package resolver

import (
	"context"
	"sync"
	"sync/atomic"
	"time"

	"github.com/redis/go-redis/v9"

	"openreplay/backend/pkg/logger"
	"openreplay/backend/pkg/url/assets"
)

const (
	redisKeyPrefix  = "assets:v1:"
	redisTTL        = 7 * 24 * time.Hour
	opTimeout       = 100 * time.Millisecond
	positiveTTL     = 2 * time.Minute
	localOnlyTTL    = 26 * time.Hour
	negativeTTL     = 30 * time.Second
	maxLocalEntries = 200_000
	maxBatch        = 1000
	breakerCooldown = 5 * time.Second
)

type entry struct {
	hash string
	ok   bool
	exp  time.Time
}

const (
	ResolveHit   = "hit"
	ResolveMiss  = "miss"
	ResolveError = "error"
)

type Resolver struct {
	log      logger.Logger
	rdb      *redis.Client // nil -> local-only mode
	onLookup func(result string)
	mu       sync.RWMutex
	m        map[string]entry
	retryAt  atomic.Int64 // unix nanos; redis is not called before it
}

func New(log logger.Logger, connectionURL string, onLookup func(result string)) (*Resolver, error) {
	r := &Resolver{
		log:      log,
		onLookup: onLookup,
		m:        make(map[string]entry),
	}
	if connectionURL != "" {
		options, err := redis.ParseURL(connectionURL)
		if err != nil {
			return nil, err
		}
		r.rdb = redis.NewClient(options)
	}
	return r, nil
}

func (r *Resolver) positiveTTL() time.Duration {
	if r.rdb == nil {
		return localOnlyTTL
	}
	return positiveTTL
}

func (r *Resolver) Lookup(fullURL string) (string, bool) {
	hash, ok := r.LookupMany([]string{fullURL})[fullURL]
	return hash, ok
}

func (r *Resolver) LookupMany(fullURLs []string) map[string]string {
	found := make(map[string]string)
	now := time.Now()
	var unknown []string
	seen := make(map[string]struct{}, len(fullURLs))
	r.mu.RLock()
	for _, u := range fullURLs {
		if _, dup := seen[u]; dup {
			continue
		}
		seen[u] = struct{}{}
		e, cached := r.m[u]
		switch {
		case cached && now.Before(e.exp) && e.ok:
			found[u] = e.hash
			r.report(ResolveHit)
		case cached && now.Before(e.exp), len(u) >= assets.MaxCachePathLen, len(unknown) == maxBatch:
			r.report(ResolveMiss)
		default:
			unknown = append(unknown, u)
		}
	}
	r.mu.RUnlock()
	if len(unknown) == 0 {
		return found
	}
	if r.rdb == nil || now.UnixNano() < r.retryAt.Load() {
		for range unknown {
			r.report(ResolveMiss)
		}
		return found
	}

	keys := make([]string, len(unknown))
	for i, u := range unknown {
		keys[i] = redisKeyPrefix + u
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	values, err := r.rdb.MGet(ctx, keys...).Result()
	if err != nil {
		r.retryAt.Store(now.Add(breakerCooldown).UnixNano())
		r.log.Warn(context.Background(), "assets resolver lookup failed: %s", err)
		for range unknown {
			r.report(ResolveError)
		}
		return found
	}
	for i, u := range unknown {
		if hash, ok := values[i].(string); ok {
			found[u] = hash
			r.store(u, entry{hash: hash, ok: true, exp: now.Add(positiveTTL)})
			r.report(ResolveHit)
		} else {
			r.store(u, entry{exp: now.Add(negativeTTL)})
			r.report(ResolveMiss)
		}
	}
	return found
}

func (r *Resolver) report(result string) {
	if r.onLookup != nil {
		r.onLookup(result)
	}
}

func (r *Resolver) Set(fullURL string, hash string) {
	r.store(fullURL, entry{hash: hash, ok: true, exp: time.Now().Add(r.positiveTTL())})
	if r.rdb == nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), opTimeout)
	defer cancel()
	if err := r.rdb.Set(ctx, redisKeyPrefix+fullURL, hash, redisTTL).Err(); err != nil {
		r.log.Warn(context.Background(), "assets resolver set failed: %s", err)
	}
}

func (r *Resolver) store(fullURL string, e entry) {
	now := time.Now()
	r.mu.Lock()
	defer r.mu.Unlock()
	if len(r.m) >= maxLocalEntries {
		for k, old := range r.m {
			if now.After(old.exp) {
				delete(r.m, k)
			}
		}
		if len(r.m) >= maxLocalEntries { // everything is still live: shed the cache
			r.m = make(map[string]entry)
		}
	}
	r.m[fullURL] = e
}

func (r *Resolver) Ping(ctx context.Context) error {
	if r.rdb == nil {
		return nil
	}
	return r.rdb.Ping(ctx).Err()
}

func (r *Resolver) Close() error {
	if r.rdb == nil {
		return nil
	}
	return r.rdb.Close()
}
