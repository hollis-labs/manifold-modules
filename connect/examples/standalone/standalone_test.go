// Package standalone exercises the real Substrate identity and secrets modules
// with disposable Torque-compatible task operations. No live data or hub key.
package standalone

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/hollis-labs/libs/security/secrets"
	"github.com/hollis-labs/manifold-modules/connect"
	tasks "github.com/hollis-labs/manifold-modules/connect/examples/tasks"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
	"github.com/hollis-labs/substrate/boot"
	_ "github.com/hollis-labs/substrate/modules/auth"
	_ "github.com/hollis-labs/substrate/modules/database"
	_ "github.com/hollis-labs/substrate/modules/health"
	"github.com/hollis-labs/substrate/modules/httphost"
	"github.com/hollis-labs/substrate/modules/identity"
	_ "github.com/hollis-labs/substrate/modules/logging"
)

func check(t *testing.T, err error) {
	t.Helper()
	if err != nil {
		t.Fatal(err)
	}
}

func target(base, ref string) profiles.Config {
	return profiles.Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "TEST_PROVIDER", LocalKeyRef: ref, TTL: "10m",
		KeySource: func(ctx context.Context, dest, ref string) (string, error) {
			if base != dest {
				return "", connect.ErrInvalid
			}
			v, err := secrets.New().Resolve(ctx, ref)
			if err != nil {
				return "", err
			}
			return v.Secret.Reveal(), nil
		}}
}

func TestStandalone(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", dir)
	cfg := fmt.Sprintf(`{"httphost":{"publish_service":true},"database":{"sqlite":{"path":%q}},"auth":{"mode":"enforce"},"identity":{"key_file":%q,"bcrypt_cost":4,"setup":"http"}}`, filepath.Join(dir, "provider.db"), filepath.Join(dir, "identity.key"))
	host, err := boot.Start(t.Context(), "torque", []string{"health", "logging", "auth", "database", "httphost", "identity"}, cfg)
	check(t, err)
	defer host.Stop(context.Background())
	id := identity.From(host.App)
	inner, err := httphost.Handler(host.App, httphost.Options{})
	check(t, err)
	auth := id.Middleware(inner)
	fixture := demo.New()
	defer fixture.Close()
	var mu sync.Mutex
	var lastWriter string
	var tokenOnly atomic.Bool
	api := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
			auth.ServeHTTP(w, r)
			return
		}
		if tokenOnly.Load() && strings.HasPrefix(r.Header.Get("Authorization"), "Bearer key_") {
			t.Error("long-lived key reached the data API")
			w.WriteHeader(401)
			return
		}
		principal, err := id.Verify(r.Context(), strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		if err != nil || !principal.Verified || principal.Kind != "service" {
			w.WriteHeader(401)
			return
		}
		scope := "torque.read"
		if r.Method != "GET" {
			scope = "torque.write"
		}
		if tokenOnly.Load() && principal.HasScope("torque.write") {
			t.Error("data token retained the parent's write authority")
			w.WriteHeader(403)
			return
		}
		if !principal.HasScope(scope) {
			w.WriteHeader(403)
			return
		}
		if r.Method != "GET" {
			mu.Lock()
			lastWriter = principal.ID
			mu.Unlock()
		}
		fixture.Config.Handler.ServeHTTP(w, r)
	})
	provider := httptest.NewServer(http.StripPrefix("/mount", api))
	defer provider.Close()
	base := provider.URL + "/mount"
	t.Setenv("TEST_PROVIDER", base)
	// Simulate the owner browser at B. Its session never reaches Connect.
	post := func(path string, body any, cookie *http.Cookie, want int) *httptest.ResponseRecorder {
		b, err := json.Marshal(body)
		check(t, err)
		req := httptest.NewRequest("POST", path, bytes.NewReader(b))
		req.Header.Set("Content-Type", "application/json")
		if cookie != nil {
			req.AddCookie(cookie)
			req.Header.Set("X-Requested-With", "test")
		}
		w := httptest.NewRecorder()
		auth.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("provider %s failed with HTTP %d", path, w.Code)
		}
		return w
	}
	setup := post("/api/setup", map[string]string{"username": "owner", "display_name": "Owner", "password": "temporary fixture password"}, nil, 200)
	var owner *http.Cookie
	for _, c := range setup.Result().Cookies() {
		if c.Name == "torque_session" {
			owner = c
		}
	}
	if owner == nil {
		t.Fatal("owner session missing")
	}
	pair := func(c profiles.Config) profiles.Credential {
		w := post("/api/identity/pairing-codes", map[string]any{"name": "tachyon-v2", "scopes": []string{"torque.read", "torque.write"}}, owner, 201)
		var data struct{ Code string }
		check(t, json.Unmarshal(w.Body.Bytes(), &data))
		save := func(ctx context.Context, dest, ref string, raw io.Reader) error {
			if dest != base {
				return connect.ErrInvalid
			}
			return secrets.New().Set(ctx, ref, raw)
		}
		meta, err := c.Pair(t.Context(), data.Code, save)
		check(t, err)
		if meta.Name != "tachyon-v2" {
			t.Fatal("incorrect credential name")
		}
		if _, err = c.Pair(t.Context(), data.Code, save); !errors.Is(err, connect.ErrDenied) {
			t.Fatal("pairing code replay", err)
		}
		return meta
	}
	for _, exchange := range []bool{false, true} {
		t.Run(fmt.Sprintf("scoped pairing exchange=%t", exchange), func(t *testing.T) {
			tokenOnly.Store(exchange)
			defer tokenOnly.Store(false)
			var sub *profiles.SubstrateTokenConfig
			scopes := []string{"torque.read"}
			if exchange {
				sub = &profiles.SubstrateTokenConfig{Scopes: []string{"torque.read"}, TTL: "5m"}
				scopes = append(scopes, "torque.write")
			}
			w := post("/api/identity/pairing-codes", map[string]any{"name": "viewer", "scopes": scopes}, owner, 201)
			var data struct{ Code string }
			check(t, json.Unmarshal(w.Body.Bytes(), &data))
			dir := t.TempDir()
			codeFile := filepath.Join(dir, "pair-code")
			check(t, os.WriteFile(codeFile, []byte(data.Code), 0600))
			t.Setenv("APP_PAIR_FILE", codeFile)
			t.Setenv("APP_KEY_FILE", filepath.Join(dir, "key"))
			target := profiles.Config{
				Version: connect.CatalogVersion, Provider: "torque", URLVar: "TEST_PROVIDER", LocalKeyRef: "APP_KEY_FILE",
				Audience: "torque", PairCodeFileVar: "APP_PAIR_FILE", PairScopes: scopes, SubstrateToken: sub, Sources: []string{"torque.tasks"},
			}
			cfg, err := json.Marshal(map[string]any{"viewer": map[string]any{"connect": map[string]any{"tasks": target}}})
			check(t, err)
			run, err := boot.Start(t.Context(), "viewer", nil, string(cfg))
			check(t, err)
			defer run.Stop(context.Background())
			state := management.FileStore(filepath.Join(dir, "state"))
			bootAndRead := func() {
				svc, issues, err := StartConnections(t.Context(), run.App, state)
				check(t, err)
				defer svc.Close()
				if len(issues) != 0 {
					t.Fatal(issues)
				}
				check(t, svc.Use("tasks", func(reg *connect.Registry) error {
					src, err := reg.Lookup(tasks.SourceID)
					if err != nil {
						return err
					}
					if len(src.Describe().Actions) != 0 {
						return errors.New("read pairing advertised writes")
					}
					_, err = src.Read(t.Context(), connect.Query{Limit: 1}, true)
					return err
				}))
			}
			bootAndRead()
			check(t, os.Remove(codeFile))
			bootAndRead()
		})
	}
	t.Run("configured consumer boot", func(t *testing.T) {
		secret, _, err := id.CreateKey(t.Context(), identity.KeyInput{Name: "viewer", Scopes: []string{"torque.read"}})
		check(t, err)
		file := filepath.Join(t.TempDir(), "provider-key")
		check(t, os.WriteFile(file, []byte(secret), 0600))
		t.Setenv("APP_VIEWER_KEY_FILE", file)
		run, err := boot.Start(t.Context(), "viewer", nil, `{"viewer":{"connect":{"tasks":{"version":"manifold.connect/v1","provider":"torque","url_env":"TEST_PROVIDER","bearer_file_env":"APP_VIEWER_KEY_FILE","sources":["torque.tasks"]}}}}`)
		check(t, err)
		defer run.Stop(context.Background())
		state := management.FileStore(filepath.Join(t.TempDir(), "state.json"))
		svc, issues, err := StartConnections(t.Context(), run.App, state)
		check(t, err)
		defer svc.Close()
		if len(issues) != 0 {
			t.Fatal(issues)
		}
		check(t, svc.Use("tasks", func(reg *connect.Registry) error {
			src, err := reg.Lookup(tasks.SourceID)
			if err != nil {
				return err
			}
			if len(src.Describe().Actions) != 0 {
				t.Fatal("viewer advertised writes")
			}
			_, err = src.Read(t.Context(), connect.Query{Limit: 1}, true)
			return err
		}))
	})
	one, two := targets(base)
	key := pair(one)
	file := management.FileStore(filepath.Join(dir, "settings.json"))
	open := func() *management.Service {
		svc, err := management.Open(t.Context(), map[string]profiles.Config{"original": one, "replacement": two}, connect.Policy{}, file)
		check(t, err)
		return svc
	}
	svc := open()
	activate := func(rev, target string) management.State {
		state, err := svc.Configure("tasks", rev, management.Plan{Target: target})
		check(t, err)
		state, err = svc.Activate(t.Context(), "tasks", state.Revision)
		check(t, err)
		return state
	}
	state := activate("", "original")
	proof(t, svc)
	svc.Close()
	assertWriter := func(k profiles.Credential) {
		mu.Lock()
		defer mu.Unlock()
		if lastWriter != "key:"+k.ID {
			t.Error("provider attributed the write to a different caller")
		}
		lastWriter = ""
	}
	assertWriter(key)
	// Restart only the consuming app. Supply the endpoint and private state
	// directory to a fresh process, with no issuer, session or secret env values.
	child := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestRestoredConsumer$")
	child.Env = []string{"CONNECT_PROOF_CHILD=1", "TEST_PROVIDER=" + base, "XDG_STATE_HOME=" + dir}
	if b, err := child.CombinedOutput(); err != nil {
		t.Fatalf("child: %v %s", err, b)
	}
	assertWriter(key)
	svc = open()
	defer svc.Close()
	replacement := pair(two)
	activate(state.Revision, "replacement")
	check(t, id.RevokeKey(t.Context(), key.ID))
	if _, err := one.Verify(t.Context(), connect.Policy{}); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("old key accepted", err)
	}
	proof(t, svc)
	assertWriter(replacement)
	check(t, id.RevokeKey(t.Context(), replacement.ID))
	if err := svc.Use("tasks", func(reg *connect.Registry) error {
		src, err := reg.Lookup(tasks.SourceID)
		if err != nil {
			return err
		}
		_, err = src.Read(t.Context(), connect.Query{Limit: 1}, true)
		if !errors.Is(err, connect.ErrDenied) {
			t.Fatal("provider accepted revoked key", err)
		}
		_, err = src.Read(t.Context(), connect.Query{ID: "DEMO-42"}, false)
		return err
	}); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("cached record after denial", err)
	}
}

func targets(base string) (profiles.Config, profiles.Config) {
	return target(base, "file://tachyon/first"), target(base, "file://tachyon/next")
}

func TestRestoredConsumer(t *testing.T) {
	if os.Getenv("CONNECT_PROOF_CHILD") != "1" {
		t.Skip("executed by TestStandalone")
	}
	one, two := targets(os.Getenv("TEST_PROVIDER"))
	svc, err := management.Open(t.Context(), map[string]profiles.Config{"original": one, "replacement": two}, connect.Policy{}, management.FileStore(filepath.Join(os.Getenv("XDG_STATE_HOME"), "settings.json")))
	check(t, err)
	defer svc.Close()
	proof(t, svc)
}

func proof(t *testing.T, svc *management.Service) {
	t.Helper()
	check(t, svc.Use("tasks", func(reg *connect.Registry) error {
		src, err := reg.Lookup(tasks.SourceID)
		if err != nil {
			return err
		}
		client, err := tasks.New(src)
		if err != nil {
			return err
		}
		ctx := t.Context()
		const id = "DEMO-42"
		read := func(state string) tasks.Row {
			p, err := client.List(ctx, connect.Query{ID: id}, false)
			check(t, err)
			if p.State != state || len(p.Rows) == 0 {
				t.Fatalf("expected %s task, got %s", state, p.State)
			}
			return p.Rows[0]
		}
		original := read("fresh")
		read("cached")
		_, err = client.Rename(ctx, id, "Temporary proof")
		check(t, err)
		if read("fresh").Title != "Temporary proof" {
			t.Fatal("rename failed")
		}
		_, err = client.Transition(ctx, id, "review")
		check(t, err)
		if read("fresh").Status != "review" {
			t.Fatal("transition failed")
		}
		_, err = client.Transition(ctx, id, original.Status)
		check(t, err)
		_, err = client.Rename(ctx, id, original.Title)
		check(t, err)
		if read("fresh") != original {
			t.Fatal("restore failed")
		}
		return nil
	}))
}
