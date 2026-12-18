package profiles

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
)

func TestDiscoveryKeepsConfiguredMount(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {
		t.Error("followed advertised URL or redirect")
	}))
	defer other.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("GET /svc/.well-known/service.json", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("credential on discovery")
		}
		fmt.Fprintf(w, `{"name":"tasks","audience":"work","base_url":"%[1]s","public_url":"%[1]s","openapi":"%[1]s/openapi","scopes":[{"id":"read","description":"List","default":false}]}`, other.URL)
	})
	mux.HandleFunc("GET /svc/api/v1/tasks", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer selected" || r.URL.Query().Get("limit") != "1" {
			t.Error("expected bounded authenticated probe")
		}
		fmt.Fprint(w, `{"items":[]}`)
	})
	mux.HandleFunc("GET /redirect/.well-known/service.json", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, other.URL, http.StatusFound)
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	t.Setenv("HUB", srv.URL+"/svc/")
	t.Setenv("TOKEN", "selected")
	c := Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "HUB", TokenVar: "TOKEN", Audience: "work"}
	var m Manager
	defer m.Close()
	if _, err := m.Apply(t.Context(), "hub", c, connect.Policy{}); err != nil {
		t.Fatal(err)
	}
	c.Audience = "different"
	if _, err := c.Open(t.Context(), connect.Policy{}); err == nil {
		t.Fatal("accepted mismatched audience")
	}
	if _, err := Discover(t.Context(), srv.URL+"/redirect"); err == nil {
		t.Fatal("accepted redirect")
	}
}

func TestDiscoverOutcomes(t *testing.T) {
	for _, tc := range []struct {
		name         string
		code         int
		body, status string
	}{
		{"missing", 404, "", "not_found"},
		{"fallback", 200, "  <!doctype html><title>Portal</title>", "html"},
		{"auth", 401, "", ""},
		{"malformed", 200, "{", ""},
		{"partial", 200, `{"name":"svc","audience":"work"}`, ""},
		{"oversize", 200, strings.Repeat("a", 1<<20+1), ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.WriteHeader(tc.code)
				fmt.Fprint(w, tc.body)
			}))
			defer srv.Close()
			d, err := Discover(t.Context(), srv.URL)
			if tc.code == 401 && !errors.Is(err, connect.ErrDenied) {
				t.Fatal("expected access error", err)
			}
			if (tc.status == "") != (err != nil) || d.Status != tc.status || d.Service != nil {
				t.Fatal(d, err)
			}
		})
	}
}
