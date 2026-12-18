package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestUsageMonitorSources(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/api/usage-monitor/v1/sources" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		fmt.Fprint(w, `{"sources":[
 {"id":"a","collector":"push","account_id":"private","principal":"private","stale":false,
 "latest_attempt":{"actor":"private","data":{"status":"error","observed_at":"2026-12-10T01:00:00Z","attributes":{"detail":"private"}}}},
 {"id":"b","collector":"gateway","stale":true,"latest_attempt":null}
 ]}`)
	}))
	defer srv.Close()
	s := UsageMonitorSources(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
	result, err := s.Read(t.Context(), Query{}, false)
	if err != nil || result.Truncated || len(result.Rows) != 2 {
		t.Fatal(result, err)
	}
	row := string(result.Rows[0])
	if strings.Contains(row, "private") || !strings.Contains(row, `"status":"error"`) || !strings.Contains(row, `"stale":false`) {
		t.Fatal(row)
	}
	if !strings.Contains(string(result.Rows[1]), `"observed_at":null`) {
		t.Fatal(string(result.Rows[1]))
	}
	first, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !first.Truncated || len(first.Rows) != 1 || first.NextCursor != "" {
		t.Fatal(first, err)
	}
	if _, err := s.Run(t.Context(), Mutation{Action: "collect", ID: "a"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
func TestUsageMonitorSourceSchema(t *testing.T) {
	for _, body := range []string{`{"sources":null}`, `{"sources":[{"id":"a","collector":"push","stale":true,"latest_attempt":{"data":{}}}]}`, `{"sources":[{"id":"a","collector":"push","stale":{},"latest_attempt":null}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		s := UsageMonitorSources(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
		_, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(err)
		}
	}
}

func TestUsageMonitorCapacity(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/base/api/usage-monitor/v1/capacity" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		fmt.Fprint(w, `{"entries":[
 {"provider":"example","account_id":"private","account_label":"private","model_group":"all","billing_type":"subscription",
 "available":false,"confidence":"measured","effective_remaining_percent":0,"reset_credits_available":2,
 "windows":[{"id":"private"}],"health":"private","freshness":{"health":"ok","stale":false,"observed_at":"2026-12-11T02:00:00Z","last_refreshed_by":"private"}},
 {"provider":"example","account_id":"private","model_group":"all","billing_type":"subscription","available":null,
 "confidence":"unknown","effective_remaining_percent":null,"observed_at":"private","freshness":{"health":"unknown","stale":true}}
 ], "use_it_or_lose_it":[{"account_label":"private"}]}`)
	}))
	defer srv.Close()
	s := UsageMonitorCapacity(HTTP{Base: srv.URL + "/base/", Client: srv.Client()}, Policy{})
	result, err := s.Read(t.Context(), Query{}, false)
	if err != nil || result.Truncated || len(result.Rows) != 2 {
		t.Fatal(result, err)
	}
	first, second := string(result.Rows[0]), string(result.Rows[1])
	if strings.Contains(first+second, "private") || !strings.Contains(first, `"effective_remaining_percent":0`) || !strings.Contains(first, `"available":false`) || !strings.Contains(first, `"health":"ok"`) {
		t.Fatal(first, second)
	}
	if !strings.Contains(second, `"effective_remaining_percent":null`) || !strings.Contains(second, `"available":null`) {
		t.Fatal(second)
	}
	page, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !page.Truncated || len(page.Rows) != 1 || page.NextCursor != "" {
		t.Fatal(page, err)
	}
}

func TestUsageMonitorCapacitySchema(t *testing.T) {
	for _, body := range []string{`{"entries":null}`, `{"entries":[{"provider":"demo","billing_type":"subscription","model_group":"all","confidence":"unknown","effective_remaining_percent":null,"available":null,"stale":true,"health":"unknown","freshness":{}}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		s := UsageMonitorCapacity(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
		_, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(err)
		}
	}
}
