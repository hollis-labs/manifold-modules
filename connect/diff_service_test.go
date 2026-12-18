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

func TestDiffServiceCapabilities(t *testing.T) {
	const body = `{"service":"diff-service","version":"1.0","grammarCatalog":"example","limits":{"maxSourceBytes":1024,"maxLines":200,"extra":"private"},"features":{"pierreRenderer":true,"artifactResolve":true,"artifactPublish":false,"other":"private"},"contracts":{"extra":"private"}}`
	for _, data := range []string{body, strings.Replace(body, "false", "null", 1), strings.Replace(body, "1024", `"1024"`, 1)} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			if r.Method != "GET" || r.URL.RequestURI() != "/mount/v1/capabilities" {
				t.Errorf("unexpected request %s", r.URL)
			}
			fmt.Fprint(w, data)
		}))
		s := DiffServiceCapabilities(HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Policy{})
		page, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if data != body {
			if !errors.Is(err, ErrSchema) {
				t.Fatal("accepted malformed capability", err)
			}
			continue
		}
		if err != nil || page.Truncated || len(page.Rows) != 1 {
			t.Fatal(page, err)
		}
		row := string(page.Rows[0])
		if strings.Contains(row, "private") || !strings.Contains(row, `"artifact_publish":false`) || !strings.Contains(row, `"max_source_bytes":1024`) {
			t.Fatal(row)
		}
	}
}

func TestCompareText(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Before, After                          struct{ ID, Text string }
			IncludeHTML, IncludeCSS, IncludeTokens *bool
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/v1/compare" || json.NewDecoder(r.Body).Decode(&req) != nil ||
			req.Before.ID != "before" || req.After.ID != "after" || req.Before.Text != "a" ||
			req.IncludeHTML == nil || *req.IncludeHTML || req.IncludeCSS == nil || *req.IncludeCSS || req.IncludeTokens == nil || *req.IncludeTokens {
			t.Error("unexpected compare request")
			w.WriteHeader(400)
			return
		}
		if req.After.Text == "a\n" {
			fmt.Fprint(w, `{"schema":"diff.compare.response/1","comparison":{"algorithm":"lines/1","counts":{"added":0,"removed":0,"hunks":0},"newlineOnlyChange":true,"fallbackUsed":false},"rows":[{"text":"private"}]}`)
			return
		}
		fmt.Fprint(w, `{"schema":"diff.compare.response/1","comparison":{"algorithm":"lines/1","counts":{"added":1}}}`)
	}))
	defer srv.Close()
	h := HTTP{Base: srv.URL, Client: srv.Client()}
	if s, err := CompareText(t.Context(), h, "a", "a\n"); err != nil || s != (DiffSummary{NewlineOnlyChange: true}) {
		t.Fatal(s, err)
	}
	if _, err := CompareText(t.Context(), h, "a", "b"); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
	if _, err := CompareText(t.Context(), h, "\xff", "b"); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
