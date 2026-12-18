package standalone

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	tasks "github.com/hollis-labs/manifold-modules/connect/examples/tasks"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
	"github.com/hollis-labs/substrate/boot"
	"github.com/hollis-labs/substrate/modules/httphost"
	"github.com/hollis-labs/substrate/modules/identity"
)

// substrateApp boots one independent Substrate app (own SQLite database,
// signing key and owner) and signs its owner in through the browser routes.
type substrateApp struct {
	t     *testing.T
	name  string
	id    *identity.Service
	auth  http.Handler
	owner *http.Cookie
}

func startApp(t *testing.T, name, dir string) *substrateApp {
	t.Helper()
	check(t, os.MkdirAll(dir, 0700))
	cfg := fmt.Sprintf(`{"database":{"sqlite":{"path":%q}},"auth":{"mode":"enforce"},"identity":{"key_file":%q,"bcrypt_cost":4,"setup":"http"}}`,
		filepath.Join(dir, name+".db"), filepath.Join(dir, "identity.key"))
	host, err := boot.Start(t.Context(), name, []string{"health", "logging", "auth", "database", "httphost", "identity"}, cfg)
	check(t, err)
	t.Cleanup(func() { host.Stop(context.Background()) })
	inner, err := httphost.Handler(host.App, httphost.Options{})
	check(t, err)
	app := &substrateApp{t: t, name: name, id: identity.From(host.App)}
	app.auth = app.id.Middleware(inner)
	w := app.send("POST", "/api/setup", map[string]string{"username": "owner", "display_name": "Owner", "password": "temporary fixture password"}, false, 200)
	for _, c := range w.Result().Cookies() {
		if c.Name == name+"_session" {
			app.owner = c
		}
	}
	if app.owner == nil {
		t.Fatal("owner session missing")
	}
	return app
}

// send calls the app's own routes, as the owner's browser when asOwner is set.
func (a *substrateApp) send(method, path string, body any, asOwner bool, want int) *httptest.ResponseRecorder {
	a.t.Helper()
	var r io.Reader
	if body != nil {
		b, err := json.Marshal(body)
		check(a.t, err)
		r = bytes.NewReader(b)
	}
	req := httptest.NewRequest(method, path, r)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if asOwner {
		req.AddCookie(a.owner)
		req.Header.Set("X-Requested-With", "test")
	}
	w := httptest.NewRecorder()
	a.auth.ServeHTTP(w, req)
	if w.Code != want {
		a.t.Fatalf("%s %s %s: HTTP %d", a.name, method, path, w.Code)
	}
	return w
}

// call is what provider B observed for one data request. Bearer is a hash.
type call struct {
	Principal, Name, Bearer string
	Write                   bool
	Status                  int
}

// provider is app B: Substrate identity plus disposable task operations that
// require a verified service principal with torque.read or torque.write.
type provider struct {
	*substrateApp
	base  string
	mu    sync.Mutex
	calls []call
}

func digest(s string) string {
	h := sha256.Sum256([]byte(s))
	return hex.EncodeToString(h[:])
}

func startProvider(t *testing.T, dir string) *provider {
	b := &provider{substrateApp: startApp(t, "torque", dir)}
	fixture := demo.New()
	t.Cleanup(fixture.Close)
	api := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
			b.auth.ServeHTTP(w, r)
			return
		}
		token := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		c := call{Bearer: digest(token), Write: r.Method != "GET", Status: 200}
		principal, err := b.id.Verify(r.Context(), token)
		scope := "torque.read"
		if c.Write {
			scope = "torque.write"
		}
		switch {
		case err != nil || !principal.Verified || principal.Kind != "service":
			c.Status = 401
		case !principal.HasScope(scope):
			c.Status = 403
		}
		c.Principal, c.Name = principal.ID, principal.Display
		b.mu.Lock()
		b.calls = append(b.calls, c)
		b.mu.Unlock()
		if c.Status != 200 {
			w.WriteHeader(c.Status)
			return
		}
		fixture.Config.Handler.ServeHTTP(w, r)
	})
	srv := httptest.NewServer(http.StripPrefix("/mount", api))
	t.Cleanup(srv.Close)
	b.base = srv.URL + "/mount"
	t.Setenv("TEST_PROVIDER", b.base)
	return b
}

// since returns the data calls B recorded after mark.
func (b *provider) mark() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.calls)
}

func (b *provider) since(mark int) []call {
	b.mu.Lock()
	defer b.mu.Unlock()
	return append([]call(nil), b.calls[mark:]...)
}

// attributed requires every call since mark to be accepted for key k with the
// expected name, and to include at least one read and one write.
func (b *provider) attributed(t *testing.T, mark int, k profiles.Credential, name string) {
	t.Helper()
	calls := b.since(mark)
	var reads, writes int
	for _, c := range calls {
		if c.Status != 200 || c.Principal != "key:"+k.ID || c.Name != name {
			t.Fatalf("B attributed a call to %q (%q), status %d; want key:%s (%q)", c.Principal, c.Name, c.Status, k.ID, name)
		}
		if c.Write {
			writes++
		} else {
			reads++
		}
	}
	if reads == 0 || writes == 0 {
		t.Fatalf("expected reads and writes at B, got %d and %d", reads, writes)
	}
}

func (b *provider) pairingCode(name string) string {
	w := b.send("POST", "/api/identity/pairing-codes", map[string]any{"name": name, "scopes": []string{"torque.read", "torque.write"}}, true, 201)
	var out struct{ Code string }
	check(b.t, json.Unmarshal(w.Body.Bytes(), &out))
	return out.Code
}

// status sends one bearer directly to B's task API.
func (b *provider) status(t *testing.T, bearer string) int {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), "GET", b.base+"/api/v1/tasks/DEMO-42", nil)
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+bearer)
	resp, err := http.DefaultClient.Do(req)
	check(t, err)
	resp.Body.Close()
	return resp.StatusCode
}

// mint trades a key for a short-lived JWT at B's /api/token.
func (b *provider) mint(t *testing.T, key string) string {
	t.Helper()
	req, err := http.NewRequestWithContext(t.Context(), "POST", b.base+"/api/token", nil)
	check(t, err)
	req.Header.Set("Authorization", "Bearer "+key)
	resp, err := http.DefaultClient.Do(req)
	check(t, err)
	defer resp.Body.Close()
	var out struct{ Token string }
	if resp.StatusCode != 200 || json.NewDecoder(resp.Body).Decode(&out) != nil || out.Token == "" {
		t.Fatalf("mint: HTTP %d", resp.StatusCode)
	}
	return out.Token
}

// installation is one copy of consumer app A: its own Connect settings file
// and its own 0600 key file, named by LocalKeyRef. A restart is a new Service
// over a new FileStore value for the same path.
type installation struct {
	t       *testing.T
	cfg     profiles.Config
	keyPath string
	state   string
	mu      sync.Mutex
	svc     *management.Service
}

func newInstallation(t *testing.T, dir, keyVar string) *installation {
	check(t, os.MkdirAll(filepath.Join(dir, "secrets"), 0700))
	in := &installation{t: t, keyPath: filepath.Join(dir, "secrets", "torque.key"), state: filepath.Join(dir, "connect-settings.json")}
	t.Setenv(keyVar, in.keyPath)
	in.cfg = profiles.Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "TEST_PROVIDER", LocalKeyRef: keyVar, TTL: "10m"}
	in.open()
	t.Cleanup(func() { in.current().Close() })
	return in
}

// open simulates a process restart of this copy of A.
func (in *installation) open() *management.Service {
	in.mu.Lock()
	defer in.mu.Unlock()
	if in.svc != nil {
		in.svc.Close()
	}
	svc, err := management.Open(in.t.Context(), map[string]profiles.Config{"torque": in.cfg}, connect.Policy{}, management.FileStore(in.state))
	check(in.t, err)
	in.svc = svc
	return svc
}

func (in *installation) current() *management.Service {
	in.mu.Lock()
	defer in.mu.Unlock()
	return in.svc
}

// stored returns the key A would use after a restart, checking it is private.
func (in *installation) stored(t *testing.T) (string, os.FileInfo) {
	t.Helper()
	info, err := os.Lstat(in.keyPath)
	check(t, err)
	if !info.Mode().IsRegular() || info.Mode().Perm() != 0600 {
		t.Fatalf("key file mode %v, want regular 0600", info.Mode())
	}
	b, err := os.ReadFile(in.keyPath)
	check(t, err)
	return string(b), info
}

// stage returns a pairing KeyWriter that stages the issued key on A for the
// draft → test → activate flow instead of writing it to the stored reference.
func (in *installation) stage(t *testing.T, state *management.State) profiles.KeyWriter {
	return func(_ context.Context, _, _ string, key io.Reader) error {
		next, err := in.current().StageKey("tasks", state.Revision, key)
		*state = next
		return err
	}
}

// denied reads with refresh and checks for an explicit 401 from B, then checks
// that a write and a previously cached read are refused as well.
func denied(t *testing.T, svc *management.Service) {
	t.Helper()
	check(t, svc.Use("tasks", func(reg *connect.Registry) error {
		src, err := reg.Lookup(tasks.SourceID)
		check(t, err)
		for _, attempt := range []func() error{
			func() error { _, err := src.Read(t.Context(), connect.Query{ID: "DEMO-42"}, true); return err },
			func() error { _, err := src.Read(t.Context(), connect.Query{ID: "DEMO-42"}, false); return err },
			func() error {
				_, err := src.Run(t.Context(), connect.Mutation{Action: "rename", ID: "DEMO-42", Value: "denied"})
				return err
			},
		} {
			err := attempt()
			var status *connect.HTTPError
			if !errors.Is(err, connect.ErrDenied) || !errors.As(err, &status) || status.Status != 401 {
				t.Fatalf("expected an HTTP 401 auth failure, got %v", err)
			}
		}
		return nil
	}))
}

// TestConnectionLifecycle runs A (consumer, Connect management) against B
// (provider, Substrate identity) through the whole credential lifecycle.
func TestConnectionLifecycle(t *testing.T) {
	dir := t.TempDir()
	t.Setenv("XDG_STATE_HOME", filepath.Join(dir, "xdg"))
	b := startProvider(t, filepath.Join(dir, "b"))
	a := startApp(t, "tachyon", filepath.Join(dir, "a"))
	one := newInstallation(t, filepath.Join(dir, "a", "one"), "TACHYON_TORQUE_KEY_FILE")
	// A's administrative API is the Connect management handler behind A's
	// own owner session. B's credentials never pass through it.
	admin := func(method, path, rev string, body any, asOwner bool, want int) management.State {
		t.Helper()
		var r io.Reader
		if body != nil {
			raw, err := json.Marshal(body)
			check(t, err)
			r = bytes.NewReader(raw)
		}
		req := httptest.NewRequest(method, path, r)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		if rev != "" {
			req.Header.Set("If-Match", `"`+rev+`"`)
		}
		if asOwner {
			req.AddCookie(a.owner)
		}
		w := httptest.NewRecorder()
		principal, err := a.id.Verify(req.Context(), cookieValue(req, "tachyon_session"))
		if err != nil || principal.Kind != "user" || !principal.HasScope("tachyon.admin") {
			w.WriteHeader(401)
		} else {
			one.current().Handler().ServeHTTP(w, req)
		}
		if w.Code != want {
			t.Fatalf("A %s %s: HTTP %d %s", method, path, w.Code, w.Body)
		}
		var state management.State
		if strings.HasPrefix(w.Header().Get("Content-Type"), "application/json") && strings.HasPrefix(path, "/connections/tasks") {
			_ = json.Unmarshal(w.Body.Bytes(), &state)
		}
		return state
	}
	const name = "tachyon-v2"
	var key profiles.Credential // A's current credential at B
	var retired string          // A's key before rotation, refused after the overlap
	var state management.State
	steps := []struct {
		name string
		run  func(t *testing.T)
	}{
		{"a_first_install", func(t *testing.T) {
			admin("GET", "/connections", "", nil, false, 401)
			state = admin("PUT", "/connections/tasks", "", map[string]string{"target": "torque"}, true, 200)
			var err error
			key, err = one.cfg.Pair(t.Context(), b.pairingCode(name), profiles.WriteKeyFile)
			check(t, err)
			if key.Name != name {
				t.Fatal("unexpected credential name")
			}
			secret, _ := one.stored(t)
			// The key exists only in A's private key file: not in A's settings,
			// either database or anywhere else under the test directory.
			var holders []string
			check(t, filepath.WalkDir(dir, func(path string, d fs.DirEntry, err error) error {
				if err != nil || d.IsDir() {
					return err
				}
				if b, err := os.ReadFile(path); err == nil && bytes.Contains(b, []byte(strings.TrimPrefix(secret, "key_"))) {
					holders = append(holders, path)
				}
				return nil
			}))
			if len(holders) != 1 || holders[0] != one.keyPath {
				t.Fatalf("key stored in %d places", len(holders))
			}
			admin("POST", "/connections/tasks/test", state.Revision, nil, true, 200)
			state = admin("POST", "/connections/tasks/activate", state.Revision, nil, true, 200)
			if state.Active == nil || state.Active.Target != "torque" {
				t.Fatal("not activated")
			}
			mark := b.mark()
			exercise(t, one.current())
			b.attributed(t, mark, key, name)
		}},
		{"b_restart", func(t *testing.T) {
			svc := one.open()
			state = admin("GET", "/connections/tasks", "", nil, true, 200)
			if state.Active == nil || state.Pending != nil || state.RestoreIssue != "" {
				t.Fatal("connection not restored", state)
			}
			mark := b.mark()
			exercise(t, svc)
			b.attributed(t, mark, key, name)
		}},
		{"c_rotation", func(t *testing.T) {
			old, before := one.stored(t)
			// B's owner rotates the key. The Go API allows an overlap shorter than
			// the HTTP route's one-minute minimum, so the test waits for its real end.
			// The HTTP route is exercised in step g.
			const overlap = 4 * time.Second
			succKey, succ, err := b.id.RotateKey(t.Context(), key.ID, overlap)
			check(t, err)
			if succ.Name != name || succ.Replaces != key.ID {
				t.Fatal("unexpected successor")
			}
			if b.status(t, old) != 200 || b.status(t, succKey) != 200 {
				t.Fatal("both keys must work inside the overlap")
			}
			mark := b.mark()
			exercise(t, one.current())
			b.attributed(t, mark, key, name)
			// A replaces its credential: stage, test, activate.
			state = admin("POST", "/connections/tasks/key", state.Revision, map[string]string{"key": succKey}, true, 200)
			if !state.KeyStaged {
				t.Fatal("key not staged")
			}
			admin("POST", "/connections/tasks/test", state.Revision, nil, true, 200)
			if now, _ := one.stored(t); now != old {
				t.Fatal("test changed the stored key")
			}
			state = admin("POST", "/connections/tasks/activate", state.Revision, nil, true, 200)
			now, after := one.stored(t)
			if now != succKey || os.SameFile(before, after) {
				t.Fatal("stored key was not atomically replaced by the successor")
			}
			key = profiles.Credential{ID: succ.ID, Name: succ.Name}
			mark = b.mark()
			exercise(t, one.current())
			b.attributed(t, mark, key, name)
			deadline := time.Now().Add(overlap + 5*time.Second)
			for b.status(t, old) != 401 {
				if time.Now().After(deadline) {
					t.Fatal("old key still accepted after the overlap")
				}
				time.Sleep(200 * time.Millisecond)
			}
			if b.status(t, succKey) != 200 {
				t.Fatal("successor refused after the overlap")
			}
			retired = old
			mark = b.mark()
			exercise(t, one.open()) // and after a restart, from the replaced file
			b.attributed(t, mark, key, name)
			state = admin("GET", "/connections/tasks", "", nil, true, 200)
		}},
		{"d_failed_replacement", func(t *testing.T) {
			working, _ := one.stored(t)
			admin("POST", "/connections/tasks/key", state.Revision, map[string]string{"key": ""}, true, 422)
			admin("POST", "/connections/tasks/key", state.Revision, map[string]string{"key": "key_with space"}, true, 422)
			// A well-formed key B never issued, then the retired predecessor.
			for _, bad := range []string{"key_" + rand.Text(), retired} {
				state = admin("POST", "/connections/tasks/key", state.Revision, map[string]string{"key": bad}, true, 200)
				admin("POST", "/connections/tasks/test", state.Revision, nil, true, 502)
				admin("POST", "/connections/tasks/activate", state.Revision, nil, true, 502)
				state = admin("GET", "/connections/tasks", "", nil, true, 200)
				if state.KeyStaged || state.Active == nil {
					t.Fatal("failed key retained or binding lost", state)
				}
				if now, _ := one.stored(t); now != working {
					t.Fatal("failed replacement changed the stored key")
				}
				mark := b.mark()
				exercise(t, one.current())
				b.attributed(t, mark, key, name)
			}
			mark := b.mark()
			exercise(t, one.open())
			b.attributed(t, mark, key, name)
			state = admin("GET", "/connections/tasks", "", nil, true, 200)
		}},
		{"e_explicit_revoke", func(t *testing.T) {
			current, _ := one.stored(t)
			// Connect itself never calls /api/token. This checks B's contract for
			// a JWT minted from A's key before the revoke.
			jwt := b.mint(t, current)
			if _, err := b.id.Verify(t.Context(), jwt); err != nil {
				t.Fatal("JWT refused before revoke", err)
			}
			b.send("DELETE", "/api/identity/keys/"+key.ID, nil, true, 204)
			mark := b.mark()
			denied(t, one.current())
			if _, err := b.id.Verify(t.Context(), jwt); err == nil {
				t.Fatal("JWT minted from a revoked key accepted")
			}
			// A restart restores nothing and falls back to nothing.
			svc := one.open()
			state = admin("GET", "/connections/tasks", "", nil, true, 200)
			if state.Active != nil || state.Pending == nil || state.RestoreIssue != "provider_denied" {
				t.Fatal("revoked binding restored", state)
			}
			if err := svc.Use("tasks", func(*connect.Registry) error { return nil }); !errors.Is(err, profiles.ErrInactive) {
				t.Fatal("binding available after revoke", err)
			}
			calls := b.since(mark)
			if len(calls) < 4 {
				t.Fatalf("expected A to reach B, saw %d calls", len(calls))
			}
			for _, c := range calls {
				if c.Status != 401 || c.Bearer != digest(current) {
					t.Fatal("A presented a different credential or was not refused")
				}
			}
		}},
		{"f_rollback", func(t *testing.T) {
			var err error
			key, err = one.cfg.Pair(t.Context(), b.pairingCode(name), one.stage(t, &state))
			check(t, err)
			if !state.KeyStaged {
				t.Fatal("re-paired key not staged")
			}
			state = admin("POST", "/connections/tasks/activate", state.Revision, nil, true, 200)
			if state.Active == nil || state.Pending != nil || state.RestoreIssue != "" {
				t.Fatal("rollback not active", state)
			}
			mark := b.mark()
			exercise(t, one.current())
			b.attributed(t, mark, key, name)
			mark = b.mark()
			exercise(t, one.open())
			b.attributed(t, mark, key, name)
		}},
		{"g_two_copies", func(t *testing.T) {
			const second = "tachyon-v2-copy"
			two := newInstallation(t, filepath.Join(dir, "a", "two"), "TACHYON_COPY_KEY_FILE")
			other, err := two.cfg.Pair(t.Context(), b.pairingCode(second), profiles.WriteKeyFile)
			check(t, err)
			s2, err := two.current().Configure("tasks", "", management.Plan{Target: "torque"})
			check(t, err)
			s2, err = two.current().Activate(t.Context(), "tasks", s2.Revision)
			check(t, err)
			// Rotate the copy's key through B's HTTP route, then replace it on the copy.
			w := b.send("POST", "/api/identity/keys/"+other.ID+"/rotate", map[string]int{"overlap_minutes": 1}, true, 201)
			var rot struct {
				Key        string
				Credential profiles.Credential
			}
			check(t, json.Unmarshal(w.Body.Bytes(), &rot))
			s2, err = two.current().StageKey("tasks", s2.Revision, strings.NewReader(rot.Key))
			check(t, err)
			_, err = two.current().Activate(t.Context(), "tasks", s2.Revision)
			check(t, err)
			other = rot.Credential
			k1, _ := one.stored(t)
			k2, _ := two.stored(t)
			if other.ID == key.ID || k1 == k2 {
				t.Fatal("copies share a credential")
			}
			mark := b.mark()
			exercise(t, one.current())
			b.attributed(t, mark, key, name)
			mark = b.mark()
			exercise(t, two.current())
			b.attributed(t, mark, other, second)
			// Revoking the first copy's key leaves the second untouched.
			b.send("DELETE", "/api/identity/keys/"+key.ID, nil, true, 204)
			denied(t, one.current())
			mark = b.mark()
			exercise(t, two.current())
			b.attributed(t, mark, other, second)
			mark = b.mark()
			exercise(t, two.open())
			b.attributed(t, mark, other, second)
		}},
	}
	for _, step := range steps {
		if !t.Run(step.name, step.run) {
			return
		}
	}
}

// exercise reads from B and makes a reversible write, bypassing A's cache so
// every step reaches B and is attributed there.
func exercise(t *testing.T, svc *management.Service) {
	t.Helper()
	check(t, svc.Use("tasks", func(reg *connect.Registry) error {
		src, err := reg.Lookup(tasks.SourceID)
		check(t, err)
		client, err := tasks.New(src)
		check(t, err)
		read := func() tasks.Row {
			p, err := client.List(t.Context(), connect.Query{ID: "DEMO-42"}, true)
			check(t, err)
			if p.State != "fresh" || len(p.Rows) != 1 {
				t.Fatalf("expected a fresh task, got %s", p.State)
			}
			return p.Rows[0]
		}
		original := read()
		_, err = client.Rename(t.Context(), "DEMO-42", "Temporary lifecycle proof")
		check(t, err)
		if read().Title != "Temporary lifecycle proof" {
			t.Fatal("rename not visible")
		}
		_, err = client.Rename(t.Context(), "DEMO-42", original.Title)
		check(t, err)
		if read() != original {
			t.Fatal("restore failed")
		}
		return nil
	}))
}

func cookieValue(r *http.Request, name string) string {
	c, err := r.Cookie(name)
	if err != nil {
		return ""
	}
	return c.Value
}
