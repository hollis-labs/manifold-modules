package connect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"time"
)

// Shared requests outlive any one caller. The last departing waiter cancels
// the fetch unless a stale-while-revalidate reader requested background work.
func (s *Source) read(ctx context.Context, q Query, refresh bool) (Result, error) {
	s.mu.Lock()
	old, ok := s.entries[q]
	age := s.now().Sub(old.AsOf)
	if ok && !refresh && age < s.policy.TTL {
		s.mu.Unlock()
		old.State = "cached"
		return copyResult(old), nil
	}
	background := ok && !refresh && s.policy.StaleWhileRevalidate > 0 && age-s.policy.TTL < s.policy.StaleWhileRevalidate
	f := s.running[q]
	if f == nil {
		fetchCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), s.policy.Timeout)
		f = &flight{done: make(chan struct{}), cancel: cancel}
		s.running[q] = f
		go s.load(fetchCtx, q, f, old, ok)
	}
	if background {
		f.background = true
		s.mu.Unlock()
		old.State = "refreshing"
		return copyResult(old), nil
	}
	f.waiters++
	s.mu.Unlock()
	select {
	case <-ctx.Done():
		s.mu.Lock()
		f.waiters--
		if f.waiters == 0 && !f.background {
			if s.running[q] == f {
				delete(s.running, q)
			}
			f.cancel()
		}
		s.mu.Unlock()
		return Result{}, ctx.Err()
	case <-f.done:
		return copyResult(f.result), f.err
	}
}

func (s *Source) load(ctx context.Context, q Query, f *flight, old Result, ok bool) {
	defer f.cancel()
	page, err := s.attempt(ctx, q)
	if err == nil {
		f.result = copyResult(Result{Page: page, AsOf: s.now().UTC(), State: "fresh"})
		if page.NextCursor != "" {
			f.result.Truncated = true
		}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	defer close(f.done)
	current := s.running[q] == f
	if current {
		delete(s.running, q)
	}
	if err != nil {
		if current && ok && errors.Is(err, ErrUnavailable) && s.policy.StaleIfError > 0 && s.now().Sub(old.AsOf)-s.policy.TTL < s.policy.StaleIfError {
			old.State = "stale"
			f.result = old
		} else {
			f.err = err
			if current && errors.Is(err, ErrDenied) {
				// Retire every cached query and detach in-flight results for this source.
				clear(s.entries)
				clear(s.running)
			} else if current && (errors.Is(err, ErrSchema) || errors.Is(err, ErrIncomplete) || f.background && !errors.Is(err, ErrUnavailable)) {
				delete(s.entries, q)
			}
		}
		return
	}
	if !current || s.policy.TTL <= 0 {
		return
	}
	if _, exists := s.entries[q]; !exists && len(s.entries) >= s.policy.MaxEntries {
		var oldest Query
		var at time.Time
		for k, e := range s.entries {
			if at.IsZero() || e.AsOf.Before(at) {
				oldest, at = k, e.AsOf
			}
		}
		delete(s.entries, oldest)
	}
	s.entries[q] = f.result
}

// Only operations declared as reads are retried. Backoff consumes the same
// time budget as the provider calls and does not occupy a concurrency slot.
func (s *Source) attempt(ctx context.Context, q Query) (RawPage, error) {
	delay := min(s.policy.Backoff, 5*time.Second)
	for n := 0; ; n++ {
		select {
		case s.slots <- struct{}{}:
		case <-ctx.Done():
			return RawPage{}, ctx.Err()
		}
		if ctx.Err() != nil {
			<-s.slots
			return RawPage{}, ctx.Err()
		}
		page, err := s.fetch(ctx, q)
		<-s.slots
		if ctx.Err() != nil {
			return RawPage{}, ctx.Err()
		}
		if err == nil {
			if page.ResumeCursor != "" && (!s.desc.Cursor || len(page.ResumeCursor) > 4096) {
				return RawPage{}, ErrSchema
			}
			if len(page.Rows) > q.Limit || page.NextCursor != "" && (!s.desc.Cursor || page.NextCursor == q.Cursor || len(page.NextCursor) > 4096) {
				return RawPage{}, fmt.Errorf("%w: unexpected page bounds or cursor", ErrSchema)
			}
			if len(s.desc.Columns) > 0 {
				rows := make([]json.RawMessage, len(page.Rows))
				for i, row := range page.Rows {
					rows[i], err = s.desc.project(row)
					if err != nil {
						return RawPage{}, err
					}
				}
				page.Rows = rows
			}
			return page, nil
		}
		if n >= s.policy.Retries || !errors.Is(err, ErrUnavailable) {
			return RawPage{}, err
		}
		select {
		case <-ctx.Done():
			return RawPage{}, ctx.Err()
		case <-time.After(delay):
		}
		delay = min(delay*2, 5*time.Second)
	}
}

// Walk follows provider cursors. A truncated result without a continuation
// cannot be represented as a complete scan.
var ErrIncomplete = errors.New("incomplete result")

func (s *Source) Walk(ctx context.Context, q Query, maxPages int, visit func(Result) error) error {
	if maxPages < 1 || visit == nil {
		return ErrInvalid
	}
	seen := map[string]bool{}
	for range maxPages {
		if seen[q.Cursor] {
			return fmt.Errorf("%w: cursor cycle", ErrSchema)
		}
		seen[q.Cursor] = true
		page, err := s.Read(ctx, q, false)
		if err != nil {
			return err
		}
		if err := visit(page); err != nil {
			return err
		}
		if !page.Truncated {
			return nil
		}
		if page.NextCursor == "" {
			return ErrIncomplete
		}
		q.Cursor = page.NextCursor
	}
	return ErrIncomplete
}
