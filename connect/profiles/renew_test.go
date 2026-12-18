package profiles

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

func TestRenewalAndIsolation(t *testing.T) {
	now := time.Now()
	mint := func(_ context.Context, base string) (AccessToken, error) {
		if base != "https://example.invalid/api" {
			t.Error("wrong mount")
		}
		return AccessToken{Value: "session", ExpiresAt: now.Add(10 * time.Second)}, nil
	}
	tr := &renewingTransport{base: "https://example.invalid/api", now: func() time.Time { return now }, mint: mint}
	first, err := tr.token(t.Context())
	if err != nil {
		t.Fatal(err)
	}
	now = now.Add(7 * time.Second)
	if tok, err := tr.token(t.Context()); err != nil || tok != first {
		t.Fatal("early refresh", err)
	}
	now = now.Add(2 * time.Second)
	if tok, err := tr.token(t.Context()); err != nil || tok == first {
		t.Fatal("no advance refresh", err)
	}
	now = now.Add(time.Minute)
	tr.mint = func(context.Context, string) (AccessToken, error) {
		return AccessToken{}, errors.New("private issuer diagnostics")
	}
	if tok, err := tr.token(t.Context()); tok != nil || !errors.Is(err, connect.ErrDenied) || strings.Contains(err.Error(), "private") {
		t.Fatal("unsafe refresh failure")
	}
	tr.mint = func(context.Context, string) (AccessToken, error) {
		return AccessToken{Value: "expired", ExpiresAt: now}, nil
	}
	if tok, err := tr.token(t.Context()); tok != nil || !errors.Is(err, connect.ErrDenied) {
		t.Fatal("accepted expired token")
	}
}

func TestConcurrentRenewal(t *testing.T) {
	started, finish := make(chan struct{}), make(chan struct{})
	var calls atomic.Int32
	tr := &renewingTransport{now: time.Now, mint: func(context.Context, string) (AccessToken, error) {
		if calls.Add(1) == 1 {
			close(started)
		}
		<-finish
		return AccessToken{Value: "fresh", ExpiresAt: time.Now().Add(time.Minute)}, nil
	}}
	var wg sync.WaitGroup
	for range 16 {
		wg.Go(func() {
			tok, err := tr.token(t.Context())
			if err != nil || tok.Value != "fresh" {
				t.Error("renewal failed", err)
			}
		})
	}
	<-started
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := tr.token(ctx); !errors.Is(err, context.Canceled) {
		t.Error("canceled waiter", err)
	}
	close(finish)
	wg.Wait()
	if calls.Load() != 1 {
		t.Fatal("overlapping callers minted independently")
	}
}

func TestRenewalHTTPBoundaries(t *testing.T) {
	for _, tc := range []struct {
		method string
		status int
		replay bool
	}{
		{"GET", 401, true}, {"GET", 403, false}, {"POST", 401, false}, {"PATCH", 401, false}, {"DELETE", 401, false}, {"GET", 307, false},
	} {
		t.Run(fmt.Sprint(tc.method, tc.status), func(t *testing.T) {
			var requests, mints atomic.Int32
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Method != tc.method || r.URL.Path != "/api" {
					t.Error("redirect or verb changed")
				}
				n := requests.Add(1)
				if n == 1 && r.Header.Get("Authorization") != "Bearer session-1" {
					t.Error("initial credential")
				}
				if n == 2 && r.Header.Get("Authorization") != "Bearer session-2" {
					t.Error("stale retry")
				}
				if tc.status == 307 {
					w.Header().Set("Location", "/other")
				}
				w.WriteHeader(tc.status)
			}))
			defer srv.Close()
			client := httpClient()
			client.Transport = &renewingTransport{base: srv.URL, now: time.Now, mint: func(context.Context, string) (AccessToken, error) {
				return AccessToken{Value: fmt.Sprintf("session-%d", mints.Add(1)), ExpiresAt: time.Now().Add(time.Minute)}, nil
			}}
			req, err := http.NewRequestWithContext(t.Context(), tc.method, srv.URL+"/api", nil)
			if err != nil {
				t.Fatal(err)
			}
			resp, err := client.Do(req)
			if err != nil {
				t.Fatal(err)
			}
			resp.Body.Close()
			expected := int32(1)
			if tc.replay {
				expected++
			}
			if resp.StatusCode != tc.status || requests.Load() != expected || mints.Load() != expected {
				t.Fatal("unexpected retry behavior")
			}
		})
	}
}

func TestCredentialConfig(t *testing.T) {
	c := Config{Provider: "registry", Version: connect.CatalogVersion, URLVar: "REGISTRY_URL", Warden: &WardenConfig{
		URLVar: "AUTH_URL", ParentFileVar: "PARENT", Audience: "registry", Scopes: []string{"registry.read"},
	}}
	if err := c.Validate(connect.Policy{}); err != nil {
		t.Fatal(err)
	}
	for _, change := range []func(*Config){
		func(c *Config) { c.TokenFileVar = "OTHER" },
		func(c *Config) { c.LocalKeyRef = "OTHER" },
		func(c *Config) { c.Audience = "other" },
		func(c *Config) { c.Warden.Scopes = nil },
		func(c *Config) { c.Warden.Scopes = []string{"registry.*"} },
		func(c *Config) { c.Warden.Scopes = []string{"registry.read", "registry.read"} },
		func(c *Config) { c.Warden.TTL = "200ms" },
		func(c *Config) { c.Warden.ParentFileVar = "bad/name" },
		func(c *Config) {
			c.TokenSource = func(context.Context, string) (AccessToken, error) { panic("unexpected mint") }
		},
	} {
		copy := c
		w := *c.Warden
		copy.Warden = &w
		change(&copy)
		if copy.Validate(connect.Policy{}) == nil {
			t.Fatal("invalid profile accepted")
		}
	}
	t.Setenv("REGISTRY_URL", "http://insecure.invalid")
	t.Setenv("AUTH_URL", "https://example.invalid")
	t.Setenv("PARENT", "missing")
	if _, err := c.Open(t.Context(), connect.Policy{}); err == nil {
		t.Fatal("insecure provider")
	}
	t.Setenv("REGISTRY_URL", "https://example.invalid")
	t.Setenv("AUTH_URL", "http://insecure.invalid")
	if _, err := c.Open(t.Context(), connect.Policy{}); err == nil {
		t.Fatal("insecure issuer")
	}
}

func TestRejectedBearerEvictsCachedResults(t *testing.T) {
	for _, failure := range []string{"mint", "provider"} {
		t.Run(failure, func(t *testing.T) {
			var rejected atomic.Bool
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !rejected.Load() {
					fmt.Fprint(w, `{"records":[],"has_more":false}`)
				} else if r.Header.Get("Authorization") == "Bearer initial" {
					w.WriteHeader(http.StatusUnauthorized)
				} else {
					w.WriteHeader(http.StatusServiceUnavailable)
				}
			}))
			defer srv.Close()
			t.Setenv("RECORDS_URL", srv.URL)
			c := Config{Version: connect.CatalogVersion, Provider: "registry", URLVar: "RECORDS_URL", TTL: "1h", Stale: "1h",
				TokenSource: func(context.Context, string) (AccessToken, error) {
					if !rejected.Load() {
						return AccessToken{Value: "initial", ExpiresAt: time.Now().Add(time.Hour)}, nil
					}
					if failure == "mint" {
						return AccessToken{}, connect.ErrUnavailable
					}
					return AccessToken{Value: "replacement", ExpiresAt: time.Now().Add(time.Hour)}, nil
				}}
			conn, err := c.Open(t.Context(), connect.Policy{})
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			source, err := conn.Lookup("registry.records")
			if err != nil {
				t.Fatal(err)
			}
			if _, err = source.Read(t.Context(), connect.Query{}, false); err != nil {
				t.Fatal(err)
			}
			rejected.Store(true)
			if _, err = source.Read(t.Context(), connect.Query{}, true); !errors.Is(err, connect.ErrDenied) {
				t.Fatal("lost denial", err)
			}
			if _, err = source.Read(t.Context(), connect.Query{}, false); err == nil {
				t.Fatal("served cached result after denial")
			}
		})
	}
}

func TestSubstrateConstraints(t *testing.T) {
	cfg := Config{Version: connect.CatalogVersion, Provider: "registry", URLVar: "REGISTRY_URL",
		LocalKeyRef: "REGISTRY_FILE", Audience: "registry", PairScopes: []string{"registry.read"},
		SubstrateToken: &SubstrateTokenConfig{Scopes: []string{"registry.write"}}}
	if cfg.Validate(connect.Policy{}) == nil {
		t.Fatal("accepted scope outside pairing")
	}
	cfg.SubstrateToken.Scopes = []string{"registry.read"}
	if err := cfg.Validate(connect.Policy{}); err != nil {
		t.Fatal(err)
	}
	cfg.Audience = ""
	if cfg.Validate(connect.Policy{}) == nil {
		t.Fatal("accepted an unspecified audience")
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/svc/api/token" || r.Header.Get("Authorization") != "Bearer parent" {
			t.Error("wrong token mount or key")
		}
		fmt.Fprint(w, `{"token":"bad","token_type":"Bearer","audience":"other","scopes":["registry.read"],"expires_at":"2099-01-01T00:00:00Z"}`)
	}))
	defer srv.Close()
	source := cfg.SubstrateToken.source("parent", "registry")
	if _, err := source(t.Context(), srv.URL+"/svc"); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("accepted wrong audience", err)
	}
}
