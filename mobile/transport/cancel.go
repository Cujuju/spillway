package transport

import (
	"context"
	"sync"
)

// CancelRegistry maps opaque CGo handles to Go contexts so Swift task cancellation aborts in-flight calls.
type CancelRegistry struct {
	mu      sync.Mutex
	next    uint64
	entries map[uint64]cancelEntry
}

type cancelEntry struct {
	ctx    context.Context
	cancel context.CancelFunc
}

func (r *CancelRegistry) Begin() uint64 {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.entries == nil {
		r.entries = make(map[uint64]cancelEntry)
	}
	r.next++
	if r.next == 0 {
		r.next = 1
	}
	id := r.next
	ctx, cancel := context.WithCancel(context.Background())
	r.entries[id] = cancelEntry{ctx: ctx, cancel: cancel}
	return id
}

func (r *CancelRegistry) Context(id uint64) context.Context {
	r.mu.Lock()
	entry, ok := r.entries[id]
	r.mu.Unlock()
	if !ok {
		ctx, cancel := context.WithCancel(context.Background())
		cancel()
		return ctx
	}
	return entry.ctx
}

func (r *CancelRegistry) Cancel(id uint64) {
	r.mu.Lock()
	entry, ok := r.entries[id]
	r.mu.Unlock()
	if ok {
		entry.cancel()
	}
}

func (r *CancelRegistry) Release(id uint64) {
	r.mu.Lock()
	entry, ok := r.entries[id]
	if ok {
		delete(r.entries, id)
	}
	r.mu.Unlock()
	if ok {
		entry.cancel()
	}
}
