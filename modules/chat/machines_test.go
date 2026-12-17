package chat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestPrivateDeployment(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	owner := module.User{Kind: "user", ID: "operator", Role: "owner"}
	other := module.User{Kind: "user", ID: "someone", Role: "owner"}
	var creates atomic.Int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" {
			t.Error("forwarded a cookie")
		}
		switch r.URL.Path {
		case "/seats":
			if r.Header.Get("Authorization") != "Bearer chat-key" {
				t.Error("expected session key")
			}
			fmt.Fprint(w, `{"seats":[]}`)
		case "/installations":
			if r.Header.Get("Authorization") != "Bearer install-key" {
				t.Error("expected install key")
			}
			if r.Method == "POST" {
				creates.Add(1)
				w.WriteHeader(201)
				fmt.Fprint(w, `{"id":"demo","revision":"v1"}`)
				return
			}
			fmt.Fprint(w, `{"revision":"v1","templates":[{"id":"abc","instructions":"private-data"}],"profiles":[{"id":"codex-work","label":"Codex · works in its workspace","model":"account default","adapter":"codex","mode":"workspace-write","command":"private-command"}],"secret":"install-key"}`)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
		}
	}))
	defer server.Close()
	d := t.TempDir()
	put := func(name, data string) string {
		f := filepath.Join(d, name)
		if err := os.WriteFile(f, []byte(data), 0600); err != nil {
			t.Fatal(err)
		}
		return f
	}
	cfg := fmt.Sprintf(`{"owner":"user:operator","hosts":[{"name":"test","url":%q,"session":%q,"install":%q}]}`, server.URL, put("session", "chat-key"), put("install", "install-key"))
	t.Setenv("SURFACE_CHAT_MACHINES", put("hosts", cfg))
	if strings.Contains(sourceRequest(t, h, other, "GET", "/machines", "", 200), "test") {
		t.Fatal("machine exposed to unrelated owner")
	}
	for _, u := range []module.User{other, {Kind: "service", ID: "key", For: "user:operator"}, {Kind: "user", ID: "operator", Role: "member"}} {
		sourceRequest(t, h, u, "POST", "/machines/test/connect", "{}", 403)
	}
	sourceRequest(t, h, owner, "GET", "/machines/test", "", 403)
	var conn source
	reply := sourceRequest(t, h, owner, "POST", "/machines/test/connect", "{}", 201)
	if json.Unmarshal([]byte(reply), &conn) != nil || conn.ID == "" || strings.Contains(reply, "key") {
		t.Fatal("invalid pairing result")
	}
	result := sourceRequest(t, h, owner, "GET", "/machines/test", "", 200)
	if strings.Contains(result, "private-data") || strings.Contains(result, "install-key") || strings.Contains(result, "private-command") {
		t.Fatal("private catalog data exposed")
	}
	// A profile's provider and mode reach the page, so it can name the account it uses.
	if !strings.Contains(result, `"adapter":"codex"`) || !strings.Contains(result, `"mode":"workspace-write"`) {
		t.Fatalf("profile adapter and mode dropped: %s", result)
	}
	body := fmt.Sprintf(`{"source":%q,"revision":"v1","name":"Demo","workspace":"demo","definition":"abc","profile":"local","confirm":true}`, conn.ID)
	sourceRequest(t, h, owner, "POST", "/machines/test", strings.Replace(body, "true", "false", 1), 400)
	sourceRequest(t, h, owner, "POST", "/machines/test", strings.Replace(body, conn.ID, "other", 1), 400)
	sourceRequest(t, h, owner, "POST", "/machines/test", body, 201)
	sourceRequest(t, h, owner, "DELETE", "/sources/"+conn.ID, "", 200)
	sourceRequest(t, h, owner, "POST", "/machines/test", body, 403)
	if creates.Load() != 1 {
		t.Fatalf("unexpected writes: %d", creates.Load())
	}
}
