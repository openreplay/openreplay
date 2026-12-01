package messages

import (
	"container/list"
	"strings"
	"time"
)

const (
	pageTitleTTL           = 2 * time.Hour
	pageTitleEndedGrace    = 10 * time.Minute
	pageTitleSweepInterval = time.Minute
	pageTitleMaxLen        = 8000
	pageTitleMaxURLs       = 100
	pageTitleMaxBytes      = 64 << 20
	pageTitleOverhead      = 256
)

type pageTitleEntry struct {
	last     string
	byURL    map[string]string
	urls     []string
	oldest   int
	size     int
	recent   *list.Element
	lastSeen time.Time
	endedAt  time.Time
}

type pageTitles struct {
	entries   map[uint64]*pageTitleEntry
	recent    *list.List
	size      int
	lastSweep time.Time
}

func NewPageTitles() *pageTitles {
	return &pageTitles{entries: make(map[uint64]*pageTitleEntry), recent: list.New()}
}

func (p *pageTitles) Set(sessID uint64, url, title string) {
	if len(title) > pageTitleMaxLen {
		title = strings.Clone(title[:pageTitleMaxLen])
	}
	now := time.Now()
	p.evictExpired(now)
	e, ok := p.entries[sessID]
	if !ok {
		e = &pageTitleEntry{byURL: make(map[string]string), recent: p.recent.PushBack(sessID)}
		p.entries[sessID] = e
		p.grow(e, pageTitleOverhead)
	} else {
		p.recent.MoveToBack(e.recent)
	}
	e.lastSeen = now
	p.grow(e, len(title)-len(e.last))
	e.last = title
	if title != "" && url != "" && len(url) <= pageTitleMaxLen {
		old, known := e.byURL[url]
		if !known {
			if len(e.urls) < pageTitleMaxURLs {
				e.urls = append(e.urls, url)
			} else {
				forgotten := e.urls[e.oldest]
				p.grow(e, -(pageTitleOverhead + len(forgotten) + len(e.byURL[forgotten])))
				delete(e.byURL, forgotten)
				e.urls[e.oldest] = url
				e.oldest = (e.oldest + 1) % pageTitleMaxURLs
			}
			p.grow(e, pageTitleOverhead+len(url))
		}
		p.grow(e, len(title)-len(old))
		e.byURL[url] = title
	}
	for p.size > pageTitleMaxBytes && p.recent.Len() > 1 {
		p.remove(p.recent.Front().Value.(uint64))
	}
}

func (p *pageTitles) grow(e *pageTitleEntry, n int) {
	e.size += n
	p.size += n
}

func (p *pageTitles) remove(sessID uint64) {
	e := p.entries[sessID]
	p.size -= e.size
	p.recent.Remove(e.recent)
	delete(p.entries, sessID)
}

func (p *pageTitles) Last(sessID uint64) string {
	e, ok := p.entries[sessID]
	if !ok {
		return ""
	}
	return e.last
}

func (p *pageTitles) ForURL(sessID uint64, url string) string {
	e, ok := p.entries[sessID]
	if !ok {
		return ""
	}
	if t, ok := e.byURL[url]; ok {
		return t
	}
	return e.last
}

func (p *pageTitles) End(sessID uint64) {
	if e, ok := p.entries[sessID]; ok && e.endedAt.IsZero() {
		e.endedAt = time.Now()
	}
}

func (p *pageTitles) evictExpired(now time.Time) {
	if now.Sub(p.lastSweep) < pageTitleSweepInterval {
		return
	}
	p.lastSweep = now
	for sessID, e := range p.entries {
		if !e.endedAt.IsZero() && now.Sub(e.endedAt) > pageTitleEndedGrace {
			p.remove(sessID)
			continue
		}
		if now.Sub(e.lastSeen) > pageTitleTTL {
			p.remove(sessID)
		}
	}
}

const (
	brokenBatchTTL           = 2 * time.Hour
	brokenBatchSweepInterval = time.Minute
)

type brokenBatchEntry struct {
	count     int
	firstErr  string
	createdAt time.Time
}

type brokenBatches struct {
	entries   map[uint64]*brokenBatchEntry
	lastSweep time.Time
}

func NewBrokenBatches() *brokenBatches {
	return &brokenBatches{entries: make(map[uint64]*brokenBatchEntry)}
}

func (b *brokenBatches) Inc(sessID uint64, errMsg string) int {
	now := time.Now()
	b.evictExpired(now)
	e, ok := b.entries[sessID]
	if !ok {
		e = &brokenBatchEntry{createdAt: now, firstErr: errMsg}
		b.entries[sessID] = e
	}
	e.count++
	return e.count
}

func (b *brokenBatches) Pop(sessID uint64) (count int, firstErr string, ok bool) {
	now := time.Now()
	b.evictExpired(now)
	e, ok := b.entries[sessID]
	if !ok {
		return 0, "", false
	}
	delete(b.entries, sessID)
	return e.count, e.firstErr, true
}

func (b *brokenBatches) evictExpired(now time.Time) {
	if now.Sub(b.lastSweep) < brokenBatchSweepInterval {
		return
	}
	b.lastSweep = now
	for sessID, e := range b.entries {
		if now.Sub(e.createdAt) > brokenBatchTTL {
			delete(b.entries, sessID)
		}
	}
}
