package connect

import (
	"context"
	"encoding/json"
	"net/http"
)

// TetherSessions reads open sessions from Tether v2's read-only presence
// surface (tether.presence). Titles, launch context and token IDs stay private.
// Typed launch and close writes are opt-in; see EnableTetherWrites and TETHER.md.
// The host lists all sessions in creation order without a continuation token.
func TetherSessions(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tether.sessions", Label: "Open sessions", Key: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "seat", Type: "text"}, {Name: "state", Type: "text"},
			{Name: "process_alive", Type: "bool"}, {Name: "queued", Type: "int8"},
			{Name: "created_at", Type: "timestamptz"}, {Name: "started_at", Type: "timestamptz", Optional: true},
			{Name: "last_event_at", Type: "timestamptz", Optional: true}, {Name: "observed_at", Type: "timestamptz"},
			{Name: "launch_id", Type: "text", Optional: true}, {Name: "closed", Type: "bool", Optional: true},
		}, Operations: tetherOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page struct {
			Complete *bool             `json:"complete"`
			Sessions []json.RawMessage `json:"sessions"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/presence/v1/sessions", nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Sessions == nil || page.Complete == nil {
			return RawPage{}, ErrSchema
		}
		rows := page.Sessions
		return RawPage{Rows: rows[:min(len(rows), q.Limit)], Truncated: !*page.Complete || len(rows) > q.Limit}, nil
	}, nil)
}
