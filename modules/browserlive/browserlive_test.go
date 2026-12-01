package browserlive

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

const session = "/sessions/agent/task/12345678-1234-4123-8123-123456789abc"
const surfacePath = "/api/m/browserlive" + session
const servicePath = "/v1/browser" + "/agent/task/12345678-1234-4123-8123-123456789abc"
const operator = "test-operator-token-for-browser-viewer"

var owner = module.User{ID: "owner1", Kind: "user", Role: "owner"}

func config(t *testing.T, origin string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "operator")
	if err := os.WriteFile(path, []byte(operator+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv("SURFACE_BROWSERLIVE_SERVICE_URL", origin)
	t.Setenv("SURFACE_BROWSERLIVE_OPERATOR_TOKEN_FILE", path)
	return path
}

func request(ctx context.Context, method, path, body, lease string) *http.Request {
	r, err := http.NewRequestWithContext(ctx, method, path, strings.NewReader(body))
	if err != nil {
		panic(err)
	}
	r.Header.Set("X-Requested-With", "XMLHttpRequest")
	r.Header.Set("Sec-Fetch-Site", "same-origin")
	r.Header.Set("Content-Type", "application/json")
	r.Header.Set("X-Browser-Viewer", lease)
	return r
}

func TestViewerAuthorizationAndRoutes(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	config(t, "http://127.0.0.1:1")
	for _, test := range []struct {
		name, method, path, site string
		user                     module.User
		status                   int
	}{
		{"signed out", "GET", "/stream", "same-origin", module.User{}, 403},
		{"service key", "GET", "/stream", "same-origin", module.User{ID: "key", Kind: "service", Scopes: []string{"*"}}, 403},
		{"admin", "POST", "/takeover", "same-origin", module.User{ID: "user2", Kind: "user", Role: "admin"}, 403},
		{"cross origin read", "GET", "/stream", "cross-site", owner, 403},
		{"cross origin write", "POST", "/takeover", "same-site", owner, 403},
		{"absent fetch metadata", "GET", "/stream", "", owner, 403},
		{"publish is private", "POST", "/publish", "same-origin", owner, 404},
		{"HEAD stream", "HEAD", "/stream", "same-origin", owner, 405},
		{"wrong method", "GET", "/takeover", "same-origin", owner, 405},
		{"query rejected", "GET", "/stream?target=other", "same-origin", owner, 400},
		{"no stream", "POST", "/input", "same-origin", owner, 409},
	} {
		t.Run(test.name, func(t *testing.T) {
			r := request(context.Background(), test.method, surfacePath+test.path, "", "")
			r.Header.Set("Sec-Fetch-Site", test.site)
			if test.user.ID != "" {
				r = r.WithContext(module.WithUser(r.Context(), test.user))
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, r)
			if w.Code != test.status {
				t.Fatalf("status %d, want %d: %s", w.Code, test.status, w.Body.String())
			}
		})
	}
	for _, path := range []string{
		strings.Replace(surfacePath, "/agent/", "/%2e%2e%2fagent/", 1),
		strings.Replace(surfacePath, "12345678-1234-4123-8123-123456789abc", "invalid", 1),
	} {
		r := request(module.WithUser(context.Background(), owner), "GET", path+"/stream", "", "")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != http.StatusBadRequest {
			t.Errorf("%s returned %d", path, w.Code)
		}
	}
}

func TestViewerTakeoverAndCleanup(t *testing.T) {
	takeoverAndCleanup(t, func(r *http.Request) *http.Request { return r.WithContext(module.WithUser(r.Context(), owner)) })
}

// An app with auth off and the deployer's opt-in: its implicit owner (no user on the request)
// connects view-only, takes control, sends input and releases, as the signed-in owner does.
func TestImplicitOwnerWithOptIn(t *testing.T) {
	t.Setenv(allowUnauthenticatedOwner, "1")
	takeoverAndCleanup(t, func(r *http.Request) *http.Request { return r })
}

// Without the opt-in an auth-off request is refused (as today); with it, a request
// that is not same-origin, or a signed-in caller who is not the owner, is still refused.
func TestImplicitOwnerNeedsOptInAndSameOrigin(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	config(t, "http://127.0.0.1:1")
	try := func(site string, user module.User) int {
		r := request(context.Background(), "GET", surfacePath+"/stream", "", "")
		r.Header.Set("Sec-Fetch-Site", site)
		if user.ID != "" {
			r = r.WithContext(module.WithUser(r.Context(), user))
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		return w.Code
	}
	if got := try("same-origin", module.User{}); got != 403 {
		t.Fatalf("auth off without the opt-in: %d, want 403", got)
	}
	t.Setenv(allowUnauthenticatedOwner, "1")
	for _, c := range []struct {
		name, site string
		user       module.User
	}{
		{"cross site", "cross-site", module.User{}},
		{"same site", "same-site", module.User{}},
		{"no fetch metadata", "", module.User{}},
		{"signed-in admin", "same-origin", module.User{ID: "user2", Kind: "user", Role: "admin"}},
		{"service key", "same-origin", module.User{ID: "key", Kind: "service", Scopes: []string{"*"}}},
	} {
		if got := try(c.site, c.user); got != 403 {
			t.Errorf("%s with the opt-in: %d, want 403", c.name, got)
		}
	}
	for _, v := range []string{"true", "yes", "0", ""} {
		t.Setenv(allowUnauthenticatedOwner, v)
		if got := try("same-origin", module.User{}); got != 403 {
			t.Errorf("opt-in %q: %d, want 403 (only \"1\" opts in)", v, got)
		}
	}
}

func takeoverAndCleanup(t *testing.T, as func(*http.Request) *http.Request) {
	const viewport = "event: viewport\ndata: {\"width\":1280,\"height\":800}\n\n"
	const frame = "event: frame\ndata: aGVsbG8=\n\n"
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	disconnected := make(chan struct{}, 2)
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer "+operator {
			t.Error("missing operator authentication")
			w.WriteHeader(http.StatusUnauthorized)
			return
		}
		for _, key := range []string{"Cookie", "X-Requested-With", "X-Browser-Viewer", "Sec-Fetch-Site"} {
			if r.Header.Get(key) != "" {
				t.Errorf("forwarded Surface header %s", key)
			}
		}
		w.Header().Set("Set-Cookie", "upstream=private")
		switch r.Method + " " + r.URL.Path {
		case "GET " + servicePath + "/stream":
			w.Header().Set("Content-Type", "text/event-stream")
			fmt.Fprint(w, viewport+frame)
			w.(http.Flusher).Flush()
			<-r.Context().Done()
			disconnected <- struct{}{}
		case "POST " + servicePath + "/input":
			body, _ := io.ReadAll(r.Body)
			if string(body) != `{"type":"key","key":"Enter"}` {
				t.Errorf("unexpected upstream input: %s", body)
			}
			fmt.Fprint(w, `{"ok":true}`)
		case "POST " + servicePath + "/takeover":
			body, _ := io.ReadAll(r.Body)
			if string(body) != `{"enabled":true}` && string(body) != `{"enabled":false}` {
				t.Errorf("unexpected takeover decision: %s", body)
			}
			fmt.Fprint(w, operator)
		default:
			t.Errorf("unexpected upstream request: %s %s", r.Method, r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer upstream.Close()
	config(t, upstream.URL)
	h := moduletest.Start(t, &mod{})
	surface := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		h.ServeHTTP(w, as(r))
	}))
	defer surface.Close()

	open := func() (*http.Response, context.CancelFunc) {
		t.Helper()
		streamCtx, stop := context.WithCancel(ctx)
		r := request(streamCtx, "GET", surface.URL+surfacePath+"/stream", "", "")
		r.Header.Set("Cookie", "session=private")
		res, err := surface.Client().Do(r)
		if err != nil {
			stop()
			t.Fatal(err)
		}
		return res, stop
	}
	post := func(operation, body, lease string, want int) {
		t.Helper()
		r := request(ctx, "POST", surface.URL+surfacePath+"/"+operation, body, lease)
		res, err := surface.Client().Do(r)
		if err != nil {
			t.Fatal(err)
		}
		defer res.Body.Close()
		got, _ := io.ReadAll(res.Body)
		if res.StatusCode != want || strings.Contains(string(got), operator) || res.Header.Get("Set-Cookie") != "" {
			t.Fatalf("%s returned %d, want %d: %s", operation, res.StatusCode, want, got)
		}
	}

	stream, stop := open()
	defer stop()
	defer stream.Body.Close()
	lease := stream.Header.Get("X-Browser-Viewer")
	if stream.StatusCode != 200 || lease == "" || lease == operator || stream.Header.Get("Set-Cookie") != "" {
		t.Fatalf("unexpected stream response: %d %v", stream.StatusCode, stream.Header)
	}
	got := make([]byte, len(viewport+frame))
	if _, err := io.ReadFull(stream.Body, got); err != nil || string(got) != viewport+frame {
		t.Fatalf("stream did not flush viewport and frame: %s, %v", got, err)
	}
	duplicate, stopDuplicate := open()
	_ = duplicate.Body.Close()
	stopDuplicate()
	if duplicate.StatusCode != 409 {
		t.Fatalf("duplicate viewer returned %d", duplicate.StatusCode)
	}

	const input = `{"type":"key","key":"Enter"}`
	post("input", input, lease, 409)
	post("takeover", `{"enabled":true}`, "stale", 409)
	post("takeover", `{"enabled":null}`, lease, 400)
	post("takeover", `{"enabled":true}`, lease, 204)
	post("input", input, lease, 204)
	post("takeover", `{"enabled":false}`, lease, 204)
	post("input", input, lease, 409)
	post("takeover", `{"enabled":true}`, lease, 204)
	stop()
	select {
	case <-disconnected:
	case <-ctx.Done():
		t.Fatal("disconnect did not close the service stream")
	}
	for {
		reopened, stopReopened := open()
		defer stopReopened()
		defer reopened.Body.Close()
		if reopened.StatusCode == 200 {
			newLease := reopened.Header.Get("X-Browser-Viewer")
			post("takeover", `{"enabled":true}`, lease, 409)
			post("input", input, newLease, 409)
			break
		}
		stopReopened()
		_ = reopened.Body.Close()
		if reopened.StatusCode != 409 || ctx.Err() != nil {
			t.Fatalf("reconnect returned %d", reopened.StatusCode)
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestNoRedirectOrCredentialDisclosure(t *testing.T) {
	var visited atomic.Bool
	destination := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		visited.Store(true)
	}))
	defer destination.Close()
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, destination.URL, http.StatusTemporaryRedirect)
	}))
	defer upstream.Close()
	path := config(t, upstream.URL)
	h := moduletest.Start(t, &mod{})
	r := request(module.WithUser(context.Background(), owner), "GET", surfacePath+"/stream", "", "")
	w := httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if visited.Load() || w.Code != 502 || w.Header().Get("Location") != "" || strings.Contains(w.Body.String(), operator) {
		t.Fatalf("unexpected redirect behavior: %d %v %s", w.Code, w.Header(), w.Body)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	w = httptest.NewRecorder()
	h.ServeHTTP(w, r)
	if w.Code != 502 || strings.Contains(w.Body.String(), path) {
		t.Fatalf("unexpected credential error: %d %s", w.Code, w.Body)
	}
}
