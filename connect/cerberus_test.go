package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCerberusInventoryAndStatus(t *testing.T) {
	const resource = `{"id":"web","name":"Web","project":"example","type":"service","connector":"local","url":"private","log":"private","operator_stopped":false}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /mount/api/resources":
			fmt.Fprintf(w, "[%s,%s]", resource, strings.Replace(resource, "web", "other", 1))
		case "GET /mount/api/resources/web/status", "GET /mount/api/resources/other/status":
			fmt.Fprint(w, resource)
		default:
			t.Errorf("unexpected request %v", r.URL)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	s := Cerberus(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	for _, q := range []Query{{Limit: 1}, {ID: "web"}} {
		result, err := s.Read(t.Context(), q, false)
		if err != nil {
			t.Fatal(err)
		}
		if result.Truncated != (q.ID == "") || result.NextCursor != "" {
			t.Fatal("misleading continuation")
		}
		data := string(result.Rows[0])
		if strings.Contains(data, "private") || !strings.Contains(data, `"operator_stopped":false`) {
			t.Fatal("incorrect resource projection", data)
		}
	}
	if _, err := s.Read(t.Context(), Query{ID: "other"}, false); !errors.Is(err, ErrSchema) {
		t.Fatal("accepted mismatched identity", err)
	}
	for _, q := range []Query{{ID: ".."}, {ID: "web/status"}, {Cursor: "next"}} {
		if _, err := s.Read(t.Context(), q, false); !errors.Is(err, ErrInvalid) {
			t.Fatal("invalid query", err)
		}
	}
	if _, err := s.Run(t.Context(), Mutation{"start", "web", "true"}); !errors.Is(err, ErrInvalid) {
		t.Fatal("unexpected action", err)
	}
}

func TestCerberusInvalidInventory(t *testing.T) {
	for _, body := range []string{"null", `{"items":[]}`, `[{"id":"web"}]`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		s := Cerberus(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
		_, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal("accepted malformed inventory", err)
		}
	}
}

func TestHostInventory(t *testing.T) {
	const host = `{"host":{"name":"worker","role":"build","reach":{"address":"private"},"labels":{"secret":"private"}},"state":"online","stale":false,"status":{"status":"healthy","reasons":["private"]},"warnings":["private"]}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/mount/api/hosts":
			fmt.Fprintf(w, "[%s,%s]", host, strings.Replace(host, "worker", "worker2", 1))
		case "/mount/api/hosts/worker", "/mount/api/hosts/other":
			fmt.Fprint(w, host)
		default:
			t.Errorf("unexpected request %s", r.URL.Path)
		}
	}))
	defer srv.Close()
	s := CerberusHosts(HTTP{Base: srv.URL + "/mount", Client: srv.Client()}, Policy{})
	for _, q := range []Query{{Limit: 1}, {ID: "worker"}} {
		page, err := s.Read(t.Context(), q, false)
		if err != nil {
			t.Fatal(err)
		}
		row := string(page.Rows[0])
		if page.Truncated != (q.ID == "") || page.NextCursor != "" || strings.Contains(row, "private") || !strings.Contains(row, `"status":"healthy"`) || !strings.Contains(row, `"name":"worker"`) {
			t.Fatal(page.Truncated, row)
		}
	}
	if _, err := s.Read(t.Context(), Query{ID: "other"}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
	for _, id := range []string{"..", "a/b", "_events", "%2f"} {
		if _, err := s.Read(t.Context(), Query{ID: id}, false); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
}

func TestMalformedHosts(t *testing.T) {
	for _, body := range []string{"null", `[{"name":"x","state":"up","stale":false}]`, `[{"host":{"name":"x"},"state":"up","stale":"false"}]`, `[{"host":{"name":"x"},"state":"up","stale":false,"status":{"unexpected":1}}]`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		s := CerberusHosts(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
		_, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(err)
		}
	}
}
