package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
)

const llmGatewayManagement = "/api/llm-gateway/v1/management"

// LLMGatewayStatus keeps the running revision separate from the selected
// revision and the latest staged revision. It never fetches configuration.
func LLMGatewayStatus(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "llm-gateway.status", Label: "LLM gateway status",
		Columns: []Column{
			{Name: "latest_revision", Type: "int8"}, {Name: "selected_revision", Type: "int8"}, {Name: "running_revision", Type: "int8"},
			{Name: "restart_required", Type: "bool"}, {Name: "staged_changes", Type: "bool"}, {Name: "apply_mode", Type: "text"},
		}}
	return Bind(d, p, func(ctx context.Context, _ Query) (RawPage, error) {
		var row json.RawMessage
		if err := h.DoJSON(ctx, http.MethodGet, llmGatewayManagement+"/status", nil, &row); err != nil {
			return RawPage{}, err
		}
		return RawPage{Rows: []json.RawMessage{row}}, nil
	}, nil)
}

// LLMGatewayRevisions reads immutable revision metadata newest first.
// A full page has a continuation even if the next page is empty.
func LLMGatewayRevisions(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "llm-gateway.revisions", Label: "LLM gateway revisions", Key: []string{"id"}, Cursor: true,
		Columns: []Column{{Name: "id", Type: "int8"}, {Name: "created_at", Type: "timestamptz"}, {Name: "sha256", Type: "text"}}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		limit := min(100, q.Limit)
		v := url.Values{"limit": {strconv.Itoa(limit)}}
		var before int64
		if q.Cursor != "" {
			n, err := strconv.ParseInt(q.Cursor, 10, 64)
			if err != nil || n < 1 || strconv.FormatInt(n, 10) != q.Cursor {
				return RawPage{}, ErrInvalid
			}
			before = n
			v.Set("before", q.Cursor)
		}
		var page struct {
			Items []json.RawMessage `json:"items"`
			Next  *int64            `json:"next_before"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, llmGatewayManagement+"/revisions?"+v.Encode(), nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Items == nil || len(page.Items) > limit || page.Next == nil {
			return RawPage{}, ErrSchema
		}
		out := RawPage{Rows: page.Items}
		for _, row := range page.Items {
			var item struct {
				ID int64 `json:"id"`
			}
			if json.Unmarshal(row, &item) != nil || item.ID < 1 || before > 0 && item.ID >= before {
				return RawPage{}, ErrSchema
			}
			before = item.ID
		}
		if len(page.Items) == limit {
			if *page.Next != before {
				return RawPage{}, ErrSchema
			}
			out.NextCursor = strconv.FormatInt(before, 10)
		} else if *page.Next != 0 {
			return RawPage{}, ErrSchema
		}
		return out, nil
	}, nil)
}
