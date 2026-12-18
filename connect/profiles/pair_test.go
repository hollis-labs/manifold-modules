package profiles

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
)

func TestPairBoundaries(t *testing.T) {
	other := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Error("followed pairing redirect") }))
	defer other.Close()
	mux := http.NewServeMux()
	mux.HandleFunc("POST /service/api/pair", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("unexpected existing credential")
		}
		w.WriteHeader(http.StatusCreated)
		io.WriteString(w, `{"credential":{"id":"k_42","name":"example"},"key":"private"}`)
	})
	mux.HandleFunc("POST /redirect/api/pair", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, other.URL, 307) })
	srv := httptest.NewServer(mux)
	defer srv.Close()
	cfg := Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "LOCAL_URL", LocalKeyRef: "KEY_PATH"}
	fail := func(context.Context, string, string, io.Reader) error { return errors.New("private store failure") }
	t.Setenv("LOCAL_URL", srv.URL+"/service")
	meta, err := cfg.Pair(t.Context(), "one-use", fail)
	if !errors.Is(err, ErrKeyStorage) || meta.ID != "k_42" || strings.Contains(err.Error(), "private") {
		t.Fatal("expected redacted failure with revocation ID")
	}
	t.Setenv("LOCAL_URL", srv.URL+"/redirect")
	if _, err = cfg.Pair(t.Context(), "one-use", fail); err == nil {
		t.Fatal("redirect accepted")
	}
}

func TestLocalKeyFile(t *testing.T) {
	srv := demo.New()
	defer srv.Close()
	t.Setenv("LOCAL_URL", srv.URL)
	key := filepath.Join(t.TempDir(), "app.key")
	t.Setenv("KEY_PATH", key)
	if err := os.WriteFile(key, []byte("fixture\n"), 0600); err != nil {
		t.Fatal(err)
	}
	cfg := Config{Version: connect.CatalogVersion, Provider: "torque", URLVar: "LOCAL_URL", LocalKeyRef: "KEY_PATH"}
	conn, err := cfg.Open(t.Context(), connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	src, err := conn.Lookup("torque.tasks")
	if err != nil {
		t.Fatal(err)
	}
	if _, err = src.Run(t.Context(), connect.Mutation{Action: "rename", ID: "DEMO-42", Value: "Example"}); err != nil {
		t.Fatal(err)
	}
	if err = os.Chmod(key, 0644); err != nil {
		t.Fatal(err)
	}
	if _, err = cfg.Open(t.Context(), connect.Policy{}); err == nil {
		t.Fatal("accepted shared key file")
	}
	cfg.KeySource = func(context.Context, string, string) (string, error) { return "", errors.New("unavailable") }
	if err = os.Chmod(key, 0600); err != nil {
		t.Fatal(err)
	}
	if _, err = cfg.Open(t.Context(), connect.Policy{}); err == nil {
		t.Fatal("silently fell back to a file")
	}
}
