package chat

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

// A fabricated Tether: one known session, one that fails, the rest unknown. It records every
// method it is asked with, so the test can check that resolving only reads.
type fakeTether struct {
	mu      sync.Mutex
	methods []string
	auth    []string
}

func (f *fakeTether) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	f.methods = append(f.methods, r.Method)
	f.auth = append(f.auth, r.Header.Get("Authorization"))
	f.mu.Unlock()
	switch r.URL.Path {
	case "/sessions/worker.mz0aaaa1bbbb2c":
		_, _ = w.Write([]byte(`{"id":"worker.mz0aaaa1bbbb2c","seat":"worker","state":"idle","title":"Sample track",` +
			`"launch_id":"sample-launch","last_event_at":"2099-01-02T03:04:05Z","maintenance_hold":false}`))
	case "/sessions/sample-seat.mz0aaaa1bbbb3d":
		w.WriteHeader(http.StatusServiceUnavailable)
	default:
		http.NotFound(w, r)
	}
}

func sessionKind(t *testing.T, h *moduletest.Host) module.RefKind {
	t.Helper()
	for _, r := range h.Manifest().Refs {
		if r.Kind == "tether.session" {
			return r
		}
	}
	t.Fatal("no tether.session kind")
	return module.RefKind{}
}

func TestSessionReferenceResolvesReadOnly(t *testing.T) {
	tether := &fakeTether{}
	upstream := httptest.NewServer(tether)
	defer upstream.Close()
	tok := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tok, []byte("sample-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	k := sessionKind(t, h)
	if k.Ready(ctx, h) {
		t.Fatal("ready with no Tether connection")
	}
	_ = h.Settings.Set(ctx, settingURL, upstream.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, tok)
	if !k.Ready(ctx, h) {
		t.Fatal("not ready with the primary service set")
	}

	if id, ok := k.Parse("tether.session:worker.mz0aaaa1bbbb2c", ""); !ok || id != "worker.mz0aaaa1bbbb2c" {
		t.Fatalf("parse: %q %v", id, ok)
	}
	if got := k.Normalize(ctx, h, " session:worker.mz0aaaa1bbbb2c "); got != "worker.mz0aaaa1bbbb2c" {
		t.Fatalf("normalize: %q", got)
	}

	found, err := k.Resolve(ctx, h, []string{"worker.mz0aaaa1bbbb2c", "other-seat.mz0aaaa1bbbb4e"})
	if err != nil {
		t.Fatal(err)
	}
	e, ok := found["worker.mz0aaaa1bbbb2c"]
	if !ok {
		t.Fatalf("known session not resolved: %+v", found)
	}
	if _, ok := found["other-seat.mz0aaaa1bbbb4e"]; ok {
		t.Fatal("an unknown session resolved")
	}
	if e.Title != "worker · Sample track" || e.Status == nil || e.Status.Label != "idle" || e.UpdatedAt != "2099-01-02T03:04:05Z" {
		t.Fatalf("entity: %+v", e)
	}
	fields := map[string]string{}
	for _, f := range e.Fields {
		fields[f.Label] = f.Value
	}
	for label, want := range map[string]string{
		"Seat": "worker", "Host": "Primary", "Session": "worker.mz0aaaa1bbbb2c",
		"Last activity": "2099-01-02T03:04:05Z", "Opened by": "sample-launch",
	} {
		if fields[label] != want {
			t.Errorf("field %s = %q, want %q (%+v)", label, fields[label], want, e.Fields)
		}
	}

	// A service that cannot answer is an error for the batch, not "not found".
	if _, err := k.Resolve(ctx, h, []string{"sample-seat.mz0aaaa1bbbb3d"}); err == nil {
		t.Fatal("a 503 was taken as not found")
	}

	tether.mu.Lock()
	defer tether.mu.Unlock()
	for i, m := range tether.methods {
		if m != http.MethodGet {
			t.Errorf("resolving sent %s", m)
		}
		if tether.auth[i] != "Bearer sample-token" {
			t.Errorf("request %d carried %q", i, tether.auth[i])
		}
	}
	if len(tether.methods) == 0 {
		t.Fatal("Tether was never asked")
	}
}

func TestSessionEntityFallbacks(t *testing.T) {
	e := sessionEntity(tetherSession{ID: "worker.mz0aaaa1bbbb2c", State: "running", Archived: true}, "Sample service")
	if e.Title != "worker" || e.Status.Label != "archived" {
		t.Fatalf("%+v", e)
	}
	if !strings.Contains(e.Fields[1].Label+e.Fields[1].Value, "HostSample service") {
		t.Fatalf("host from the connection: %+v", e.Fields)
	}
}

func TestSessionOpensInTheChatWindow(t *testing.T) {
	m := &mod{}
	var found *module.Kind
	for _, k := range m.Manifest().Kinds {
		if k.Kind == "tether.session" {
			found = &k
		}
	}
	if found == nil || found.View != viewID {
		t.Fatalf("tether.session does not open in %s: %+v", viewID, m.Manifest().Kinds)
	}
	if a := found.KindArgs("worker.mz0aaaa1bbbb2c"); a["open_session"] != "worker.mz0aaaa1bbbb2c" || a["session"] != nil {
		t.Fatalf("args %v", a)
	}
}
