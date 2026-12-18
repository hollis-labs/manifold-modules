package management

import (
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

func stored(t *testing.T, targets map[string]profiles.Config, store Store) *Service {
	t.Helper()
	svc, err := Open(t.Context(), targets, connect.Policy{}, store)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(svc.Close)
	return svc
}

func configured(t *testing.T, svc *Service, name string, p Plan) State {
	t.Helper()
	state, err := svc.Configure(name, "", p)
	if err != nil {
		t.Fatal(err)
	}
	active, err := svc.Activate(t.Context(), name, state.Revision)
	if err != nil {
		t.Fatal(err)
	}
	return active
}

func TestRestoreIndependentDraftAndActivation(t *testing.T) {
	provider := demo.New()
	defer provider.Close()
	t.Setenv("TASK_PROVIDER", provider.URL)
	t.Setenv("COST_PROVIDER", provider.URL)
	targets := map[string]profiles.Config{
		"work": {Version: connect.CatalogVersion, Provider: "torque", URLVar: "TASK_PROVIDER"},
		"cost": {Version: connect.CatalogVersion, Provider: "reporting", URLVar: "COST_PROVIDER", Sources: []string{"reporting.queries.q_llm_cost_daily"}},
	}
	store := FileStore(filepath.Join(t.TempDir(), "app.json"))
	svc := stored(t, targets, store)
	state := configured(t, svc, "tasks", Plan{Target: "work", TTL: "5m"})
	configured(t, svc, "costs", Plan{Target: "cost"})
	edit, err := svc.Configure("tasks", state.Revision, Plan{Target: "cost", TTL: "1m"})
	if err != nil {
		t.Fatal(err)
	}
	svc.Close()

	// An unavailable dependency must not promote the draft or break other aliases.
	t.Setenv("TASK_PROVIDER", "")
	svc = stored(t, targets, store)
	pending, err := svc.Get("tasks")
	if err != nil || pending.Active != nil || pending.Pending == nil || pending.RestoreIssue == "" || pending.Draft.Target != "cost" {
		t.Fatal("expected pending restore", pending, err)
	}
	if err := svc.Use("tasks", func(*connect.Registry) error { return nil }); !errors.Is(err, profiles.ErrInactive) {
		t.Fatal(err)
	}
	if err := svc.Use("costs", func(r *connect.Registry) error { _, err := r.Lookup("reporting.queries.q_llm_cost_daily"); return err }); err != nil {
		t.Fatal(err)
	}
	if err := svc.Delete("tasks", pending.Revision); !errors.Is(err, ErrActive) {
		t.Fatal(err)
	}
	if _, err = svc.Configure("new", "", Plan{Target: "work"}); err != nil {
		t.Fatal(err)
	}
	svc.Close()
	svc = stored(t, targets, store)
	t.Setenv("TASK_PROVIDER", provider.URL)
	req := httptest.NewRequest("POST", "/connections/tasks/restore", nil)
	req.Header.Set("If-Match", `"`+edit.Revision+`"`)
	w := httptest.NewRecorder()
	svc.Handler().ServeHTTP(w, req)
	if w.Code != http.StatusOK {
		t.Fatal(w.Code, w.Body)
	}
	ready, _ := svc.Get("tasks")
	if ready.Active == nil || ready.Pending != nil || ready.Active.Target != "work" || ready.Draft.Target != "cost" {
		t.Fatal(ready)
	}
	if err = svc.Use("tasks", func(r *connect.Registry) error {
		src, err := r.Lookup("torque.tasks")
		if err != nil {
			return err
		}
		if src.CachePolicy().TTL != 5*time.Minute {
			t.Fatal("draft took effect prematurely")
		}
		return nil
	}); err != nil {
		t.Fatal(err)
	}
	disabled, err := svc.Deactivate("tasks", ready.Revision)
	if err != nil {
		t.Fatal(err)
	}
	svc.Close()
	svc = stored(t, targets, store)
	if err := svc.Use("tasks", func(*connect.Registry) error { return nil }); !errors.Is(err, profiles.ErrInactive) {
		t.Fatal("deactivation lost")
	}
	if err = svc.Delete("tasks", disabled.Revision); err != nil {
		t.Fatal(err)
	}
	svc.Close()
	svc = stored(t, targets, store)
	if _, err = svc.Get("tasks"); !errors.Is(err, ErrMissing) {
		t.Fatal("deleted alias restored")
	}
}

type brokenStore struct {
	FileStore
	broken bool
}

func (s *brokenStore) CompareAndSwap(before, after []byte) error {
	if s.broken {
		return errors.New("private storage error")
	}
	return s.FileStore.CompareAndSwap(before, after)
}

func TestCommitFailureRetainsBinding(t *testing.T) {
	provider := demo.New()
	defer provider.Close()
	t.Setenv("BASE", provider.URL)
	targets := map[string]profiles.Config{"tasks": {Version: connect.CatalogVersion, Provider: "torque", URLVar: "BASE"}}
	store := &brokenStore{FileStore: FileStore(filepath.Join(t.TempDir(), "local.json"))}
	svc := stored(t, targets, store)
	state := configured(t, svc, "tasks", Plan{Target: "tasks", TTL: "5m"})
	edit, err := svc.Configure("tasks", state.Revision, Plan{Target: "tasks", TTL: "30s"})
	if err != nil {
		t.Fatal(err)
	}
	store.broken = true
	if _, err = svc.Activate(t.Context(), "tasks", edit.Revision); !errors.Is(err, ErrStore) {
		t.Fatal(err)
	}
	if _, err = svc.Deactivate("tasks", edit.Revision); !errors.Is(err, ErrStore) {
		t.Fatal(err)
	}
	for _, s := range []*Service{svc, stored(t, targets, store)} {
		if err = s.Use("tasks", func(reg *connect.Registry) error {
			src, err := reg.Lookup("torque.tasks")
			if err != nil {
				return err
			}
			if src.CachePolicy().TTL != 5*time.Minute {
				t.Fatal("failed commit replaced live binding")
			}
			return nil
		}); err != nil {
			t.Fatal(err)
		}
	}
}

func TestCompetingWritersAndInvalidSettings(t *testing.T) {
	dir := t.TempDir()
	store := FileStore(filepath.Join(dir, "settings"))
	targets := map[string]profiles.Config{"work": {Version: connect.CatalogVersion, Provider: "torque", URLVar: "WORK"}}
	a, b := stored(t, targets, store), stored(t, targets, store)
	if _, err := a.Configure("first", "", Plan{Target: "work"}); err != nil {
		t.Fatal(err)
	}
	if _, err := b.Configure("second", "", Plan{Target: "work"}); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if _, err := b.Get("second"); !errors.Is(err, ErrMissing) {
		t.Fatal("stale save leaked into memory")
	}
	bad := FileStore(filepath.Join(dir, "bad"))
	if err := os.WriteFile(string(bad), []byte("{"), 0600); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(t.Context(), targets, connect.Policy{}, bad); !errors.Is(err, ErrStore) {
		t.Fatal("malformed settings treated as new store", err)
	}
}
