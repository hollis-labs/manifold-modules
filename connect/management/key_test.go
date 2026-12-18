package management

import (
	"bytes"
	"context"
	"crypto/rand"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

// keyGate serves the demo task fixture to an allowed set of bearer keys.
type keyGate struct {
	mu      sync.Mutex
	allowed map[string]bool
}

func (g *keyGate) set(key string, ok bool) {
	g.mu.Lock()
	defer g.mu.Unlock()
	g.allowed[key] = ok
}

func TestStageKeyReplacesOnlyAfterActivation(t *testing.T) {
	fixture := demo.New()
	defer fixture.Close()
	gate := &keyGate{allowed: map[string]bool{}}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gate.mu.Lock()
		ok := gate.allowed[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
		gate.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		fixture.Config.Handler.ServeHTTP(w, r)
	}))
	defer srv.Close()
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "app.key")
	t.Setenv("GATED_URL", srv.URL)
	t.Setenv("KEY_PATH", keyPath)
	old, next, bad := "key_"+rand.Text(), "key_"+rand.Text(), "key_"+rand.Text()
	if err := os.WriteFile(keyPath, []byte(old), 0600); err != nil {
		t.Fatal(err)
	}
	gate.set(old, true)
	fileKey := func() string {
		t.Helper()
		info, err := os.Stat(keyPath)
		if err != nil || info.Mode().Perm() != 0600 {
			t.Fatal("key file missing or not private", err)
		}
		b, err := os.ReadFile(keyPath)
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	cfg := profiles.Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "GATED_URL", LocalKeyRef: "KEY_PATH", TTL: "0s"}
	sourced := cfg
	sourced.LocalKeyRef = "file://example/key"
	sourced.KeySource = func(context.Context, string, string) (string, error) { return old, nil }
	targets := map[string]profiles.Config{"hub": cfg, "sourced": sourced}
	store := FileStore(filepath.Join(dir, "settings.json"))
	svc := stored(t, targets, store)
	state := configured(t, svc, "tasks", Plan{Target: "hub"})
	works := func(svc *Service) error {
		return svc.Use("tasks", func(r *connect.Registry) error {
			src, err := r.Lookup("torque.tasks")
			if err == nil {
				_, err = src.Read(t.Context(), connect.Query{ID: "DEMO-42"}, false)
			}
			return err
		})
	}
	if err := works(svc); err != nil {
		t.Fatal(err)
	}

	// Anonymous or malformed keys are refused before any provider I/O.
	for _, k := range []string{"", "  \n", "key with space"} {
		if _, err := svc.StageKey("tasks", state.Revision, strings.NewReader(k)); !errors.Is(err, connect.ErrInvalid) {
			t.Fatal("staged an anonymous or malformed key", err)
		}
	}
	// A key the provider refuses fails the test and the activation, and the
	// last working key keeps serving from memory and from disk.
	state, err := svc.StageKey("tasks", state.Revision, strings.NewReader(bad))
	if err != nil || !state.KeyStaged {
		t.Fatal("stage", err)
	}
	if _, err = svc.Test(t.Context(), "tasks", state.Revision); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("refused key passed the test", err)
	}
	if _, err = svc.Activate(t.Context(), "tasks", state.Revision); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("refused key activated", err)
	}
	if state, err = svc.Get("tasks"); err != nil || state.KeyStaged {
		t.Fatal("failed key was not discarded", err)
	}
	if fileKey() != old || works(svc) != nil {
		t.Fatal("failed replacement changed the working credential")
	}

	// A valid key goes through the HTTP route, tests, then replaces the file.
	h := svc.Handler()
	req := httptest.NewRequest("POST", "/connections/tasks/key", strings.NewReader(`{"key":"`+next+`"}`))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("If-Match", `"`+state.Revision+`"`)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != 200 || bytes.Contains(w.Body.Bytes(), []byte(next)) || !strings.Contains(w.Body.String(), `"key_staged":true`) {
		t.Fatalf("stage over HTTP: %d", w.Code)
	}
	state, err = svc.Get("tasks")
	if err != nil {
		t.Fatal(err)
	}
	gate.set(next, true)
	if _, err = svc.Test(t.Context(), "tasks", state.Revision); err != nil {
		t.Fatal(err)
	}
	if fileKey() != old {
		t.Fatal("test replaced the stored key")
	}
	if state, err = svc.Activate(t.Context(), "tasks", state.Revision); err != nil || state.KeyStaged {
		t.Fatal("activate staged key", err)
	}
	if fileKey() != next {
		t.Fatal("stored key not replaced")
	}
	gate.set(old, false)
	if err = works(svc); err != nil {
		t.Fatal("replacement binding", err)
	}
	if b, _ := os.ReadFile(string(store)); bytes.Contains(b, []byte(next)) || bytes.Contains(b, []byte(old)) {
		t.Fatal("key persisted in settings")
	}
	svc.Close()
	if err = works(stored(t, targets, store)); err != nil {
		t.Fatal("restart after replacement", err)
	}

	// A KeySource target needs a host KeyWriter; a target change drops a staged key.
	other, err := New(targets, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer other.Close()
	draft, err := other.Configure("x", "", Plan{Target: "sourced"})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = other.StageKey("x", draft.Revision, strings.NewReader(next)); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("staged a key it cannot store", err)
	}
	if draft, err = other.Configure("x", draft.Revision, Plan{Target: "hub"}); err != nil {
		t.Fatal(err)
	}
	if draft, err = other.StageKey("x", draft.Revision, strings.NewReader(next)); err != nil {
		t.Fatal(err)
	}
	if draft, err = other.Configure("x", draft.Revision, Plan{Target: "sourced"}); err != nil || draft.KeyStaged {
		t.Fatal("staged key survived a target change", err)
	}
}
