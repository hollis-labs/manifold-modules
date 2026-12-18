package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTesseractReads(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /v1/admin/queue":
			fmt.Fprint(w, `{"queue":"tesseract","enabled":true,"total":2,"available":1,"delayed":1,"reserved":0,"failed":1,"generated_at":"2026-12-18T00:00:00Z","path":"private","worker":{"host":"private"}}`)
		case "GET /v1/namespaces/list?limit=1":
			fmt.Fprint(w, `{"items":[{"namespace":"build","owner_type":"project","owner_id":"private","policy":{"name":"private"}}],"count":2,"truncated":true,"next_cursor":"a&b="}`)
		case "GET /v1/namespaces/list?cursor=a%26b%3D&limit=1":
			fmt.Fprint(w, `{"items":[{"namespace":"deploy","owner_type":"project"}],"count":2,"truncated":false,"next_cursor":""}`)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
			w.WriteHeader(404)
		}
	}))
	defer srv.Close()
	h := HTTP{Base: srv.URL, Client: srv.Client()}
	queue, err := TesseractQueue(h, Policy{}).Read(t.Context(), Query{}, false)
	if err != nil || queue.Truncated || len(queue.Rows) != 1 || strings.Contains(string(queue.Rows[0]), "private") || !strings.Contains(string(queue.Rows[0]), `"failed":1`) {
		t.Fatal(queue, err)
	}
	var names []string
	err = TesseractNamespaces(h, Policy{}).Walk(t.Context(), Query{Limit: 1}, 2, func(page Result) error {
		for _, row := range page.Rows {
			names = append(names, string(row))
		}
		return nil
	})
	rows := strings.Join(names, ",")
	if err != nil || strings.Contains(rows, "private") || !strings.Contains(rows, "build") || !strings.Contains(rows, "deploy") {
		t.Fatal(rows, err)
	}
}

func TestTesseractRejectsInconsistentPagination(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		fmt.Fprint(w, `{"items":[],"truncated":true,"next_cursor":""}`)
	}))
	defer srv.Close()
	_, err := TesseractNamespaces(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{}).Read(t.Context(), Query{}, false)
	if !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
}
