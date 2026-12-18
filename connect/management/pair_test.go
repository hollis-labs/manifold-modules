package management

import (
	"bytes"
	"crypto/rand"
	"encoding/json"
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

// pairProvider serves the demo tasks to issued keys and exchanges one-use codes.
type pairProvider struct {
	mu     sync.Mutex
	codes  map[string]string // code -> key it issues
	issued map[string]bool
	before func() // runs inside an exchange, before the reply
}

func (p *pairProvider) serve(fixture http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method == "POST" && r.URL.Path == "/api/pair" {
			var in struct{ Code string }
			if json.NewDecoder(r.Body).Decode(&in) != nil {
				w.WriteHeader(400)
				return
			}
			p.mu.Lock()
			key, ok := p.codes[in.Code]
			delete(p.codes, in.Code) // single use
			if ok {
				p.issued[key] = true
			}
			before := p.before
			p.mu.Unlock()
			if !ok {
				w.WriteHeader(404)
				return
			}
			if before != nil {
				before()
			}
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(201)
			json.NewEncoder(w).Encode(map[string]any{"key": key, "credential": map[string]string{"id": "cred-" + in.Code, "name": "app"}})
			return
		}
		p.mu.Lock()
		ok := p.issued[strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")]
		p.mu.Unlock()
		if !ok {
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		fixture.ServeHTTP(w, r)
	})
}

func TestPairStagesKeyForTestAndActivate(t *testing.T) {
	fixture := demo.New()
	defer fixture.Close()
	key, code, late := "key_"+rand.Text(), rand.Text(), rand.Text()
	p := &pairProvider{codes: map[string]string{code: key, late: "key_" + rand.Text()}, issued: map[string]bool{}}
	srv := httptest.NewServer(p.serve(fixture.Config.Handler))
	defer srv.Close()
	dir := t.TempDir()
	keyPath := filepath.Join(dir, "app.key")
	t.Setenv("PAIR_URL", srv.URL)
	t.Setenv("PAIR_KEY_PATH", keyPath)
	cfg := profiles.Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "PAIR_URL", LocalKeyRef: "PAIR_KEY_PATH", TTL: "0s"}
	store := FileStore(filepath.Join(dir, "settings.json"))
	svc := stored(t, map[string]profiles.Config{"hub": cfg}, store)
	h := svc.Handler()
	call := func(path, rev, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if rev != "" {
			req.Header.Set("If-Match", `"`+rev+`"`)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w
	}

	// First install: a draft without any stored key.
	state, err := svc.Configure("tasks", "", Plan{Target: "hub"})
	if err != nil {
		t.Fatal(err)
	}
	if w := call("/connections/tasks/pair", "", `{"code":"`+code+`"}`); w.Code != 428 {
		t.Fatal("pair without revision", w.Code)
	}
	if w := call("/connections/tasks/pair", state.Revision, `{"code":"wrong"}`); w.Code != 422 || !strings.Contains(w.Body.String(), "pairing_refused") {
		t.Fatal("unknown code", w.Code, w.Body.String())
	}
	w := call("/connections/tasks/pair", state.Revision, `{"code":"`+code+`"}`)
	if w.Code != 200 || !strings.Contains(w.Body.String(), `"key_staged":true`) || strings.Contains(w.Body.String(), key) || strings.Contains(w.Body.String(), code) {
		t.Fatal("pair over HTTP", w.Code, w.Body.String())
	}
	if _, err = os.Stat(keyPath); !os.IsNotExist(err) {
		t.Fatal("pairing wrote the key before activation", err)
	}
	if state, err = svc.Get("tasks"); err != nil {
		t.Fatal(err)
	}
	if w := call("/connections/tasks/pair", state.Revision, `{"code":"`+code+`"}`); w.Code != 422 {
		t.Fatal("code reused", w.Code)
	}
	if _, err = svc.Test(t.Context(), "tasks", state.Revision); err != nil {
		t.Fatal("test staged pairing key", err)
	}
	if state, err = svc.Activate(t.Context(), "tasks", state.Revision); err != nil || state.Active == nil || state.KeyStaged {
		t.Fatal("activate paired key", err)
	}
	if b, err := os.ReadFile(keyPath); err != nil || string(b) != key {
		t.Fatal("paired key not stored on activation", err)
	}
	if b, _ := os.ReadFile(string(store)); bytes.Contains(b, []byte(key)) || bytes.Contains(b, []byte(code)) {
		t.Fatal("key or code persisted in settings")
	}

	// A revision change during the exchange keeps nothing and names the issued key.
	p.before = func() {
		if _, err := svc.Deactivate("tasks", state.Revision); err != nil {
			t.Error(err)
		}
	}
	w = call("/connections/tasks/pair", state.Revision, `{"code":"`+late+`"}`)
	if w.Code != 409 || !strings.Contains(w.Body.String(), `"pairing_unsaved"`) || !strings.Contains(w.Body.String(), "cred-"+late) {
		t.Fatal("lost pairing not reported", w.Code, w.Body.String())
	}
	if state, err = svc.Get("tasks"); err != nil || state.KeyStaged {
		t.Fatal("lost pairing staged a key", err)
	}
}
