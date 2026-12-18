package main

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

const addr = "127.0.0.1:8743"

func providers(t *testing.T) map[string]profiles.Config {
	t.Helper()
	s := demo.New()
	t.Cleanup(s.Close)
	t.Setenv("TEST_URL", s.URL)
	cfg := map[string]profiles.Config{}
	for name := range sources {
		cfg[name] = profiles.Config{Version: connect.CatalogVersion, Provider: name, URLVar: "TEST_URL"}
	}
	return cfg
}

func start(t *testing.T, cfg map[string]profiles.Config, dir string) http.Handler {
	t.Helper()
	a, err := newApp(cfg, dir, false)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(a.close)
	return a.handler(addr, http.NotFoundHandler())
}

type result struct {
	Revision string
	Editable bool
	TTL      string
	Data     struct {
		Rows  []struct{ ID, Title, Status string }
		State string
	}
}

func call(t *testing.T, h http.Handler, path string, in any, want int) result {
	t.Helper()
	verb := "GET"
	var payload []byte
	if in != nil {
		verb = "POST"
		var err error
		payload, err = json.Marshal(in)
		if err != nil {
			t.Fatal(err)
		}
	}
	req := httptest.NewRequest(verb, "http://"+addr+path, strings.NewReader(string(payload)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", "http://"+addr)
	w := httptest.NewRecorder()
	h.ServeHTTP(w, req)
	if w.Code != want || w.Header().Get("Cache-Control") != "no-store" || strings.Contains(w.Body.String(), "hidden-detail") {
		t.Fatalf("%s: %d %s", path, w.Code, w.Body.String())
	}
	var out result
	if want == 200 {
		if err := json.Unmarshal(w.Body.Bytes(), &out); err != nil {
			t.Fatal(err)
		}
	}
	return out
}

func TestControlEdits(t *testing.T) {
	cfg := providers(t)
	c := cfg["torque"]
	c.LocalKeyRef = "taskKey"
	c.KeySource = func(context.Context, string, string) (string, error) { return "hidden-detail", nil }
	cfg["torque"] = c
	h := start(t, cfg, "")
	const tasks = "/api/data/torque"
	initial := call(t, h, tasks, nil, 200)
	if !initial.Editable {
		t.Fatal("missing local-key operations")
	}
	original := initial.Data.Rows[0]
	detail := tasks + "?id=" + original.ID
	call(t, h, detail, nil, 200)
	rename := edit{initial.Revision, "rename", original.ID, original.Title, "New title"}
	call(t, h, "/api/tasks", rename, 200)
	call(t, h, "/api/tasks", rename, 409)
	if call(t, h, tasks, nil, 200).Data.Rows[0].Title != rename.Value || call(t, h, detail, nil, 200).Data.Rows[0].Title != rename.Value {
		t.Fatal("cached task survived rename")
	}
	transition := edit{initial.Revision, "transition", original.ID, original.Status, "done"}
	call(t, h, "/api/tasks", transition, 200)
	if call(t, h, detail, nil, 200).Data.Rows[0].Status != "done" {
		t.Fatal("transition did not take effect")
	}
	call(t, h, "/api/tasks", edit{initial.Revision, "delete", original.ID, "", "x"}, 400)
}

func TestControlSettingsAndRecovery(t *testing.T) {
	dir := t.TempDir()
	cfg := providers(t)
	h := start(t, cfg, dir)
	const tasks = "/api/data/torque"
	const settingsPath = "/api/settings/torque"
	p := call(t, h, tasks, nil, 200)
	if p.Editable {
		t.Fatal("unexpected write capability")
	}
	call(t, h, "/api/tasks", edit{p.Revision, "rename", "a", "b", "c"}, 403)
	call(t, h, settingsPath, settings{p.Revision, "-1m"}, 400)
	call(t, h, settingsPath, settings{p.Revision, "0s"}, 200)
	call(t, h, settingsPath, settings{p.Revision, "1h"}, 409)
	call(t, h, "/api/data/reporting", nil, 200)

	unavailable := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		http.Error(w, "hidden-detail", 503)
	}))
	defer unavailable.Close()
	t.Setenv("DOWN_URL", unavailable.URL)
	c := cfg["reporting"]
	c.URLVar = "DOWN_URL"
	cfg["reporting"] = c
	h = start(t, cfg, dir)
	call(t, h, "/api/data/reporting", nil, 502)
	call(t, h, "/api/data/cerberus?id=demo-reports", nil, 200)
	call(t, h, tasks, nil, 200)
	if after := call(t, h, tasks, nil, 200); after.TTL != "0s" || after.Data.State != "fresh" {
		t.Fatal("cache override lost", after)
	}
	t.Setenv("DOWN_URL", os.Getenv("TEST_URL"))
	call(t, h, "/api/data/reporting", nil, 200)
}

func TestControlRequestBoundary(t *testing.T) {
	cfg := providers(t)
	delete(cfg, "cerberus")
	h := start(t, cfg, "")
	call(t, h, "/api/data/cerberus", nil, 404)
	call(t, h, "/api/settings/torque", map[string]string{"url": "external"}, 400)
	for _, test := range []struct{ host, origin, contentType string }{
		{"example.org", "http://" + addr, "application/json"},
		{addr, "https://example.org", "application/json"},
		{addr, "http://" + addr, "text/plain"},
	} {
		w := httptest.NewRecorder()
		req := httptest.NewRequest("POST", "http://"+test.host+"/api/tasks", nil)
		req.Header.Set("Origin", test.origin)
		req.Header.Set("Content-Type", test.contentType)
		h.ServeHTTP(w, req)
		if w.Code != 403 {
			t.Fatalf("request passed boundary: %v", test)
		}
	}
}
