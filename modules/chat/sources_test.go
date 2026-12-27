package chat

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func sourceRequest(t *testing.T, h *moduletest.Host, u module.User, method, path, body string, want int) string {
	t.Helper()
	req := httptest.NewRequest(method, "/api/m/chat"+path, strings.NewReader(body))
	req = req.WithContext(module.WithUser(req.Context(), u))
	req.Header.Set("Cookie", "app-session=stub")
	req.Header.Set("Authorization", "Bearer browser")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != want || w.Header().Get("Set-Cookie") != "" {
		t.Fatalf("%s %s: status %d, expected %d, body %s", method, path, w.Code, want, w.Body.String())
	}
	return w.Body.String()
}

func TestPrivateConnectionsAndDisconnect(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	owner := module.User{Kind: "user", ID: "usr_owner", Role: "owner"}
	member := module.User{Kind: "user", ID: "usr_member", Role: "member"}
	other := module.User{Kind: "user", ID: "usr_other", Role: "owner"}
	service := module.User{Kind: "service", ID: "key", For: "user:usr_owner"}
	var left, right atomic.Int32
	canceled := make(chan struct{})
	mock := func(name string, calls *atomic.Int32) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			calls.Add(1)
			if r.Header.Get("Cookie") != "" || r.Header.Get("Authorization") != "Bearer demo-"+name {
				t.Errorf("credential mismatch on %s", name)
			}
			w.Header().Set("Set-Cookie", "not-for-app=true")
			switch r.URL.Path {
			case "/seats":
				fmt.Fprintf(w, `{"host":%q,"seats":[{"seat":"same","name":"Builder"}]}`, name)
			case "/sessions/same/usage":
				fmt.Fprint(w, `{"turns":1}`)
			case "/approvals/answer", "/sessions/same/restart":
				fmt.Fprint(w, name)
			case "/chat/v1/conversations/same/events":
				w.Header().Set("Content-Type", "text/event-stream")
				w.(http.Flusher).Flush()
				<-r.Context().Done()
				close(canceled)
			default:
				t.Errorf("unexpected remote path %s", r.URL.Path)
				w.WriteHeader(404)
			}
		}))
	}
	a, b := mock("left", &left), mock("right", &right)
	defer a.Close()
	defer b.Close()
	create := func(label, endpoint string) string {
		payload, _ := json.Marshal(map[string]string{"name": label, "url": endpoint, "token": "demo-" + label})
		reply := sourceRequest(t, h, owner, "POST", "/sources", string(payload), 201)
		var s source
		if json.Unmarshal([]byte(reply), &s) != nil || s.ID == "" || strings.Contains(reply, endpoint) || strings.Contains(reply, "demo-") {
			t.Fatal("unexpected connection metadata")
		}
		fi, err := os.Stat(m.sourceKey(s.ID))
		if err != nil || fi.Mode().Perm() != 0600 {
			t.Fatal("token is not private")
		}
		return s.ID
	}
	first, second := create("left", a.URL), create("right", b.URL)
	addr := "/sources/" + first
	dest := "/sources/" + second
	listed := sourceRequest(t, h, owner, "GET", "/sources", "", 200)
	if !strings.Contains(listed, first) || !strings.Contains(listed, second) || strings.Contains(listed, "demo-") || strings.Contains(listed, "http:") {
		t.Fatal("bad listing")
	}
	for _, u := range []module.User{member, other, service} {
		if strings.Contains(sourceRequest(t, h, u, "GET", "/sources", "", 200), first) {
			t.Fatal("connection leaked")
		}
		sourceRequest(t, h, u, "GET", addr+"/h/seats", "", 404)
		if u.ID != other.ID {
			sourceRequest(t, h, u, "POST", "/sources", "{}", 403)
			sourceRequest(t, h, u, "DELETE", addr, "", 403)
		}
	}
	sourceRequest(t, h, other, "DELETE", addr, "", 404)
	sourceRequest(t, h, owner, "PATCH", addr+"/h/seats/same", "{}", 404)
	sourceRequest(t, h, owner, "POST", addr+"/h/policy", "{}", 404)
	if left.Load() != 0 || right.Load() != 0 {
		t.Fatal("unauthorized request reached a source")
	}
	for prefix, label := range map[string]string{addr: "left", dest: "right"} {
		if !strings.Contains(sourceRequest(t, h, owner, "GET", prefix+"/h/seats", "", 200), label) {
			t.Fatal("wrong origin")
		}
		for _, path := range []string{"/h/sessions/same/restart", "/h/approvals/answer"} {
			if sourceRequest(t, h, owner, "POST", prefix+path, "{}", 200) != label {
				t.Fatal("misdirected action")
			}
		}
		sourceRequest(t, h, owner, "GET", prefix+"/usage/sessions/same", "", 200)
	}
	// Use a real streaming connection to check cancellation at the upstream.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, r.WithContext(module.WithUser(r.Context(), owner)))
	}))
	defer srv.Close()
	ctx, cancel := context.WithTimeout(t.Context(), 5*time.Second)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, "GET", srv.URL+"/api/m/chat"+addr+"/h/chat/v1/conversations/same/events", nil)
	resp, err := srv.Client().Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	sourceRequest(t, h, owner, "DELETE", addr, "", 200)
	select {
	case <-canceled:
	case <-time.After(2 * time.Second):
		t.Fatal("disconnect did not close stream")
	}
	if _, err := os.Stat(m.sourceKey(first)); !os.IsNotExist(err) {
		t.Fatal("old credential survived disconnect")
	}
	if create("left", a.URL) == first {
		t.Fatal("route reused")
	}
	sourceRequest(t, h, owner, "POST", addr+"/h/approvals/answer", "{}", 404)
	sourceRequest(t, h, owner, "GET", dest+"/h/seats", "", 200)
	if left.Load() != 5 || right.Load() != 5 {
		t.Fatalf("left=%d right=%d", left.Load(), right.Load())
	}
}

func TestSourceValidationAndLegacyReconfiguration(t *testing.T) {
	m := &mod{}
	h := moduletest.Start(t, m)
	for _, addr := range []string{"file:///invalid", "http://remote.example", "https://name@remote.example", "https://host.example/?token=wrong", "https://host.example/../bad"} {
		payload, _ := json.Marshal(map[string]string{"name": "test", "url": addr})
		if status, _ := h.Do("POST", "/sources", string(payload)); status != 400 {
			t.Errorf("accepted %s", addr)
		}
	}
	_ = h.Settings.Set(t.Context(), settingURL, "https://one.example")
	old := m.primaryID()
	_ = h.Settings.Set(t.Context(), settingURL, "https://two.example")
	if status, _ := h.Do("POST", "/sources/"+old+"/h/sessions/one/restart", "{}"); status != 404 {
		t.Fatal("stale route not rejected")
	}
}

func TestAppConnectionIsScopedToItsNativeConversations(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	owner := module.User{Kind: "user", ID: "usr_owner", Role: "owner"}
	var revoked atomic.Bool
	app := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Cookie") != "" {
			t.Error("browser cookie crossed app boundary")
		}
		if r.Header.Get("Authorization") != "Bearer valid" || revoked.Load() {
			http.Error(w, "private details", 401)
			return
		}
		switch r.URL.Path {
		case "/prefix/api/agent/seats":
			fmt.Fprint(w, `{"seats":[{"seat":"scout","name":"Scout","sessions":[{"id":"seat.scout"}]}]}`)
		case "/prefix/api/agent/setup":
			fmt.Fprint(w, `{"agent":"shop","wire":"conversation","ready":true,"model":"tiny","config_path":"secret"}`)
		case "/prefix/api/agent/agents/shop/conversation", "/prefix/api/agent/agents/seat.scout/conversation", "/prefix/api/agent/conversations/same/turns", "/prefix/api/agent/seats/scout/send":
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Errorf("unexpected path %s", r.URL.Path)
			http.NotFound(w, r)
		}
	}))
	defer app.Close()
	create := func(token string, code int) string {
		return sourceRequest(t, h, owner, "POST", "/sources", fmt.Sprintf(`{"kind":"app","name":"Workshop","url":%q,"token":%q}`, app.URL+"/prefix/", token), code)
	}
	if body := create("invalid", 422); strings.Contains(body, "private details") || !strings.Contains(body, "Access denied") {
		t.Fatalf("bad denial %s", body)
	}
	var src source
	if err := json.Unmarshal([]byte(create("valid", 201)), &src); err != nil || src.Kind != "app" {
		t.Fatalf("app not connected: %v", err)
	}
	addr := "/sources/" + src.ID
	call := func(method, path string, status int) string {
		return sourceRequest(t, h, owner, method, addr+path, "", status)
	}
	if body := call("GET", "/assistant", 200); strings.Contains(body, "secret") || !strings.Contains(body, "shop") {
		t.Fatal("assistant metadata")
	}
	sourceRequest(t, h, module.User{Kind: "user", ID: "usr_other", Role: "owner"}, "GET", addr+"/assistant", "", 404)
	call("GET", "/h/seats", 200)
	for _, route := range []string{"/h/chat/v1/agents/shop/conversation", "/h/chat/v1/agents/seat.scout/conversation", "/h/chat/v1/conversations/same/turns", "/h/seats/scout/send"} {
		call("POST", route, 200)
	}
	for _, route := range []string{"/h/chat/v1/agents/fake/conversation", "/h/chat/v1/agents/shop/conversation/reset", "/h/sessions/same/restart", "/h/approvals/answer"} {
		call("POST", route, 404)
	}
	revoked.Store(true)
	call("GET", "/h/seats", 403)
}

func TestCheckConnectionRejectsRedirectsAndAmbiguousSources(t *testing.T) {
	var followed atomic.Bool
	dest := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { followed.Store(true) }))
	defer dest.Close()
	mock := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/redirect/seats":
			http.Redirect(w, r, dest.URL, 302)
		case "/missing/seats":
			fmt.Fprint(w, `{}`)
		case "/mixed/seats":
			fmt.Fprint(w, `{"seats":[{"seat":"one","name":"A","sessions":[{"id":"same"}]},{"seat":"two","name":"B","sessions":[{"id":"same"}]}]}`)
		default:
			fmt.Fprint(w, `{"seats":[]}`)
		}
	}))
	defer mock.Close()
	for _, path := range []string{"/redirect", "/missing", "/mixed"} {
		if _, err := checkConnection(t.Context(), "service", mock.URL+path, "private", ""); err == nil {
			t.Errorf("accepted %s", path)
		}
	}
	if followed.Load() {
		t.Fatal("followed redirect")
	}
	if _, err := checkConnection(t.Context(), "service", mock.URL, "", ""); err != nil {
		t.Fatal(err)
	}
}
