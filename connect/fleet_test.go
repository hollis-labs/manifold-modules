package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestFleetPresence(t *testing.T) {
	const session = `{"record_id":"agent:example","runtime":"cli","state":"online","login_at":"2026-01-01T00:00:00Z","last_seen":"2026-01-01T00:01:00Z","session_id":"private","address":"private","host":"private","note":"private","handoff_ref":"private"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/mount/v1/fleet/who" {
			t.Errorf("unexpected request %s", r.URL)
		}
		fmt.Fprintf(w, `{"online":[%s],"stale":[%s],"offline":[%s]}`, session, strings.Replace(session, "online", "stale", 1), strings.Replace(session, "online", "offline", 1))
	}))
	defer srv.Close()
	s := FleetPresence(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	page, err := s.Read(t.Context(), Query{Limit: 2}, false)
	if err != nil || !page.Truncated || page.NextCursor != "" || len(page.Rows) != 2 {
		t.Fatal(page, err)
	}
	for i, state := range []string{"online", "stale"} {
		row := string(page.Rows[i])
		if strings.Contains(row, "private") || !strings.Contains(row, state) {
			t.Fatal("incorrect session projection", row)
		}
	}
	if _, err := s.Read(t.Context(), Query{Cursor: "next"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestFleetPresenceMissingBucket(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"online":[],"stale":[]}`) }))
	defer srv.Close()
	s := FleetPresence(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
	if _, err := s.Read(t.Context(), Query{}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
}
