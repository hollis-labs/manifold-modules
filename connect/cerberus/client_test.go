package cerberus

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"

	"github.com/hollis-labs/manifold-modules/connect"
)

func TestOperationDispatch(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Cerberus-Api") != "v1" {
			t.Error("missing API version")
		}
		if r.URL.Path == "/mount/api/data/v1/query" {
			if r.Header.Get("X-Cerberus-Data-Token") != "session" {
				t.Error("missing data token")
			}
			w.Header().Set("Cerberus-Data-Version", "1")
		}
		fmt.Fprintf(w, "%q", r.Method+" "+r.URL.RequestURI())
	}))
	defer srv.Close()
	c, err := New(connect.HTTP{Base: srv.URL + "/mount/", Client: srv.Client()}, Operations(), nil)
	if err != nil {
		t.Fatal(err)
	}
	for _, op := range c.Operations() {
		t.Run(string(op), func(t *testing.T) {
			method, pattern, _ := strings.Cut(string(op), " ")
			in := Request{Path: map[string]string{}, Query: url.Values{"project": {"a&b"}}}
			for _, part := range strings.Split(pattern, "/") {
				if strings.HasPrefix(part, "{") {
					name := strings.Trim(part, "{}")
					in.Path[name] = "test " + name
					pattern = strings.Replace(pattern, part, "test%20"+name, 1)
				}
			}
			if op == PostDataV1Query {
				in.DataToken = "session"
			}
			var got string
			if err := c.Do(t.Context(), op, in, &got); err != nil {
				t.Fatal(err)
			}
			if got != method+" /mount"+pattern+"?project=a%26b" {
				t.Fatalf("unexpected dispatch %s", got)
			}
		})
	}
}

func TestSelectionAndPaths(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { t.Error("unexpected outbound request") }))
	defer srv.Close()
	h := connect.HTTP{Base: srv.URL, Client: srv.Client()}
	if _, err := New(connect.HTTP{Base: "http://example.invalid", Client: srv.Client()}, Operations(), nil); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal("unprotected remote mount", err)
	}
	for _, ops := range [][]Operation{{"POST /api/other"}, {GetHosts, GetHosts}} {
		if _, err := New(h, ops, nil); !errors.Is(err, connect.ErrInvalid) {
			t.Fatal(err)
		}
	}
	ops := []Operation{GetHostsByName, PostDataV1Query}
	c, err := New(h, ops, nil)
	if err != nil {
		t.Fatal(err)
	}
	ops[0] = DeleteHostsByName
	if err := c.Do(t.Context(), DeleteHostsByName, Request{Path: map[string]string{"name": "x"}}, nil); !errors.Is(err, connect.ErrDenied) {
		t.Fatal(err)
	}
	for _, path := range []map[string]string{nil, {"name": "x", "id": "extra"}, {"name": "_events"}, {"name": ".."}, {"name": "abc/def"}, {"name": "%2f"}, {"name": " "}} {
		if err := c.Do(t.Context(), GetHostsByName, Request{Path: path}, nil); !errors.Is(err, connect.ErrInvalid) {
			t.Fatal(path, err)
		}
	}
	if err := c.Do(t.Context(), PostDataV1Query, Request{}, nil); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal(err)
	}
	if err := c.Do(t.Context(), GetHostsByName, Request{Path: map[string]string{"name": "x"}, DataToken: "session"}, nil); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal(err)
	}
}

func TestResponseBoundaries(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/api/hosts":
			http.Redirect(w, r, "/elsewhere", 307)
		case "/api/hosts/_events":
			if r.Header.Get("Last-Event-ID") != "7" {
				t.Error("missing event cursor")
			}
			http.Error(w, "private", 403)
		case "/api/health":
			fmt.Fprint(w, "private")
		case "/api/data/v1/query":
			fmt.Fprint(w, "{}")
		case "/api/projects":
			fmt.Fprintf(w, "%q", strings.Repeat("x", 8<<20))
		default:
			t.Error("followed redirect")
		}
	}))
	defer srv.Close()
	c, err := New(connect.HTTP{Base: srv.URL, Client: srv.Client()}, Operations(), nil)
	if err != nil {
		t.Fatal(err)
	}
	var e *connect.HTTPError
	if err := c.Do(t.Context(), GetHosts, Request{}, nil); !errors.As(err, &e) || e.Status != 307 {
		t.Fatal(err)
	}
	for _, tt := range []struct {
		op   Operation
		req  Request
		want error
	}{
		{GetHostsEvents, Request{LastEventID: "7"}, connect.ErrDenied},
		{GetHealth, Request{}, connect.ErrSchema},
		{PostDataV1Query, Request{DataToken: "session"}, connect.ErrSchema},
		{GetProjects, Request{}, connect.ErrSchema},
	} {
		if err := c.Do(t.Context(), tt.op, tt.req, nil); !errors.Is(err, tt.want) || strings.Contains(err.Error(), "private") {
			t.Fatal(tt.op, err)
		}
	}
}
