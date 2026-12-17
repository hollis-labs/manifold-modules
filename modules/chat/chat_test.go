package chat

import (
	"bufio"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/hollis-labs/surface/module/moduletest"
)

func TestProxyAddsTokenAndStreams(t *testing.T) {
	var gotAuth, gotPath, gotQuery, gotCookie string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth, gotPath, gotQuery, gotCookie = r.Header.Get("Authorization"), r.URL.Path, r.URL.RawQuery, r.Header.Get("Cookie")
		if strings.HasSuffix(r.URL.Path, "/events") {
			w.Header().Set("Content-Type", "text/event-stream")
			w.(http.Flusher).Flush()
			_, _ = w.Write([]byte("id: 1\ndata: {\"verb\":\"run.start\"}\n\n"))
			w.(http.Flusher).Flush()
			return
		}
		_, _ = w.Write([]byte(`{"host":"x","seats":[]}`))
	}))
	defer upstream.Close()
	tok := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(tok, []byte("s3cret\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	_ = h.Settings.Set(ctx, settingURL, upstream.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, tok)

	req := httptest.NewRequest("GET", "/api/m/chat/h/seats", nil)
	req.Header.Set("Cookie", "session=abc")
	req.Header.Set("Authorization", "Bearer browser")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != 200 || gotPath != "/seats" || gotAuth != "Bearer s3cret" || gotCookie != "" {
		t.Fatalf("code=%d path=%q auth=%q cookie=%q body=%s", rec.Code, gotPath, gotAuth, gotCookie, rec.Body)
	}

	srv := httptest.NewServer(h)
	defer srv.Close()
	resp, err := http.Get(srv.URL + "/api/m/chat/h/chat/v1/conversations/c1/events?attachment=a1&after=0")
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	line, _ := bufio.NewReader(resp.Body).ReadString('\n')
	if gotPath != "/chat/v1/conversations/c1/events" || gotQuery != "attachment=a1&after=0" || !strings.HasPrefix(line, "id: 1") {
		t.Fatalf("path=%q query=%q first line=%q", gotPath, gotQuery, line)
	}

	if code, _ := h.Do("GET", "/h/../etc", ""); code < 300 || (code >= 400 && code != http.StatusBadRequest) {
		t.Errorf("traversal reached the proxy: %d", code) // the mux cleans it (307) or the proxy refuses (400)
	}
}

func TestStatusUnreachable(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, "http://127.0.0.1:1")
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")
	code, body := h.Do("GET", "/status", "")
	if code != 200 || !strings.Contains(body, `"reachable":false`) {
		t.Fatalf("%d %s", code, body)
	}
}

// Refusals happen before credential loading and never reach a privileged host.
func TestProxyRefusesServerAndUnknownRoutes(t *testing.T) {
	var calls atomic.Int32
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		calls.Add(1)
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, upstream.URL)
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")
	for _, request := range []struct{ method, path string }{
		{"PATCH", "/seats/seat"}, {"PUT", "/policy"}, {"POST", "/replays"}, {"POST", "/policy"},
		{"GET", "/replays"}, {"DELETE", "/decisions/d1"}, {"POST", "/decisions"},
		{"POST", "/mcp/s/session"}, {"GET", "/unknown"}, {"GET", "/sessions/s1/new-admin-route"},
		{"PUT", "/%70olicy"}, {"POST", "/%72eplays"}, {"GET", "/policy%2feffective/extra"},
		{"POST", "/chat/v1/conversations/c1/new-admin-route"}, {"HEAD", "/policy"},
		// The retired global approvals queue: the page reads each conversation instead.
		{"GET", "/approvals"}, {"POST", "/approvals/answer"},
	} {
		t.Run(request.method+request.path, func(t *testing.T) {
			code, body := h.Do(request.method, "/h"+request.path, "")
			if code != http.StatusNotFound || !strings.Contains(body, `"code":"not_proxied"`) {
				t.Fatalf("code=%d body=%s", code, body)
			}
		})
	}
	if calls.Load() != 0 {
		t.Fatalf("refused requests reached upstream: %d", calls.Load())
	}
	// Even an unavailable host must not turn a server-only request into a proxy attempt.
	_ = h.Settings.Set(t.Context(), settingKeyFile, filepath.Join(t.TempDir(), "absent"))
	code, _ := h.Do("PUT", "/h/policy", "")
	if code != http.StatusNotFound {
		t.Fatalf("credentials read before route refusal: %d", code)
	}
}

func TestProxyPreservesBrowserOperationsAndDecisionStream(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Adopt-Writer") != "" || r.Header.Get("X-HTTP-Method-Override") != "" {
			t.Error("server control header reached upstream")
		}
		if r.URL.Path == "/decisions/events" {
			if r.Header.Get("Last-Event-ID") != "41" || r.URL.Query().Get("after") != "41" {
				t.Error("lost event cursor")
			}
			w.Header().Set("Content-Type", "text/event-stream")
			_, _ = w.Write([]byte("id: 42\nevent: pipeline.event\ndata: {}\n\n"))
			w.(http.Flusher).Flush()
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	_ = h.Settings.Set(t.Context(), settingURL, upstream.URL)
	_ = h.Settings.Set(t.Context(), settingKeyFile, "")
	for _, request := range []struct{ method, path string }{
		{"GET", "/seats"}, {"POST", "/seats/seat/sessions"}, {"POST", "/seats/seat/send"},
		{"GET", "/grants"}, {"DELETE", "/seats/seat/grants/tool"},
		{"POST", "/sessions/s1/restart"}, {"POST", "/sessions/s1/restore"}, {"PATCH", "/sessions/s1"},
		{"DELETE", "/sessions/s1/queue/q1"}, {"GET", "/sessions/s1/usage"},
		{"POST", "/chat/v1/conversations/c1/attachments"}, {"POST", "/chat/v1/conversations/c1/lease/takeover"},
		{"DELETE", "/chat/v1/conversations/c1/attachments/a1"}, {"GET", "/chat/v1/conversations/c1"},
		{"POST", "/chat/v1/conversations/c1/turns"}, {"POST", "/chat/v1/conversations/c1/approvals/a1"},
		{"POST", "/chat/v1/conversations/c1/runs/r1/cancel"},
		{"GET", "/decisions?seat=seat"}, {"GET", "/decisions/d1"}, {"GET", "/decisions/export"},
		{"POST", "/decisions/d1/feedback"}, {"GET", "/policy"}, {"GET", "/policy/effective"}, {"GET", "/denials"},
	} {
		code, body := h.Do(request.method, "/h"+request.path, "")
		if code != http.StatusNoContent {
			t.Errorf("%s %s: %d %s", request.method, request.path, code, body)
		}
	}
	req := httptest.NewRequest("GET", "/api/m/chat/h/decisions/events?after=41", nil)
	req.Header.Set("Last-Event-ID", "41")
	req.Header.Set("X-Adopt-Writer", "true")
	req.Header.Set("X-HTTP-Method-Override", "PUT")
	rec := httptest.NewRecorder()
	h.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK || !rec.Flushed || !strings.Contains(rec.Body.String(), "id: 42") {
		t.Fatalf("decision stream not forwarded: %d %s", rec.Code, rec.Body)
	}
}

// A copy of the app that was never pointed at a seat host reaches none: with the settings
// unset, status says chat is not configured and the proxy sends nothing anywhere.
func TestUnsetSeatHostIsNotConfigured(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	code, body := h.Do("GET", "/status", "")
	if code != http.StatusOK || !strings.Contains(body, `"configured":false`) {
		t.Fatalf("status with nothing set: %d %s", code, body)
	}
	req := httptest.NewRequest("GET", "/api/m/chat/h/seats", nil)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code < 400 {
		t.Fatalf("proxy with nothing set: %d %s", w.Code, w.Body.String())
	}
}
