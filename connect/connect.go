// Package connect binds a provider's operations to a single connection.
// Each binding owns its cache. Bind again when changing identity or endpoint.
package connect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"sync"
	"time"
)

type Column struct {
	Name     string `json:"name"`
	Type     string `json:"type"`
	Optional bool   `json:"optional,omitempty"`
	Nullable bool   `json:"nullable"`
}
type Action struct {
	ID      string   `json:"id"`
	Field   string   `json:"field"`
	Options []string `json:"options,omitempty"`
}
type Descriptor struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Columns []Column `json:"columns"`
	Filters []string `json:"filters,omitempty"`
	Key     []string `json:"key,omitempty"`
	Cursor  bool     `json:"cursor,omitempty"`
	Actions []Action `json:"actions,omitempty"`
	// Operations are typed writes. A source publishes only the operations an
	// app has enabled with EnableOperations; Bind keeps the rest as declared.
	Operations []Operation `json:"operations,omitempty"`
}

// A binding owns its operation definitions, including nested option lists.
func (d Descriptor) clone() Descriptor {
	d.Columns = slices.Clone(d.Columns)
	d.Filters = slices.Clone(d.Filters)
	d.Key = slices.Clone(d.Key)
	d.Actions = slices.Clone(d.Actions)
	for i := range d.Actions {
		d.Actions[i].Options = slices.Clone(d.Actions[i].Options)
	}
	d.Operations = slices.Clone(d.Operations)
	for i := range d.Operations {
		d.Operations[i] = d.Operations[i].clone()
	}
	return d
}

type Query struct {
	WorkstreamID string `json:"workstream_id,omitempty"`
	ID           string `json:"id,omitempty"`
	Cursor       string `json:"cursor,omitempty"`
	From         string `json:"from,omitempty"`
	To           string `json:"to,omitempty"`
	Limit        int    `json:"limit,omitempty"`
}
type Page[T any] struct {
	// ResumeCursor checkpoints an incremental feed even when caught up.
	// Only NextCursor indicates that another page is immediately available.
	ResumeCursor string `json:"resume_cursor,omitempty"`
	Rows         []T    `json:"rows"`
	NextCursor   string `json:"next_cursor,omitempty"`
	Truncated    bool   `json:"truncated"`
}
type RawPage = Page[json.RawMessage]
type Snapshot[T any] struct {
	Page[T]
	AsOf  time.Time `json:"as_of"`
	State string    `json:"state"`
}
type Result = Snapshot[json.RawMessage]

type Fetch func(context.Context, Query) (RawPage, error)
type Mutation struct {
	Action string `json:"action"`
	ID     string `json:"id"`
	Value  string `json:"value"`
}
type Apply func(context.Context, Mutation) (json.RawMessage, error)
type Policy struct {
	TTL, StaleIfError                      time.Duration
	MaxEntries                             int
	StaleWhileRevalidate, Timeout, Backoff time.Duration
	Retries, MaxConcurrent                 int
}

var ErrUnavailable = errors.New("provider unavailable")
var ErrInvalid = errors.New("invalid operation")

type flight struct {
	done       chan struct{}
	cancel     context.CancelFunc
	waiters    int
	background bool
	result     Result
	err        error
}
type Source struct {
	desc    Descriptor
	fetch   Fetch
	apply   Apply
	policy  Policy
	now     func() time.Time
	mu      sync.Mutex
	entries map[Query]Result
	running map[Query]*flight
	slots   chan struct{}
	writes  writeState
}

func Bind(d Descriptor, p Policy, fetch Fetch, apply Apply) *Source {
	if p.MaxEntries <= 0 {
		p.MaxEntries = 128
	}
	if apply == nil {
		d.Actions = nil
	}
	declared := d.Operations
	d.Operations = nil
	if p.MaxConcurrent <= 0 {
		p.MaxConcurrent = 8
	}
	if p.Timeout <= 0 {
		p.Timeout = 15 * time.Second
	}
	if p.Backoff <= 0 {
		p.Backoff = 100 * time.Millisecond
	}
	p.Retries = max(0, min(5, p.Retries))
	s := &Source{slots: make(chan struct{}, p.MaxConcurrent), desc: d.clone(), policy: p, fetch: fetch, apply: apply, now: time.Now, entries: make(map[Query]Result), running: make(map[Query]*flight)}
	s.writes.declared = Descriptor{Operations: declared}.clone().Operations
	return s
}

// Describe returns the published definition. Operations appear only while enabled.
func (s *Source) Describe() Descriptor {
	d := s.desc.clone()
	d.Operations = s.enabledOperations()
	return d
}
func (s *Source) CachePolicy() Policy { return s.policy }
func copyResult(r Result) Result {
	rows := make([]json.RawMessage, len(r.Rows))
	for i, v := range r.Rows {
		rows[i] = append(json.RawMessage(nil), v...)
	}
	r.Rows = rows
	return r
}

func (s *Source) Read(ctx context.Context, q Query, refresh bool) (Result, error) {
	if err := ctx.Err(); err != nil {
		return Result{}, err
	}
	if q.WorkstreamID != "" && (!slices.Contains(s.desc.Filters, "workstream_id") || len(q.WorkstreamID) > 256) {
		return Result{}, ErrInvalid
	}
	if q.Limit == 0 {
		q.Limit = 50
	}
	if q.Limit < 1 || q.Limit > 500 {
		return Result{}, fmt.Errorf("%w: limit must be 1–500", ErrInvalid)
	}
	for field, date := range map[string]string{"from": q.From, "to": q.To} {
		if date == "" {
			continue
		}
		if _, err := time.Parse(time.DateOnly, date); err != nil || !slices.Contains(s.desc.Filters, field) {
			return Result{}, fmt.Errorf("%w: unsupported date filter", ErrInvalid)
		}
	}
	if q.From != "" && q.To != "" && q.From > q.To {
		return Result{}, fmt.Errorf("%w: inverted dates", ErrInvalid)
	}
	if q.ID != "" && (!slices.Contains(s.desc.Filters, "id") || q.Cursor != "" || q.From != "" || q.To != "") {
		return Result{}, fmt.Errorf("%w: unsupported ID lookup or incompatible filters", ErrInvalid)
	}
	if q.ID != "" {
		q.Limit = 1
	}
	if len(q.Cursor) > 4096 || q.Cursor != "" && !s.desc.Cursor {
		return Result{}, fmt.Errorf("%w: unsupported cursor", ErrInvalid)
	}
	if s.fetch == nil {
		return Result{}, ErrInvalid
	}
	return s.read(ctx, q, refresh)
}

func (s *Source) Invalidate() {
	s.mu.Lock()
	defer s.mu.Unlock()
	clear(s.entries)
	clear(s.running)
}
func (s *Source) Run(ctx context.Context, m Mutation) (json.RawMessage, error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	for _, a := range s.desc.Actions {
		if a.ID == m.Action && m.ID != "" && m.Value != "" {
			if len(a.Options) > 0 && !slices.Contains(a.Options, m.Value) {
				return nil, ErrInvalid
			}
			ctx, cancel := context.WithTimeout(ctx, s.policy.Timeout)
			defer cancel()
			select {
			case s.slots <- struct{}{}:
				defer func() { <-s.slots }()
			case <-ctx.Done():
				return nil, ctx.Err()
			}
			if err := ctx.Err(); err != nil {
				return nil, err
			}
			// An ambiguous transport failure can still mean the write committed.
			defer s.Invalidate()
			row, err := s.apply(ctx, m)
			if err != nil {
				return nil, err
			}
			return s.desc.project(row)
		}
	}
	return nil, ErrInvalid
}
