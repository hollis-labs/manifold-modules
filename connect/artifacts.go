package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"strconv"
)

// ArtifactsRecent returns newest-first metadata without exposing artifact
// titles, authors or links. One extra row detects truncation on
// this limit-only endpoint.
func ArtifactsRecent(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "artifacts.recent", Label: "Recent artifacts", Key: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "scope", Type: "text"}, {Name: "latest", Type: "int8"},
			{Name: "updated", Type: "timestamptz"}, {Name: "size", Type: "int8"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page struct {
			Artifacts []json.RawMessage `json:"artifacts"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/api/artifacts?limit="+strconv.Itoa(q.Limit+1), nil, &page); err != nil {
			return RawPage{}, err
		}
		rows := page.Artifacts
		if rows == nil || len(rows) > q.Limit+1 {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}
