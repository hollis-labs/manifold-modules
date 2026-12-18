// Package management manages named app connections. Hosts register trusted
// provider profiles and decide who can access the administrative API.
package management

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"maps"
	"os"
	"regexp"
	"slices"
	"strings"
	"sync"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/cerberus"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

var (
	ErrActive   = errors.New("deactivate before deleting")
	ErrMissing  = errors.New("unknown connection or target")
	ErrConflict = errors.New("connection revision changed")
	validName   = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")
)

// Plan is the editable part of a connection. Omitted fields inherit from
// the registered target. Only the host chooses endpoint and credential refs.
type Plan struct {
	Target      string   `json:"target"`
	Sources     []string `json:"sources,omitempty"`
	TTL         string   `json:"ttl,omitempty"`
	Stale       string   `json:"stale_if_error,omitempty"`
	Refresh     string   `json:"stale_while_revalidate,omitempty"`
	Retries     *int     `json:"retries,omitempty"`
	Concurrency int      `json:"max_concurrent,omitempty"`
}

func (p Plan) clone() Plan {
	p.Sources = slices.Clone(p.Sources)
	if p.Retries != nil {
		n := *p.Retries
		p.Retries = &n
	}
	return p
}

type State struct {
	Name         string `json:"name"`
	Revision     string `json:"revision"`
	Draft        Plan   `json:"draft"`
	Active       *Plan  `json:"active,omitempty"`
	Pending      *Plan  `json:"restore_pending,omitempty"`
	RestoreIssue string `json:"restore_error,omitempty"`
	// KeyStaged reports a replacement credential waiting for activation. The
	// key itself is held in memory only and is never returned or persisted.
	KeyStaged bool `json:"key_staged,omitempty"`
	// Initializing allows another startup read probe. Manual changes cancel it.
	Initializing bool `json:"initializing,omitempty"`
}

func (s State) clone() State {
	s.Draft = s.Draft.clone()
	if s.Active != nil {
		p := s.Active.clone()
		s.Active = &p
	}
	if s.Pending != nil {
		p := s.Pending.clone()
		s.Pending = &p
	}
	return s
}

type Target struct {
	Name     string   `json:"name"`
	Provider string   `json:"provider"`
	Sources  []string `json:"sources,omitempty"`
}

type Service struct {
	store    Store
	previous []byte
	targets  map[string]profiles.Config
	defaults connect.Policy
	live     profiles.Manager
	change   sync.Mutex // serialize updates without blocking reads during a probe
	mu       sync.RWMutex
	states   map[string]State
	staged   map[string]string // replacement keys by connection, guarded by mu
}

// New snapshots the app's profiles without contacting providers.
func New(targets map[string]profiles.Config, defaults connect.Policy) (*Service, error) {
	for name, c := range targets {
		if !validName.MatchString(name) {
			return nil, connect.ErrInvalid
		}
		if err := c.Validate(defaults); err != nil {
			return nil, fmt.Errorf("target %s: %w", name, err)
		}
	}
	// Copy nested wire selections as well as pointer-valued cache settings.
	data, err := json.Marshal(targets)
	if err != nil {
		return nil, err
	}
	s := &Service{defaults: defaults, states: make(map[string]State), staged: make(map[string]string)}
	if err = json.Unmarshal(data, &s.targets); err != nil {
		return nil, err
	}
	for name, c := range s.targets {
		c.TokenSource = targets[name].TokenSource
		c.KeySource = targets[name].KeySource
		c.KeyWriter = targets[name].KeyWriter
		s.targets[name] = c
	}
	return s, nil
}

func (s *Service) Targets() []Target {
	out := []Target{}
	for _, name := range slices.Sorted(maps.Keys(s.targets)) {
		c := s.targets[name]
		out = append(out, Target{name, c.Provider, slices.Clone(c.Sources)})
	}
	return out
}

func (s *Service) Discover(ctx context.Context, name string) (profiles.Discovery, error) {
	c, ok := s.targets[name]
	if !ok {
		return profiles.Discovery{}, ErrMissing
	}
	if c.Provider == "postgres" {
		return profiles.Discovery{}, connect.ErrInvalid
	}
	return profiles.Discover(ctx, os.Getenv(c.URLVar))
}

// Inspect returns available operations within the host's source selection.
func (s *Service) Inspect(ctx context.Context, name string) (connect.Catalog, error) {
	c, ok := s.targets[name]
	if !ok {
		return connect.Catalog{}, ErrMissing
	}
	conn, err := c.Open(ctx, s.defaults)
	if err != nil {
		return connect.Catalog{}, err
	}
	defer conn.Close()
	return conn.Catalog(), nil
}

func (s *Service) resolve(p Plan) (profiles.Config, error) {
	c, ok := s.targets[p.Target]
	if !ok {
		return c, ErrMissing
	}
	if p.Sources != nil {
		seen := map[string]bool{}
		for _, id := range p.Sources {
			if id == "" || seen[id] || (c.Sources != nil && !slices.Contains(c.Sources, id)) {
				return c, connect.ErrInvalid
			}
			seen[id] = true
		}
		c.Sources = p.Sources
	}
	if c.Provider == "reporting" && len(c.Sources) == 0 {
		return c, connect.ErrInvalid
	}
	if p.TTL != "" {
		c.TTL = p.TTL
	}
	if p.Stale != "" {
		c.Stale = p.Stale
	}
	if p.Refresh != "" {
		c.Refresh = p.Refresh
	}
	if p.Retries != nil {
		c.Retries = p.Retries
	}
	if p.Concurrency != 0 {
		c.Concurrency = p.Concurrency
	}
	return c, c.Validate(s.defaults)
}

func (s *Service) List() []State {
	s.mu.RLock()
	defer s.mu.RUnlock()
	out := []State{}
	for _, name := range slices.Sorted(maps.Keys(s.states)) {
		out = append(out, s.states[name].clone())
	}
	return out
}

func (s *Service) Get(name string) (State, error) {
	s.mu.RLock()
	defer s.mu.RUnlock()
	state, ok := s.states[name]
	if !ok {
		return State{}, ErrMissing
	}
	return state.clone(), nil
}

func (s *Service) publish(state State) {
	s.mu.Lock()
	s.states[state.Name] = state
	if !state.KeyStaged {
		delete(s.staged, state.Name)
	}
	s.mu.Unlock()
}

// Configure stages an edit without provider I/O. Use an empty revision to create.
func (s *Service) Configure(name, revision string, p Plan) (State, error) {
	return s.configure(name, revision, p, false)
}
func (s *Service) configure(name, revision string, p Plan, initializing bool) (State, error) {
	s.change.Lock()
	defer s.change.Unlock()
	if !validName.MatchString(name) {
		return State{}, connect.ErrInvalid
	}
	state, err := s.Get(name)
	if err != nil && revision != "" {
		return State{}, err
	}
	if state.Revision != revision {
		return State{}, ErrConflict
	}
	if _, err := s.resolve(p); err != nil {
		return State{}, connect.ErrInvalid
	}
	state.Name = name
	state.Initializing = initializing
	if state.Draft.Target != p.Target {
		state.KeyStaged = false // a staged key belongs to the target it was staged for
	}
	state.Draft = p.clone()
	state.Revision = rand.Text()
	if err := s.persist(name, &state); err != nil {
		return State{}, err
	}
	s.publish(state)
	return state.clone(), nil
}

func (s *Service) current(name, revision string) (State, error) {
	state, err := s.Get(name)
	if err != nil {
		return State{}, err
	}
	if state.Revision != revision {
		return State{}, ErrConflict
	}
	return state, nil
}

// StageKey holds a replacement provider key for the draft's local-key target.
// The key stays in memory until the next Activate, which verifies it against
// the provider and only then replaces the stored credential through the
// target's KeyWriter (WriteKeyFile for a key-file target). Until then readers
// and a restart keep the last working key. A failed activation discards it.
func (s *Service) StageKey(name, revision string, key io.Reader) (State, error) {
	s.change.Lock()
	defer s.change.Unlock()
	state, err := s.current(name, revision)
	if err != nil {
		return State{}, err
	}
	c, err := s.resolve(state.Draft)
	if err != nil {
		return State{}, err
	}
	if c.LocalKeyRef == "" || c.KeySource != nil && c.KeyWriter == nil {
		return State{}, connect.ErrInvalid
	}
	secret, err := profiles.ReadKey(key)
	if err != nil {
		return State{}, err
	}
	state.Initializing = false
	state.KeyStaged = true
	state.Revision = rand.Text()
	if err := s.persist(name, &state); err != nil {
		return State{}, err
	}
	s.mu.Lock()
	s.staged[name] = secret
	s.states[name] = state
	s.mu.Unlock()
	return state.clone(), nil
}

// candidate resolves the draft, substituting a staged key for the stored one.
// save is non-nil when a staged key must replace the stored credential.
func (s *Service) candidate(name, revision string, initial bool) (State, profiles.Config, func(context.Context) error, error) {
	s.mu.RLock()
	state, ok := s.states[name]
	secret, staged := s.staged[name]
	s.mu.RUnlock()
	if !ok {
		return State{}, profiles.Config{}, nil, ErrMissing
	}
	if state.Revision != revision {
		return State{}, profiles.Config{}, nil, ErrConflict
	}
	state = state.clone()
	c, err := s.resolve(state.Draft)
	if err != nil || !state.KeyStaged || !staged {
		return state, c, nil, err
	}
	writer := c.KeyWriter
	if initial {
		writer = profiles.CreateKeyFile
	} else if writer == nil {
		writer = profiles.WriteKeyFile
	}
	base, ref := os.Getenv(c.URLVar), c.LocalKeyRef
	c.PairCodeFileVar = "" // The probe uses only the staged credential.
	c.KeySource = func(context.Context, string, string) (string, error) { return secret, nil }
	save := func(ctx context.Context) error { return writer(ctx, base, ref, strings.NewReader(secret)) }
	return state, c, save, nil
}

// Test checks a snapshot of the supplied revision without affecting live readers.
func (s *Service) Test(ctx context.Context, name, revision string) (profiles.Verification, error) {
	_, c, _, err := s.candidate(name, revision, false)
	if err != nil {
		return profiles.Verification{}, err
	}
	return c.Verify(ctx, s.defaults)
}

// Activate always rechecks the provider, even after a successful test.
func (s *Service) Activate(ctx context.Context, name, revision string) (State, error) {
	return s.activate(ctx, name, revision, false)
}

func (s *Service) activate(ctx context.Context, name, revision string, initial bool) (State, error) {
	s.change.Lock()
	defer s.change.Unlock()
	state, c, save, err := s.candidate(name, revision, initial)
	if err != nil {
		return State{}, err
	}
	_, err = s.live.ApplyWithCommit(ctx, name, c, s.defaults, func(v profiles.Verification) error {
		// Replace the stored key only after the provider accepted it. A
		// failure here leaves the previous key and binding in place.
		if save != nil {
			if err := save(ctx); err != nil {
				return fmt.Errorf("%w: %w", ErrStore, err)
			}
		}
		active := Plan{
			Target:      state.Draft.Target,
			Sources:     v.Sources,
			TTL:         v.Policy.TTL.String(),
			Stale:       v.Policy.StaleIfError.String(),
			Refresh:     v.Policy.StaleWhileRevalidate.String(),
			Retries:     &v.Policy.Retries,
			Concurrency: v.Policy.MaxConcurrent,
		}
		state.Initializing = false
		state.Active = &active
		state.Pending = nil
		state.RestoreIssue = ""
		state.KeyStaged = false
		state.Revision = rand.Text()
		return s.persist(name, &state)
	})
	if err != nil {
		if save != nil {
			s.mu.Lock()
			if cur, ok := s.states[name]; ok && cur.Revision == revision {
				cur.KeyStaged = false // discard a key that failed activation
				s.states[name] = cur
				delete(s.staged, name)
			}
			s.mu.Unlock()
		}
		return State{}, err
	}
	s.publish(state)
	return state.clone(), nil
}

func (s *Service) Deactivate(name, revision string) (State, error) {
	s.change.Lock()
	defer s.change.Unlock()
	state, err := s.current(name, revision)
	if err != nil {
		return State{}, err
	}
	state.Initializing = false
	state.Active, state.Pending, state.RestoreIssue, state.KeyStaged = nil, nil, "", false
	state.Revision = rand.Text()
	if err := s.persist(name, &state); err != nil {
		return State{}, err
	}
	s.live.Remove(name)
	s.publish(state)
	return state.clone(), nil
}

// Delete requires explicit deactivation of a live connection.
func (s *Service) Delete(name, revision string) error {
	s.change.Lock()
	defer s.change.Unlock()
	state, err := s.current(name, revision)
	if err != nil {
		return err
	}
	if state.Active != nil || state.Pending != nil {
		return ErrActive
	}
	if err := s.persist(name, nil); err != nil {
		return err
	}
	s.mu.Lock()
	delete(s.states, name)
	delete(s.staged, name)
	s.mu.Unlock()
	return nil
}

// Use is the application's data path. Keep clients inside the callback.
func (s *Service) Use(name string, fn func(*connect.Registry) error) error {
	return s.live.Use(name, fn)
}

// Close after stopping the management handler.
func (s *Service) Close() { s.live.Close() }

// UseCerberus leases an active backend client. The management HTTP API
// cannot select or execute these operations.
func (s *Service) UseCerberus(name string, fn func(*cerberus.Client) error) error {
	return s.live.UseCerberus(name, fn)
}
