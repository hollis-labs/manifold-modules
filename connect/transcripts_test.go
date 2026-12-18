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

func TestTranscriptStats(t *testing.T) {
	const group = `{"key":"2026-12-17","sessions":2,"turns":14,"tool_calls":10,"tool_errors":1,"error_rate":0.1,"compactions":0,"requests":24,"output_tokens":640,"context_p50":1024,"title":"private"}`
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Method string
			Params struct {
				Name      string
				Arguments map[string]any
			}
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/host/mcp" || json.NewDecoder(r.Body).Decode(&req) != nil || req.Method != "tools/call" || req.Params.Name != "transcript_stats" {
			t.Errorf("unexpected request %s %s %+v", r.Method, r.URL, req)
		}
		args := req.Params.Arguments
		if args["group_by"] != "day" || args["limit"] != float64(2) || args["since"] != "2026-12-18T00:00:00Z" || args["until"] != "2027-01-01T00:00:00Z" {
			t.Errorf("unexpected arguments %+v", args)
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":1,"result":{"content":[{"type":"text","text":"private"}],"structuredContent":{"group_by":"day","groups":[%s,%s],"tools":[{"name":"private"}]}}}`, group, strings.Replace(group, "12-17", "12-20", 1))
	}))
	defer srv.Close()
	s := TranscriptStats(HTTP{Base: srv.URL + "/host", Client: srv.Client()}, Policy{})
	out, err := s.Read(t.Context(), Query{From: "2026-12-18", To: "2026-12-31", Limit: 1}, false)
	if err != nil || !out.Truncated || out.NextCursor != "" || len(out.Rows) != 1 {
		t.Fatal(out, err)
	}
	if row := string(out.Rows[0]); strings.Contains(row, "private") || strings.Contains(row, "context_p50") || !strings.Contains(row, `"tool_errors":1`) {
		t.Fatal(row)
	}
}

func TestTranscriptStatsOnlyDayGroups(t *testing.T) {
	for _, body := range []string{`{"group_by":"agent","groups":[]}`, `{"group_by":"day","groups":null}`, `{"group_by":"day","groups":[{"key":"private"}]}`} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprintf(w, `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":%s}}`, body)
		}))
		_, err := TranscriptStats(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{}).Read(t.Context(), Query{}, false)
		srv.Close()
		if !errors.Is(err, ErrSchema) || strings.Contains(err.Error(), "private") {
			t.Fatal(err)
		}
	}
}
