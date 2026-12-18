package connect

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestModelIntelOfferings(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Limit  int
			Cursor string
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/mount/api/model-intel/v1/models_search" || json.NewDecoder(r.Body).Decode(&req) != nil || req.Limit != 200 {
			t.Errorf("unexpected request %s %s %+v", r.Method, r.URL, req)
		}
		switch req.Cursor {
		case "":
			fmt.Fprint(w, `{"cursor":"opaque","catalog_status":"stale","stale_after":"2026-12-17T00:00:00Z","offerings":[{"offering_id":"p/m","model_id":"m","provider":"p","provider_model":"m","context":8192,"output_limit":null,"input_usd_per_million":0,"output_usd_per_million":null,"aliases":[{"name":"private"}],"provenance":{"source":"private"}}]}`)
		case "opaque":
			fmt.Fprint(w, `{"catalog_status":"stale","stale_after":"2026-12-17T00:00:00Z","offerings":[]}`)
		default:
			w.WriteHeader(409)
		}
	}))
	defer srv.Close()
	s := ModelIntelOfferings(HTTP{Base: srv.URL + "/mount", Client: srv.Client()}, Policy{})
	first, err := s.Read(t.Context(), Query{Limit: 500}, false)
	if err != nil || !first.Truncated || first.NextCursor != "opaque" || len(first.Rows) != 1 {
		t.Fatal(first, err)
	}
	if row := string(first.Rows[0]); strings.Contains(row, "private") || !strings.Contains(row, `"catalog_status":"stale"`) || !strings.Contains(row, `"output_limit":null`) || !strings.Contains(row, `"input_usd_per_million":0`) {
		t.Fatal(row)
	}
	last, err := s.Read(t.Context(), Query{Limit: 500, Cursor: first.NextCursor}, false)
	if err != nil || last.Truncated || len(last.Rows) != 0 {
		t.Fatal(last, err)
	}
	var status *HTTPError
	if _, err = s.Read(t.Context(), Query{Limit: 500, Cursor: "expired"}, false); !errors.As(err, &status) || status.Status != 409 {
		t.Fatal(err)
	}
}

func TestModelIntelOfferingsRejectMalformed(t *testing.T) {
	for _, body := range []string{`{"offerings":null}`, `{"offerings":[null]}`, `{"offerings":[{"offering_id":"p/m"}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		_, err := ModelIntelOfferings(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{}).Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(body, err)
		}
	}
}
