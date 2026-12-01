package sessions

import (
	"context"
	"errors"
	"time"

	"github.com/jellydator/ttlcache/v3"

	"openreplay/backend/pkg/logger"
)

type Cache interface {
	Set(session *Session) error
	Get(sessionID uint64) (*Session, error)
	Delete(sessionID uint64) error
	SetCache(sessID uint64, data map[string]string) error
	GetCache(sessID uint64) (map[string]string, error)
}

var ErrSessionNotFound = errors.New("session not found")

const (
	inMemoryCacheTTL           = time.Minute * 10
	inMemoryCacheEntryOverhead = 1024
)

type inMemoryCacheImpl struct {
	log      logger.Logger
	sessions *ttlcache.Cache[uint64, *Session]
	redis    Cache
}

func NewInMemoryCache(log logger.Logger, redisCache Cache, maxBytes uint64) Cache {
	sessions := ttlcache.New[uint64, *Session](
		ttlcache.WithTTL[uint64, *Session](inMemoryCacheTTL),
		ttlcache.WithDisableTouchOnHit[uint64, *Session](),
		ttlcache.WithMaxCost[uint64, *Session](maxBytes, sessionCost),
	)
	go sessions.Start()
	return &inMemoryCacheImpl{
		log:      log,
		sessions: sessions,
		redis:    redisCache,
	}
}

func sessionCost(item ttlcache.CostItem[uint64, *Session]) uint64 {
	s := item.Value
	size := inMemoryCacheEntryOverhead +
		len(s.Timezone) + len(s.TrackerVersion) + len(s.RevID) + len(s.UserUUID) +
		len(s.UserOS) + len(s.UserOSVersion) + len(s.UserDevice) +
		len(s.UserCountry) + len(s.UserState) + len(s.UserCity) +
		len(s.Platform) + len(s.UserAgent) + len(s.UserBrowser) + len(s.UserBrowserVersion) +
		len(s.UserDeviceType) + len(s.EncryptionKey)
	for _, text := range s.IssueTypes {
		size += len(text)
	}
	for _, text := range []*string{
		s.Referrer, s.ReferrerBase, s.UserID, s.UserAnonymousID,
		s.Metadata1, s.Metadata2, s.Metadata3, s.Metadata4, s.Metadata5,
		s.Metadata6, s.Metadata7, s.Metadata8, s.Metadata9, s.Metadata10,
		s.UtmSource, s.UtmMedium, s.UtmCampaign,
	} {
		if text != nil {
			size += len(*text)
		}
	}
	return uint64(size)
}

func (i *inMemoryCacheImpl) SetCache(sessID uint64, data map[string]string) error {
	if err := i.redis.SetCache(sessID, data); err != nil && !errors.Is(err, ErrDisabledCache) {
		ctx := context.WithValue(context.Background(), "sessionID", sessID)
		i.log.Warn(ctx, "failed to cache session: %s", err)
	}
	return nil
}

func (i *inMemoryCacheImpl) GetCache(sessID uint64) (map[string]string, error) {
	session, err := i.redis.GetCache(sessID)
	if err == nil {
		return session, nil
	}
	if !errors.Is(err, ErrDisabledCache) && err.Error() != "redis: nil" {
		ctx := context.WithValue(context.Background(), "sessionID", sessID)
		i.log.Warn(ctx, "failed to get session from cache: %s", err)
	}
	return nil, ErrSessionNotFound
}

func (i *inMemoryCacheImpl) Set(session *Session) error {
	i.sessions.Set(session.SessionID, session, ttlcache.DefaultTTL)
	if err := i.redis.Set(session); err != nil && !errors.Is(err, ErrDisabledCache) {
		ctx := context.WithValue(context.Background(), "sessionID", session.SessionID)
		i.log.Warn(ctx, "failed to cache session: %s", err)
	}
	return nil
}

func (i *inMemoryCacheImpl) Get(sessionID uint64) (*Session, error) {
	if item := i.sessions.Get(sessionID); item != nil {
		return item.Value(), nil
	}
	session, err := i.redis.Get(sessionID)
	if err == nil {
		i.sessions.Set(sessionID, session, ttlcache.DefaultTTL)
		return session, nil
	}
	if !errors.Is(err, ErrDisabledCache) && err.Error() != "redis: nil" {
		ctx := context.WithValue(context.Background(), "sessionID", sessionID)
		i.log.Warn(ctx, "failed to get session from cache: %s", err)
	}
	return nil, ErrSessionNotFound
}

func (i *inMemoryCacheImpl) Delete(sessionID uint64) error {
	i.sessions.Delete(sessionID)
	if err := i.redis.Delete(sessionID); err != nil && !errors.Is(err, ErrDisabledCache) {
		ctx := context.WithValue(context.Background(), "sessionID", sessionID)
		i.log.Warn(ctx, "failed to delete session from cache: %s", err)
	}
	return nil
}
