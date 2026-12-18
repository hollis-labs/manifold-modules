package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestArtifactsRecent(t *testing.T) {
	const entry = `{"id":"shared/2026-01-01-example","scope":"shared","latest":2,"updated":"2026-01-01T00:00:00Z","size":123,"seat":"private","owner":"private","url":"private","latest_url":"private","title":"private"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case "GET /mount/api/artifacts?limit=2", "GET /mount/api/artifacts?limit=3":
			fmt.Fprintf(w, `{"artifacts":[%s,%s]}`, entry, strings.Replace(entry, "example", "other", 1))
		case "GET /mount/api/artifacts?limit=501":
			fmt.Fprint(w, `{"artifacts":null}`)
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	}))
	defer srv.Close()
	s := ArtifactsRecent(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	for _, limit := range []int{1, 2} {
		page, err := s.Read(t.Context(), Query{Limit: limit}, false)
		if err != nil || page.Truncated != (limit == 1) || page.NextCursor != "" || len(page.Rows) != limit {
			t.Fatal(page, err)
		}
		row := string(page.Rows[0])
		if strings.Contains(row, "private") || !strings.Contains(row, `"size":123`) {
			t.Fatal("incorrect artifact projection", row)
		}
	}
	if _, err := s.Read(t.Context(), Query{Limit: 500}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
}
