package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// MCPGatewayUpstreams lists live upstream health or reads one upstream
// by ID. Errors, stderr, launch details and gateway configuration stay out
// of the result. The list endpoint has no continuation token.
func MCPGatewayUpstreams(h HTTP, p Policy) *Source {
	const path = "/api/gateway/v1/management/runtime/upstreams"
	d := Descriptor{ID: "mcp-gateway.upstreams", Label: "Gateway upstreams", Key: []string{"id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "status", Type: "text"}, {Name: "degraded", Type: "bool"}, {Name: "transport", Type: "text"},
			{Name: "tool_count", Type: "int8"}, {Name: "cataloged_tools", Type: "int8"}, {Name: "inventory_examined", Type: "bool"},
			{Name: "restart_attempts", Type: "int8"}, {Name: "restart_limit", Type: "int8"},
			{Name: "recovery_exhausted", Type: "bool"}, {Name: "next_retry_at", Type: "timestamptz", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			if q.ID == "." || q.ID == ".." || strings.TrimSpace(q.ID) == "" || strings.ContainsAny(q.ID, "/\\%") {
				return RawPage{}, ErrInvalid
			}
			var raw json.RawMessage
			if err := h.DoJSON(ctx, http.MethodGet, path+"/"+url.PathEscape(q.ID), nil, &raw); err != nil {
				return RawPage{}, err
			}
			var item map[string]json.RawMessage
			var id string
			if json.Unmarshal(raw, &item) != nil || DecodeField(item, "id", false, &id) != nil || id != q.ID {
				return RawPage{}, ErrSchema
			}
			return RawPage{Rows: []json.RawMessage{raw}}, nil
		}
		var page struct {
			Upstreams []json.RawMessage `json:"upstreams"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, path, nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Upstreams == nil {
			return RawPage{}, ErrSchema
		}
		rows := page.Upstreams
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}
