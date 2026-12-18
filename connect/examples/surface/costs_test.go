package costs

import (
	"github.com/hollis-labs/manifold-modules/connect"

	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/surface/module/moduletest"
	"testing"
)

func TestModule(t *testing.T) {
	srv := demo.New()
	defer srv.Close()
	sources, err := connect.Reporting(t.Context(), connect.HTTP{Base: srv.URL, Client: srv.Client()}, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	reg, err := connect.NewRegistry(sources...)
	if err != nil {
		t.Fatal(err)
	}
	mod, err := New(reg)
	if err != nil {
		t.Fatal(err)
	}
	h := moduletest.Start(t, mod)
	for path, want := range map[string]int{"/source": 200, "/daily?from=2026-12-16": 200, "/daily?from=bad": 400} {
		if got, body := h.Do("GET", path, ""); got != want {
			t.Errorf("%s: %d %s", path, got, body)
		}
	}
}
