package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
)

// TesseractNamespaces lists only namespaces visible to the bound credential.
// Tesseract filters before paging. Owner IDs and policy documents are omitted.
func TesseractNamespaces(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tesseract.namespaces", Label: "Namespaces", Key: []string{"namespace"}, Cursor: true,
		Columns: []Column{
			{Name: "namespace", Type: "text"}, {Name: "owner_type", Type: "text"},
			{Name: "updated_at", Type: "timestamptz", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		v := url.Values{"limit": {strconv.Itoa(q.Limit)}}
		if q.Cursor != "" {
			v.Set("cursor", q.Cursor)
		}
		var page struct {
			Items      []json.RawMessage `json:"items"`
			Truncated  *bool             `json:"truncated"`
			NextCursor string            `json:"next_cursor"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/namespaces/list?"+v.Encode(), nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Items == nil || page.Truncated == nil || *page.Truncated != (page.NextCursor != "") {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: page.Items, NextCursor: page.NextCursor}, nil
	}, nil)
}

// TesseractQueue exposes aggregate queue health without job payloads, worker
// configuration, database paths or failure messages.
func TesseractQueue(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tesseract.queue", Label: "Queue status", Key: []string{"queue"},
		Columns: []Column{
			{Name: "queue", Type: "text"}, {Name: "enabled", Type: "bool"},
			{Name: "total", Type: "int8"}, {Name: "available", Type: "int8"},
			{Name: "delayed", Type: "int8"}, {Name: "reserved", Type: "int8"}, {Name: "failed", Type: "int8"},
			{Name: "oldest_created_at", Type: "timestamptz", Optional: true},
			{Name: "next_available_at", Type: "timestamptz", Optional: true}, {Name: "generated_at", Type: "timestamptz"},
		}}
	return Bind(d, p, func(ctx context.Context, _ Query) (RawPage, error) {
		var row json.RawMessage
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/admin/queue", nil, &row); err != nil {
			return RawPage{}, err
		}
		return RawPage{Rows: []json.RawMessage{row}}, nil
	}, nil)
}
