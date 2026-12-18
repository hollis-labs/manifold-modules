package management

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

func TestManagementLifecycle(t *testing.T) {
	srv := demo.New()
	defer srv.Close()
	denied := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "private diagnostics", http.StatusUnauthorized)
	}))
	defer denied.Close()
	t.Setenv("GOOD_URL", srv.URL)
	t.Setenv("BAD_URL", denied.URL)
	t.Setenv("SECRET_VAR", "private-key")
	base := profiles.Config{Version: connect.CatalogVersion, Provider: "torque", TokenVar: "SECRET_VAR", URLVar: "GOOD_URL", TTL: "5m"}
	bad := base
	bad.URLVar = "BAD_URL"
	svc, err := New(map[string]profiles.Config{"work": base, "broken": bad}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	h := svc.Handler()
	request := func(method, path, tag, body string, want int) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		if tag != "" {
			req.Header.Set("If-Match", tag)
		}
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		h.ServeHTTP(w, req)
		if w.Code != want {
			t.Fatalf("%s %s: %d %s", method, path, w.Code, w.Body)
		}
		for _, private := range []string{"SECRET_VAR", "private-key", "private diagnostics", srv.URL, denied.URL, "GOOD_URL", "BAD_URL", "DEMO-42"} {
			if strings.Contains(w.Body.String(), private) {
				t.Fatal("private value or row leaked", method, path)
			}
		}
		return w
	}
	request("GET", "/targets", "", "", 200)
	request("GET", "/targets/work/discovery", "", "", 200)
	request("GET", "/targets/work/catalog", "", "", 200)
	const path = "/connections/tasks"
	const plan = `{"target":"work","stale_while_revalidate":"10s"}`
	request("PUT", path, "", `{"target":"work","url_env":"BAD_URL"}`, 400)
	request("PUT", path, "", `{"target":"work","ttl":"-1m"}`, 422)
	request("PUT", path, "", plan+plan, 400)
	rev := request("PUT", path, "", plan, 200).Header().Get("ETag")
	request("PUT", path, "", plan, 412)
	request("POST", path+"/activate", "", "", 428)
	request("POST", path+"/test", rev, "", 200)
	request("GET", path+"/catalog", "", "", 409)
	active := request("POST", path+"/activate", rev, "", 200).Header().Get("ETag")
	request("GET", path+"/catalog", "", "", 200)
	request("PUT", path, rev, plan, 412)
	request("DELETE", path, active, "", 409)
	next := request("PUT", path, active, `{"target":"broken"}`, 200).Header().Get("ETag")
	request("POST", path+"/activate", active, "", 412)
	request("POST", path+"/test", next, "", 502)
	request("POST", path+"/activate", next, "", 502)
	var state State
	if err := json.Unmarshal(request("GET", path, "", "", 200).Body.Bytes(), &state); err != nil {
		t.Fatal(err)
	}
	if state.Draft.Target != "broken" || state.Active == nil || state.Active.Target != "work" || state.Active.TTL != "5m0s" {
		t.Fatal("lost last working settings", state)
	}
	if err := svc.Use("tasks", func(r *connect.Registry) error {
		source, err := r.Lookup("torque.tasks")
		if err != nil {
			return err
		}
		if source.CachePolicy().StaleWhileRevalidate != 10*time.Second {
			t.Error("refresh window ignored")
		}
		_, err = source.Read(t.Context(), connect.Query{ID: "DEMO-42"}, true)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	stopped := request("POST", path+"/deactivate", next, "", 200).Header().Get("ETag")
	request("GET", path+"/catalog", "", "", 409)
	request("DELETE", path, stopped, "", 204)
	request("GET", path, "", "", 404)
}

func TestSourceSelectionAndConcurrentEdits(t *testing.T) {
	srv := demo.New()
	defer srv.Close()
	t.Setenv("REPORTS", srv.URL)
	const query = "reporting.queries.q_llm_cost_daily"
	const table = "reporting.tables.demo_runs"
	cfg := profiles.Config{Version: connect.CatalogVersion, Provider: "reporting", URLVar: "REPORTS", Sources: []string{query}}
	svc, err := New(map[string]profiles.Config{"reports": cfg}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer svc.Close()
	cfg.Sources[0] = table
	if _, err := svc.Configure("costs", "", Plan{Target: "reports", Sources: []string{table}}); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("widened trusted selection", err)
	}
	plan := Plan{Target: "reports", Sources: []string{query}}
	first, err := svc.Configure("costs", "", plan)
	if err != nil {
		t.Fatal(err)
	}
	plan.Sources[0] = table
	first.Draft.Sources[0] = table
	state, err := svc.Activate(t.Context(), "costs", first.Revision)
	if err != nil {
		t.Fatal(err)
	}
	if err = svc.Use("costs", func(r *connect.Registry) error {
		if _, err := r.Lookup(table); err == nil {
			t.Error("unselected table exposed")
		}
		_, err := r.Lookup(query)
		return err
	}); err != nil {
		t.Fatal(err)
	}
	var wg sync.WaitGroup
	edits := make(chan error, 2)
	for _, ttl := range []string{"10s", "30s"} {
		wg.Go(func() {
			_, err := svc.Configure("costs", state.Revision, Plan{Target: "reports", TTL: ttl})
			edits <- err
		})
	}
	wg.Wait()
	a, b := <-edits, <-edits
	if a != nil {
		a, b = b, a
	}
	if a != nil || !errors.Is(b, ErrConflict) {
		t.Fatal("competing edits did not detect a conflict", a, b)
	}
}
