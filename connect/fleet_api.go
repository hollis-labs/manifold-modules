package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"unicode/utf8"
)

// Fleet wire contract: shared-services registry/internal/catalog/fleet.go and
// fleet_status.go at aed13c1f5c0e4b005759c4eef753ed4fb8f3f9eb (see FLEET.md).
// Two scopes apply and are separate:
//
//   - registry.fleet.read: presence only. GET /v1/fleet/who (fleet.presence).
//   - registry.fleet: the lifecycle scope. GET /v1/fleet/bulletin
//     (fleet.bulletin) and the writes POST /v1/fleet/login, /heartbeat and
//     /logout. It also opens the bulletin post, which is not offered.
//
// registry.fleet does not imply registry.fleet.read. Writes are opt-in through
// EnableFleetWrites and only ever touch a session the caller owns.

var fleetSessionPattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{1,128}$`)

const (
	fleetMaxHandoff = 512
	fleetMaxNote    = 2000
	fleetMaxOwned   = 256
)

// FleetBulletin reads the shared bulletin, newest first. The provider needs
// the lifecycle scope registry.fleet for this read, which a presence-only
// credential does not hold, so it is not part of the fleet profile: build it
// directly with a registry.fleet credential. The provider reports no cursor
// or end marker, so the page is Truncated when it is full at the query limit
// (capped at 200). Entries are free text written by other agents.
func FleetBulletin(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "fleet.bulletin", Label: "Fleet bulletin", Key: []string{"id"},
		Columns: []Column{
			{Name: "id", Type: "int8"}, {Name: "posted_at", Type: "timestamptz"},
			{Name: "author", Type: "text"}, {Name: "text", Type: "text"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		// Ask for one more than needed to tell a full page from the end.
		ask := min(q.Limit+1, 200)
		var reply struct {
			Bulletin []json.RawMessage `json:"bulletin"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/fleet/bulletin?limit="+strconv.Itoa(ask), nil, &reply); err != nil {
			return RawPage{}, err
		}
		if reply.Bulletin == nil || len(reply.Bulletin) > ask {
			return RawPage{}, ErrSchema
		}
		rows := reply.Bulletin
		return RawPage{Rows: rows[:min(len(rows), q.Limit)], Truncated: len(rows) >= ask}, nil
	}, nil)
}

var fleetSessionResult = []Column{
	{Name: "session_id", Type: "text"}, {Name: "record_id", Type: "text"}, {Name: "runtime", Type: "text"},
	{Name: "state", Type: "text"}, {Name: "login_at", Type: "timestamptz"}, {Name: "last_seen", Type: "timestamptz"},
	{Name: "logout_at", Type: "timestamptz", Optional: true},
}

// fleetOperations are the reviewed typed writes for fleet.presence. All three
// act on one session of the caller. They converge on repeat (the provider keys
// the session row by session_id) but the provider has no idempotency key, so
// Idempotent here means a repeat of the same call is safe, not deduplicated.
func fleetOperations() []Operation {
	inv := Invalidation{List: true}
	return []Operation{
		{ID: "login", Version: 1, Scope: ScopeCollection, Idempotent: true,
			Input: []Column{{Name: "session_id", Type: "text"}, {Name: "runtime", Type: "text"}, {Name: "host", Type: "text"}},
			Result: []Column{
				{Name: "session_id", Type: "text"}, {Name: "record_id", Type: "text"},
				{Name: "new_session", Type: "bool"}, {Name: "first_login", Type: "bool"},
				{Name: "credential", Type: "text", Optional: true}, {Name: "stale_after", Type: "text", Optional: true},
			}, Invalidates: inv},
		{ID: "heartbeat", Version: 1, Scope: ScopeItem, Result: fleetSessionResult, Idempotent: true, Invalidates: inv},
		{ID: "logout", Version: 1, Scope: ScopeItem, Result: fleetSessionResult, Idempotent: true,
			Input:       []Column{{Name: "handoff_ref", Type: "text", Optional: true}, {Name: "note", Type: "text", Optional: true}},
			Sensitive:   []string{"handoff_ref", "note"},
			Invalidates: inv},
	}
}

type fleetLoginInput struct {
	SessionID string `json:"session_id"`
	Runtime   string `json:"runtime"`
	Host      string `json:"host"`
}

type fleetLogoutInput struct {
	HandoffRef string `json:"handoff_ref,omitempty"`
	Note       string `json:"note,omitempty"`
}

// fleetFailure classifies a failed write from its status and the documented
// error envelope. Only the error code is read. A status that proves nothing
// was applied is ErrRejected; everything else is left as an unknown outcome.
// 409 version_conflict is "session belongs to another agent" or "session is
// logged out": a refusal, not a revision conflict.
func fleetFailure(status int, body []byte) error {
	var env struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(body, &env)
	switch code := env.Error.Code; {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 400 && code == "validation_error", status == 404 && code == "not_found",
		status == 409 && code == "version_conflict", status == 503 && code == "not_configured", status == 429:
		return ErrRejected
	}
	return &HTTPError{Status: status}
}

// fleetSend sends one write exactly once and returns the 200 body.
func fleetSend(ctx context.Context, h HTTP, path string, in any) ([]byte, error) {
	resp, err := h.exchange(ctx, http.MethodPost, path, "application/json", in)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fleetFailure(resp.StatusCode, b)
	}
	if len(b) > maxResponseBytes {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return b, nil
}

// fleetOwnership is the set of session IDs a binding may heartbeat or log
// out: those it logged in itself and those the host named. It exists because
// the provider's ownership check applies only to a Warden token; the shared
// bootstrap key may act on any session. Process-local.
type fleetOwnership struct {
	mu  sync.Mutex
	ids map[string]bool
}

func (o *fleetOwnership) has(id string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.ids[id]
}

// room reports whether id is owned or can be added.
func (o *fleetOwnership) room(id string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	return o.ids[id] || len(o.ids) < fleetMaxOwned
}

// add records id, refusing a new one when the set is full.
func (o *fleetOwnership) add(id string) bool {
	o.mu.Lock()
	defer o.mu.Unlock()
	if !o.ids[id] && len(o.ids) >= fleetMaxOwned {
		return false
	}
	o.ids[id] = true
	return true
}

// fleetSessionRow decodes a session row the provider returned for id and
// projects it onto the declared result columns.
func fleetSessionRow(b []byte, id string) (json.RawMessage, error) {
	var row struct {
		SessionID string `json:"session_id"`
		RecordID  string `json:"record_id"`
		Runtime   string `json:"runtime"`
		State     string `json:"state"`
		LoginAt   string `json:"login_at"`
		LastSeen  string `json:"last_seen"`
		LogoutAt  string `json:"logout_at,omitempty"`
	}
	if json.Unmarshal(b, &row) != nil || row.SessionID != id || row.RecordID == "" || row.State == "" {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return json.Marshal(row)
}

// EnableFleetWrites enables the reviewed login, heartbeat and logout
// operations on a fleet.presence source for a write-capable app binding. h
// must carry a registry.fleet credential, separate from the presence-only
// registry.fleet.read credential the reads use. Without this call the source
// stays read-only. Profiles never enable writes.
//
// Only the caller's own session is ever touched:
//
//   - login sends no name, so the provider derives the identity from the
//     token's subject and refuses any other. Use the agent's own Warden token,
//     never an enroller token or the shared bootstrap key.
//   - heartbeat and logout take only a session this binding logged in or that
//     the host names in own. Any other session ID is ErrInvalid before a
//     request is made.
func EnableFleetWrites(s *Source, h HTTP, app AppBinding, own ...string) error {
	if s == nil || s.Describe().ID != "fleet.presence" {
		return fmt.Errorf("%w: not a fleet.presence source", ErrInvalid)
	}
	owned := &fleetOwnership{ids: map[string]bool{}}
	for _, id := range own {
		if !fleetSessionPattern.MatchString(id) || !owned.add(id) {
			return fmt.Errorf("%w: invalid owned session", ErrInvalid)
		}
	}
	login := ClientWrite(func(ctx context.Context, r WriteRequest, in fleetLoginInput) (json.RawMessage, error) {
		host := strings.TrimSpace(in.Host)
		if !fleetSessionPattern.MatchString(in.SessionID) || host == "" || utf8.RuneCountInString(host) > 128 ||
			in.Runtime != "cli" && in.Runtime != "exo" && in.Runtime != "seat" {
			return nil, ErrInvalid
		}
		if !owned.room(in.SessionID) {
			return nil, ErrInvalid
		}
		b, err := fleetSend(ctx, h, "/v1/fleet/login", fleetLoginInput{SessionID: in.SessionID, Runtime: in.Runtime, Host: host})
		if err != nil {
			return nil, err
		}
		var reply struct {
			Agent struct {
				ID string `json:"id"`
			} `json:"agent"`
			SessionID  string          `json:"session_id"`
			FirstLogin bool            `json:"first_login"`
			NewSession bool            `json:"new_session"`
			Credential string          `json:"credential"`
			Enrollment json.RawMessage `json:"credential_enrollment"`
			StaleAfter string          `json:"stale_after"`
		}
		if json.Unmarshal(b, &reply) != nil || reply.SessionID != in.SessionID || reply.Agent.ID == "" {
			return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
		}
		owned.add(in.SessionID) // the provider confirmed this caller's session
		if len(reply.Enrollment) > 0 && string(reply.Enrollment) != "null" {
			// The login onboarded a credential and the one-time poll token is
			// not kept here. Report it as an unknown outcome; the session is open.
			return nil, fmt.Errorf("%w: login opened a credential enrollment; use the reference fleet client for first logins", ErrSchema)
		}
		return json.Marshal(map[string]any{"session_id": reply.SessionID, "record_id": reply.Agent.ID,
			"new_session": reply.NewSession, "first_login": reply.FirstLogin,
			"credential": reply.Credential, "stale_after": reply.StaleAfter})
	})
	heartbeat := ClientWrite(func(ctx context.Context, r WriteRequest, _ struct{}) (json.RawMessage, error) {
		if !fleetSessionPattern.MatchString(r.Subject) || !owned.has(r.Subject) {
			return nil, ErrInvalid
		}
		b, err := fleetSend(ctx, h, "/v1/fleet/heartbeat", map[string]string{"session_id": r.Subject})
		if err != nil {
			return nil, err
		}
		return fleetSessionRow(b, r.Subject)
	})
	logout := ClientWrite(func(ctx context.Context, r WriteRequest, in fleetLogoutInput) (json.RawMessage, error) {
		if !fleetSessionPattern.MatchString(r.Subject) || !owned.has(r.Subject) ||
			utf8.RuneCountInString(in.HandoffRef) > fleetMaxHandoff || utf8.RuneCountInString(in.Note) > fleetMaxNote {
			return nil, ErrInvalid
		}
		b, err := fleetSend(ctx, h, "/v1/fleet/logout", struct {
			SessionID  string `json:"session_id"`
			HandoffRef string `json:"handoff_ref,omitempty"`
			Note       string `json:"note,omitempty"`
		}{r.Subject, in.HandoffRef, in.Note})
		if err != nil {
			return nil, err
		}
		return fleetSessionRow(b, r.Subject)
	})
	return s.EnableOperations(app,
		ReviewedPlan{Source: "fleet.presence", Operations: map[string]int{"login": 1, "heartbeat": 1, "logout": 1}},
		map[string]OperationFunc{"login": login, "heartbeat": heartbeat, "logout": logout})
}
