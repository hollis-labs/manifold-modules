package chat

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func rosterRequest(t *testing.T, h *moduletest.Host, user *module.User, method, body string, want int) rosterView {
	t.Helper()
	req := httptest.NewRequest(method, "/api/m/chat/roster/preferences", strings.NewReader(body))
	if user != nil {
		req = req.WithContext(module.WithUser(req.Context(), *user))
	}
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != want || w.Header().Get("Cache-Control") != "private, no-store" {
		t.Fatalf("%s status=%d header=%v body=%s", method, w.Code, w.Header(), w.Body.String())
	}
	var view rosterView
	if want == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &view); err != nil || view.Tag == "" || view.Source == "" {
			t.Fatalf("bad preferences response: %v %s", err, w.Body.String())
		}
	}
	return view
}

func rosterUpdate(t *testing.T, v rosterView, name string) string {
	t.Helper()
	ref := v.Source + ":dev"
	data, err := json.Marshal(map[string]any{"tag": v.Tag, "preferences": preferences{
		Membership: map[string]bool{ref: true, "local:dev": false},
		Groups:     []personalGroup{{ID: "group", Name: "Helpers", Members: []string{ref, "local:dev"}}},
		Filters:    map[string]rosterFilter{v.Source: {Scope: "agency:dev", HiddenKinds: "worker"}},
		Aliases:    map[string]string{ref: name},
		Pinned:     []string{ref},
		Hidden:     []string{"local:dev"},
	}})
	if err != nil {
		t.Fatal(err)
	}
	return string(data)
}

func TestPersonalRoster(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	if err := h.Settings.Set(t.Context(), settingURL, upstream.URL); err != nil {
		t.Fatal(err)
	}
	start := len(h.Bus.Published)
	owner := &module.User{Kind: "user", ID: "usr_a", Role: "owner"}
	member := &module.User{Kind: "user", ID: "usr_b", Role: "member"}
	read := func(u *module.User) rosterView { return rosterRequest(t, h, u, "GET", "", 200) }
	a, b, local := read(owner), read(member), read(nil)
	if !a.Inherit || b.Inherit || !local.Inherit || a.Tag == b.Tag || a.Tag == local.Tag || len(h.Bus.Published) != start {
		t.Fatal("reading should be silent, isolated, and seed only owner and local views")
	}
	writeA := rosterUpdate(t, a, "Alpha")
	rosterRequest(t, h, member, "PUT", writeA, 409)
	saved := rosterRequest(t, h, owner, "PUT", writeA, 200)
	if saved.Tag == a.Tag || saved.Inherit || saved.Preferences == nil ||
		saved.Preferences.Aliases[a.Source+":dev"] != "Alpha" ||
		len(saved.Preferences.Groups) != 1 || saved.Preferences.Groups[0].Name != "Helpers" ||
		saved.Preferences.Filters[a.Source].Scope != "agency:dev" ||
		!reflect.DeepEqual(saved, read(owner)) {
		t.Fatalf("owner choices did not round trip: %+v", saved)
	}
	rosterRequest(t, h, owner, "PUT", writeA, 409)
	if !reflect.DeepEqual(read(member), b) || !reflect.DeepEqual(read(nil), local) {
		t.Fatal("owner choices leaked to another viewer")
	}
	for _, tc := range []struct {
		u     *module.User
		view  rosterView
		alias string
	}{{member, b, "Bravo"}, {nil, local, "Charlie"}} {
		rosterRequest(t, h, tc.u, "PUT", rosterUpdate(t, tc.view, tc.alias), 200)
		if read(tc.u).Preferences.Aliases[a.Source+":dev"] != tc.alias || !reflect.DeepEqual(read(owner), saved) {
			t.Fatal("viewer choices crossed accounts")
		}
	}
	events := h.Bus.Published[start:]
	if len(events) != 3 || calls.Load() != 0 {
		t.Fatalf("events=%v host calls=%d", events, calls.Load())
	}
	for _, e := range events {
		if e.Topic != "chat.roster.changed" || string(e.Data) != "{}" {
			t.Fatalf("unexpected event %+v", e)
		}
	}
}

func TestRosterChangeOfSource(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	connect := func(url string) rosterView {
		if err := h.Settings.Set(t.Context(), settingURL, url); err != nil {
			t.Fatal(err)
		}
		return rosterRequest(t, h, nil, "GET", "", 200)
	}
	a := connect("https://one.example")
	if a != connect("https://one.example/") {
		t.Fatal("trailing slash changed the source")
	}
	b := connect("https://two.example")
	if b.Source == a.Source || b.Tag == a.Tag {
		t.Fatal("source identity did not change")
	}
	rosterRequest(t, h, nil, "PUT", rosterUpdate(t, a, "stale"), 409)
	if !reflect.DeepEqual(b, connect("https://two.example")) {
		t.Fatal("stale write persisted")
	}
}

func TestRosterRejectsServiceKeysAndInvalidUpdates(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	v := rosterRequest(t, h, nil, "GET", "", 200)
	body := rosterUpdate(t, v, "Alpha")
	for _, u := range []module.User{{Kind: "service", ID: "key", For: "user:usr_a"}, {Kind: "user"}} {
		rosterRequest(t, h, &u, "GET", "", 403)
		rosterRequest(t, h, &u, "PUT", body, 403)
	}
	for _, bad := range []string{
		body + "{}", `{"viewer":"usr_a",` + body[1:], `{"preferences":null}`, `{"preferences":{}}`,
		strings.Replace(body, "local:dev", "unqualified", 1),
		strings.Replace(body, `"local:dev"`, `"local:dev","local:dev"`, 1),
		rosterUpdate(t, v, "  "), rosterUpdate(t, v, strings.Repeat("a", 257)), strings.Repeat(" ", 256<<10) + body,
	} {
		rosterRequest(t, h, nil, "PUT", bad, 400)
	}
	if len(h.Bus.Published) != 0 || rosterRequest(t, h, nil, "GET", "", 200) != v {
		t.Fatal("rejected update had side effects")
	}
}
