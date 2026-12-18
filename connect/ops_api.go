package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Ops wire contract: shared-services ops/operating-verbs.yaml and ops/TOOLS.md
// at ee5bd3ac15bc6b0d31929c21770def55f3c5cfc3 (see OPS.md). The item tools
// run through the stateless /mcp endpoint. Reads are ops.items (see ops.go),
// ops.activity and ops.activity.sources. Writes are the typed item_update and
// item_move operations on ops.items, enabled only by EnableOpsWrites.

var (
	opsStages     = []string{"planned", "parked", "queued", "in_flight", "landing", "complete", "dropped"}
	opsPriorities = []string{"p0", "p1", "p2", "p3"}
	// opsULID matches the Registry workstream and correlation identifiers.
	opsULID = regexp.MustCompile(`^[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
)

func opsItemInput() []Column {
	return []Column{
		{Name: "title", Type: "text", Optional: true}, {Name: "owner", Type: "text", Optional: true},
		{Name: "priority", Type: "text", Optional: true}, {Name: "parent", Type: "text", Optional: true},
		{Name: "project", Type: "text", Optional: true}, {Name: "purpose", Type: "text", Optional: true},
		{Name: "notes", Type: "text", Optional: true}, {Name: "triaged", Type: "bool", Optional: true},
	}
}

// opsOperations are the reviewed typed writes for ops.items. Neither is
// marked idempotent: Ops converges on a repeated move but does not
// deduplicate on a key, and a repeat could undo a later move by someone else.
func opsOperations() []Operation {
	return []Operation{
		{ID: "update", Version: 1, Scope: ScopeItem, Input: opsItemInput(), Revision: "rev",
			Sensitive:   []string{"purpose", "notes"},
			Invalidates: Invalidation{Detail: true, List: true}},
		{ID: "move", Version: 1, Scope: ScopeItem,
			Input:       []Column{{Name: "to", Type: "text"}, {Name: "why", Type: "text"}},
			Sensitive:   []string{"why"},
			Invalidates: Invalidation{Detail: true, List: true}},
	}
}

type opsUpdateInput struct {
	Title    *string `json:"title,omitempty"`
	Owner    *string `json:"owner,omitempty"`
	Priority *string `json:"priority,omitempty"`
	Parent   *string `json:"parent,omitempty"`
	Project  *string `json:"project,omitempty"`
	Purpose  *string `json:"purpose,omitempty"`
	Notes    *string `json:"notes,omitempty"`
	Triaged  *bool   `json:"triaged,omitempty"`
}

type opsMoveInput struct {
	To  string `json:"to"`
	Why string `json:"why"`
}

func within(v *string, min, max int) bool {
	if v == nil {
		return true
	}
	n := utf8.RuneCountInString(*v)
	return n >= min && n <= max
}

// check refuses a malformed update before any provider call and returns the
// wire arguments. Passing an empty owner, parent or project clears it (the
// provider's documented behavior); an empty title is refused.
func (in opsUpdateInput) args(id string, base int) (map[string]any, error) {
	a := map[string]any{"id": id, "base_rev": base}
	n := 0
	for k, v := range map[string]*string{"title": in.Title, "owner": in.Owner, "priority": in.Priority,
		"parent": in.Parent, "project": in.Project, "purpose": in.Purpose, "notes": in.Notes} {
		if v != nil {
			a[k] = *v
			n++
		}
	}
	if in.Triaged != nil {
		a["triaged"] = *in.Triaged
		n++
	}
	switch {
	case n == 0,
		!within(in.Title, 1, 200), !within(in.Owner, 0, 300), !within(in.Project, 0, 100), !within(in.Parent, 0, 64),
		!within(in.Purpose, 0, 4000), !within(in.Notes, 0, 8000),
		in.Priority != nil && !slices.Contains(opsPriorities, *in.Priority):
		return nil, ErrInvalid
	}
	return a, nil
}

// opsWriteFailure maps a provider error code. conflict carries the current
// revision (a number) so callers can reload; every other code except the
// proven non-applying ones is left to the SDK as an unknown outcome.
func opsWriteFailure(code string, raw json.RawMessage) error {
	switch code {
	case "unauthorized", "forbidden", "scope_required", "access_denied":
		return ErrDenied
	case "conflict":
		var env struct {
			Error struct {
				Details struct {
					Current json.Number `json:"current_rev"`
				}
			}
		}
		c := &ConflictError{}
		if json.Unmarshal(raw, &env) == nil {
			if n, err := env.Error.Details.Current.Int64(); err == nil && n > 0 {
				c.Current = strconv.FormatInt(n, 10)
			}
		}
		return c
	case "validation", "not_found":
		return ErrRejected
	}
	return &UnclassifiedError{}
}

// UnclassifiedError is a provider failure that does not prove nothing was
// applied. It carries no provider text.
type UnclassifiedError struct{}

func (*UnclassifiedError) Error() string { return "unclassified provider failure" }

// opsWrite sends one item write and returns the item row.
func opsWrite(ctx context.Context, h HTTP, tool string, args map[string]any, wantID string) (json.RawMessage, error) {
	var reply struct {
		Result json.RawMessage `json:"result"`
	}
	if err := h.writeTool(ctx, tool, args, &reply, opsWriteFailure); err != nil {
		return nil, err
	}
	var row struct {
		ID string `json:"id"`
	}
	if len(reply.Result) == 0 || json.Unmarshal(reply.Result, &row) != nil || row.ID != wantID {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return reply.Result, nil
}

// EnableOpsWrites enables the reviewed update and move operations on an
// ops.items source for a write-capable app binding. Without this call the
// source stays read-only. Profiles never enable writes.
func EnableOpsWrites(s *Source, h HTTP, app AppBinding) error {
	if s == nil || s.Describe().ID != "ops.items" {
		return fmt.Errorf("%w: not an ops.items source", ErrInvalid)
	}
	update := ClientWrite(func(ctx context.Context, r WriteRequest, in opsUpdateInput) (json.RawMessage, error) {
		base, err := strconv.Atoi(r.ExpectedRevision)
		if err != nil || base < 1 {
			return nil, ErrInvalid
		}
		a, err := in.args(r.Subject, base)
		if err != nil {
			return nil, err
		}
		return opsWrite(ctx, h, "item_update", a, r.Subject)
	})
	move := ClientWrite(func(ctx context.Context, r WriteRequest, in opsMoveInput) (json.RawMessage, error) {
		if !slices.Contains(opsStages, in.To) || utf8.RuneCountInString(in.Why) < 1 || utf8.RuneCountInString(in.Why) > 1000 || strings.TrimSpace(in.Why) == "" {
			return nil, ErrInvalid
		}
		return opsWrite(ctx, h, "item_move", map[string]any{"id": r.Subject, "to": in.To, "why": in.Why}, r.Subject)
	})
	return s.EnableOperations(app,
		ReviewedPlan{Source: "ops.items", Operations: map[string]int{"update": 1, "move": 1}},
		map[string]OperationFunc{"update": update, "move": move})
}

// opsSelector validates the activity selector: exactly one workstream or
// correlation, named explicitly. Bare ULIDs and "workstream:" values select a
// workstream; "correlation:" selects one correlation.
func opsSelector(id string) (key, value string, err error) {
	switch {
	case strings.HasPrefix(id, "correlation:") && opsULID.MatchString(strings.TrimPrefix(id, "correlation:")):
		return "correlation_id", id, nil
	case opsULID.MatchString(strings.TrimPrefix(id, "workstream:")):
		return "workstream_id", id, nil
	}
	return "", "", fmt.Errorf("%w: give a workstream (workstream:<ULID> or bare ULID) or correlation:<ULID>", ErrInvalid)
}

type opsActivityReply struct {
	Result struct {
		Items     []json.RawMessage         `json:"items"`
		Truncated bool                      `json:"truncated"`
		Sources   map[string]opsSourceState `json:"sources"`
	} `json:"result"`
}

type opsSourceState struct {
	OK      bool   `json:"ok"`
	Count   int    `json:"count"`
	Partial bool   `json:"partial"`
	Error   string `json:"error"`
	Dropped int    `json:"dropped"`
}

// state classifies a source read without passing provider text on.
func (s opsSourceState) state() string {
	e := strings.ToLower(s.Error)
	switch {
	case s.OK && !s.Partial:
		return "ok"
	case s.OK:
		return "partial"
	case strings.Contains(e, "forbidden") || strings.Contains(e, "unauthorized") || strings.Contains(e, "denied"):
		return "refused"
	case strings.Contains(e, "unavailable") || strings.Contains(e, "timeout"):
		return "unavailable"
	}
	return "failed"
}

func readOpsActivity(ctx context.Context, h HTTP, q Query) (opsActivityReply, error) {
	key, value, err := opsSelector(q.WorkstreamID)
	if err != nil {
		return opsActivityReply{}, err
	}
	args := map[string]any{key: value, "limit": min(q.Limit, 500)}
	if q.From != "" {
		t, err := time.Parse(time.DateOnly, q.From)
		if err != nil {
			return opsActivityReply{}, ErrInvalid
		}
		args["since"] = t.UTC().Format(time.RFC3339)
	}
	var v opsActivityReply
	if err := h.callTool(ctx, "activity", args, &v); err != nil {
		return opsActivityReply{}, err
	}
	if v.Result.Items == nil || v.Result.Sources == nil || len(v.Result.Items) > args["limit"].(int) {
		return opsActivityReply{}, ErrSchema
	}
	return v, nil
}

// OpsActivity reads the Ops activity roll-up of one workstream or one
// correlation, oldest first. Select it with Query.WorkstreamID: a workstream
// (workstream:<ULID> or the bare ULID) or correlation:<ULID>. A selector is
// required; the caller's own workstream is never assumed. Free-text summaries,
// evidence, sessions and runs are not projected. The page is Truncated when the
// provider cut the roll-up or any source was partial or failed; read
// OpsActivitySources for which. Query.From (a date) sets the lower bound.
func OpsActivity(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "ops.activity", Label: "Operations activity", Key: []string{"ref", "kind"}, Filters: []string{"workstream_id", "from"},
		Columns: []Column{
			{Name: "ref", Type: "text"}, {Name: "kind", Type: "text"}, {Name: "source", Type: "text"}, {Name: "at", Type: "timestamptz"},
			{Name: "actor", Type: "text", Optional: true}, {Name: "workstream_id", Type: "text", Optional: true},
			{Name: "workstream_basis", Type: "text", Optional: true}, {Name: "correlation_id", Type: "text", Optional: true},
			{Name: "correlation_basis", Type: "text", Optional: true}, {Name: "task", Type: "text", Optional: true},
			{Name: "state", Type: "text", Optional: true}, {Name: "missing", Type: "json", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		v, err := readOpsActivity(ctx, h, q)
		if err != nil {
			return RawPage{}, err
		}
		partial := v.Result.Truncated
		for _, s := range v.Result.Sources {
			partial = partial || s.state() != "ok"
		}
		return RawPage{Rows: v.Result.Items, Truncated: partial}, nil
	}, nil)
}

// OpsActivitySources reports, per source behind the roll-up (Registry
// correlations, Tesseract events, Torque comments), whether it was read in full,
// partially, was refused or failed. It issues its own provider read.
func OpsActivitySources(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "ops.activity.sources", Label: "Operations activity sources", Key: []string{"source"}, Filters: []string{"workstream_id", "from"},
		Columns: []Column{
			{Name: "source", Type: "text"}, {Name: "state", Type: "text"}, {Name: "ok", Type: "bool"},
			{Name: "count", Type: "int8"}, {Name: "dropped", Type: "int8", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		v, err := readOpsActivity(ctx, h, q)
		if err != nil {
			return RawPage{}, err
		}
		names := make([]string, 0, len(v.Result.Sources))
		for n := range v.Result.Sources {
			names = append(names, n)
		}
		sort.Strings(names)
		rows := make([]json.RawMessage, 0, len(names))
		for _, n := range names {
			s := v.Result.Sources[n]
			row, err := json.Marshal(map[string]any{"source": n, "state": s.state(), "ok": s.OK, "count": s.Count, "dropped": s.Dropped})
			if err != nil {
				return RawPage{}, err
			}
			rows = append(rows, row)
		}
		return RawPage{Rows: rows[:min(q.Limit, len(rows))], Truncated: len(rows) > q.Limit}, nil
	}, nil)
}
