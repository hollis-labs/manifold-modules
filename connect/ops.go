package connect

import (
	"context"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// OpsItems reads Ops v2 directly using the service's stateless item tools.
// The configured base ends before /mcp. Neither the full document nor caller
// attribution is part of the projection.
func OpsItems(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "ops.items", Label: "Operations", Key: []string{"id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "rev", Type: "int8"}, {Name: "title", Type: "text"},
			{Name: "stage", Type: "text"}, {Name: "priority", Type: "text", Optional: true},
			{Name: "parent", Type: "text", Optional: true}, {Name: "project", Type: "text", Optional: true},
			{Name: "owner", Type: "text", Optional: true},
		}, Operations: opsOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			if n := utf8.RuneCountInString(q.ID); n < 3 || n > 64 || strings.TrimSpace(q.ID) != q.ID {
				return RawPage{}, ErrInvalid
			}
			var v struct{ Result json.RawMessage }
			if err := h.callTool(ctx, "item_get", map[string]string{"id": q.ID}, &v); err != nil {
				return RawPage{}, err
			}
			var row struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(v.Result, &row) != nil || row.ID != q.ID {
				return RawPage{}, ErrSchema
			}
			return RawPage{Rows: []json.RawMessage{v.Result}}, nil
		}
		var v struct {
			Result struct {
				Items      []json.RawMessage
				Unreadable []string
			}
		}
		if err := h.callTool(ctx, "item_list", nil, &v); err != nil {
			return RawPage{}, err
		}
		rows := v.Result.Items
		if rows == nil {
			return RawPage{}, ErrSchema
		}
		// The provider has no cursor and may skip records with read failures.
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit || len(v.Result.Unreadable) > 0}, nil
	}, nil)
}
