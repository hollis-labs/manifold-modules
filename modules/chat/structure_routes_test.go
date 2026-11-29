package chat

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

// The roster's Agency > Division > Cell routes pass the browser proxy with their exact
// methods, and reach the seat host unchanged.
func TestProxyAllowsRosterStructureRoutes(t *testing.T) {
	var mu sync.Mutex
	var got []string
	upstream := newUpstream(t, func(r *http.Request) {
		mu.Lock()
		got = append(got, r.Method+" "+r.URL.Path)
		mu.Unlock()
	})
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, upstream)
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")
	allowed := []string{
		"GET /agencies",
		"POST /agencies",
		"PATCH /agencies/a1",
		"DELETE /agencies/a1",
		"POST /agencies/a1/divisions",
		"PATCH /divisions/d1",
		"DELETE /divisions/d1",
		"POST /divisions/d1/cells",
		"PATCH /cells/c1",
		"DELETE /cells/c1",
	}
	for _, route := range allowed {
		method, path, _ := strings.Cut(route, " ")
		code, body := h.Do(method, "/h"+path, `{"name":"x"}`)
		if code != http.StatusNoContent {
			t.Errorf("%s: %d %s", route, code, body)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if strings.Join(got, "\n") != strings.Join(allowed, "\n") {
		t.Fatalf("upstream saw\n%s\nwant\n%s", strings.Join(got, "\n"), strings.Join(allowed, "\n"))
	}
}

// Any other method or shape on those paths is refused before the seat host is reached.
func TestProxyRefusesOtherRosterStructureRoutes(t *testing.T) {
	var mu sync.Mutex
	calls := 0
	upstream := newUpstream(t, func(*http.Request) {
		mu.Lock()
		calls++
		mu.Unlock()
	})
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, upstream)
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")
	for _, route := range []string{
		// Wrong method on an allowed path.
		"PUT /agencies", "PATCH /agencies", "DELETE /agencies", "HEAD /agencies",
		"GET /agencies/a1", "POST /agencies/a1", "PUT /agencies/a1",
		"GET /agencies/a1/divisions", "DELETE /agencies/a1/divisions", "PATCH /agencies/a1/divisions",
		"GET /divisions/d1", "POST /divisions/d1", "PUT /divisions/d1",
		"GET /divisions/d1/cells", "DELETE /divisions/d1/cells",
		"GET /cells/c1", "POST /cells/c1", "PUT /cells/c1",
		// Collections and shapes the view does not use.
		"GET /divisions", "POST /divisions", "GET /cells", "POST /cells",
		"POST /cells/c1/members", "PATCH /agencies/a1/divisions/d1", "DELETE /agencies/a1/divisions/d1",
		"DELETE /divisions/d1/cells/c1", "POST /agencies/a1/cells", "GET /agencies/a1/export",
		// Encoded or empty segments never match a route.
		"DELETE /agencies/a1%2fdivisions", "PATCH /cells/",
	} {
		method, path, _ := strings.Cut(route, " ")
		t.Run(route, func(t *testing.T) {
			code, body := h.Do(method, "/h"+path, "")
			if code != http.StatusNotFound || !strings.Contains(body, `"code":"not_proxied"`) {
				t.Fatalf("code=%d body=%s", code, body)
			}
		})
	}
	// Odd shapes are cleaned by the mux (a redirect) or refused as a bad path; none is forwarded.
	for _, route := range []string{"PATCH /cells/c1%2f..", "DELETE /cells/.", "DELETE /divisions//cells"} {
		method, path, _ := strings.Cut(route, " ")
		if code, body := h.Do(method, "/h"+path, ""); code < 300 {
			t.Errorf("%s: %d %s", route, code, body)
		}
	}
	mu.Lock()
	defer mu.Unlock()
	if calls != 0 {
		t.Fatalf("refused requests reached upstream: %d", calls)
	}
}

// The roster's two view settings are declared, so the page can read and keep them.
func TestRosterSettingsDeclared(t *testing.T) {
	want := map[string]string{"hidden_kinds": "worker", "roster_scope": "all"}
	for _, s := range (&mod{}).Manifest().Settings {
		def, ok := want[s.Key]
		if !ok {
			continue
		}
		if s.Type != module.SettingString || s.Default != def || s.Owner {
			t.Errorf("%s: type=%v default=%v owner=%v", s.Key, s.Type, s.Default, s.Owner)
		}
		delete(want, s.Key)
	}
	if len(want) != 0 {
		t.Fatalf("not declared: %v", want)
	}
	h := moduletest.Start(t, &mod{})
	if got := h.Config().String("hidden_kinds"); got != "worker" {
		t.Errorf("hidden_kinds default read as %q", got)
	}
	if got := h.Config().String("roster_scope"); got != "all" {
		t.Errorf("roster_scope default read as %q", got)
	}
}

// newUpstream is a seat host that records each request and answers 204.
func newUpstream(t *testing.T, seen func(*http.Request)) string {
	t.Helper()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen(r)
		w.WriteHeader(http.StatusNoContent)
	}))
	t.Cleanup(srv.Close)
	return srv.URL
}
