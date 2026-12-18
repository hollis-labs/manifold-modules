package profiles

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
)

func TestBuiltinGeneration(t *testing.T) {
	catalog, err := BuiltinCatalog()
	if err != nil {
		t.Fatal(err)
	}
	for _, d := range catalog.Sources {
		if len(d.Actions) != 0 {
			t.Errorf("unexpected write in read catalog: %s", d.ID)
		}
		if _, err := connect.Generate(d); err != nil {
			t.Errorf("generate %s: %v", d.ID, err)
		}
	}
}

func TestSelectedServiceBinding(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/mount/v1/namespaces/list" || r.Method != "GET" {
			t.Errorf("unexpected endpoint %s", r.URL.Path)
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "Bearer fixture" {
			w.WriteHeader(http.StatusForbidden)
			return
		}
		fmt.Fprint(w, `{"items":[{"namespace":"example","owner_type":"project"}],"truncated":false}`)
	}))
	defer srv.Close()
	t.Setenv("BIND_URL", srv.URL+"/mount")
	t.Setenv("BIND_TOKEN", "fixture")
	cfg := Config{Version: connect.CatalogVersion, Provider: "tesseract", Sources: []string{"tesseract.namespaces"}, URLVar: "BIND_URL", TokenVar: "BIND_TOKEN", TTL: "5m"}
	ctx := t.Context()
	a, err := cfg.Open(ctx, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer a.Close()
	if _, err = a.Lookup("tesseract.queue"); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("unselected source exposed")
	}
	src, err := a.Lookup("tesseract.namespaces")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = src.Read(ctx, connect.Query{Limit: 1}, false); err != nil {
		t.Fatal(err)
	}
	t.Setenv("BIND_TOKEN", "denied")
	if _, err = cfg.Verify(ctx, connect.Policy{}); !errors.Is(err, connect.ErrDenied) {
		t.Fatal("new credential reused previous results", err)
	}
	cfg.Sources = []string{"registry.records"}
	if _, err = cfg.Verify(ctx, connect.Policy{}); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("accepted unrelated source")
	}
}
