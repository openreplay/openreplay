package cacher

import (
	"errors"
	"io"
	"sync/atomic"
)

var errMemoryBudget = errors.New("asset bodies in flight exceed the memory budget")

// memoryBudget bounds the asset bodies all workers hold at once.
type memoryBudget struct {
	limit int64
	used  atomic.Int64
}

type reservation struct {
	budget *memoryBudget
	held   int64
}

func (b *memoryBudget) reserve() *reservation {
	return &reservation{budget: b}
}

func (r *reservation) grow(n int) bool {
	if r.budget.used.Add(int64(n)) > r.budget.limit {
		r.budget.used.Add(-int64(n))
		return false
	}
	r.held += int64(n)
	return true
}

func (r *reservation) release() {
	r.budget.used.Add(-r.held)
	r.held = 0
}

type reservedReader struct {
	r   io.Reader
	mem *reservation
}

func (r *reservedReader) Read(p []byte) (int, error) {
	n, err := r.r.Read(p)
	if !r.mem.grow(n) {
		return 0, errMemoryBudget
	}
	return n, err
}
