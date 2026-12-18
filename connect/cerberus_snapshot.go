package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"strconv"
)

// Project nested metrics too. Newly introduced provider fields must not
// silently reach a dashboard or the shared source cache.
type fleetMetrics struct {
	TS     string   `json:"ts"`
	CPU    *float64 `json:"cpu_percent"`
	Used   *int64   `json:"memory_used"`
	Total  *int64   `json:"memory_total"`
	Load1  *float64 `json:"load1"`
	Load5  *float64 `json:"load5"`
	Load15 *float64 `json:"load15"`
	Disks  []struct {
		Mount string `json:"mount"`
		Used  int64  `json:"used"`
		Total int64  `json:"total"`
	} `json:"disks"`
}

type fleetHost struct {
	Name      string        `json:"name"`
	Roles     []string      `json:"roles"`
	Reachable *bool         `json:"reachable"`
	LastSeen  *string       `json:"last_seen"`
	Stale     *bool         `json:"stale"`
	Latest    *fleetMetrics `json:"latest"`
	Gap       *struct {
		Code   string `json:"code"`
		Detail string `json:"detail"`
	} `json:"metrics_gap"`
	Series []struct {
		fleetMetrics
		SampleAt *string `json:"sample_at"`
	} `json:"series"`
}

// CerberusFleetSnapshot reads stored host telemetry. Unlike a host probe
// this does not initiate contact with a machine.
func CerberusFleetSnapshot(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "cerberus.fleet_snapshot", Label: "Fleet metrics", Key: []string{"name"}, Cursor: true,
		Columns: []Column{
			{Name: "name", Type: "text"}, {Name: "roles", Type: "json", Nullable: true},
			{Name: "reachable", Type: "bool", Nullable: true}, {Name: "last_seen", Type: "timestamptz", Nullable: true},
			{Name: "stale", Type: "bool"}, {Name: "latest", Type: "json", Nullable: true},
			{Name: "metrics_gap", Type: "json", Nullable: true}, {Name: "series", Type: "json", Nullable: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var offset int
		if q.Cursor != "" {
			n, err := strconv.ParseUint(q.Cursor, 10, 31)
			if err != nil || n == 0 {
				return RawPage{}, ErrInvalid
			}
			offset = int(n)
		}
		page := RawPage{Rows: make([]json.RawMessage, 0, q.Limit)}
		for len(page.Rows) < q.Limit {
			limit := min(100, q.Limit-len(page.Rows))
			var snap struct {
				Schema string      `json:"schema"`
				Hosts  []fleetHost `json:"hosts"`
				Next   *int        `json:"next_offset"`
			}
			path := fmt.Sprintf("/api/hosts/_fleet_snapshot?offset=%d&limit=%d", offset, limit)
			if err := h.DoJSON(ctx, http.MethodGet, path, nil, &snap); err != nil {
				return RawPage{}, err
			}
			if snap.Schema != "cerberus.fleet.snapshot.v1" || snap.Hosts == nil || len(snap.Hosts) > limit {
				return RawPage{}, ErrSchema
			}
			for _, host := range snap.Hosts {
				if host.Name == "" || host.Stale == nil {
					return RawPage{}, ErrSchema
				}
				row, err := json.Marshal(host)
				if err != nil {
					return RawPage{}, ErrSchema
				}
				page.Rows = append(page.Rows, row)
			}
			if snap.Next == nil {
				return page, nil
			}
			if len(snap.Hosts) == 0 || *snap.Next != offset+len(snap.Hosts) {
				return RawPage{}, ErrSchema
			}
			offset = *snap.Next
		}
		page.NextCursor = strconv.Itoa(offset)
		return page, nil
	}, nil)
}
