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
