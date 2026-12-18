package connections

import (
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

// recorder stands in for the management handler and keeps what reached it.
type recorder struct {
	mu   sync.Mutex
	seen []string // "METHOD path If-Match body"
}

func (rc *recorder) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	b, _ := io.ReadAll(r.Body)
	rc.mu.Lock()
	rc.seen = append(rc.seen, r.Method+" "+r.URL.Path+" "+r.Header.Get("If-Match")+" "+string(b))
	rc.mu.Unlock()
	w.Header().Set("Content-Type", "application/json")
	w.Write([]byte(`{"name":"tasks","revision":"r2","key_staged":true}`))
}

func (rc *recorder) last() string {
	rc.mu.Lock()
	defer rc.mu.Unlock()
	if len(rc.seen) == 0 {
		return ""
	}
	return rc.seen[len(rc.seen)-1]
}

func TestRoutesForwardToManagement(t *testing.T) {
	rc := &recorder{}
	Mount(Backend{Manage: rc})
	t.Cleanup(func() { Mount(Backend{}) })
	h := moduletest.Start(t, &mod{})

	for _, c := range []struct{ method, path, body, want string }{
		{"GET", "/targets", "", "GET /targets  "},
		{"GET", "/connections", "", "GET /connections  "},
		{"POST", "/connections/tasks/create", `{"target":"hub"}`, `PUT /connections/tasks  {"target":"hub"}`},
		{"POST", "/connections/tasks/key", `{"revision":"r1","key":"key_SECRET"}`, `POST /connections/tasks/key "r1" {"key":"key_SECRET"}`},
		{"POST", "/connections/tasks/pair", `{"revision":"r1","code":"CODE1"}`, `POST /connections/tasks/pair "r1" {"code":"CODE1"}`},
		{"POST", "/connections/tasks/test", `{"revision":"r1"}`, `POST /connections/tasks/test "r1" `},
		{"POST", "/connections/tasks/activate", `{"revision":"r1"}`, `POST /connections/tasks/activate "r1" `},
		{"POST", "/connections/tasks/restore", `{"revision":"r1"}`, `POST /connections/tasks/restore "r1" `},
		{"POST", "/connections/tasks/deactivate", `{"revision":"r1"}`, `POST /connections/tasks/deactivate "r1" `},
		{"POST", "/connections/tasks/delete", `{"revision":"r1"}`, `DELETE /connections/tasks "r1" `},
	} {
		code, body := h.Do(c.method, c.path, c.body)
		if code != 200 || rc.last() != c.want {
			t.Errorf("%s %s: %d %q, management saw %q", c.method, c.path, code, body, rc.last())
		}
		if strings.Contains(body, "SECRET") || strings.Contains(body, "CODE1") {
			t.Errorf("%s echoed a secret: %s", c.path, body)
		}
	}
}

func TestRoutesRefuseMalformedActions(t *testing.T) {
	rc := &recorder{}
	Mount(Backend{Manage: rc})
	t.Cleanup(func() { Mount(Backend{}) })
	h := moduletest.Start(t, &mod{})

	for _, c := range []struct{ path, body string }{
		{"/connections/tasks/key", `{"key":"k"}`},                           // no revision
		{"/connections/tasks/key", `{"revision":"r","code":"c","key":"k"}`}, // a field the action does not take
		{"/connections/tasks/pair", `{"revision":"r"}`},                     // no code
		{"/connections/tasks/create", `{"target":"hub","revision":"r"}`},    // create takes no revision
		{"/connections/tasks/test", `{"revision":"r","extra":1}`},           // unknown field
		{"/connections/tasks/test", `{"revision":"r"} {}`},                  // trailing data
		{"/connections/-bad/test", `{"revision":"r"}`},                      // invalid name
		{"/connections/tasks/rename", `{"revision":"r"}`},                   // unknown action
	} {
		if code, _ := h.Do("POST", c.path, c.body); code < 400 {
			t.Errorf("%s %s accepted", c.path, c.body)
		}
	}
	if len(rc.seen) != 0 {
		t.Fatal("a refused request reached management", rc.seen)
	}
}

func TestNotMountedAndAccess(t *testing.T) {
	Mount(Backend{})
	h := moduletest.Start(t, &mod{})
	if code, body := h.Do("GET", "/connections", ""); code != 503 || !strings.Contains(body, "not_mounted") {
		t.Fatal("unmounted", code, body)
	}

	rc := &recorder{}
	Mount(Backend{Manage: rc})
	t.Cleanup(func() { Mount(Backend{}) })
	call := func(u *module.User) int {
		req := httptest.NewRequest("GET", "/api/m/connections/connections", nil)
		if u != nil {
			req = req.WithContext(module.WithUser(req.Context(), *u))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w.Code
	}
	if call(nil) != 200 {
		t.Fatal("local owner without sign-in refused")
	}
	if call(&module.User{Kind: "user", Role: "admin"}) != 200 || call(&module.User{Kind: "user", Role: "owner"}) != 200 {
		t.Fatal("owner or admin refused")
	}
	if call(&module.User{Kind: "user", Role: "member"}) != 403 || call(&module.User{Kind: "service", Scopes: []string{"*"}}) != 403 {
		t.Fatal("member or machine allowed by default")
	}
	Mount(Backend{Manage: rc, Allow: func(r *http.Request) bool {
		u, ok := module.UserOf(r.Context())
		return ok && u.HasScope("app.connections")
	}})
	if call(&module.User{Kind: "service", Scopes: []string{"app.connections"}}) != 200 || call(nil) != 403 {
		t.Fatal("app Allow not applied")
	}
}

func TestRoutesRefuseCrossSiteRequests(t *testing.T) {
	rc := &recorder{}
	Mount(Backend{Manage: rc})
	t.Cleanup(func() { Mount(Backend{}) })
	h := moduletest.Start(t, &mod{})
	call := func(method, path, ctype, site, body string) int {
		req := httptest.NewRequest(method, "/api/m/connections"+path, strings.NewReader(body))
		if ctype != "" {
			req.Header.Set("Content-Type", ctype)
		}
		if site != "" {
			req.Header.Set("Sec-Fetch-Site", site)
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		return w.Code
	}
	t.Run("text/plain POST is refused", func(t *testing.T) {
		for _, ctype := range []string{"text/plain", "text/plain;charset=UTF-8", "application/x-www-form-urlencoded", "multipart/form-data; boundary=x", ""} {
			if code := call("POST", "/connections/tasks/create", ctype, "", `{"target":"hub"}`); code != 415 {
				t.Errorf("Content-Type %q: %d, want 415", ctype, code)
			}
		}
	})
	t.Run("cross-site request is refused", func(t *testing.T) {
		if code := call("POST", "/connections/tasks/create", "application/json", "cross-site", `{"target":"hub"}`); code != 403 {
			t.Errorf("cross-site POST: %d, want 403", code)
		}
		if code := call("GET", "/connections", "", "cross-site", ""); code != 403 {
			t.Errorf("cross-site GET: %d, want 403", code)
		}
	})
	if len(rc.seen) != 0 {
		t.Fatal("a refused request reached management", rc.seen)
	}
	t.Run("same-origin JSON request works", func(t *testing.T) {
		if code := call("POST", "/connections/tasks/create", "application/json; charset=utf-8", "same-origin", `{"target":"hub"}`); code != 200 {
			t.Errorf("same-origin JSON POST: %d, want 200", code)
		}
		if code := call("GET", "/connections", "", "same-origin", ""); code != 200 {
			t.Errorf("same-origin GET: %d, want 200", code)
		}
		if rc.last() != "GET /connections  " {
			t.Errorf("management saw %q", rc.last())
		}
	})
}
