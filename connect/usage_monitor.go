package connect

import (
	"context"
	"encoding/json"
	"net/http"
)

// UsageMonitorSources shows collector freshness and latest attempt status.
// Stale is provider computed and can be false after a transient poll error.
// Account IDs, principals, quotas and raw captures are excluded.
func UsageMonitorSources(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "usage-monitor.sources", Label: "Usage collectors", Key: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "collector", Type: "text"}, {Name: "stale", Type: "bool"},
			{Name: "status", Type: "text", Nullable: true}, {Name: "observed_at", Type: "timestamptz", Nullable: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page struct {
			Sources []json.RawMessage `json:"sources"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/api/usage-monitor/v1/sources", nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Sources == nil {
			return RawPage{}, ErrSchema
		}
		rows := page.Sources[:min(q.Limit, len(page.Sources))]
		for i, raw := range rows {
			var src struct {
				ID        json.RawMessage `json:"id"`
				Collector json.RawMessage `json:"collector"`
				Stale     json.RawMessage `json:"stale"`
				Latest    *struct {
					Data struct {
						Status     *string `json:"status"`
						ObservedAt *string `json:"observed_at"`
					} `json:"data"`
				} `json:"latest_attempt"`
			}
			if json.Unmarshal(raw, &src) != nil {
				return RawPage{}, ErrSchema
			}
			var status, observedAt *string
			if src.Latest != nil {
				status, observedAt = src.Latest.Data.Status, src.Latest.Data.ObservedAt
				if status == nil || observedAt == nil {
					return RawPage{}, ErrSchema
				}
			}
			row, err := json.Marshal(map[string]any{
				"id": src.ID, "collector": src.Collector, "stale": src.Stale,
				"status": status, "observed_at": observedAt,
			})
			if err != nil {
				return RawPage{}, ErrSchema
			}
			rows[i] = row
		}
		return RawPage{Rows: rows, Truncated: len(page.Sources) > q.Limit}, nil
	}, nil)
}

// UsageMonitorCapacity reports the provider's normalized allowance per
// enabled account and model group. The same provider and model group can
// occur more than once. Omitting account identifiers leaves no unique key.
// Unknown availability and remaining percentage stay null.
func UsageMonitorCapacity(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "usage-monitor.capacity", Label: "Model capacity", Columns: []Column{
		{Name: "provider", Type: "text"}, {Name: "model_group", Type: "text"}, {Name: "billing_type", Type: "text"},
		{Name: "available", Type: "bool", Nullable: true}, {Name: "effective_remaining_percent", Type: "float8", Nullable: true},
		{Name: "reset_credits_available", Type: "int8", Optional: true}, {Name: "confidence", Type: "text"},
		{Name: "health", Type: "text"}, {Name: "stale", Type: "bool"}, {Name: "observed_at", Type: "timestamptz", Optional: true},
	}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page struct {
			Entries []json.RawMessage `json:"entries"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/api/usage-monitor/v1/capacity", nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Entries == nil {
			return RawPage{}, ErrSchema
		}
		rows := page.Entries[:min(q.Limit, len(page.Entries))]
		for i, raw := range rows {
			var entry, freshness map[string]json.RawMessage
			if json.Unmarshal(raw, &entry) != nil || json.Unmarshal(entry["freshness"], &freshness) != nil || freshness == nil {
				return RawPage{}, ErrSchema
			}
			// Extract freshness explicitly. A top-level field with the same
			// name cannot supply a missing value from the nested object.
			fields := make(map[string]json.RawMessage, len(d.Columns))
			for _, c := range d.Columns {
				source := entry
				switch c.Name {
				case "health", "stale", "observed_at":
					source = freshness
				}
				if value, ok := source[c.Name]; ok {
					fields[c.Name] = value
				}
			}
			row, err := json.Marshal(fields)
			if err != nil {
				return RawPage{}, ErrSchema
			}
			rows[i] = row
		}
		return RawPage{Rows: rows, Truncated: len(page.Entries) > q.Limit}, nil
	}, nil)
}
