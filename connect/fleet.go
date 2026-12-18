package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"slices"
)

// FleetPresence reads Registry's fleet snapshot in online, stale, offline
// order. A record can have several sessions. Session IDs, addresses, hosts,
// notes and handoffs are intentionally omitted. It needs the presence-only
// scope registry.fleet.read. Typed lifecycle writes (login, heartbeat, logout of
// the caller's own session) are opt-in; see EnableFleetWrites and FLEET.md.
func FleetPresence(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "fleet.presence", Label: "Fleet presence",
		Columns: []Column{
			{Name: "record_id", Type: "text"}, {Name: "runtime", Type: "text"}, {Name: "state", Type: "text"},
			{Name: "login_at", Type: "timestamptz"}, {Name: "last_seen", Type: "timestamptz"},
			{Name: "logout_at", Type: "timestamptz", Optional: true},
		}, Operations: fleetOperations()}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var who struct {
			Online  []json.RawMessage `json:"online"`
			Stale   []json.RawMessage `json:"stale"`
			Offline []json.RawMessage `json:"offline"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/fleet/who", nil, &who); err != nil {
			return RawPage{}, err
		}
		if who.Online == nil || who.Stale == nil || who.Offline == nil {
			return RawPage{}, ErrSchema
		}
		rows := slices.Concat(who.Online, who.Stale, who.Offline)
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}
