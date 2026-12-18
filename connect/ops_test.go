package connect

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestOpsReads(t *testing.T) {
	const row = `{"id":"launch","title":"Launch","rev":2,"stage":"queued","notes":"private","held":"private"}`
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			ID     int
			Method string
			Params struct {
				Name      string
				Arguments map[string]any
			}
		}
		if r.Method != "POST" || r.URL.RequestURI() != "/ops/mcp" || !strings.Contains(r.Header.Get("Accept"), "text/event-stream") ||
			json.NewDecoder(r.Body).Decode(&call) != nil || call.Method != "tools/call" || call.Params.Arguments == nil {
			t.Error("invalid stateless request")
			w.WriteHeader(400)
			return
		}
		const envelope = `{"jsonrpc":"2.0","id":%d,"result":{"structuredContent":{"result":%s,"attribution":{"subject":"private"}}}}`
		switch call.Params.Name {
		case "item_list":
			w.Header().Set("Content-Type", "application/json")
			fmt.Fprintf(w, envelope, call.ID, `{"items":[`+row+`],"unreadable":["skipped"]}`)
		case "item_get":
			if call.Params.Arguments["id"] == nil {
				t.Error("missing id")
			}
			w.Header().Set("Content-Type", "text/event-stream; charset=utf-8")
			fmt.Fprint(w, ": open\r\n\r\ndata: {\"jsonrpc\":\"2.0\",\"method\":\"notifications/progress\"}\n\n")
			fmt.Fprintf(w, "event: message\r\ndata: "+envelope+"\r\n\r\n", call.ID, row)
		default:
			t.Errorf("unexpected verb %s", call.Params.Name)
		}
	}))
	defer server.Close()
	s := OpsItems(HTTP{Base: server.URL + "/ops/", Client: server.Client()}, Policy{TTL: time.Minute})
	for _, q := range []Query{{}, {ID: "launch"}} {
		page, err := s.Read(t.Context(), q, false)
		if err != nil || page.Truncated != (q.ID == "") || len(page.Rows) == 0 || bytes.Contains(page.Rows[0], []byte("private")) {
			t.Fatalf("projection or partial read: %v %v", page, err)
		}
	}
	if _, err := s.Read(t.Context(), Query{ID: "other"}, true); !errors.Is(err, ErrSchema) {
		t.Fatal("accepted wrong id", err)
	}
}

func TestOpsDenialRetiresCache(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var req struct{ Params struct{ Name string } }
		json.NewDecoder(r.Body).Decode(&req)
		if req.Params.Name == "item_list" {
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"result":{"items":[]}}}}`)
		} else {
			fmt.Fprint(w, `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"structuredContent":{"error":{"code":"forbidden","message":"private"}}}}`)
		}
	}))
	defer server.Close()
	s := OpsItems(HTTP{Base: server.URL, Client: server.Client()}, Policy{TTL: time.Hour, StaleIfError: time.Hour})
	if _, err := s.Read(t.Context(), Query{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(t.Context(), Query{ID: "launch"}, true); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	page, err := s.Read(t.Context(), Query{}, false)
	if err != nil || page.State != "fresh" {
		t.Fatal("served old snapshot after denial", err)
	}
}

func TestToolErrorEnvelopes(t *testing.T) {
	for body, want := range map[string]error{
		`{"jsonrpc":"2.0","id":2,"result":{"structuredContent":{}}}`:                                                      ErrSchema,
		`{"jsonrpc":"2.0","id":1,"error":{"message":"private"}}`:                                                          ErrSchema,
		`{"jsonrpc":"2.0","id":1,"result":{"structuredContent":null}}`:                                                    ErrSchema,
		`{"jsonrpc":"2.0","id":1,"result":{"isError":true,"structuredContent":{"error":{"code":"backend_unavailable"}}}}`: ErrUnavailable,
	} {
		if err := decodeToolResponse([]byte(body), new(any), nil); !errors.Is(err, want) {
			t.Errorf("got %v want %v", err, want)
		}
	}
}
