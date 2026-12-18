package connect

import (
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestMCPGatewayUpstreams(t *testing.T) {
	const path = "GET /base/api/gateway/v1/management/runtime/upstreams"
	const stream = `{"id":"sample","transport":"stdio","status":"connected","degraded":false,
 "tool_count":9,"cataloged_tools":9,"inventory_examined":true,"restart_attempts":0,"restart_limit":3,
 "recovery_exhausted":false,"recovery":{"detail":"private"},"stderr_tail":"private","error":"private","last_launch":{"command":"private"}}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.Method + " " + r.URL.RequestURI() {
		case path:
			fmt.Fprintf(w, `{"upstreams":[%s,%s]}`, stream, strings.Replace(stream, "sample", "other", 1))
		case path + "/sample", path + "/other":
			fmt.Fprint(w, stream)
		case path + "/denied":
			w.WriteHeader(http.StatusForbidden)
		default:
			t.Errorf("unexpected request %s %s", r.Method, r.URL)
		}
	}))
	defer srv.Close()
	s := MCPGatewayUpstreams(HTTP{Base: srv.URL + "/base/", Client: srv.Client()}, Policy{})
	for _, q := range []Query{{Limit: 1}, {ID: "sample"}} {
		result, err := s.Read(t.Context(), q, false)
		if err != nil || result.Truncated != (q.ID == "") || result.NextCursor != "" || len(result.Rows) != 1 {
			t.Fatal(result, err)
		}
		row := string(result.Rows[0])
		if strings.Contains(row, "private") || !strings.Contains(row, `"degraded":false`) || !strings.Contains(row, `"tool_count":9`) {
			t.Fatal(row)
		}
	}
	for id, want := range map[string]error{"other": ErrSchema, "denied": ErrDenied, "..": ErrInvalid, "a/b": ErrInvalid, "%2f": ErrInvalid} {
		if _, err := s.Read(t.Context(), Query{ID: id}, false); !errors.Is(err, want) {
			t.Errorf("ID %q got %v, want %v", id, err, want)
		}
	}
	if _, err := s.Run(t.Context(), Mutation{Action: "retry", ID: "sample"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}
