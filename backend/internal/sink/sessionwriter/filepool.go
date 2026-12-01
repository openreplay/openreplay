package sessionwriter

import (
	"bufio"
	"container/list"
	"errors"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"openreplay/backend/pkg/logger"
)

var ErrSizeLimitExceeded = errors.New("file size limit exceeded")

type SyncStats struct {
	Duration    time.Duration
	FilesSynced int
	BytesSynced int64
	OpenFiles   int
	FilesLimit  int
	Evicted     int
}

type fileEntry struct {
	path           string
	file           *os.File
	buffer         *bufio.Writer
	updated        bool
	size           int64
	bytesSinceSync int64
}

func (e *fileEntry) write(data []byte) error {
	e.updated = true
	e.size += int64(len(data))
	e.bytesSinceSync += int64(len(data))
	_, err := e.buffer.Write(data)
	return err
}

func (e *fileEntry) sync() (int64, error) {
	if !e.updated {
		return 0, nil
	}
	if err := e.buffer.Flush(); err != nil {
		return 0, err
	}
	if err := e.file.Sync(); err != nil {
		return 0, err
	}
	e.updated = false
	n := e.bytesSinceSync
	e.bytesSinceSync = 0
	return n, nil
}

func (e *fileEntry) close() error {
	_ = e.buffer.Flush()
	_ = e.file.Sync()
	return e.file.Close()
}

type FilePool struct {
	mu          sync.Mutex
	log         logger.Logger
	limit       int
	bufSize     int
	entries     map[string]*list.Element
	lru         *list.List
	closing     sync.WaitGroup
	closeSlots  chan struct{}
	maxFileSize int64
	syncWorkers int
	evicted     int
}

func NewFilePool(log logger.Logger, limit, bufSize int, maxFileSize int64, syncWorkers int) *FilePool {
	if syncWorkers <= 0 {
		syncWorkers = 16
	}
	return &FilePool{
		log:         log,
		limit:       limit,
		bufSize:     bufSize,
		entries:     make(map[string]*list.Element, limit),
		lru:         list.New(),
		closeSlots:  make(chan struct{}, syncWorkers),
		maxFileSize: maxFileSize,
		syncWorkers: syncWorkers,
	}
}

func (p *FilePool) Write(path string, header, data []byte) error {
	p.mu.Lock()
	defer p.mu.Unlock()

	entry, isNew, err := p.ensureOpen(path)
	if err != nil {
		return err
	}

	if p.maxFileSize > 0 && entry.size >= p.maxFileSize {
		return ErrSizeLimitExceeded
	}

	if isNew && header != nil && len(header) > 0 {
		if err := entry.write(header); err != nil {
			return err
		}
	}

	return entry.write(data)
}

func (p *FilePool) ensureOpen(path string) (*fileEntry, bool, error) {
	if elem, ok := p.entries[path]; ok {
		p.lru.MoveToFront(elem)
		return elem.Value.(*fileEntry), false, nil
	}
	if len(p.entries) >= p.limit {
		p.evictOne()
	}
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_APPEND, 0644)
	if err != nil {
		return nil, false, err
	}
	info, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return nil, false, err
	}
	entry := &fileEntry{
		path:   path,
		file:   f,
		buffer: bufio.NewWriterSize(f, p.bufSize),
		size:   info.Size(),
	}
	p.entries[path] = p.lru.PushFront(entry)
	return entry, info.Size() == 0, nil
}

func (p *FilePool) evictOne() {
	elem := p.lru.Back()
	if elem == nil {
		return
	}
	entry := elem.Value.(*fileEntry)
	p.remove(elem)
	p.evicted++

	_ = entry.buffer.Flush()
	p.closeSlots <- struct{}{}
	p.closing.Add(1)
	go func() {
		defer p.closing.Done()
		defer func() { <-p.closeSlots }()
		_ = entry.file.Sync()
		_ = entry.file.Close()
	}()
}

func (p *FilePool) remove(elem *list.Element) {
	p.lru.Remove(elem)
	delete(p.entries, elem.Value.(*fileEntry).path)
}

func (p *FilePool) Sync() SyncStats {
	start := time.Now()

	p.mu.Lock()
	dirty := make([]*fileEntry, 0, len(p.entries))
	for _, elem := range p.entries {
		if e := elem.Value.(*fileEntry); e.updated {
			dirty = append(dirty, e)
		}
	}
	openFiles := len(p.entries)
	evicted := p.evicted
	p.evicted = 0
	p.closing.Wait()
	p.mu.Unlock()

	if len(dirty) == 0 {
		return SyncStats{
			Duration:   time.Since(start),
			OpenFiles:  openFiles,
			FilesLimit: p.limit,
			Evicted:    evicted,
		}
	}

	workers := p.syncWorkers
	if len(dirty) < workers {
		workers = len(dirty)
	}

	var filesSynced int64
	var bytesSynced int64
	var wg sync.WaitGroup
	jobs := make(chan *fileEntry)
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for e := range jobs {
				n, err := e.sync()
				if err != nil {
					continue
				}
				if n > 0 {
					atomic.AddInt64(&filesSynced, 1)
					atomic.AddInt64(&bytesSynced, n)
				}
			}
		}()
	}
	for _, e := range dirty {
		jobs <- e
	}
	close(jobs)
	wg.Wait()

	return SyncStats{
		Duration:    time.Since(start),
		FilesSynced: int(filesSynced),
		BytesSynced: bytesSynced,
		OpenFiles:   openFiles,
		FilesLimit:  p.limit,
		Evicted:     evicted,
	}
}

func (p *FilePool) CloseFile(path string) {
	p.mu.Lock()
	defer p.mu.Unlock()

	if elem, ok := p.entries[path]; ok {
		_ = elem.Value.(*fileEntry).close()
		p.remove(elem)
	}
}

func (p *FilePool) Stop() {
	p.mu.Lock()
	defer p.mu.Unlock()

	for _, elem := range p.entries {
		_ = elem.Value.(*fileEntry).close()
		p.remove(elem)
	}
	p.closing.Wait()
}

func (p *FilePool) OpenCount() int {
	p.mu.Lock()
	defer p.mu.Unlock()
	return len(p.entries)
}
