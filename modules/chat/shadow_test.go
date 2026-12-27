package chat

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestShadowIsolationRecheckAndStop(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	owner := module.User{ID: "pilot", Kind: "user", Role: "owner"}
	call := func(method, path, body string, status int) shadowState {
		t.Helper()
		raw := sourceRequest(t, h, owner, method, "/shadow"+path, body, status)
		var s shadowState
		if status == 200 && json.Unmarshal([]byte(raw), &s) != nil {
			t.Fatal(raw)
		}
		return s
	}
	call("GET", "", "", 403)
	if err := h.Settings.Set(t.Context(), "front_desk_trial", true); err != nil {
		t.Fatal(err)
	}
	for _, u := range []module.User{{ID: "pilot", Kind: "service", Role: "owner"}, {ID: "other", Kind: "user", Role: "member"}} {
		sourceRequest(t, h, u, "GET", "/shadow", "", 403)
	}
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.Header.Get("Cookie") != "" {
			t.Errorf("unexpected effect or identity: %s", r.Method)
		}
		switch r.URL.Path {
		case "/seats":
			fmt.Fprint(w, `{"seats":[{"seat":"worker","sessions":[{"id":"s1","conversation_id":"c1"},{"id":"s2","conversation_id":"c2"}]},{"seat":"other","sessions":[{"id":"s3","conversation_id":"c3"}]}]}`)
		case "/chat/v1/conversations/c1/history", "/chat/v1/conversations/c2/history":
			fmt.Fprint(w, `{"events":[
    {"verb":"run.start","run_id":"r"},
    {"verb":"message.start","run_id":"r","role":"assistant","message_id":"m"},
    {"verb":"part.start","run_id":"r","part_id":"p","kind":"text"},
    {"verb":"part.end","run_id":"r","part_id":"p","final":{"text":"Which option?"}},
    {"verb":"part.start","run_id":"r","part_id":"private","kind":"reasoning"},
    {"verb":"part.end","run_id":"r","part_id":"private","final":{"text":"excluded"}},
    {"verb":"message.end","run_id":"r","message_id":"m","time":"2099-04-01T00:00:00Z"}
   ]}`)
		default:
			t.Errorf("unrelated route: %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer server.Close()
	if err := h.Settings.Set(t.Context(), settingURL, server.URL); err != nil {
		t.Fatal(err)
	}
	origin := m.primaryID() + ":worker"
	call("PUT", "", `{"mode":"relay"}`, 400)
	s := call("PUT", "", fmt.Sprintf(`{"origin":%q,"revision":0}`, origin), 200)
	if len(s.Samples) != 0 || s.Revision != 1 {
		t.Fatalf("unexpected import %+v", s)
	}
	for i := 0; i < 2; i++ {
		s = call("POST", "/check", `{"revision":1}`, 200)
		if len(s.Samples) != 2 || s.Samples[0].Thread == s.Samples[1].Thread {
			t.Fatalf("wrong scope %+v", s)
		}
		for _, v := range s.Samples {
			if v.Excerpt != "Which option?" || v.Proposal != "clarify" {
				t.Fatal(v)
			}
		}
	}
	call("POST", "/review", fmt.Sprintf(`{"revision":1,"id":%d,"correction":"owner"}`, s.Samples[0].ID), 200)
	s = call("POST", "/check", `{"revision":1}`, 200)
	if s.Samples[0].Correction != "owner" || s.Samples[1].Correction != "" || s.Samples[0].Proposal != "clarify" {
		t.Fatal(s)
	}
	if raw := sourceRequest(t, h, module.User{ID: "another", Kind: "user", Role: "owner"}, "GET", "/shadow", "", 200); strings.Contains(raw, "option") {
		t.Fatal("viewer leak")
	}
	call("PUT", "", `{"revision":1,"origin":""}`, 200)
	call("POST", "/check", `{"revision":1}`, 409)
	call("POST", "/check", `{"revision":2}`, 409)
	if s = call("GET", "", "", 200); s.Origin != "" || len(s.Samples) != 0 {
		t.Fatal(s)
	}
}

func TestShadowAudienceAndDecision(t *testing.T) {
	s := shadowState{Since: "2026-01-01T00:00:00Z"}
	for _, meta := range []map[string]any{{"kind": "peer"}, {"audience": "agent"}, {"internal": true}, {"meta": map[string]any{"auto": "handoff"}}} {
		s.readHistory("s/c", []historyEvent{
			{Verb: "run.start", Run: "r"}, {Verb: "message.start", Run: "r", Role: "user", Meta: meta},
			{Verb: "message.start", Run: "r", Role: "assistant", Message: "m"},
			{Verb: "part.start", Run: "r", Kind: "text", Part: "p"}, {Verb: "part.end", Run: "r", Part: "p", Final: json.RawMessage(`{"text":"not owner"}`)},
			{Verb: "message.end", Run: "r", Message: "m", Time: "2026-02-01T00:00:00Z"},
		})
	}
	s.add("s", "old", "2025-05-02T00:00:00Z", "", "old")
	if len(s.Samples) != 0 {
		t.Fatal(s)
	}
	if proposal("request", "Which deployment should I approve?") != "owner" || proposal("notice", "Completed checks.") != "digest" {
		t.Fatal("bad proposal")
	}
}

func TestShadowIndependentAsks(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	ctx := t.Context()
	if err := h.Settings.Set(ctx, "front_desk_trial", true); err != nil {
		t.Fatal(err)
	}
	db := h.Store()
	const viewer = "user:owner"
	if _, err := db.Exec("INSERT INTO chat_shadow(viewer,origin,since,revision) VALUES(?,?,?,1)", viewer, "source:worker", "2026-12-27T00:00:00Z"); err != nil {
		t.Fatal(err)
	}
	in := sample{Thread: "first/chat", Message: "r1/m1", Excerpt: "Which host? Can we deploy tonight?", Observed: "2026-12-27T00:10:00Z"}
	save := func() {
		t.Helper()
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			t.Fatal(err)
		}
		defer tx.Rollback()
		if err := saveSample(ctx, tx, viewer, "source:worker", in); err != nil {
			t.Fatal(err)
		}
		if err := tx.Commit(); err != nil {
			t.Fatal(err)
		}
	}
	save()
	owner := module.User{ID: "owner", Kind: "user", Role: "owner"}
	review := func(method, path, body string) []sample {
		t.Helper()
		var s shadowState
		if err := json.Unmarshal([]byte(sourceRequest(t, h, owner, method, path, body, 200)), &s); err != nil {
			t.Fatal(err)
		}
		if len(s.Samples) != 2 {
			t.Fatal(s)
		}
		return s.Samples
	}
	parts := review("GET", "/shadow", "")
	if parts[0].ID == parts[1].ID || parts[0].Position != 1 || parts[1].Total != 2 || parts[0].Proposal != "clarify" || parts[1].Proposal != "owner" {
		t.Fatal(parts)
	}
	review("POST", "/shadow/review", fmt.Sprintf(`{"revision":1,"id":%d,"correction":"owner"}`, parts[0].ID))
	save()
	again := review("GET", "/shadow", "")
	if again[0].ID != parts[0].ID || again[1].ID != parts[1].ID || again[0].Correction != "owner" || again[1].Correction != "" {
		t.Fatal(again)
	}
}

func TestShadowBoundaries(t *testing.T) {
	for _, x := range []struct {
		body string
		n    int
		hold bool
	}{
		{"Use a or b?", 1, false},
		{"Is the URL https://example.test/?q=X valid? Who owns it?", 2, false},
		{"What changed and which host failed?", 1, true},
		{"1. Confirm target\n2. Select owner", 2, false},
		{"Which host? Is it ready? No rush.", 2, false},
		{"Quoted:\n> Who?\n> Where?", 1, true},
		{strings.Repeat("Ask? ", 34), 1, true},
	} {
		parts, hold := splitAsks(x.body)
		if hold != x.hold || len(parts) != x.n {
			t.Errorf("parts %q hold %v", parts, hold)
		}
	}
}
