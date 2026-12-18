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

func TestCerberusFleetSnapshot(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.Path != "/mount/api/hosts/_fleet_snapshot" {
			t.Error("expected stored snapshot")
		}
		switch r.URL.Query().Get("offset") {
		case "0":
			fmt.Fprint(w, `{"schema":"cerberus.fleet.snapshot.v1","next_offset":1,"hosts":[{"name":"node","roles":["build"],"stale":false,"reachable":true,"latest":{"cpu_percent":0,"private":"secret"},"series":[{"memory_used":32,"sample_at":null,"private":"secret"}],"unknown":"secret"}]}`)
		case "1":
			fmt.Fprint(w, `{"schema":"cerberus.fleet.snapshot.v1","hosts":[{"name":"idle","stale":true,"reachable":null,"latest":null,"metrics_gap":{"code":"probe_outdated","detail":"upgrade"}}]}`)
		case "2":
			fmt.Fprint(w, `{"schema":"cerberus.fleet.snapshot.v1","hosts":[],"next_offset":2}`)
		default:
			t.Error("unexpected offset")
		}
	}))
	defer srv.Close()
	s := CerberusFleetSnapshot(HTTP{Base: srv.URL + "/mount", Client: srv.Client()}, Policy{})
	page, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !page.Truncated || page.NextCursor != "1" {
		t.Fatal(err, page.NextCursor)
	}
	row := string(page.Rows[0])
	if strings.Contains(row, "secret") || !strings.Contains(row, `"cpu_percent":0`) || !strings.Contains(row, `"memory_used":32`) {
		t.Fatal(row)
	}
	for _, q := range []Query{{Cursor: page.NextCursor}, {Limit: 2}} {
		p, err := s.Read(t.Context(), q, false)
		if err != nil || p.Truncated || !strings.Contains(string(p.Rows[len(p.Rows)-1]), `"latest":null`) {
			t.Fatal(err, p)
		}
	}
	if _, err := s.Read(t.Context(), Query{Cursor: "2"}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
	if _, err := s.Read(t.Context(), Query{Cursor: "-1"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
