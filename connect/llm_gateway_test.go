package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestLLMGatewayManagement(t *testing.T) {
	const rev = `{"id":9007199254740993,"created_at":"2026-01-01T00:00:00Z","sha256":"example","actor":"private","document":{"provider":"private"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /mount/api/llm-gateway/v1/management/status":
			fmt.Fprint(w, `{"latest_revision":7,"selected_revision":4,"running_revision":2,"restart_required":true,"staged_changes":true,"apply_mode":"service_reload","diagnostic":"private"}`)
		case "GET /mount/api/llm-gateway/v1/management/revisions?limit=1":
			fmt.Fprintf(w, `{"items":[%s],"next_before":9007199254740993}`, rev)
		case "GET /mount/api/llm-gateway/v1/management/revisions?before=9007199254740993&limit=1":
			fmt.Fprint(w, `{"items":[],"next_before":0}`)
		case "GET /mount/api/llm-gateway/v1/management/revisions?limit=100":
			fmt.Fprintf(w, `{"items":[%s],"next_before":0}`, rev)
		case "GET /mount/api/llm-gateway/v1/management/revisions?before=1&limit=1":
			fmt.Fprintf(w, `{"items":[%s],"next_before":9007199254740993}`, rev)
		case "GET /mount/api/llm-gateway/v1/management/revisions?before=2&limit=1":
			fmt.Fprint(w, `{"items":[]}`)
		case "GET /mount/api/llm-gateway/v1/management/revisions?before=3&limit=1":
			w.WriteHeader(http.StatusForbidden)
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	}))
	defer srv.Close()
	h := HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}
	page, err := LLMGatewayStatus(h, Policy{}).Read(t.Context(), Query{}, false)
	if err != nil || page.Truncated || len(page.Rows) != 1 {
		t.Fatal(page, err)
	}
	row := string(page.Rows[0])
	if strings.Contains(row, "private") || !strings.Contains(row, `"selected_revision":4`) || !strings.Contains(row, `"running_revision":2`) {
		t.Fatal(row)
	}
	s := LLMGatewayRevisions(h, Policy{})
	for _, limit := range []int{500, 1} {
		page, err = s.Read(t.Context(), Query{Limit: limit}, false)
		if err != nil || page.Truncated != (limit == 1) || len(page.Rows) != 1 || strings.Contains(string(page.Rows[0]), "private") {
			t.Fatal(page, err)
		}
	}
	if page.NextCursor != "9007199254740993" {
		t.Fatal("lost integer precision", page)
	}
	last, err := s.Read(t.Context(), Query{Limit: 1, Cursor: page.NextCursor}, false)
	if err != nil || last.Truncated || len(last.Rows) != 0 {
		t.Fatal(last, err)
	}
	for cursor, want := range map[string]error{"0": ErrInvalid, "2&x": ErrInvalid, "1": ErrSchema, "2": ErrSchema, "3": ErrDenied} {
		if _, err := s.Read(t.Context(), Query{Limit: 1, Cursor: cursor}, false); !errors.Is(err, want) {
			t.Fatal(cursor, err)
		}
	}
}
