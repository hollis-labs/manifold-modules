package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"
)

// Tether v2 wire contract: github.com/hollis-labs/tether docs/launch-api.md,
// docs/lifecycle.md and docs/engine.md at 718adcb603189def27397f912945891753b2133a
// (see TETHER.md). Reads use the presence surface (/presence/v1, scope
// tether.presence). The two writes use the launch surface (/launch/v1, scope
// tether.launch) and are enabled only by EnableTetherWrites. Terminal I/O,
// send, steer, nudge, interrupt, restart, staging and the seat-less create are
// not part of this provider.

var (
	// tetherName is a seat or session id as a path segment.
	tetherName = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`)
	// tetherLaunchID is the provider's launch_id grammar (3 to 127 characters).
	tetherLaunchID = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{2,126}$`)
	tetherCtxKey   = regexp.MustCompile(`^[a-z][a-z0-9_]{0,31}$`)
	tetherCursor   = regexp.MustCompile(`^[0-9]{1,19}$`)
)

const tetherMaxContext = 16

// TetherConsumerHeader names the app calling a Tether host. Hosts with a consumer guard keep each
// consumer to its own sessions on the launch, presence and owner routes, and stamp the opens it
// makes with it.
const TetherConsumerHeader = "X-Tether-Consumer"

// WithTetherConsumer is h with this app's consumer identity on every request: the reads of
// TetherSessions, TetherSeats, TetherSession and TetherEvents and the writes of
// EnableTetherWrites. An empty consumer sends none. It never asks for every consumer.
func (h HTTP) WithTetherConsumer(consumer string) HTTP {
	header := h.Header.Clone()
	if header == nil {
		header = http.Header{}
	}
	header.Del(TetherConsumerHeader)
	header.Del("X-Tether-Any-Consumer")
	if consumer = strings.TrimSpace(consumer); consumer != "" {
		header.Set(TetherConsumerHeader, consumer)
	}
	h.Header = header
	return h
}

// presenceGet reads one presence document.
func presenceGet(ctx context.Context, h HTTP, path string, out any) error {
	return h.DoJSON(ctx, http.MethodGet, "/presence/v1"+path, nil, out)
}

// TetherSeats reads the host's seats with their caps and open session ids and
// states (tether.presence GET /presence/v1/seats). No seat lock, directory or
// MCP list is part of the provider's answer.
func TetherSeats(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tether.seats", Label: "Launch seats", Key: []string{"seat"},
		Columns: []Column{
			{Name: "seat", Type: "text"}, {Name: "shape", Type: "text"}, {Name: "model", Type: "text", Optional: true},
			{Name: "max_sessions", Type: "int8"}, {Name: "open_sessions", Type: "int8"}, {Name: "sessions", Type: "json"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var page struct {
			Seats []json.RawMessage `json:"seats"`
		}
		if err := presenceGet(ctx, h, "/seats", &page); err != nil {
			return RawPage{}, err
		}
		if page.Seats == nil {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: page.Seats[:min(len(page.Seats), q.Limit)], Truncated: len(page.Seats) > q.Limit}, nil
	}, nil)
}

// TetherSession reads one session's launcher view and readiness
// (GET /presence/v1/sessions/{id}). Select it with Query.ID. Readiness is the
// state, process liveness, launch outcome and any unresolved recovery; titles,
// launch context, facts, token IDs, workspace paths and controls are not
// projected.
func TetherSession(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tether.session", Label: "Session view and readiness", Key: []string{"id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "text"}, {Name: "seat", Type: "text", Optional: true}, {Name: "state", Type: "text", Optional: true},
			{Name: "launch_id", Type: "text", Optional: true}, {Name: "launch_state", Type: "text", Optional: true},
			{Name: "process_alive", Type: "bool", Optional: true}, {Name: "queued", Type: "int8", Optional: true},
			{Name: "closed", Type: "bool", Optional: true}, {Name: "prepared", Type: "bool", Optional: true},
			{Name: "recovery_state", Type: "text", Optional: true},
			{Name: "created_at", Type: "timestamptz", Optional: true}, {Name: "started_at", Type: "timestamptz", Optional: true},
			{Name: "last_event_at", Type: "timestamptz", Optional: true}, {Name: "observed_at", Type: "timestamptz", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if !tetherName.MatchString(q.ID) {
			return RawPage{}, fmt.Errorf("%w: a session ID is required", ErrInvalid)
		}
		var raw map[string]json.RawMessage
		if err := presenceGet(ctx, h, "/sessions/"+url.PathEscape(q.ID), &raw); err != nil {
			return RawPage{}, err
		}
		var id string
		if DecodeField(raw, "id", false, &id) != nil || id != q.ID {
			return RawPage{}, ErrSchema
		}
		// recovery.state is flattened so the nested record (with its error text)
		// never leaves the provider call.
		var rec struct {
			State string `json:"state"`
		}
		_ = json.Unmarshal(raw["recovery"], &rec)
		if rec.State != "" {
			raw["recovery_state"], _ = json.Marshal(rec.State)
		}
		row, err := json.Marshal(raw)
		if err != nil {
			return RawPage{}, err
		}
		return RawPage{Rows: []json.RawMessage{row}}, nil
	}, nil)
}

// TetherEvents reads the lifecycle events of every launch
// (GET /presence/v1/events?after=N). The cursor is the last sequence number; a
// page that is full carries NextCursor, and ResumeCursor always checkpoints
// the feed. Each row carries the provider's epoch: a changed epoch means the
// journal was lost and sequence numbers restarted, so a consumer restarts from
// an empty cursor. A page where the provider reports missed events is
// Truncated. Launch context, last_status and transcript references are not
// projected.
func TetherEvents(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "tether.events", Label: "Session lifecycle events", Key: []string{"epoch", "seq"}, Cursor: true,
		Columns: []Column{
			{Name: "epoch", Type: "text"}, {Name: "seq", Type: "int8"}, {Name: "kind", Type: "text"},
			{Name: "session", Type: "text"}, {Name: "seat", Type: "text", Optional: true},
			{Name: "launch_id", Type: "text", Optional: true}, {Name: "incarnation", Type: "timestamptz", Optional: true},
			{Name: "reason", Type: "text", Optional: true}, {Name: "actor", Type: "text", Optional: true},
			{Name: "at", Type: "timestamptz", Optional: true}, {Name: "recorded_at", Type: "timestamptz", Optional: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		path := "/events?limit=" + strconv.Itoa(q.Limit)
		if q.Cursor != "" {
			if !tetherCursor.MatchString(q.Cursor) {
				return RawPage{}, fmt.Errorf("%w: cursor is a sequence number", ErrInvalid)
			}
			path += "&after=" + q.Cursor
		}
		var page struct {
			Events []map[string]json.RawMessage `json:"events"`
			Next   *uint64                      `json:"next"`
			Epoch  *string                      `json:"epoch"`
			Missed bool                         `json:"missed"`
		}
		if err := presenceGet(ctx, h, path, &page); err != nil {
			return RawPage{}, err
		}
		if page.Events == nil || page.Next == nil || page.Epoch == nil || len(page.Events) > q.Limit {
			return RawPage{}, ErrSchema
		}
		epoch, _ := json.Marshal(*page.Epoch)
		rows := make([]json.RawMessage, 0, len(page.Events))
		for _, e := range page.Events {
			var seq uint64
			if DecodeField(e, "seq", false, &seq) != nil {
				return RawPage{}, ErrSchema
			}
			e["epoch"] = epoch
			row, err := json.Marshal(e)
			if err != nil {
				return RawPage{}, err
			}
			rows = append(rows, row)
		}
		out := RawPage{Rows: rows, Truncated: page.Missed, ResumeCursor: strconv.FormatUint(*page.Next, 10)}
		if len(rows) == q.Limit {
			out.NextCursor = out.ResumeCursor
		}
		return out, nil
	}, nil)
}

// tetherLaunchResult and tetherCloseResult are the declared write results.
var (
	tetherLaunchResult = []Column{
		{Name: "id", Type: "text"}, {Name: "launch_id", Type: "text"}, {Name: "seat", Type: "text", Optional: true},
		{Name: "state", Type: "text", Optional: true}, {Name: "launch_state", Type: "text", Optional: true},
		{Name: "replayed", Type: "bool", Optional: true}, {Name: "closed", Type: "bool", Optional: true},
		{Name: "created_at", Type: "timestamptz", Optional: true},
	}
	tetherCloseResult = []Column{{Name: "id", Type: "text"}, {Name: "result", Type: "text"}, {Name: "closed", Type: "bool"}}
)

// tetherRelated are the read sources a launch or close makes stale.
var tetherRelated = []string{"tether.seats", "tether.session", "tether.events"}

// tetherOperations are the reviewed typed writes for tether.sessions. launch
// is idempotent: the provider records the launch_id (the idempotency key)
// before creating anything and answers a repeat with the same session and
// replayed:true. close (immediate archive) is not idempotent; close_when_idle
// is, per the provider's contract.
func tetherOperations() []Operation {
	return []Operation{
		{ID: "launch", Version: 1, Scope: ScopeCollection, Result: tetherLaunchResult, Idempotent: true,
			Input:       []Column{{Name: "seat", Type: "text"}, {Name: "context", Type: "json", Optional: true}},
			Sensitive:   []string{"context"},
			Invalidates: Invalidation{List: true, Related: tetherRelated}},
		{ID: "close", Version: 1, Scope: ScopeItem, Result: tetherCloseResult,
			Invalidates: Invalidation{Detail: true, List: true, Related: tetherRelated}},
		{ID: "close_when_idle", Version: 1, Scope: ScopeItem, Result: tetherCloseResult, Idempotent: true,
			Input:       []Column{{Name: "expected_incarnation", Type: "text", Optional: true}},
			Invalidates: Invalidation{Detail: true, List: true, Related: tetherRelated}},
	}
}

type tetherLaunchInput struct {
	Seat    string            `json:"seat"`
	Context map[string]string `json:"context,omitempty"`
}

type tetherCloseInput struct {
	ExpectedIncarnation *string `json:"expected_incarnation,omitempty"`
}

// tetherFailure classifies a failed write from its status and the documented
// error code. Only a status the provider documents as refusing before any
// change is ErrRejected; everything else (5xx, 422, unknown 409) is left as an
// unknown outcome so the caller reconciles by reading.
func tetherFailure(status int, body []byte) error {
	var env struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &env)
	switch {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 400 || status == 404 || status == 429:
		return ErrRejected
	case status == 409:
		switch env.Code {
		case "launch_conflict", "conflict", "session_limit", "queued_input", "incarnation_mismatch", "maintenance_hold", "invalid_request":
			return ErrRejected
		}
	}
	return &HTTPError{Status: status}
}

// tetherSend sends one write exactly once and returns the status and body.
func tetherSend(ctx context.Context, h HTTP, method, path string, in any, want ...int) (int, []byte, error) {
	resp, err := h.exchange(ctx, method, "/launch/v1"+path, "application/json", in)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return 0, nil, err
	}
	for _, w := range want {
		if resp.StatusCode == w && len(b) <= maxResponseBytes {
			return w, b, nil
		}
	}
	if resp.StatusCode >= 200 && resp.StatusCode < 300 {
		return 0, nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return 0, nil, tetherFailure(resp.StatusCode, b)
}

func validContext(c map[string]string) bool {
	if len(c) > tetherMaxContext {
		return false
	}
	for k, v := range c {
		if !tetherCtxKey.MatchString(k) || utf8.RuneCountInString(v) > 200 || strings.ContainsAny(v, "\r\n\x00") {
			return false
		}
	}
	return true
}

// EnableTetherWrites enables the reviewed launch, close and close_when_idle
// operations on a tether.sessions source for a write-capable app binding. h
// must carry a tether.launch credential, separate from the tether.presence
// credential the reads use; without this call the source stays read-only.
// Profiles never enable writes. The provider closes only sessions this
// principal launched and answers any other with 403, reported as ErrDenied.
func EnableTetherWrites(s *Source, h HTTP, app AppBinding) error {
	if s == nil || s.Describe().ID != "tether.sessions" {
		return fmt.Errorf("%w: not a tether.sessions source", ErrInvalid)
	}
	launch := ClientWrite(func(ctx context.Context, r WriteRequest, in tetherLaunchInput) (json.RawMessage, error) {
		// The SDK key is the provider's launch_id, so a repeat is a replay.
		if !tetherName.MatchString(in.Seat) || !tetherLaunchID.MatchString(r.IdempotencyKey) || !validContext(in.Context) {
			return nil, ErrInvalid
		}
		// Only the reviewed fields are sent: no start, workspace, predecessor,
		// handoff or first turn. wait_seconds 0 keeps the call from holding the
		// connection for the first start; read tether.session for readiness.
		body := struct {
			LaunchID string            `json:"launch_id"`
			Context  map[string]string `json:"context,omitempty"`
			Wait     int               `json:"wait_seconds"`
		}{r.IdempotencyKey, in.Context, 0}
		_, b, err := tetherSend(ctx, h, http.MethodPost, "/seats/"+url.PathEscape(in.Seat)+"/sessions", body, http.StatusOK)
		if err != nil {
			return nil, err
		}
		var row struct {
			ID       string `json:"id"`
			LaunchID string `json:"launch_id"`
			Seat     string `json:"seat"`
		}
		if json.Unmarshal(b, &row) != nil || row.ID == "" || row.LaunchID != r.IdempotencyKey || row.Seat != "" && row.Seat != in.Seat {
			return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
		}
		return b, nil
	})
	closeNow := ClientWrite(func(ctx context.Context, r WriteRequest, _ struct{}) (json.RawMessage, error) {
		if !tetherName.MatchString(r.Subject) {
			return nil, ErrInvalid
		}
		if _, _, err := tetherSend(ctx, h, http.MethodDelete, "/sessions/"+url.PathEscape(r.Subject), nil, http.StatusNoContent); err != nil {
			return nil, err
		}
		// The provider answers 204 with no body: it confirms the archive.
		return json.Marshal(map[string]any{"id": r.Subject, "result": "closed", "closed": true})
	})
	closeIdle := ClientWrite(func(ctx context.Context, r WriteRequest, in tetherCloseInput) (json.RawMessage, error) {
		if !tetherName.MatchString(r.Subject) {
			return nil, ErrInvalid
		}
		body := map[string]any{"when": "idle"}
		if in.ExpectedIncarnation != nil {
			if _, err := time.Parse(time.RFC3339Nano, *in.ExpectedIncarnation); err != nil {
				return nil, ErrInvalid
			}
			body["expected_incarnation"] = *in.ExpectedIncarnation
		}
		status, b, err := tetherSend(ctx, h, http.MethodPost, "/sessions/"+url.PathEscape(r.Subject)+"/close", body, http.StatusOK, http.StatusAccepted)
		if err != nil {
			return nil, err
		}
		var reply struct {
			Result  string `json:"result"`
			Session struct {
				ID string `json:"id"`
			} `json:"session"`
		}
		want := map[int]string{http.StatusOK: "closed", http.StatusAccepted: "closing"}[status]
		if json.Unmarshal(b, &reply) != nil || reply.Session.ID != r.Subject || reply.Result != want {
			return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
		}
		return json.Marshal(map[string]any{"id": r.Subject, "result": reply.Result, "closed": reply.Result == "closed"})
	})
	return s.EnableOperations(app,
		ReviewedPlan{Source: "tether.sessions", Operations: map[string]int{"launch": 1, "close": 1, "close_when_idle": 1}},
		map[string]OperationFunc{"launch": launch, "close": closeNow, "close_when_idle": closeIdle})
}
