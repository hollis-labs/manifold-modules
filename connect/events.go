package connect

import (
	"context"
	"errors"
	"io"
	"net/http"
	"sync"
	"time"
)

// Events carry invalidation hints, never a replacement record or a command.
// Use a distinct router per provider connection to scope delivery IDs.
type Event struct{ ID, Topic string }
type Events struct {
	mu        sync.Mutex
	routes    map[string][]*Source
	recent    map[string]time.Time
	listeners map[chan Event]bool
}

// NewEvents resolves host-declared topic routes at startup. Incoming data
// cannot select an arbitrary source or action.
func (r *Registry) NewEvents(routes map[string][]string) (*Events, error) {
	e := &Events{routes: map[string][]*Source{}, listeners: map[chan Event]bool{}, recent: map[string]time.Time{}}
	for topic, ids := range routes {
		if topic == "" || len(ids) == 0 {
			return nil, ErrInvalid
		}
		for _, id := range ids {
			s, err := r.Lookup(id)
			if err != nil {
				return nil, err
			}
			e.routes[topic] = append(e.routes[topic], s)
		}
	}
	return e, nil
}

// Subscribe coalesces slow readers into a single wake-up. On any wake-up
// consumers should re-read their bound sources. The caller owns cancellation.
func (e *Events) Subscribe(ctx context.Context) <-chan Event {
	ch := make(chan Event, 1)
	e.mu.Lock()
	e.listeners[ch] = true
	e.mu.Unlock()
	context.AfterFunc(ctx, func() { e.mu.Lock(); defer e.mu.Unlock(); delete(e.listeners, ch); close(ch) })
	return ch
}

// Publish accepts a verified callback, bus message or local notification.
// Dedupe is bounded and process-local. Invalidations are idempotent.
func (e *Events) Publish(v Event) (bool, error) {
	targets := e.routes[v.Topic]
	if v.ID == "" || len(v.ID) > 512 || len(targets) == 0 {
		return false, ErrInvalid
	}
	e.mu.Lock()
	defer e.mu.Unlock()
	now := time.Now()
	if at, ok := e.recent[v.ID]; ok && now.Sub(at) < 10*time.Minute {
		return false, nil
	}
	if len(e.recent) >= 4096 {
		oldest := ""
		for k, at := range e.recent {
			if now.Sub(at) >= 10*time.Minute {
				delete(e.recent, k)
				continue
			}
			if oldest == "" || at.Before(e.recent[oldest]) {
				oldest = k
			}
		}
		if len(e.recent) >= 4096 {
			delete(e.recent, oldest)
		}
	}
	for _, s := range targets {
		s.Invalidate()
	}
	e.recent[v.ID] = now
	for ch := range e.listeners {
		select {
		case ch <- v:
		default:
		}
	}
	return true, nil
}

// VerifyEvent checks the provider's signature and replay rules on the original
// bytes and extracts the authenticated event identity and topic.
type VerifyEvent func(context.Context, http.Header, []byte) (Event, error)

func (e *Events) Webhook(verify VerifyEvent) (http.Handler, error) {
	if verify == nil {
		return nil, errors.New("missing callback verifier")
	}
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" {
			w.Header().Set("Allow", "POST")
			w.WriteHeader(405)
			return
		}
		b, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 1<<20))
		if err != nil {
			w.WriteHeader(413)
			return
		}
		v, err := verify(r.Context(), r.Header, b)
		if err != nil {
			w.WriteHeader(401)
			return
		}
		if _, err = e.Publish(v); err != nil {
			w.WriteHeader(422)
			return
		}
		w.WriteHeader(204)
	}), nil
}
