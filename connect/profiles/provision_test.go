package profiles

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
)

func taskConfig(t *testing.T) Config {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Header.Get("Authorization") {
		case "Bearer first", "Bearer rotated":
			fmt.Fprintf(w, `{"items":[{"id":"demo","title":"%s","priority":2,"status":"todo"}]}`, strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer "))
		default:
			w.WriteHeader(http.StatusUnauthorized)
		}
	}))
	t.Cleanup(srv.Close)
	t.Setenv("TASKS_URL", srv.URL)
	t.Setenv("ACCESS", "first")
	return Config{Provider: "torque", Version: connect.CatalogVersion, URLVar: "TASKS_URL", TokenVar: "ACCESS", TTL: "10m"}
}

func TestProvisionKeepsLastWorkingProfile(t *testing.T) {
	ctx := t.Context()
	cfg := taskConfig(t)
	dir := t.TempDir()
	path := filepath.Join(dir, "tasks.json")
	tokenFile := filepath.Join(dir, "key")
	t.Setenv("KEY_FILE", tokenFile)
	if err := os.WriteFile(tokenFile, []byte("first\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg.TokenFileVar = "KEY_FILE"
	if _, err := cfg.Provision(ctx, path, connect.Policy{}, false); err == nil {
		t.Fatal("ambiguous credential accepted")
	}
	cfg.TokenVar = ""
	if _, err := cfg.Provision(ctx, path, connect.Policy{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := cfg.Provision(ctx, path, connect.Policy{}, false); !errors.Is(err, os.ErrExist) {
		t.Fatal("expected create-only conflict", err)
	}
	bad := cfg
	bad.TokenFileVar = ""
	if _, err := bad.Provision(ctx, path, connect.Policy{}, true); !errors.Is(err, connect.ErrDenied) {
		t.Fatal(err)
	}
	if err := os.WriteFile(tokenFile, []byte("rotated\n"), 0600); err != nil {
		t.Fatal(err)
	}
	conn, err := Open(ctx, path, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if err := readAs(t, conn.Registry, "rotated"); err != nil {
		t.Fatal(err)
	}
}

func readAs(t *testing.T, r *connect.Registry, want string) error {
	s, err := r.Lookup("torque.tasks")
	if err != nil {
		return err
	}
	result, err := s.Read(t.Context(), connect.Query{Limit: 1}, false)
	if err != nil {
		return err
	}
	if len(result.Rows) == 0 || !strings.Contains(string(result.Rows[0]), want) {
		return errors.New("unexpected identity in reader cache")
	}
	return nil
}

func TestManagerRotation(t *testing.T) {
	cfg := taskConfig(t)
	var m Manager
	defer m.Close()
	apply := func() error { _, err := m.Apply(t.Context(), "hub", cfg, connect.Policy{}); return err }
	use := func(want string) error {
		return m.Use("hub", func(r *connect.Registry) error { return readAs(t, r, want) })
	}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	t.Setenv("ACCESS", "invalid")
	if err := apply(); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("expected failed replacement", err)
	}
	if err := use("first"); err != nil {
		t.Fatal(err)
	}
	entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
	go func() {
		done <- m.Use("hub", func(r *connect.Registry) error {
			close(entered)
			<-release
			return readAs(t, r, "first")
		})
	}()
	<-entered
	t.Setenv("ACCESS", "rotated")
	err := apply()
	close(release)
	if oldErr := <-done; oldErr != nil {
		t.Fatal(oldErr)
	}
	if err != nil {
		t.Fatal(err)
	}
	if err := use("rotated"); err != nil {
		t.Fatal(err)
	}
	m.Remove("hub")
	if err := use("rotated"); !errors.Is(err, ErrInactive) {
		t.Fatal("removed binding still active", err)
	}
	if err := apply(); err != nil {
		t.Fatal(err)
	}
	m.Close()
	if err := apply(); !errors.Is(err, ErrInactive) {
		t.Fatal("closed manager accepted a new binding", err)
	}
}

func TestSelectReportingDuringProvision(t *testing.T) {
	srv := demo.New()
	defer srv.Close()
	t.Setenv("REPORT_URL", srv.URL)
	cfg := Config{Version: connect.CatalogVersion, URLVar: "REPORT_URL", Provider: "reporting"}
	path := filepath.Join(t.TempDir(), "reports.json")
	if _, err := cfg.Provision(t.Context(), path, connect.Policy{}, false); err == nil {
		t.Fatal("unscoped reports")
	}
	cfg.Sources = []string{"reporting.queries.q_llm_cost_daily"}
	if _, err := cfg.Provision(t.Context(), path, connect.Policy{}, false); err != nil {
		t.Fatal(err)
	}
	conn, err := Open(t.Context(), path, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	if _, err := conn.Lookup("reporting.tables.demo_runs"); err == nil {
		t.Fatal("unselected source available")
	}
}
