package connect

import (
	"context"
	"encoding/json"
	"time"
)

// TranscriptStats reads aggregate counts from shared-services' transcript_stats.
// From and To select sessions active in an inclusive UTC date window (default
// today and the six preceding days). The provider groups by session start day,
// which may predate the window, and ranks days by number of sessions.
func TranscriptStats(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "transcripts.stats", Label: "Transcript activity by start day", Key: []string{"key"}, Filters: []string{"from", "to"},
		Columns: []Column{
			{Name: "key", Type: "date"}, {Name: "sessions", Type: "int8"}, {Name: "turns", Type: "int8"},
			{Name: "tool_calls", Type: "int8"}, {Name: "tool_errors", Type: "int8"}, {Name: "error_rate", Type: "float8"},
			{Name: "compactions", Type: "int8"}, {Name: "requests", Type: "int8"}, {Name: "output_tokens", Type: "int8"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		// The tool has no cursor or total. Ask for one extra group when
		// possible and conservatively mark a full provider page incomplete.
		const maxGroups = 200
		limit := min(q.Limit+1, maxGroups)
		args := map[string]any{"group_by": "day", "limit": limit}
		if q.From == "" && q.To == "" {
			today := time.Now().UTC()
			q.From = today.AddDate(0, 0, -6).Format(time.DateOnly)
			q.To = today.Format(time.DateOnly)
		}
		if q.From != "" {
			args["since"] = q.From + "T00:00:00Z"
		}
		if q.To != "" {
			end, _ := time.Parse(time.DateOnly, q.To) // validated by Source.Read
			until := end.AddDate(0, 0, 1)
			if until.Year() > 9999 {
				return RawPage{}, ErrInvalid
			}
			args["until"] = until.Format(time.RFC3339)
		}
		var result struct {
			GroupBy string            `json:"group_by"`
			Groups  []json.RawMessage `json:"groups"`
		}
		if err := h.callTool(ctx, "transcript_stats", args, &result); err != nil {
			return RawPage{}, err
		}
		rows := result.Groups
		if result.GroupBy != "day" || rows == nil || len(rows) > limit {
			return RawPage{}, ErrSchema
		}
		// Never expose a name or identifier if the group key changes.
		for _, row := range rows {
			var group struct {
				Key string `json:"key"`
			}
			if json.Unmarshal(row, &group) != nil {
				return RawPage{}, ErrSchema
			}
			if _, err := time.Parse(time.DateOnly, group.Key); err != nil {
				return RawPage{}, ErrSchema
			}
		}
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) == limit}, nil
	}, nil)
}
