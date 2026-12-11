package cacher

import (
	"sync"
)

type Task struct {
	requestURL       string
	host             string
	sessionID        uint64
	depth            byte
	urlContext       string
	cachePath        string
	attempt          int
	freshnessChecked bool
}

type WorkerPool struct {
	tasks chan *Task
	wg    sync.WaitGroup
	done  chan struct{}
	term  sync.Once
	size  int
	job   Job
}

func (p *WorkerPool) QueueLen() int {
	return len(p.tasks)
}

type Job func(task *Task)

func NewPool(size, queueSize int, job Job) *WorkerPool {
	newPool := &WorkerPool{
		tasks: make(chan *Task, queueSize),
		done:  make(chan struct{}),
		size:  size,
		job:   job,
	}
	newPool.init()
	return newPool
}

func (p *WorkerPool) init() {
	p.wg.Add(p.size)
	for i := 0; i < p.size; i++ {
		go p.worker()
	}
}

func (p *WorkerPool) worker() {
	for {
		select {
		case newTask := <-p.tasks:
			p.job(newTask)
		case <-p.done:
			p.wg.Done()
			return
		}
	}
}

// tryAddTask is the only way into the pool, so no caller is held up by slow downloads.
func (p *WorkerPool) tryAddTask(task *Task) bool {
	select {
	case p.tasks <- task:
		return true
	default:
		return false
	}
}

func (p *WorkerPool) Stop() {
	p.term.Do(func() {
		close(p.done)
	})
	p.wg.Wait()
}
