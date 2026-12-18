package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
	"strings"
)

// Cerberus projects the resource inventory and single-resource status onto
// their common fields. Logs, executable paths, URLs and diagnostics stay at
// the provider. The list endpoint has no continuation contract.
func Cerberus(h HTTP, p Policy) *Source {
	const resources = "/api/resources"
	d := Descriptor{ID: "cerberus.resources", Label: "Resources", Key: []string{"id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "name", Type: "text"}, {Name: "type", Type: "text"},
			{Name: "project", Type: "text"}, {Name: "connector", Type: "text"},
			{Name: "host", Type: "text", Optional: true},
			{Name: "status", Type: "text", Optional: true}, {Name: "mode", Type: "text", Optional: true},
			{Name: "supervisor", Type: "text", Optional: true}, {Name: "operator_stopped", Type: "bool", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			if strings.ContainsAny(q.ID, "/\\") || q.ID == "." || q.ID == ".." || strings.TrimSpace(q.ID) == "" {
				return RawPage{}, ErrInvalid
			}
			var raw json.RawMessage
			if err := h.DoJSON(ctx, http.MethodGet, resources+"/"+url.PathEscape(q.ID)+"/status", nil, &raw); err != nil {
				return RawPage{}, err
			}
			var row struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(raw, &row) != nil || row.ID != q.ID {
				return RawPage{}, ErrSchema
			}
			return RawPage{Rows: []json.RawMessage{raw}}, nil
		}
		var rows []json.RawMessage
		if err := h.DoJSON(ctx, http.MethodGet, resources, nil, &rows); err != nil {
			return RawPage{}, err
		}
		if rows == nil {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: rows[:min(len(rows), q.Limit)], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}

// CerberusHosts exposes the machine inventory keyed by host.name. Only
// selected scalar fields enter the cache, never the nested host documents.
func CerberusHosts(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "cerberus.hosts", Label: "Hosts", Key: []string{"name"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "name", Type: "text"}, {Name: "state", Type: "text"}, {Name: "stale", Type: "bool"},
			{Name: "hostname", Type: "text", Optional: true}, {Name: "role", Type: "text", Optional: true},
			{Name: "provider", Type: "text", Optional: true}, {Name: "status", Type: "text", Optional: true},
			{Name: "onboarding_stage", Type: "text", Optional: true},
			{Name: "last_seen", Type: "timestamptz", Optional: true}, {Name: "checked_at", Type: "timestamptz", Optional: true},
			{Name: "probed_at", Type: "timestamptz", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		const path = "/api/hosts"
		var rows []json.RawMessage
		if q.ID != "" {
			if !hostName(q.ID) {
				return RawPage{}, ErrInvalid
			}
			var row json.RawMessage
			if err := h.DoJSON(ctx, http.MethodGet, path+"/"+url.PathEscape(q.ID), nil, &row); err != nil {
				return RawPage{}, err
			}
			rows = []json.RawMessage{row}
		} else if err := h.DoJSON(ctx, http.MethodGet, path, nil, &rows); err != nil {
			return RawPage{}, err
		}
		if rows == nil {
			return RawPage{}, ErrSchema
		}
		page := RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit}
		for i, raw := range page.Rows {
			row, err := hostRow(raw, q.ID)
			if err != nil {
				return RawPage{}, err
			}
			page.Rows[i] = row
		}
		return page, nil
	}, nil)
}

// The provider reserves underscore-prefixed host paths for aggregate reads.
func hostName(name string) bool {
	return strings.TrimSpace(name) != "" && name != "." && name != ".." && !strings.HasPrefix(name, "_") && !strings.ContainsAny(name, "/\\%\x00\r\n")
}

func hostRow(raw json.RawMessage, id string) (json.RawMessage, error) {
	var view map[string]json.RawMessage
	var host map[string]json.RawMessage
	var name string
	if json.Unmarshal(raw, &view) != nil || json.Unmarshal(view["host"], &host) != nil ||
		json.Unmarshal(host["name"], &name) != nil || !hostName(name) || id != "" && name != id {
		return nil, ErrSchema
	}
	fields := make(map[string]json.RawMessage)
	for _, key := range []string{"name", "hostname", "role", "provider"} {
		if v, ok := host[key]; ok {
			fields[key] = v
		}
	}
	for _, key := range []string{"state", "stale", "onboarding_stage", "last_seen", "checked_at", "probed_at"} {
		if v, ok := view[key]; ok {
			fields[key] = v
		}
	}
	if v, ok := view["status"]; ok {
		var status map[string]json.RawMessage
		if json.Unmarshal(v, &status) != nil || status["status"] == nil {
			return nil, ErrSchema
		}
		fields["status"] = status["status"]
	}
	return json.Marshal(fields)
}
