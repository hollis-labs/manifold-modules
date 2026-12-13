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

func TestTaskThreadStaysWithItsHubAndAttempt(t *testing.T) {
	t.Setenv("SURFACE_CHAT_TOKEN_STORE", "")
	h := moduletest.Start(t, &mod{})
	owner := module.User{Kind: "user", ID: "owner", Role: "owner"}
	var sends atomic.Int32
	hub := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("credential mixup")
		}
		task := `{"id":"task_a","title":"Analysis","status":"running","active_run":"r2","body":"private"}`
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /api/m/exo/tasks":
			fmt.Fprintf(w, "[%s]", task)
		case "GET /api/m/exo/tasks/task_a":
			fmt.Fprintf(w, `{"task":%s,"runs":[{"id":"r2","sid":"worker2","task_id":"task_a","attempt":2}]}`, task)
		case "GET /api/m/exo/sessions/worker2":
			fmt.Fprint(w, `{"id":"worker2","running":true}`)
		case "GET /api/m/exo/sessions/worker2/events":
			fmt.Fprint(w, `[{"sid":"other","kind":"assistant.text","data":{"text":"private"}},{"sid":"worker2","kind":"tool.result","data":{"text":"private"}},{"sid":"worker2","kind":"assistant.text","data":{"text":"the answer"}}]`)
		case "GET /api/m/exo/inbox?sid=worker2":
			fmt.Fprint(w, `[{"sid":"other","text":"private"},{"sid":"worker2","text":"my question","status":"pending"}]`)
		case "POST /api/m/exo/inbox":
			var b map[string]string
			if json.NewDecoder(r.Body).Decode(&b) != nil || len(b) != 3 || b["sid"] != "worker2" || b["mode"] != "queue" || b["text"] != "new question" {
				t.Error("bad inbox route")
			}
			sends.Add(1)
			fmt.Fprint(w, `{"sid":"worker2","id":"m","status":"pending"}`)
		default:
			t.Errorf("unexpected route %s", r.URL.Path)
			w.WriteHeader(404)
		}
	}))
	defer hub.Close()
	for _, kind := range []string{"exo", "exo-queue"} {
		var s source
		payload := fmt.Sprintf(`{"name":"work","kind":%q,"url":%q,"token":"fixture"}`, kind, hub.URL)
		if json.Unmarshal([]byte(sourceRequest(t, h, owner, "POST", "/sources", payload, 201)), &s) != nil || s.ID == "" {
			t.Fatal("no source")
		}
		base := "/sources/" + s.ID
		path := base + "/tasks/task_a"
		sourceRequest(t, h, owner, "GET", base+"/h/seats", "", 404)
		sourceRequest(t, h, owner, "GET", path, "", 403)
		sourceRequest(t, h, module.User{ID: "another", Kind: "user", Role: "owner"}, "GET", base+"/tasks", "", 404)
		if got := sourceRequest(t, h, owner, "GET", base+"/tasks", "", 200); strings.Contains(got, "private") {
			t.Fatal("task body leaked")
		}
		p := rosterRequest(t, h, &owner, "GET", "", 200)
		rosterRequest(t, h, &owner, "PUT", fmt.Sprintf(`{"tag":%q,"preferences":{"aliases":{},"pinned":[],"hidden":[],"membership":{"%s:task_a":true}}}`, p.Tag, s.ID), 200)
		got := sourceRequest(t, h, owner, "GET", path, "", 200)
		if !strings.Contains(got, "the answer") || !strings.Contains(got, "my question") || strings.Contains(got, "private") {
			t.Fatal("unrelated data or missing reply")
		}
		sourceRequest(t, h, owner, "GET", path+"?run=unrelated", "", 404)
		valid := `{"text":"new question","run":"r2"}`
		if kind == "exo" {
			sourceRequest(t, h, owner, "POST", path, valid, 403)
		} else {
			sourceRequest(t, h, owner, "POST", path, `{"text":"msg","run":"r1"}`, 409)
			sourceRequest(t, h, owner, "POST", path, `{"text":"msg","run":"r2","mode":"interrupt","sid":"other"}`, 400)
			sourceRequest(t, h, owner, "POST", path, valid, 200)
		}
		sourceRequest(t, h, owner, "DELETE", base, "", 200)
		sourceRequest(t, h, owner, "GET", path, "", 404)
	}
	if sends.Load() != 1 {
		t.Fatal("unexpected deliveries")
	}
}
