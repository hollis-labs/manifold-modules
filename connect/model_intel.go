package connect

import (
	"context"
	"encoding/json"
	"net/http"
)

// ModelIntelOfferings uses the read-only models_search operation. Its opaque
// cursor binds both the catalog revision and request filters, including limit.
func ModelIntelOfferings(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "model-intel.offerings", Label: "Model offerings", Key: []string{"offering_id"}, Cursor: true,
		Columns: []Column{
			{Name: "offering_id", Type: "text"}, {Name: "model_id", Type: "text"}, {Name: "provider", Type: "text"},
			{Name: "provider_model", Type: "text"}, {Name: "type", Type: "text", Optional: true},
			{Name: "status", Type: "text", Optional: true}, {Name: "context", Type: "int8", Nullable: true},
			{Name: "output_limit", Type: "int8", Nullable: true},
			{Name: "input_usd_per_million", Type: "float8", Nullable: true},
			{Name: "output_usd_per_million", Type: "float8", Nullable: true},
			{Name: "catalog_status", Type: "text"}, {Name: "stale_after", Type: "timestamptz"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		req := struct {
			Limit  int    `json:"limit"`
			Cursor string `json:"cursor,omitempty"`
		}{min(q.Limit, 200), q.Cursor}
		var page struct {
			Offerings  []map[string]json.RawMessage `json:"offerings"`
			Cursor     string                       `json:"cursor"`
			Status     json.RawMessage              `json:"catalog_status"`
			StaleAfter json.RawMessage              `json:"stale_after"`
		}
		if err := h.DoJSON(ctx, http.MethodPost, "/api/model-intel/v1/models_search", req, &page); err != nil {
			return RawPage{}, err
		}
		if page.Offerings == nil || len(page.Offerings) > req.Limit {
			return RawPage{}, ErrSchema
		}
		// Catalog freshness is independent of the Connect cache's read time.
		out := RawPage{Rows: make([]json.RawMessage, len(page.Offerings)), NextCursor: page.Cursor}
		for i, row := range page.Offerings {
			if row == nil {
				return RawPage{}, ErrSchema
			}
			row["catalog_status"], row["stale_after"] = page.Status, page.StaleAfter
			raw, err := json.Marshal(row)
			if err != nil {
				return RawPage{}, ErrSchema
			}
			out.Rows[i] = raw
		}
		return out, nil
	}, nil)
}
