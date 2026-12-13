package chat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestLifecycleBoundary(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	owner := module.User{Kind: "user", ID: "alice", Role: "owner"}
	other := module.User{Kind: "user", ID: "bob", Role: "owner"}
	var calls, writes atomic.Int32
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer testkey" || r.Header.Get("Cookie") != "" {
			t.Error("incorrect credential")
		}
		if r.URL.Path == "/seats" {
			fmt.Fprint(w, `{"seats":[]}`)
			return
		}
		calls.Add(1)
		if r.Method != "GET" {
			writes.Add(1)
		}
		if r.URL.Path == "/sessions/redirect" {
			http.Redirect(w, r, "/other", 307)
			return
		}
		if r.URL.Path != "/sessions/demo" || r.Method != "GET" {
			t.Error("unexpected upstream request")
			w.WriteHeader(400)
			return
		}
		fmt.Fprint(w, `{"seat":"dev","id":"demo","conversation_id":"c","state":"stopped","maintenance_hold":true,"pending_handoff":"already pending","native_ref":"private-reference"}`)
	}))
	defer host.Close()
	var s source
	body := fmt.Sprintf(`{"kind":"service","name":"Workshop","token":"testkey","url":%q}`, host.URL)
	if err := json.Unmarshal([]byte(sourceRequest(t, h, owner, "POST", "/sources", body, 201)), &s); err != nil {
		t.Fatal(err)
	}
	base := "/sources/" + s.ID
	path := base + "/sessions/demo/lifecycle"
	const good = `{"agent":"dev","conversation_id":"c","held":true,"state":"stopped","action":"resume"}`
	sourceRequest(t, h, owner, "POST", path, good, 403)
	p := rosterRequest(t, h, &owner, "GET", "", 200)
	rosterRequest(t, h, &owner, "PUT", fmt.Sprintf(`{"tag":%q,"preferences":{"aliases":{},"pinned":[],"hidden":[],"membership":{"%s:dev":true}}}`, p.Tag, s.ID), 200)
	sourceRequest(t, h, other, "POST", path, good, 403)
	sourceRequest(t, h, owner, "POST", path, strings.TrimSuffix(good, "}")+`,"native_ref":"forbidden"}`, 400)
	sourceRequest(t, h, owner, "POST", path, strings.Replace(good, "resume", "handoff", 1), 400)
	if calls.Load() != 0 {
		t.Fatal("unauthorized request reached service")
	}
	for _, in := range []string{
		strings.Replace(good, `"c"`, `"old"`, 1),
		strings.Replace(good, "true", "false", 1),
		strings.Replace(good, "stopped", "idle", 1),
		strings.Replace(good, `"resume"`, `"handoff","confirm":true,"note":"replacement"`, 1),
	} {
		if out := sourceRequest(t, h, owner, "POST", path, in, 409); strings.Contains(out, "private-reference") || strings.Contains(out, "already pending") {
			t.Fatal("returned internal recovery data")
		}
	}
	sourceRequest(t, h, owner, "POST", base+"/sessions/redirect/lifecycle", good, 409)
	if writes.Load() != 0 || calls.Load() != 5 {
		t.Fatal("unexpected request or redirect")
	}
	if browserProxyAllowed("PATCH", "/sessions/demo/native") || browserProxyAllowed("PUT", "/sessions/demo/maintenance") {
		t.Fatal("direct access enabled")
	}
}
