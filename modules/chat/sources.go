package chat

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"unicode"
	"unicode/utf8"

	"github.com/hollis-labs/surface/module"
)

// A connection is an immutable route. Removing it and adding the same URL
// creates a different ID. Old approvals and queued input cannot follow it.
type source struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Primary bool   `json:"primary,omitempty"`
	Kind    string `json:"kind,omitempty"`
}

func (m *mod) primaryID() string {
	address := strings.TrimRight(strings.TrimSpace(m.h.Config().String(settingURL)), "/")
	return fmt.Sprintf("%x", sha256.Sum256([]byte(address)))
}

// Additional connections are private to a signed-in owner. Auth-off apps
// have one trusted local operator. The legacy app connection stays shared.
func sourceOwner(ctx context.Context) string {
	u, ok := module.UserOf(ctx)
	if !ok {
		return "local"
	}
	if u.Person() && u.ID != "" && u.Role == "owner" {
		return "user:" + u.ID
	}
	return ""
}

type sourceStreams struct {
	mu      sync.Mutex
	active  map[string]map[*http.Request]context.CancelFunc
	unwatch []func()
}

func (s *sourceStreams) cancel(id string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	for key, requests := range s.active {
		if id == key || id == "*" {
			for _, cancel := range requests {
				cancel()
			}
			delete(s.active, key)
		}
	}
}

func (m *mod) mountSources() {
	m.streams.active = make(map[string]map[*http.Request]context.CancelFunc)
	for _, key := range []string{settingURL, settingKeyFile} {
		m.streams.unwatch = append(m.streams.unwatch, m.h.Config().Watch(key, func(any) { m.streams.cancel("primary") }))
	}
	m.h.Handle("GET /machines", http.HandlerFunc(m.machines))
	m.h.Handle("POST /machines/{machine}/connect", http.HandlerFunc(m.machine))
	m.h.Handle("GET /machines/{machine}", http.HandlerFunc(m.machine))
	m.h.Handle("POST /machines/{machine}", http.HandlerFunc(m.machine))
	m.h.Handle("POST /sources/{source}/sessions/{session}/lifecycle", http.HandlerFunc(m.lifecycle))
	m.h.Handle("GET /sources/{source}/tasks", http.HandlerFunc(m.exoTasks))
	m.h.Handle("GET /sources/{source}/tasks/{task}", http.HandlerFunc(m.exoTasks))
	m.h.Handle("POST /sources/{source}/tasks/{task}", http.HandlerFunc(m.exoTasks))
	m.h.Handle("GET /sources", http.HandlerFunc(m.listSources))
	m.h.Handle("POST /sources", http.HandlerFunc(m.addSource))
	m.h.Handle("DELETE /sources/{source}", http.HandlerFunc(m.removeSource))
	m.h.Handle("GET /sources/{source}/assistant", http.HandlerFunc(m.assistant))
	m.h.Handle("/sources/{source}/h/", http.HandlerFunc(m.proxy))
	m.h.Handle("GET /sources/{source}/usage/sessions/{id}", http.HandlerFunc(m.sessionUsage))
	m.h.Handle("GET /sources/{source}/usage/seats", http.HandlerFunc(m.seatsUsage))
}

func (m *mod) Stop(context.Context) error {
	for _, stop := range m.streams.unwatch {
		stop()
	}
	m.streams.cancel("*")
	return nil
}

func (m *mod) listSources(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	owner := sourceOwner(r.Context())
	sources := []source{}
	if fleetPath() != "" {
		// The placement on the configured primary connection is still the primary:
		// its seats keep Topics, the organization and primary-only launch options.
		primary := ""
		if strings.TrimSpace(m.h.Config().String(settingURL)) != "" {
			primary = m.primaryID()
		}
		for _, p := range m.placements(r.Context()) {
			sources = append(sources, source{ID: p.sourceID(), Name: p.Name, Primary: p.sourceID() == primary})
		}
		writeJSON(w, 200, map[string]any{"sources": sources, "fleet": true, "canManage": false})
		return
	}
	if strings.TrimSpace(m.h.Config().String(settingURL)) != "" {
		sources = append(sources, source{ID: m.primaryID(), Name: "Primary", Primary: true})
	}
	if owner != "" {
		rows, err := m.h.Store().QueryContext(r.Context(), "SELECT id, label, kind FROM chat_sources WHERE viewer=? ORDER BY label", owner)
		if err != nil {
			sourceError(w)
			return
		}
		defer rows.Close()
		for rows.Next() {
			var s source
			if rows.Scan(&s.ID, &s.Name, &s.Kind) != nil {
				sourceError(w)
				return
			}
			sources = append(sources, s)
		}
		if rows.Err() != nil {
			sourceError(w)
			return
		}
	}
	writeJSON(w, 200, map[string]any{"sources": sources, "canManage": owner != "", "mailbox": userMailbox(r.Context()) != nil})
}

func validEndpoint(raw string) bool {
	u, err := url.Parse(raw)
	if err != nil || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || u.RawPath != "" || strings.ContainsAny(u.Path, "\\%") {
		return false
	}
	for _, part := range strings.Split(u.Path, "/") {
		if part == ".." || part == "." {
			return false
		}
	}
	addr, _ := netip.ParseAddr(u.Hostname())
	return u.Scheme == "https" || (u.Scheme == "http" && (addr.IsLoopback() || u.Hostname() == "localhost"))
}

func sourceError(w http.ResponseWriter) {
	writeJSON(w, 500, map[string]string{"message": "Could not access connections."})
}

func (m *mod) sourceKey(id string) string {
	return filepath.Join(m.h.DataDir(), "connection-"+id+".key")
}

func (m *mod) addSource(w http.ResponseWriter, r *http.Request) {
	owner := sourceOwner(r.Context())
	if owner == "" {
		http.Error(w, "Owner access required", 403)
		return
	}
	var body struct {
		Name     string `json:"name"`
		Endpoint string `json:"url"`
		Kind     string `json:"kind"`
		Token    string `json:"token"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF {
		writeJSON(w, 400, map[string]string{"message": "Invalid connection."})
		return
	}
	label := strings.TrimSpace(body.Name)
	endpoint := strings.TrimRight(strings.TrimSpace(body.Endpoint), "/")
	token := strings.TrimSpace(body.Token)
	if label == "" || utf8.RuneCountInString(label) > 64 || strings.IndexFunc(label, unicode.IsControl) >= 0 ||
		strings.EqualFold(label, "Registry") || strings.EqualFold(label, "Primary") || strings.EqualFold(label, "This app") || strings.EqualFold(label, "Local") ||
		!validEndpoint(endpoint) || strings.ContainsAny(token, " \t\n\r") {
		writeJSON(w, 400, map[string]string{"message": "Choose a distinct name and an HTTPS URL or loopback HTTP URL. Put credentials in the token field."})
		return
	}
	if endpoint == strings.TrimRight(strings.TrimSpace(m.h.Config().String(settingURL)), "/") {
		writeJSON(w, 409, map[string]string{"message": "This is already the primary connection."})
		return
	}
	target := ""
	if body.Kind != "" {
		if body.Kind != "service" && body.Kind != "app" && !exoKind(body.Kind) {
			writeJSON(w, 400, map[string]string{"message": "Unknown connection type."})
			return
		}
		var err error
		target, err = checkConnection(r.Context(), body.Kind, endpoint, token, m.consumer())
		if err != nil {
			writeJSON(w, 422, map[string]string{"message": err.Error()})
			return
		}
	}
	var key [16]byte
	rand.Read(key[:])
	s := source{ID: "c_" + hex.EncodeToString(key[:]), Name: label, Kind: body.Kind}
	if token != "" {
		sealed, err := connectionCredential(r.Context(), s.ID, "encrypt", []byte(token))
		if err != nil || len(sealed) == 0 {
			sourceError(w)
			return
		}
		f, err := os.OpenFile(m.sourceKey(s.ID), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if err != nil {
			sourceError(w)
			return
		}
		_, err = f.Write(sealed)
		if closeErr := f.Close(); err != nil || closeErr != nil {
			_ = os.Remove(f.Name())
			sourceError(w)
			return
		}
	}
	res, err := m.h.Store().ExecContext(r.Context(), `INSERT INTO chat_sources (id, viewer, label, endpoint, authenticated, kind, grant_target)
 VALUES (?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`, s.ID, owner, label, endpoint, token != "", s.Kind, target)
	if err != nil {
		_ = os.Remove(m.sourceKey(s.ID))
		sourceError(w)
		return
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		_ = os.Remove(m.sourceKey(s.ID))
		writeJSON(w, 409, map[string]string{"message": "This label or agent connection already exists."})
		return
	}
	m.h.Events().Publish("chat.sources.changed", struct{}{})
	writeJSON(w, 201, s)
}

func (m *mod) removeSource(w http.ResponseWriter, r *http.Request) {
	owner := sourceOwner(r.Context())
	if owner == "" {
		http.Error(w, "Owner access required", 403)
		return
	}
	id := r.PathValue("source")
	var authenticated bool
	err := m.h.Store().QueryRowContext(r.Context(), "DELETE FROM chat_sources WHERE id=? AND viewer=? RETURNING authenticated", id, owner).Scan(&authenticated)
	if err != nil {
		http.Error(w, "Connection unavailable", 404)
		return
	}
	m.streams.cancel(id)
	m.h.Events().Publish("chat.sources.changed", struct{}{})
	if authenticated {
		if err := os.Remove(m.sourceKey(id)); err != nil && !errors.Is(err, os.ErrNotExist) {
			writeJSON(w, 500, map[string]string{"message": "Disconnected. The local token file could not be removed."})
			return
		}
	}
	writeJSON(w, 200, map[string]bool{"disconnected": true})
}

var errSourceUnavailable = errors.New("connection unavailable")

func (m *mod) sourceTarget(ctx context.Context, id string) (*url.URL, string, string, error) {
	if fleetPath() != "" {
		p, ok := m.placement(ctx, id)
		token := strings.TrimSpace(string(machineFile(p.Session)))
		if !ok || token == "" {
			return nil, "", "", errSourceUnavailable
		}
		u, err := url.Parse(p.URL)
		return u, token, "service", err
	}
	if id == "" {
		u, token, err := m.target()
		return u, token, "", err
	}
	if id == m.primaryID() {
		u, token, err := m.target()
		if m.primaryID() != id {
			return nil, "", "", errSourceUnavailable
		}
		return u, token, "", err
	}
	var raw, kind string
	var authenticated bool
	owner := sourceOwner(ctx)
	if owner == "" || m.h.Store().QueryRowContext(ctx, "SELECT endpoint, authenticated, kind FROM chat_sources WHERE id=? AND viewer=?", id, owner).Scan(&raw, &authenticated, &kind) != nil {
		return nil, "", "", errSourceUnavailable
	}
	u, err := url.Parse(raw)
	if err != nil || !validEndpoint(raw) {
		return nil, "", "", errSourceUnavailable
	}
	if !authenticated {
		return u, "", kind, nil
	}
	token, err := os.ReadFile(m.sourceKey(id))
	if err != nil || len(token) == 0 {
		return nil, "", "", errSourceUnavailable
	}
	plain, err := connectionCredential(ctx, id, "decrypt", token)
	if err != nil || len(plain) == 0 {
		return nil, "", "", errSourceUnavailable
	}
	return u, string(plain), kind, nil
}

// Register before resolving the target. Disconnect cancels any stream
// that has already resolved it, and subsequent requests fail closed.
func (m *mod) track(r *http.Request, id string) (*http.Request, func()) {
	if id == "" || id == m.primaryID() {
		id = "primary"
	}
	ctx, cancel := context.WithCancel(r.Context())
	s := &m.streams
	s.mu.Lock()
	if s.active[id] == nil {
		s.active[id] = make(map[*http.Request]context.CancelFunc)
	}
	s.active[id][r] = cancel
	s.mu.Unlock()
	return r.WithContext(ctx), func() {
		cancel()
		s.mu.Lock()
		defer s.mu.Unlock()
		delete(s.active[id], r)
		if len(s.active[id]) == 0 {
			delete(s.active, id)
		}
	}
}
