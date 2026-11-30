package cacher

import (
	"crypto/sha256"
	"sync"
	"time"
)

const MAX_STORAGE_TIME = 24 * time.Hour

const maxTimeoutEntries = 200_000

type timeoutKey [sha256.Size]byte

type timeoutMap struct {
	mx sync.RWMutex
	m  map[timeoutKey]time.Time
}

func newTimeoutMap() *timeoutMap {
	return &timeoutMap{
		m: make(map[timeoutKey]time.Time),
	}
}

func (tm *timeoutMap) set(k timeoutKey, exp time.Time) {
	if _, ok := tm.m[k]; !ok && len(tm.m) >= maxTimeoutEntries {
		for old := range tm.m {
			delete(tm.m, old)
			break
		}
	}
	tm.m[k] = exp
}

func (tm *timeoutMap) addFor(key string, ttl time.Duration) {
	k := timeoutKey(sha256.Sum256([]byte(key)))
	tm.mx.Lock()
	defer tm.mx.Unlock()
	tm.set(k, time.Now().Add(ttl))
}

func (tm *timeoutMap) claim(key string) bool {
	k := timeoutKey(sha256.Sum256([]byte(key)))
	tm.mx.Lock()
	defer tm.mx.Unlock()
	if exp, ok := tm.m[k]; ok && time.Now().Before(exp) {
		return false
	}
	tm.set(k, time.Now().Add(MAX_STORAGE_TIME))
	return true
}

func (tm *timeoutMap) delete(key string) {
	k := timeoutKey(sha256.Sum256([]byte(key)))
	tm.mx.Lock()
	defer tm.mx.Unlock()
	delete(tm.m, k)
}

func (tm *timeoutMap) deleteOutdated() {
	now := time.Now()
	tm.mx.Lock()
	defer tm.mx.Unlock()
	for key, exp := range tm.m {
		if now.After(exp) {
			delete(tm.m, key)
		}
	}
}
