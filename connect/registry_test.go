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

func TestRegistryRecords(t *testing.T) {
	const record = `{"id":"service:one/a+b&c","kind":"service","schema":"service/1","lifecycle":"active","publication":"published","updated_at":"2026-01-01T00:00:00Z","payload":{"data":"private"},"owner":"private","version_token":"private"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := r.URL.Query()
		switch r.Method + " " + r.URL.Path {
		case "GET /mount/v1/records":
			var args struct {
				Query Query `json:"query"`
			}
			if json.Unmarshal([]byte(v.Get("args")), &args) != nil || args.Query.Limit != 200 {
				t.Errorf("unexpected page arguments %v", v)
			}
			switch args.Query.Cursor {
			case "":
				fmt.Fprintf(w, `{"records":[%s],"has_more":true,"cursor":"a+b&c"}`, record)
			case "a+b&c":
				fmt.Fprint(w, `{"records":[],"has_more":false}`)
			case "inconsistent":
				fmt.Fprint(w, `{"records":[],"has_more":true}`)
			default:
				t.Errorf("incorrect cursor %v", args.Query)
			}
		case "GET /mount/v1/record":
			if v.Get("id") != "service:one/a+b&c" && v.Get("id") != "other" {
				t.Errorf("incorrect selector %v", v)
			}
			fmt.Fprint(w, record)
		default:
			t.Errorf("unexpected request %s", r.URL)
		}
	}))
	defer srv.Close()
	s := RegistryRecords(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
	for _, q := range []Query{{Limit: 500}, {ID: "service:one/a+b&c"}} {
		got, err := s.Read(t.Context(), q, false)
		if err != nil || len(got.Rows) == 0 || strings.Contains(string(got.Rows[0]), "private") {
			t.Fatalf("projection %v %v", got, err)
		}
		if got.Truncated != (q.ID == "") || (q.ID == "" && got.NextCursor != "a+b&c") {
			t.Fatal("bad page", got)
		}
	}
	if got, err := s.Read(t.Context(), Query{Limit: 500, Cursor: "a+b&c"}, false); err != nil || got.Truncated {
		t.Fatal(got, err)
	}
	for _, q := range []Query{{Limit: 500, Cursor: "inconsistent"}, {ID: "other"}} {
		if _, err := s.Read(t.Context(), q, false); !errors.Is(err, ErrSchema) {
			t.Fatal("accepted malformed response", q, err)
		}
	}
}
