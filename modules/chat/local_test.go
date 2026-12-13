package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestFirstLocalAgent(t *testing.T) {
	t.Setenv("SURFACE_CHAT_LOCAL_MODELS", "")
	var calls atomic.Int32
	gateway := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.URL.Path != "/v1/chat/completions" || r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "" {
			t.Error("unexpected model request")
		}
		if calls.Add(1) == 1 {
			http.Error(w, "down", 503)
			return
		}
		_, _ = w.Write([]byte(`{"choices":[{"message":{"content":"Ready"}}]}`))
	}))
	defer gateway.Close()
	m := &mod{}
	h := moduletest.Start(t, m)
	owner := module.User{Kind: "user", ID: "owner", Role: "owner"}
	const body = `{"name":"Scout","model":"small","restart":true}`
	sourceRequest(t, h, owner, "POST", "/local", body, 404)
	for _, actor := range []module.User{{Kind: "user", ID: "other", Role: "admin"}, {Kind: "service", ID: "svc", Role: "owner"}, {Kind: "user", ID: "viewer", Role: "member"}} {
		sourceRequest(t, h, actor, "GET", "/local", "", 403)
		sourceRequest(t, h, actor, "POST", "/local", body, 403)
	}
	root := filepath.Join(h.DataDir(), "local")
	config := filepath.Join(t.TempDir(), "models.json")
	t.Setenv("SURFACE_CHAT_LOCAL_MODELS", config)
	t.Setenv("SURFACE_CHAT_APP_ID", "example")
	t.Setenv("SURFACE_CHAT_ACTIVATION", "supervised")
	t.Setenv("SURFACE_AGENT_PROVIDERS_FILE", filepath.Join(root, "providers.yaml"))
	t.Setenv("SURFACE_SEATS_DIR", filepath.Join(root, "agents"))
	catalog := func(endpoint string) {
		raw, _ := json.Marshal([]localModel{{Label: "Small", Model: "small", Context: 32768, URL: endpoint + "/v1"}})
		if err := os.WriteFile(config, raw, 0600); err != nil {
			t.Fatal(err)
		}
	}
	catalog("http://example.com")
	if _, err := newLocalInstaller(h.DataDir()); err == nil {
		t.Fatal("non-local catalog allowed")
	}
	catalog(gateway.URL)
	if _, err := newLocalInstaller(t.TempDir()); err == nil {
		t.Fatal("wrong app allowed")
	}
	l, err := newLocalInstaller(h.DataDir())
	if err != nil {
		t.Fatal(err)
	}
	restarted := make(chan struct{}, 1)
	l.restart = func() { restarted <- struct{}{} }
	m.local = l
	if options := sourceRequest(t, h, owner, "GET", "/local", "", 200); !strings.Contains(options, "Small") || strings.Contains(options, gateway.URL) {
		t.Fatal(options)
	}
	for _, bad := range []string{strings.Replace(body, "Scout", "../unsafe", 1), strings.Replace(body, "true", "false", 1), strings.Replace(body, "small", "unlisted", 1), body + "{}", `{"url":"bad"}`} {
		sourceRequest(t, h, owner, "POST", "/local", bad, 400)
	}
	if calls.Load() != 0 {
		t.Fatal("bad request caused inference")
	}
	sourceRequest(t, h, owner, "POST", "/local", body, 503)
	if !l.available() {
		t.Fatal("failed model probe installed files")
	}
	sourceRequest(t, h, owner, "POST", "/local", body, 201)
	sourceRequest(t, h, owner, "POST", "/local", body, 409)
	if calls.Load() != 2 {
		t.Fatal("unexpected inference count")
	}
	if strings.Contains(sourceRequest(t, h, owner, "GET", "/local", "", 200), "Small") {
		t.Fatal("offered to overwrite")
	}
	a, err := os.ReadFile(filepath.Join(root, "providers.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	b, err := os.ReadFile(filepath.Join(root, "agents", "agent-scout", "providers.yaml"))
	if err != nil || !bytes.Equal(a, b) {
		t.Fatal("different provider selections")
	}
	select {
	case <-restarted:
	case <-time.After(3 * time.Second):
		t.Fatal("no restart")
	}
}

func TestConnectionStoreFailsClosed(t *testing.T) {
	t.Setenv("SURFACE_CHAT_TOKEN_STORE", "invalid")
	if _, err := connectionCredential(context.Background(), "c_test", "encrypt", []byte("value")); err == nil {
		t.Fatal("unexpected plaintext fallback")
	}
}
