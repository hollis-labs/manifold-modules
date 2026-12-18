package profiles

import (
	"context"
	"errors"
	"sync"
	"sync/atomic"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/cerberus"
)

// Manager is an app-local set of named connections. Its zero value is ready.
// Configuration changes are serialized. Readers continue on the last verified
// binding while a replacement is being tested.
type Manager struct {
	change sync.Mutex
	mu     sync.Mutex
	active map[string]*binding
	closed bool
}

type binding struct {
	conn *Connection
	refs atomic.Int64 // manager owns one reference while active, plus one per Use
}

var ErrInactive = errors.New("connection inactive")

// Apply is called by the host when its settings or credential references
// change. A failed check leaves the current binding and cache intact.
func (m *Manager) Apply(ctx context.Context, name string, c Config, defaults connect.Policy) (Verification, error) {
	return m.ApplyWithCommit(ctx, name, c, defaults, nil)
}

// ApplyWithCommit runs commit after verification but before publishing the new
// binding. A commit failure closes only the candidate. Do not reenter updates.
func (m *Manager) ApplyWithCommit(ctx context.Context, name string, c Config, defaults connect.Policy, commit func(Verification) error) (Verification, error) {
	if name == "" {
		return Verification{}, connect.ErrInvalid
	}
	m.change.Lock()
	defer m.change.Unlock()
	if m.closed {
		return Verification{}, ErrInactive
	}
	conn, v, err := c.checked(ctx, defaults)
	if err != nil {
		return Verification{}, err
	}
	if commit != nil {
		if err := commit(v); err != nil {
			conn.Close()
			return Verification{}, err
		}
	}
	m.mu.Lock()
	if m.active == nil {
		m.active = make(map[string]*binding)
	}
	old := m.active[name]
	next := &binding{conn: conn}
	next.refs.Store(1)
	m.active[name] = next
	m.mu.Unlock()
	old.release()
	return v, nil
}

func (b *binding) release() {
	if b != nil && b.refs.Add(-1) == 0 {
		b.conn.Close()
	}
}

// Use keeps the binding alive for the callback. Do not retain sources or
// generated clients beyond the call.
func (m *Manager) Use(name string, fn func(*connect.Registry) error) error {
	return m.use(name, func(c *Connection) error { return fn(c.Registry) })
}

// UseCerberus leases only the operations explicitly selected by the host.
// Do not retain the client beyond the callback.
func (m *Manager) UseCerberus(name string, fn func(*cerberus.Client) error) error {
	return m.use(name, func(c *Connection) error {
		if c.Cerberus == nil {
			return connect.ErrDenied
		}
		return fn(c.Cerberus)
	})
}

func (m *Manager) use(name string, fn func(*Connection) error) error {
	m.mu.Lock()
	b := m.active[name]
	if b == nil {
		m.mu.Unlock()
		return ErrInactive
	}
	b.refs.Add(1)
	m.mu.Unlock()
	defer b.release()
	return fn(b.conn)
}

// Remove stops new calls immediately and lets existing users finish.
func (m *Manager) Remove(name string) {
	m.change.Lock()
	defer m.change.Unlock()
	m.mu.Lock()
	old := m.active[name]
	delete(m.active, name)
	m.mu.Unlock()
	old.release()
}

// Close permanently deactivates the manager. In-flight callbacks drain on return.
func (m *Manager) Close() {
	m.change.Lock()
	defer m.change.Unlock()
	m.mu.Lock()
	m.closed = true
	old := m.active
	m.active = nil
	m.mu.Unlock()
	for _, b := range old {
		b.release()
	}
}
