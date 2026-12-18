package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// Cerberus projects the resource inventory and single-resource status onto
// their common fields. Logs, executable paths, URLs and diagnostics stay at
// the provider. The list endpoint has no continuation contract.
func Cerberus(h HTTP, p Policy) *Source {
	const resources = "/api/resources"
	d := Descriptor{ID: "cerberus.resources", Label: "Resources", Key: []string{"id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "name", Type: "text"}, {Name: "type", Type: "text"},
			{Name: "project", Type: "text"}, {Name: "connector", Type: "text"},
			{Name: "status", Type: "text", Optional: true}, {Name: "mode", Type: "text", Optional: true},
			{Name: "supervisor", Type: "text", Optional: true}, {Name: "operator_stopped", Type: "bool", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			if strings.ContainsAny(q.ID, "/\\") || q.ID == "." || q.ID == ".." || strings.TrimSpace(q.ID) == "" {
				return RawPage{}, ErrInvalid
			}
			var raw json.RawMessage
			if err := h.DoJSON(ctx, http.MethodGet, resources+"/"+url.PathEscape(q.ID)+"/status", nil, &raw); err != nil {
				return RawPage{}, err
			}
			var row struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(raw, &row) != nil || row.ID != q.ID {
				return RawPage{}, ErrSchema
			}
			return RawPage{Rows: []json.RawMessage{raw}}, nil
		}
		var rows []json.RawMessage
		if err := h.DoJSON(ctx, http.MethodGet, resources, nil, &rows); err != nil {
			return RawPage{}, err
		}
		if rows == nil {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: rows[:min(len(rows), q.Limit)], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}
