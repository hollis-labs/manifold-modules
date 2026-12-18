package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestPipelineItems(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /mount/v1/items?limit=1":
			fmt.Fprint(w, `{"items":[{"item_id":"i1","status":"ready","source_type":"feed","source":"private","ingest":"pull","title":"private","created_at":"2026-12-14T01:30:00Z","updated_at":"2026-12-14T01:30:00Z"}],"next_cursor":"x+/="}`)
		case "GET /mount/v1/items?cursor=x%2B%2F%3D&limit=200":
			fmt.Fprint(w, `{"items":[]}`)
		case "GET /mount/v1/items?limit=50":
			fmt.Fprint(w, `{"items":null}`)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
	}))
	defer srv.Close()
	s := PipelineItems(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	first, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !first.Truncated || first.NextCursor != "x+/=" || len(first.Rows) != 1 {
		t.Fatal(first, err)
	}
	if row := string(first.Rows[0]); strings.Contains(row, "private") || !strings.Contains(row, `"status":"ready"`) {
		t.Fatal(row)
	}
	last, err := s.Read(t.Context(), Query{Limit: 500, Cursor: first.NextCursor}, false)
	if err != nil || last.Truncated || len(last.Rows) != 0 {
		t.Fatal(last, err)
	}
	if _, err := s.Read(t.Context(), Query{}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
	if _, err := s.Run(t.Context(), Mutation{Action: "rerun", ID: "i1"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
