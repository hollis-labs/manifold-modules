package management

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"slices"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

var ErrStore = errors.New("connection settings unavailable")

// Store holds one app instance's settings. Load returns nil for a new store.
// CompareAndSwap atomically publishes next only when previous is still current.
// Return ErrConflict on a competing write. An error must leave storage unchanged.
type Store interface {
	Load() ([]byte, error)
	CompareAndSwap(previous, next []byte) error
}

const settingsVersion = "manifold.connect/settings/v1"

// Only aliases, selected operations, settings and opaque revisions are durable.
// Targets (including key resolvers) are supplied by the trusted host at boot.
type snapshot struct {
	Version     string   `json:"version"`
	Connections []record `json:"connections"`
}
type record struct {
	Initializing bool   `json:"initializing,omitempty"`
	Name         string `json:"name"`
	Revision     string `json:"revision"`
	Draft        Plan   `json:"draft"`
	Active       *Plan  `json:"active,omitempty"`
}

// Open loads settings and independently rechecks each last activation.
// A failed restore leaves a retryable pending plan, never an activated draft.
func Open(ctx context.Context, targets map[string]profiles.Config, defaults connect.Policy, store Store) (*Service, error) {
	s, err := New(targets, defaults)
	if err != nil {
		return nil, err
	}
	if store == nil {
		return nil, ErrStore
	}
	s.store = store
	s.previous, err = store.Load()
	if err != nil {
		return nil, ErrStore
	}
	if s.previous == nil {
		return s, nil
	}
	dec := json.NewDecoder(bytes.NewReader(s.previous))
	dec.DisallowUnknownFields()
	var snap snapshot
	if dec.Decode(&snap) != nil || dec.Decode(new(any)) != io.EOF || snap.Version != settingsVersion || snap.Connections == nil {
		return nil, ErrStore
	}
	for _, r := range snap.Connections {
		if !validName.MatchString(r.Name) || !validName.MatchString(r.Revision) || !validName.MatchString(r.Draft.Target) || r.Active != nil && !validName.MatchString(r.Active.Target) {
			return nil, ErrStore
		}
		if _, exists := s.states[r.Name]; exists {
			return nil, ErrStore
		}
		if r.Initializing && (r.Active != nil || r.Draft.Target != r.Name) {
			return nil, ErrStore
		}
		s.states[r.Name] = State{Initializing: r.Initializing, Name: r.Name, Revision: r.Revision, Draft: r.Draft, Pending: r.Active}
	}
	for _, name := range slices.Sorted(maps.Keys(s.states)) {
		state := s.states[name]
		if state.Pending == nil {
			continue
		}
		// Bound each probe independently. One timeout should not prevent startup.
		probe, cancel := context.WithTimeout(ctx, 30*time.Second)
		_, _ = s.Restore(probe, name, state.Revision) // individual failures are reported on State
		cancel()
		if ctx.Err() != nil {
			s.Close()
			return nil, ctx.Err()
		}
	}
	return s, nil
}

// Restore only retries the previously activated selection. It never saves a
// new revision or promotes an edited draft.
func (s *Service) Restore(ctx context.Context, name, revision string) (State, error) {
	s.change.Lock()
	defer s.change.Unlock()
	state, err := s.current(name, revision)
	if err != nil {
		return State{}, err
	}
	if state.Pending == nil {
		return State{}, connect.ErrInvalid
	}
	c, err := s.resolve(*state.Pending)
	if err == nil {
		_, err = s.live.Apply(ctx, name, c, s.defaults)
	}
	switch {
	case err == nil:
		state.Active, state.Pending, state.RestoreIssue = state.Pending, nil, ""
	case errors.Is(err, ErrMissing):
		state.RestoreIssue = "target_missing"
	case errors.Is(err, connect.ErrDenied):
		state.RestoreIssue = "provider_denied"
	default:
		state.RestoreIssue = "restore_failed"
	}
	s.publish(state)
	return state.clone(), err
}

// Called under change. Registry readers remain available during durable I/O.
func (s *Service) persist(name string, next *State) error {
	if s.store == nil {
		return nil
	}
	s.mu.RLock()
	states := maps.Clone(s.states)
	s.mu.RUnlock()
	if next == nil {
		delete(states, name)
	} else {
		states[name] = *next
	}
	snap := snapshot{Version: settingsVersion, Connections: []record{}}
	for _, key := range slices.Sorted(maps.Keys(states)) {
		v := states[key]
		active := v.Active
		if active == nil {
			active = v.Pending
		}
		snap.Connections = append(snap.Connections, record{Initializing: v.Initializing, Name: v.Name, Revision: v.Revision, Draft: v.Draft, Active: active})
	}
	b, err := json.Marshal(snap)
	if err != nil {
		return ErrStore
	}
	if err = s.store.CompareAndSwap(s.previous, b); err != nil {
		if errors.Is(err, ErrConflict) {
			return ErrConflict
		}
		return ErrStore
	}
	s.previous = b
	return nil
}
