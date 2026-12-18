package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestTetherSessions(t *testing.T) {
	const row = `{"id":"s1","seat":"build","state":"idle","process_alive":false,"queued":0,"created_at":"2026-12-18T00:00:00Z","observed_at":"2026-12-18T01:00:00Z","token_jti":"private","title":"private","context":{"author_name":"private"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/mount/presence/v1/sessions" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		fmt.Fprintf(w, `{"host":"private","complete":true,"sessions":[%s,%s]}`, row, strings.Replace(row, "s1", "s2", 1))
	}))
	defer srv.Close()
	s := TetherSessions(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	out, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !out.Truncated || out.NextCursor != "" || len(out.Rows) != 1 {
		t.Fatal(out, err)
	}
	if data := string(out.Rows[0]); strings.Contains(data, "private") || !strings.Contains(data, `"process_alive":false`) {
		t.Fatal(data)
	}
	if _, err := s.Run(t.Context(), Mutation{"close", "s1", "true"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestTetherSessionsInvalidEnvelope(t *testing.T) {
	for _, body := range []string{`{"sessions":[]}`, `{"complete":true,"sessions":null}`, `{"complete":true,"sessions":[{"id":"s1"}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		_, err := TetherSessions(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{}).Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(body, err)
		}
	}
}
