package connect

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

// EventGap means the bus cannot replay the requested position. Reconcile
// before accepting the suggested recovery point. No events are silently lost.
type EventGap struct {
	Reason       string
	ResumeCursor string
}

func (g *EventGap) Error() string { return "events replay gap: " + g.Reason }
func (g *EventGap) Unwrap() error { return ErrIncomplete }

type eventPosition struct {
	Epoch      string `json:"epoch"`
	After      string `json:"after"`
	Workstream string `json:"workstream,omitempty"`
}

func (p eventPosition) token() string {
	b, _ := json.Marshal(p)
	return base64.RawURLEncoding.EncodeToString(b)
}

func eventStart(q Query) (eventPosition, error) {
	if strings.TrimSpace(q.WorkstreamID) != q.WorkstreamID {
		return eventPosition{}, ErrInvalid
	}
	if q.Cursor == "" {
		return eventPosition{After: "0", Workstream: q.WorkstreamID}, nil
	}
	b, err := base64.RawURLEncoding.DecodeString(q.Cursor)
	var p eventPosition
	if err != nil || json.Unmarshal(b, &p) != nil || p.Epoch == "" || len(p.Epoch) > 128 || p.Workstream != q.WorkstreamID {
		return eventPosition{}, ErrInvalid
	}
	if _, err := strconv.ParseUint(p.After, 10, 64); err != nil {
		return eventPosition{}, ErrInvalid
	}
	return p, nil
}

type eventPage struct {
	Epoch string `json:"epoch"`
	Head  string `json:"head"`
	Next  string `json:"next"`
	Gap   *struct {
		Reason string `json:"reason"`
	} `json:"gap"`
	Events []json.RawMessage `json:"events"`
}

// EventsActivity pulls shared runtime events oldest first. The in-process
// Events invalidator is independent of this provider and its replay cursor.
func EventsActivity(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "events.activity", Label: "Shared activity", Cursor: true, Key: []string{"id"}, Filters: []string{"workstream_id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "cursor", Type: "text"}, {Name: "kind", Type: "text"}, {Name: "app", Type: "text"},
			{Name: "time", Type: "timestamptz"}, {Name: "recorded_at", Type: "timestamptz"},
			{Name: "summary", Type: "text", Optional: true}, {Name: "session_id", Type: "text", Optional: true},
			{Name: "workstream_id", Type: "text", Optional: true}, {Name: "project_id", Type: "text", Optional: true},
			{Name: "task_id", Type: "text", Optional: true}, {Name: "run_id", Type: "text", Optional: true}, {Name: "launch_id", Type: "text", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		pos, err := eventStart(q)
		if err != nil {
			return RawPage{}, err
		}
		// The bus can return large envelopes. Stay under Connect's body budget.
		limit := min(q.Limit, 50)
		v := url.Values{"after": {pos.After}, "limit": {strconv.Itoa(limit)}}
		if pos.Workstream != "" {
			v.Set("scope.workstream_id", pos.Workstream)
		}
		if pos.Epoch != "" {
			v.Set("epoch", pos.Epoch)
		}
		var reply eventPage
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/events?"+v.Encode(), nil, &reply); err != nil {
			return RawPage{}, err
		}
		return reply.project(pos, limit)
	}, nil)
}

func (r eventPage) project(pos eventPosition, limit int) (RawPage, error) {
	head, e1 := strconv.ParseUint(r.Head, 10, 64)
	next, e2 := strconv.ParseUint(r.Next, 10, 64)
	if e1 != nil || e2 != nil || next > head || r.Epoch == "" || len(r.Epoch) > 128 || r.Events == nil || len(r.Events) > limit {
		return RawPage{}, ErrSchema
	}
	resume := eventPosition{Epoch: r.Epoch, After: r.Next, Workstream: pos.Workstream}.token()
	if r.Gap != nil {
		if len(r.Events) != 0 {
			return RawPage{}, ErrSchema
		}
		switch r.Gap.Reason {
		case "pruned", "cursor_ahead", "epoch_changed":
			return RawPage{}, &EventGap{Reason: r.Gap.Reason, ResumeCursor: resume}
		default:
			return RawPage{}, ErrSchema
		}
	}
	last, _ := strconv.ParseUint(pos.After, 10, 64)
	if pos.Epoch != "" && r.Epoch != pos.Epoch || next < last || next == last && next < head {
		return RawPage{}, ErrSchema
	}
	page := RawPage{Rows: make([]json.RawMessage, 0, len(r.Events)), ResumeCursor: resume}
	if next < head {
		page.NextCursor = resume
	}
	for _, raw := range r.Events {
		var row map[string]json.RawMessage
		var scope map[string]json.RawMessage
		var id, cursor, ws string
		if json.Unmarshal(raw, &row) != nil || string(row["schema_version"]) != `"1"` ||
			json.Unmarshal(row["id"], &id) != nil || id == "" || json.Unmarshal(row["cursor"], &cursor) != nil ||
			json.Unmarshal(row["scope"], &scope) != nil || scope == nil {
			return RawPage{}, ErrSchema
		}
		n, err := strconv.ParseUint(cursor, 10, 64)
		if err != nil || n <= last || n > next {
			return RawPage{}, ErrSchema
		}
		last = n
		if pos.Workstream != "" && (json.Unmarshal(scope["workstream_id"], &ws) != nil || ws != pos.Workstream) {
			return RawPage{}, ErrSchema
		}
		// Only the provider's scope can supply these fields. Never propagate
		// arbitrary envelope data or the unprojected payload to a cached row.
		out := map[string]json.RawMessage{}
		for _, key := range []string{"id", "cursor", "time", "recorded_at", "kind", "app", "summary", "session_id"} {
			if v, ok := row[key]; ok {
				out[key] = v
			}
		}
		for _, key := range []string{"workstream_id", "project_id", "task_id", "run_id", "launch_id"} {
			if v, ok := scope[key]; ok {
				out[key] = v
			}
		}
		projected, err := json.Marshal(out)
		if err != nil {
			return RawPage{}, ErrSchema
		}
		page.Rows = append(page.Rows, projected)
	}
	return page, nil
}
