package management

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

// The fixture spends each parent once. Reading a second audience or
// restarting the consumer only succeeds if the official client rotated it.
func TestWardenBootstrap(t *testing.T) {
	var mu sync.Mutex
	current := "initial"
	var refuse atomic.Bool
	auth := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		if r.Method != "POST" || r.URL.Path != "/issuer/v1/token" || r.Header.Get("Authorization") != "" || r.ParseForm() != nil ||
			r.PostForm.Get("grant_type") != "refresh_token" || r.PostForm.Get("mint_id") == "" ||
			r.PostForm.Get("refresh_token") != current || r.PostForm.Get("ttl_seconds") != "120" {
			t.Error("unexpected rotation")
			w.WriteHeader(400)
			return
		}
		aud, scope := r.PostForm.Get("audience"), r.PostForm.Get("scope")
		if scope != aud+".read" {
			t.Error("requested unexpected scope")
		}
		current += "x"
		if refuse.Load() {
			scope += " other.write"
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(map[string]any{"access_token": "access-" + aud, "aud": aud, "scope": scope,
			"expires_at": time.Now().Add(2 * time.Minute), "refresh_token": current})
	}))
	defer auth.Close()
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		aud, _, _ := strings.Cut(strings.TrimPrefix(r.URL.Path, "/"), "/")
		if r.URL.Path != "/"+aud+"/v1/records" || r.Header.Get("Authorization") != "Bearer access-"+aud || refuse.Load() {
			t.Error("provider received credential outside binding")
			w.WriteHeader(403)
			return
		}
		fmt.Fprint(w, `{"records":[],"has_more":false}`)
	}))
	defer api.Close()
	dir := t.TempDir()
	file := filepath.Join(dir, "parent")
	if err := os.WriteFile(file, []byte(current), 0600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("AUTH_URL", auth.URL+"/issuer")
	t.Setenv("PARENT_FILE", file)
	t.Setenv("ONE_URL", api.URL+"/one")
	t.Setenv("TWO_URL", api.URL+"/two")
	targets, err := TargetsFromConfig(map[string]any{
		"one": issuerTarget("one"), "two": issuerTarget("two"),
	})
	if err != nil {
		t.Fatal(err)
	}
	store := FileStore(filepath.Join(dir, "state"))
	boot := func() {
		t.Helper()
		svc, issues, err := Bootstrap(t.Context(), targets, connect.Policy{}, store)
		if err != nil {
			t.Fatal(err)
		}
		defer svc.Close()
		if len(issues) != 0 {
			t.Fatal(issues)
		}
		for _, alias := range []string{"one", "two"} {
			err = svc.Use(alias, func(r *connect.Registry) error {
				s, err := r.Lookup("registry.records")
				if err != nil {
					return err
				}
				_, err = s.Read(t.Context(), connect.Query{}, true)
				return err
			})
			if err != nil {
				t.Fatal(err)
			}
		}
	}
	boot()
	boot()
	refuse.Store(true)
	if _, err = targets["one"].Verify(t.Context(), connect.Policy{}); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("accepted expanded token", err)
	}
	if _, _, err = Bootstrap(t.Context(), targets, connect.Policy{}, FileStore(file+".inflight")); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("accepted rotation file as settings")
	}
}

func issuerTarget(aud string) map[string]any {
	return map[string]any{"version": connect.CatalogVersion, "provider": "registry", "url_env": strings.ToUpper(aud) + "_URL",
		"warden": map[string]any{"url_env": "AUTH_URL", "parent_file_env": "PARENT_FILE", "audience": aud, "scopes": []string{aud + ".read"}, "ttl": "2m"}}
}

func TestHostTokenHook(t *testing.T) {
	api := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer owner-app" {
			t.Error("missing app token")
		}
		fmt.Fprint(w, `{"records":[],"has_more":false}`)
	}))
	defer api.Close()
	t.Setenv("APP_URL", api.URL)
	cfg := profiles.Config{Version: connect.CatalogVersion, Provider: "registry", URLVar: "APP_URL", TokenSource: func(ctx context.Context, mount string) (profiles.AccessToken, error) {
		if mount != api.URL {
			t.Error("unexpected mount")
		}
		return profiles.AccessToken{Value: "owner-app", ExpiresAt: time.Now().Add(time.Minute)}, nil
	}}
	svc, issues, err := Bootstrap(t.Context(), map[string]profiles.Config{"catalog": cfg}, connect.Policy{}, FileStore(filepath.Join(t.TempDir(), "store")))
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	if len(issues) != 0 {
		t.Fatal(issues)
	}
	if _, err := cfg.Provision(t.Context(), filepath.Join(t.TempDir(), "profile"), connect.Policy{}, false); err == nil {
		t.Fatal("silently dropped token hook")
	}
}
