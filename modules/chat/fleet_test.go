package chat

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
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

func TestFleetPlacement(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingConsumer, "desk")
	owner := module.User{Kind: "user", ID: "owner", Role: "owner"}
	dir := t.TempDir()
	put := func(name, s string) string {
		f := filepath.Join(dir, name)
		if err := os.WriteFile(f, []byte(s), 0600); err != nil {
			t.Fatal(err)
		}
		return f
	}
	tar := "portable agent"
	digest := fmt.Sprintf("sha256:%x", sha256.Sum256([]byte(tar)))
	put("helper.tar", tar)
	var keyless atomic.Bool
	const session = `{"id":"personal-helper.one","seat":"personal-helper","context":{"consumer":"desk","agent":"helper"},"state":"idle","facts":{"private":"hidden"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get(headerConsumer) != "desk" || r.Header.Get("Cookie") != "" {
			t.Error("caller identity")
		}
		if r.URL.Path == "/chat/v1/agents/personal-helper.one/conversation" {
			if r.Header.Get("Authorization") != "Bearer chat-key" {
				t.Error("session key")
			}
			fmt.Fprint(w, "{}")
			return
		}
		if keyless.Load() {
			if r.Header.Get("Authorization") != "" {
				t.Error("unexpected authorization")
			}
		} else if r.Header.Get("Authorization") != "Bearer launch-key" {
			t.Error("launch key")
		}
		switch r.Method + " " + r.URL.Path {
		case "POST /launch/v1/staging":
			b, _ := io.ReadAll(r.Body)
			if string(b) != tar || r.URL.Query().Get("digest") != digest {
				t.Error("wrong archive")
			}
			fmt.Fprintf(w, `{"digest":%q,"ref":"stg_abc"}`, digest)
		case "POST /launch/v1/sessions":
			var in struct{ Runtime, Context, Workspace map[string]any }
			if json.NewDecoder(r.Body).Decode(&in) != nil || in.Workspace["staging"] != "stg_abc" || in.Runtime["label"] != "personal-helper" || in.Runtime["adapter"] != "codex" || in.Context["consumer"] != "desk" {
				t.Errorf("launch: %v", in)
			}
			fmt.Fprint(w, session)
		case "GET /launch/v1/sessions":
			if r.URL.Query().Get("consumer") != "desk" {
				t.Error("unscoped")
			}
			fmt.Fprintf(w, `{"complete":true,"sessions":[%s,{"id":"foreign","seat":"personal-helper","context":{"consumer":"other","agent":"helper"}},{"id":"catalog","seat":"something","context":{"consumer":"desk"}}]}`, session)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()
	t.Setenv("SURFACE_CHAT_MACHINES", put("pair", fmt.Sprintf(`{"owner":"user:owner","hosts":[{"name":"west","url":%q,"session":%q,"install":"unused"}]}`, srv.URL, put("session", "chat-key"))))
	t.Setenv("SURFACE_CHAT_FLEET", put("fleet", fmt.Sprintf(`{"consumer":"desk","hosts":{"west":{"url":"%s/launch/v1","key_file":%q,"options":{"codex":{}}}},"agents":[{"seat":"helper","name":"Helper","digest":%q,"runtimes":[{"id":"codex","adapter":"codex"}]}]}`, srv.URL, put("launch", "launch-key"), digest)))
	call := func(method, path, body string, status int) string {
		return sourceRequest(t, h, owner, method, path, body, status)
	}
	var list struct {
		Sources []source
		Fleet   bool
	}
	raw := call("GET", "/sources", "", 200)
	if json.Unmarshal([]byte(raw), &list) != nil || !list.Fleet || len(list.Sources) != 1 || strings.Contains(raw, dir) {
		t.Fatal(raw)
	}
	if list.Sources[0].Primary {
		t.Fatal("no primary connection is configured")
	}
	_ = h.Settings.Set(t.Context(), settingURL, srv.URL+"/")
	raw = call("GET", "/sources", "", 200)
	if json.Unmarshal([]byte(raw), &list) != nil || len(list.Sources) != 1 || !list.Sources[0].Primary {
		t.Fatalf("the placement on the primary connection is the primary: %s", raw)
	}
	_ = h.Settings.Set(t.Context(), settingURL, "")
	base := "/sources/" + list.Sources[0].ID + "/h"
	sourceRequest(t, h, module.User{Kind: "user", ID: "other", Role: "owner"}, "GET", base+"/seats", "", 404)
	call("POST", "/machines/west", "{}", 404)
	call("POST", base+"/seats/unknown/sessions", "{}", 404)
	open := base + "/seats/helper/sessions"
	call("POST", open, `{"runtime":"other"}`, 400)
	call("POST", open, `{"env":{"key":"x"}}`, 400)
	call("POST", open, "", 201)
	rows := call("GET", base+"/seats", "", 200)
	if !strings.Contains(rows, "personal-helper.one") || strings.Contains(rows, "foreign") || strings.Contains(rows, "catalog") || strings.Contains(rows, "hidden") {
		t.Fatal(rows)
	}
	call("POST", base+"/chat/v1/agents/personal-helper.one/conversation", "{}", 200)
	var cfg fleetConfig
	if err := json.Unmarshal(machineFile(fleetPath()), &cfg); err != nil {
		t.Fatal(err)
	}
	west := cfg.Hosts["west"]
	put("launch", "")
	call("POST", open, "{}", 502)
	west.Key = ""
	west.AuthOff = true
	cfg.Hosts["west"] = west
	data, _ := json.Marshal(cfg)
	put("fleet", string(data))
	keyless.Store(true)
	call("POST", open, "{}", 201)
	put("helper.tar", "changed")
	call("POST", open, "{}", 502)
}
