package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCodeIntelligenceRepos(t *testing.T) {
	const repo = `{"indexed_commit":null,"remote_head":null,"stale":false,"freshness":"never_indexed","data":{"repo":"forge.example/team/library","forge_kind":"forgejo","index_profile":"standard","mirror_url":"private","tags":["private"],"freshness":"private"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "GET" || r.URL.RequestURI() != "/base/v1/repos" {
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
		fmt.Fprintf(w, `{"stale":true,"freshness":"stale","data":{"repos":[%s,%s],"summary":{"note":"private"}}}`, repo, strings.Replace(repo, "library", "app", 1))
	}))
	defer srv.Close()
	s := CodeIntelligenceRepos(HTTP{Base: srv.URL + "/base/", Client: srv.Client()}, Policy{})
	result, err := s.Read(t.Context(), Query{Limit: 1}, false)
	if err != nil || !result.Truncated || result.NextCursor != "" || len(result.Rows) != 1 {
		t.Fatal(result, err)
	}
	row := string(result.Rows[0])
	if strings.Contains(row, "private") || !strings.Contains(row, `"freshness":"never_indexed"`) || !strings.Contains(row, `"stale":false`) || !strings.Contains(row, `"indexed_commit":null`) {
		t.Fatal(row)
	}
	if _, err := s.Read(t.Context(), Query{Cursor: "next"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestCodeIntelligenceRepoSchema(t *testing.T) {
	for _, body := range []string{`{"repos":[]}`, `{"data":{"repos":null}}`, `{"data":{"repos":[{"indexed_commit":null,"remote_head":null,"stale":true,"freshness":"stale","data":null}]}}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		s := CodeIntelligenceRepos(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{})
		_, err := s.Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) {
			t.Fatal(err)
		}
	}
}
