package chat

import (
	"encoding/json"
	"fmt"
	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
)

func TestMailboxBoundToOwnerAndEndpoint(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	owner := module.User{ID: "owner", Kind: "user", Role: "owner"}
	var sends atomic.Int32
	var manager atomic.Bool
	var mismatch atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("wrong credential")
		}
		switch r.URL.Path {
		case "/v1/whoami":
			if manager.Load() {
				fmt.Fprint(w, `{"Kind":"manager","Address":"me@test"}`)
				return
			}
			fmt.Fprint(w, `{"Kind":"endpoint","Address":"me@test"}`)
		case "/v1/endpoints":
			id := "p1"
			if mismatch.Load() {
				id = "new"
			}
			fmt.Fprintf(w, `{"endpoints":[{"address":"me@test","receive":"pull"},{"address":"a@test","principal":%q},{"address":"a@other","principal":"p2"},{"address":"b@test","principal":"wrong"}]}`, id)
		case "/v1/messages/m2":
			fmt.Fprint(w, `{"id":"m2","from":"a@other","to":"me@test"}`)
		case "/v1/messages/m1":
			fmt.Fprint(w, `{"id":"m1","from":"a@test","to":"me@test"}`)
		case "/v1/messages":
			if r.Method == "GET" {
				if r.URL.Query().Get("with") != "a@test" {
					t.Error("wrong history filter")
				}
				fmt.Fprint(w, `{"messages":[{"id":"m2","from":"a@other","to":"me@test","text":"private"},{"id":"m1","from":"a@test","to":"me@test","text":"mine","created_at":"2099-01-01T00:00:00Z"}]}`)
				return
			}
			var payload map[string]any
			if json.NewDecoder(r.Body).Decode(&payload) != nil || payload["to"] != "a@test" || payload["from"] != nil || payload["reply_to"] != "m1" || payload["request"] != false || payload["client_msg_id"] != "00000000-0000-4000-8000-000000000000" {
				t.Error("unbound reply")
			}
			sends.Add(1)
			fmt.Fprint(w, `{"id":"result","status":"queued"}`)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	dir := t.TempDir()
	store := func(name, data string, mode os.FileMode) string {
		path := filepath.Join(dir, name)
		if err := os.WriteFile(path, []byte(data), mode); err != nil {
			t.Fatal(err)
		}
		return path
	}
	box := mailbox{URL: server.URL, Owner: owner.ID, Address: "me@test", Credential: store("service", "fixture", 0600), Directory: store("dir", "#!/bin/sh\necho '"+`{"agents":[{"address":"a@test","principal":"p1","presence":"online"},{"address":"a@other","principal":"p2"},{"address":"b@test","principal":"p3"}]}`+"'\n", 0700)}
	cfg, _ := json.Marshal(box)
	t.Setenv("SURFACE_CHAT_TOKEN_STORE", "")
	t.Setenv("SURFACE_CHAT_MAILBOX", store("mail.json", string(cfg), 0600))
	for _, u := range []module.User{{ID: "member", Kind: "user", Role: "member"}, {ID: "other", Kind: "user", Role: "owner"}, {ID: "owner", Kind: "service", Role: "owner"}} {
		sourceRequest(t, h, u, "GET", "/mail/contacts", "", 403)
	}
	call := func(method, path, body string, want int) string {
		return sourceRequest(t, h, owner, method, path, body, want)
	}
	var view struct {
		Contacts []contact `json:"contacts"`
	}
	if json.Unmarshal([]byte(call("GET", "/mail/contacts", "", 200)), &view) != nil || len(view.Contacts) != 2 || view.Contacts[0].Address != "a@test" {
		t.Fatal("directory mismatched")
	}
	key := view.Contacts[0].ID
	path := "/mail/threads/" + key
	call("GET", path, "", 403)
	p := rosterRequest(t, h, &owner, "GET", "", 200)
	update := fmt.Sprintf(`{"tag":%q,"preferences":{"aliases":{},"pinned":[],"hidden":[],"membership":{"mail:%s":true}}}`, p.Tag, key)
	rosterRequest(t, h, &owner, "PUT", update, 200)
	if got := call("GET", path, "", 200); !strings.Contains(got, "mine") || strings.Contains(got, "private") {
		t.Fatal("history crossed addresses")
	}
	if err := h.Settings.Set(t.Context(), "front_desk_trial", true); err != nil {
		t.Fatal(err)
	}
	call("PUT", "/shadow", fmt.Sprintf(`{"origin":"mail:%s","revision":0}`, key), 200)
	var trial shadowState
	if json.Unmarshal([]byte(call("POST", "/shadow/check", `{"revision":1}`, 200)), &trial) != nil || len(trial.Samples) != 1 || trial.Samples[0].Excerpt != "mine" || sends.Load() != 0 {
		t.Fatalf("mail trial crossed a boundary: %+v", trial)
	}
	call("PUT", "/shadow", `{"origin":"","revision":1}`, 200)
	input := `{"id":"00000000-0000-4000-8000-000000000000","text":"answer","reply":"m1","sent":"2026-01-01T00:00:00Z"}`
	call("POST", path, strings.Replace(input, "m1", "m2", 1), 400)
	call("POST", path, strings.Replace(input, "{", `{"to":"a@other",`, 1), 400)
	call("POST", path, input, 200)
	mismatch.Store(true)
	call("POST", path, input, 404)
	manager.Store(true)
	call("GET", "/mail/contacts", "", 503)
	if sends.Load() != 1 {
		t.Fatal("incorrect send count")
	}
}
