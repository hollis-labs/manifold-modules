package profiles

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/cerberus"
)

func TestCerberusBackendSelection(t *testing.T) {
	ctx := t.Context()
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer fixture" {
			t.Error("missing binding credential")
		}
		switch r.Method + " " + r.URL.Path {
		case "GET /api/hosts":
			fmt.Fprint(w, `[{"host":{"name":"worker"},"state":"online","stale":false}]`)
		case "GET /api/resources":
			fmt.Fprint(w, `[]`)
		case "PATCH /api/hosts/worker":
			var body struct {
				Patch map[string]string `json:"patch"`
			}
			if r.Header.Get("If-Match") != "rev" || json.NewDecoder(r.Body).Decode(&body) != nil || body.Patch["role"] != "build" {
				t.Error("bad conditional update")
			}
			if r.URL.Query().Get("conflict") != "" {
				http.Error(w, "private details", 409)
				return
			}
			fmt.Fprint(w, `{"ok":true}`)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL.Path)
		}
	}))
	defer srv.Close()
	t.Setenv("TEST_URL", srv.URL)
	t.Setenv("ACCESS", "fixture")
	cfg := Config{Provider: "cerberus", Version: connect.CatalogVersion, URLVar: "TEST_URL", TokenVar: "ACCESS", TTL: "1m", Sources: []string{"cerberus.hosts", "cerberus.resources"}}
	var m Manager
	defer m.Close()
	apply := func() {
		t.Helper()
		if _, err := m.Apply(ctx, "test", cfg, connect.Policy{}); err != nil {
			t.Fatal(err)
		}
	}
	apply()
	if err := m.UseCerberus("test", func(*cerberus.Client) error { return nil }); !errors.Is(err, connect.ErrDenied) {
		t.Fatal(err)
	}
	cfg.CerberusOperations = []cerberus.Operation{cerberus.PatchHostsByName}
	apply()
	check := func(state string) {
		t.Helper()
		err := m.Use("test", func(r *connect.Registry) error {
			for _, name := range cfg.Sources {
				s, err := r.Lookup(name)
				if err != nil {
					return err
				}
				page, err := s.Read(ctx, connect.Query{Limit: 1}, false)
				if err != nil {
					return err
				}
				if page.State != state {
					return fmt.Errorf("%s: got %s, want %s", name, page.State, state)
				}
			}
			return nil
		})
		if err != nil {
			t.Fatal(err)
		}
	}
	check("cached")
	for _, conflict := range []bool{false, true} {
		err := m.UseCerberus("test", func(c *cerberus.Client) error {
			req := cerberus.Request{Path: map[string]string{"name": "worker"}, IfMatch: "rev", Body: json.RawMessage(`{"patch":{"role":"build"}}`)}
			if conflict {
				req.Query = map[string][]string{"conflict": {"true"}}
			}
			var resp struct{ OK bool }
			err := c.Do(ctx, cerberus.PatchHostsByName, req, &resp)
			if conflict {
				var httpErr *connect.HTTPError
				if !errors.As(err, &httpErr) || httpErr.Status != 409 {
					t.Fatalf("expected conflict: %v", err)
				}
				return nil
			}
			if err == nil && !resp.OK {
				t.Error("expected JSON update result")
			}
			return err
		})
		if err != nil {
			t.Fatal(err)
		}
		check("fresh")
		check("cached")
	}
	m.Remove("test")
	if err := m.UseCerberus("test", nil); !errors.Is(err, ErrInactive) {
		t.Fatal(err)
	}
}

func TestCerberusOperationValidation(t *testing.T) {
	c := Config{Provider: "cerberus", Version: connect.CatalogVersion, URLVar: "BASE", LocalKeyRef: "KEY", Audience: "cerberus", PairScopes: []string{"cerberus.read"}}
	for _, ops := range [][]cerberus.Operation{{cerberus.DeleteHostsByName}, {cerberus.GetHosts, cerberus.GetHosts}, {"POST /other"}, {}} {
		c.CerberusOperations = ops
		if c.Validate(connect.Policy{}) == nil {
			t.Error("accepted invalid or unpaired operation")
		}
	}
	c.CerberusOperations = []cerberus.Operation{cerberus.GetHosts}
	if err := c.Validate(connect.Policy{}); err != nil {
		t.Fatal(err)
	}
	c.Provider = "registry"
	if c.Validate(connect.Policy{}) == nil {
		t.Fatal("accepted cross-provider operation")
	}
}

func TestCerberusTokenScopes(t *testing.T) {
	cfg := Config{Version: connect.CatalogVersion, Provider: "cerberus", URLVar: "API_URL",
		CerberusOperations: []cerberus.Operation{cerberus.PatchHostsByName},
		Warden:             &WardenConfig{URLVar: "WARDEN_URL", ParentFileVar: "APP_PARENT_FILE", Audience: "cerberus", Scopes: []string{"cerberus.read"}}}
	if cfg.Validate(connect.Policy{}) == nil {
		t.Fatal("admin operation with read-only Warden token")
	}
	cfg.Warden = nil
	cfg.LocalKeyRef, cfg.Audience = "KEY_FILE", "cerberus"
	cfg.PairScopes = []string{"cerberus.admin", "cerberus.read"}
	cfg.SubstrateToken = &SubstrateTokenConfig{Scopes: []string{"cerberus.read"}}
	if cfg.Validate(connect.Policy{}) == nil {
		t.Fatal("admin operation with downscoped token")
	}
	cfg.CerberusOperations = []cerberus.Operation{cerberus.GetHosts}
	if err := cfg.Validate(connect.Policy{}); err != nil {
		t.Fatal(err)
	}
}
