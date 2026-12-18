package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
)

// RegistryRecords lists published catalog records or looks up an exact opaque
// ID. The optional version column is the revision a write must send.
// Typed writes stay disabled until EnableRegistryWrites. Registry binds each cursor to the caller, query and page size.
func RegistryRecords(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "registry.records", Label: "Registry records", Key: []string{"id"}, Filters: []string{"id"}, Cursor: true,
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "kind", Type: "text"}, {Name: "schema", Type: "text"},
			{Name: "lifecycle", Type: "text"}, {Name: "publication", Type: "text"}, {Name: "updated_at", Type: "timestamptz"},
			{Name: registryVersion, Type: "text", Optional: true},
		},
		Operations: registryOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			var row json.RawMessage
			if err := h.DoJSON(ctx, http.MethodGet, "/v1/record?id="+url.QueryEscape(q.ID), nil, &row); err != nil {
				return RawPage{}, err
			}
			var fields map[string]json.RawMessage
			var id string
			if json.Unmarshal(row, &fields) != nil || DecodeField(fields, "id", false, &id) != nil || id != q.ID {
				return RawPage{}, ErrSchema
			}
			return RawPage{Rows: []json.RawMessage{row}}, nil
		}
		var args struct {
			Query Query `json:"query"`
		}
		args.Query = Query{Limit: min(q.Limit, 200), Cursor: q.Cursor}
		encoded, err := json.Marshal(args)
		if err != nil {
			return RawPage{}, err
		}
		var page struct {
			Records []json.RawMessage `json:"records"`
			HasMore *bool             `json:"has_more"`
			Cursor  string            `json:"cursor"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/records?args="+url.QueryEscape(string(encoded)), nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Records == nil || len(page.Records) > args.Query.Limit || page.HasMore == nil {
			return RawPage{}, ErrSchema
		}
		if *page.HasMore != (page.Cursor != "") || *page.HasMore && len(page.Records) == 0 {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: page.Records, NextCursor: page.Cursor}, nil
	}, nil)
}
