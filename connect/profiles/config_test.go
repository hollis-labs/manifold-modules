package profiles

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

func TestExternalProfile(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "Bearer local-test-value" || r.URL.Path != "/api/v1/tasks" {
			w.WriteHeader(403)
			return
		}
		w.Write([]byte(`{"items":[{"id":"demo","title":"Sample","priority":1,"status":"todo"}]}`))
	}))
	defer srv.Close()
	t.Setenv("DEMO_TOKEN", "local-test-value")
	t.Setenv("DEMO_URL", srv.URL)
	path := filepath.Join(t.TempDir(), "demo.json")
	if err := os.WriteFile(path, []byte(`{"version":"manifold.connect/v1","url_env":"DEMO_URL","bearer_env":"DEMO_TOKEN","provider":"torque","ttl":"2m"}`), 0600); err != nil {
		t.Fatal(err)
	}
	open := func() *connect.Source {
		c, err := Open(t.Context(), path, connect.Policy{})
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(c.Close)
		catalog, err := json.Marshal(c.Catalog())
		if err != nil || strings.Contains(string(catalog), "local-test-value") {
			t.Fatal("failed to produce portable catalog")
		}
		s, err := c.Lookup("torque.tasks")
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	s := open()
	if s.CachePolicy().TTL != 2*time.Minute {
		t.Fatal("unexpected policy")
	}
	if _, err := s.Read(t.Context(), connect.Query{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Run(t.Context(), connect.Mutation{Action: "rename", ID: "a", Value: "b"}); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("unexpected write", err)
	}
	t.Setenv("DEMO_TOKEN", "other")
	if _, err := open().Read(t.Context(), connect.Query{}, false); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("reused a previous identity", err)
	}
}
