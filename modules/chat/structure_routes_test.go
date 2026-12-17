package chat

import (
	"encoding/json"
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

// A seat host without the roster structure (Tether v2 serves no /agencies) answers the page's one
// read with an explicit "not supported", never a 404 the browser logs on every load. Only that
// read is rewritten: other 404s, other methods and a host that has the structure pass through.
func TestStructureReadOnAHostWithoutItIsExplicit(t *testing.T) {
	var mu sync.Mutex
	status := http.StatusNotFound
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		defer mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/agencies" && r.Method == http.MethodGet && status == http.StatusOK {
			_, _ = w.Write([]byte(`{"agencies":[{"id":"agy_1","name":"Org"}]}`))
			return
		}
		w.Header().Set("Set-Cookie", "host=session; Path=/")
		w.Header().Set("Clear-Site-Data", `"cookies"`)
		w.WriteHeader(status)
		_, _ = w.Write([]byte(`{"code":"not_found","message":"no route for ` + r.URL.Path + `"}`))
	}))
	t.Cleanup(srv.Close)
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, srv.URL)
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")

	for _, code := range []int{http.StatusNotFound, http.StatusMethodNotAllowed, http.StatusNotImplemented} {
		mu.Lock()
		status = code
		mu.Unlock()
		got, body := h.Do("GET", "/h/agencies", "")
		var out struct {
			Agencies  []any `json:"agencies"`
			Supported *bool `json:"supported"`
		}
		if got != http.StatusOK || json.Unmarshal([]byte(body), &out) != nil || out.Agencies == nil || len(out.Agencies) != 0 || out.Supported == nil || *out.Supported {
			t.Fatalf("upstream %d: got %d %s", code, got, body)
		}
	}
	// The synthesized answer carries none of the host's cookies or site-data clearing.
	mu.Lock()
	status = http.StatusNotFound
	mu.Unlock()
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, httptest.NewRequest("GET", "/api/m/chat/h/agencies", nil))
	if rec.Code != http.StatusOK || rec.Header().Get("Set-Cookie") != "" || rec.Header().Get("Clear-Site-Data") != "" {
		t.Fatalf("synthesized answer: %d %v", rec.Code, rec.Header())
	}
	// Other reads of a host that lacks them are still the host's answer.
	if got, _ := h.Do("GET", "/h/seats", ""); got != http.StatusNotFound {
		t.Fatalf("seats: %d", got)
	}
	if got, _ := h.Do("POST", "/h/agencies", `{"name":"x"}`); got != http.StatusNotFound {
		t.Fatalf("POST agencies: %d", got)
	}
	// A host that has the structure answers as it always did.
	mu.Lock()
	status = http.StatusOK
	mu.Unlock()
	if got, body := h.Do("GET", "/h/agencies", ""); got != http.StatusOK || !strings.Contains(body, `"agy_1"`) || strings.Contains(body, "supported") {
		t.Fatalf("host with org: %d %s", got, body)
	}
}
