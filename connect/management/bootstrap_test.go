package management

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestBootstrapPairAndRestore(t *testing.T) {
	var paired atomic.Bool
	var down atomic.Bool
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.Path {
		case "GET /svc/.well-known/service.json":
			if r.Header.Get("Authorization") != "" {
				t.Error("credential on discovery")
			}
			fmt.Fprint(w, `{"name":"Registry","audience":"registry","base_url":"https://other.invalid","public_url":"https://other.invalid","openapi":"","scopes":[],"pairing":{"expected_scopes":true}}`)
		case "POST /svc/api/pair":
			var in struct {
				Code   string
				Scopes []string `json:"expected_scopes"`
			}
			if paired.Swap(true) || r.Header.Get("Authorization") != "" || json.NewDecoder(r.Body).Decode(&in) != nil || in.Code != "once" || strings.Join(in.Scopes, ",") != "registry.read" {
				t.Error("unexpected exchange")
				w.WriteHeader(400)
				return
			}
			w.WriteHeader(201)
			fmt.Fprint(w, `{"key":"fixture-value","credential":{"id":"viewer","name":"reader","scopes":["registry.read"]}}`)
		case "GET /svc/v1/records":
			if r.Header.Get("Authorization") != "Bearer fixture-value" {
				w.WriteHeader(403)
				return
			}
			if down.Load() {
				w.WriteHeader(503)
				return
			}
			fmt.Fprint(w, `{"records":[],"has_more":false}`)
		default:
			t.Error("unexpected request")
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	root := t.TempDir()
	key, code := filepath.Join(root, "key"), filepath.Join(root, "code")
	if err := os.WriteFile(code, []byte("once"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("TEST_ROOT", srv.URL+"/svc")
	t.Setenv("TEST_KEY", key)
	t.Setenv("TEST_CODE", code)
	configs, err := TargetsFromConfig(map[string]any{"catalog": map[string]any{
		"version": connect.CatalogVersion, "provider": "registry", "url_env": "TEST_ROOT",
		"local_key_ref": "TEST_KEY", "pair_code_file_env": "TEST_CODE", "pair_scopes": []string{"registry.read"}, "audience": "registry",
	}})
	if err != nil {
		t.Fatal(err)
	}
	file := FileStore(filepath.Join(root, "state"))
	start := func(wantIssue string) *Service {
		s, issues, err := Bootstrap(t.Context(), configs, connect.Policy{}, file)
		if err != nil {
			t.Fatal(err)
		}
		if wantIssue == "" && len(issues) != 0 || wantIssue != "" && (len(issues) == 0 || issues[0].Reason != wantIssue) {
			t.Fatalf("issues %v", issues)
		}
		return s
	}
	s := start("")
	st, _ := s.Get("catalog")
	if st.Active == nil || !paired.Load() {
		t.Fatal("did not activate")
	}
	if _, err = s.Configure(st.Name, st.Revision, Plan{Target: "catalog", TTL: "47m"}); err != nil {
		t.Fatal(err)
	}
	s.Close()
	if err = os.Remove(code); err != nil {
		t.Fatal(err)
	}
	down.Store(true)
	s = start("restore_failed")
	st, _ = s.Get("catalog")
	if st.Pending == nil || st.Active != nil {
		t.Fatal("outage discarded the saved plan")
	}
	s.Close()
	down.Store(false)
	s = start("")
	st, _ = s.Get("catalog")
	if st.Active == nil || st.Active.TTL == "47m" || st.Draft.TTL != "47m" {
		t.Fatal("draft replaced activation")
	}
	if _, err = s.Deactivate(st.Name, st.Revision); err != nil {
		t.Fatal(err)
	}
	s.Close()
	s = start("")
	defer s.Close()
	st, _ = s.Get("catalog")
	if st.Active != nil || st.Pending != nil || st.Initializing {
		t.Fatal("deactivation undone")
	}
}

func TestBootstrapIsolatesAndRetriesOnlyUntouchedSeeds(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer reader" {
			w.WriteHeader(403)
			return
		}
		fmt.Fprint(w, `{"records":[],"has_more":false}`)
	}))
	defer srv.Close()
	t.Setenv("SERVICE_URL", srv.URL)
	t.Setenv("GOOD", "reader")
	t.Setenv("OTHER", "denied")
	good := profiles.Config{Version: connect.CatalogVersion, Provider: "registry", URLVar: "SERVICE_URL", TokenVar: "GOOD"}
	other := good
	other.TokenVar = "OTHER"
	targets := map[string]profiles.Config{"one": good, "two": other, "three": other}
	file := FileStore(filepath.Join(t.TempDir(), "state"))
	s, issues, err := Bootstrap(t.Context(), targets, connect.Policy{}, file)
	if err != nil || len(issues) == 0 || issues[0].Reason != "provider_denied" {
		t.Fatal(err, issues)
	}
	if err = s.Use("one", func(r *connect.Registry) error { _, e := r.Lookup("registry.records"); return e }); err != nil {
		t.Fatal(err)
	}
	st, _ := s.Get("three")
	if _, err = s.Configure(st.Name, st.Revision, st.Draft); err != nil {
		t.Fatal(err)
	}
	s.Close()
	t.Setenv("OTHER", "reader")
	s, issues, err = Bootstrap(t.Context(), targets, connect.Policy{}, file)
	if err != nil || len(issues) > 0 {
		t.Fatal(err, issues)
	}
	defer s.Close()
	retried, _ := s.Get("two")
	manual, _ := s.Get("three")
	if retried.Active == nil || manual.Active != nil {
		t.Fatal("incorrect retry")
	}
}

func TestBootstrapRejectsUnsafeInput(t *testing.T) {
	if _, err := TargetsFromConfig(map[string]any{"x": map[string]any{"code": "inline"}}); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "input")
	if err := os.WriteFile(path, []byte("one-use"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(path, 0644); err != nil {
		t.Fatal(err)
	}
	t.Setenv("KEY_FILE", path+".dest")
	t.Setenv("CODE_FILE", path)
	c := profiles.Config{Version: connect.CatalogVersion, Provider: "registry", URLVar: "SERVICE_URL", LocalKeyRef: "KEY_FILE", PairCodeFileVar: "CODE_FILE", PairScopes: []string{"registry.read"}, Audience: "registry"}
	if _, err := initialCode(c); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("permissive code file accepted")
	}
	if _, _, err := Bootstrap(t.Context(), map[string]profiles.Config{"a": c, "b": c}, connect.Policy{}, FileStore(path+".state")); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("shared path accepted")
	}
}

func TestBootstrapDoesNotReplayPairingAfterProbeFailure(t *testing.T) {
	var used atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/service.json":
			fmt.Fprint(w, `{"name":"Registry","audience":"registry","base_url":"https://example.invalid","public_url":"https://example.invalid","openapi":"","scopes":[],"pairing":{"expected_scopes":true}}`)
		case "/api/pair":
			if used.Swap(true) {
				t.Error("one-time code was replayed")
			}
			w.WriteHeader(201)
			fmt.Fprint(w, `{"key":"unverified","credential":{"id":"revoke-me","name":"reader","scopes":["registry.read"]}}`)
		default:
			w.WriteHeader(http.StatusForbidden)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	key, code := filepath.Join(dir, "key"), filepath.Join(dir, "code")
	if err := os.WriteFile(code, []byte("single-use"), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("DEST", key)
	t.Setenv("ONCE", code)
	t.Setenv("ENDPOINT", server.URL)
	targets := map[string]profiles.Config{"catalog": {Version: connect.CatalogVersion, Provider: "registry", URLVar: "ENDPOINT", LocalKeyRef: "DEST", PairCodeFileVar: "ONCE", PairScopes: []string{"registry.read"}, Audience: "registry"}}
	store := FileStore(filepath.Join(dir, "state"))
	s, issues, err := Bootstrap(t.Context(), targets, connect.Policy{}, store)
	if err != nil || len(issues) == 0 || issues[0].Reason != "provider_denied" || issues[0].CredentialID != "revoke-me" {
		t.Fatal(err, issues)
	}
	s.Close()
	if _, err := os.Stat(key); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("unverified credential installed")
	}
	s, _, err = Bootstrap(t.Context(), targets, connect.Policy{}, store)
	if err != nil {
		t.Fatal(err)
	}
	defer s.Close()
	st, err := s.Get("catalog")
	if err != nil || st.KeyStaged || st.Active != nil || st.Initializing {
		t.Fatal("failed pairing was automatically promoted", err)
	}
}
