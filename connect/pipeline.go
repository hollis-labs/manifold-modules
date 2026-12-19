package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
)

// PipelineItems lists ingestion state newest first. Item titles, source
// locations and reader content stay out of the projection.
func PipelineItems(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "pipeline.items", Label: "Pipeline items", Key: []string{"item_id"}, Cursor: true,
		Columns: []Column{
			{Name: "item_id", Type: "text"}, {Name: "status", Type: "text"}, {Name: "source_type", Type: "text"},
			{Name: "ingest", Type: "text"}, {Name: "current_revision_id", Type: "text", Optional: true},
			{Name: "created_at", Type: "timestamptz"}, {Name: "updated_at", Type: "timestamptz"},
		}, Operations: pipelineOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		limit := min(q.Limit, 200)
		v := url.Values{"limit": {strconv.Itoa(limit)}}
		if q.Cursor != "" {
			v.Set("cursor", q.Cursor)
		}
		var page struct {
			Items      []json.RawMessage `json:"items"`
			NextCursor string            `json:"next_cursor"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/items?"+v.Encode(), nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Items == nil || len(page.Items) > limit {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: page.Items, NextCursor: page.NextCursor}, nil
	}, nil)
}
