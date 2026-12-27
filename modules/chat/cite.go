package chat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"

	"github.com/hollis-labs/manifold-modules/modules/chat/sessionref"
)

// Cite: a Tether session id ("worker.mz0aaaa1bbbb2c") as a reference (kind tether.session).
// Reading it asks the Tether connections this viewer may use (the primary service, then their
// own service connections) for that session, with GET only: a reference is read whenever it is
// shown, so it must never change anything. The first connection that knows the session answers.
// Parse and Normalize are sessionref's, which hold no state.

// sessionCiteTimeout bounds one connection's answer.
const sessionCiteTimeout = 8 * time.Second

func (m *mod) refs() []module.RefKind {
	return []module.RefKind{{
		Kind: sessionref.Kind, Label: "Tether session",
		Parse: sessionref.Parse, ID: sessionref.ID,
		Normalize: func(_ context.Context, _ module.Host, id string) string { return sessionref.Normalize(id) },
		Form:      "seat.session (as Tether writes a session id)",
		Ready:     func(ctx context.Context, _ module.Host) bool { return m.sessionsConfigured(ctx) },
		Resolve: func(ctx context.Context, _ module.Host, ids []string) (map[string]module.RefEntity, error) {
			return m.resolveSessions(ctx, ids)
		},
	}}
}

// sessionsConfigured reports, from the settings and the viewer's saved connections alone (no
// credential is read), whether any Tether service could answer.
func (m *mod) sessionsConfigured(ctx context.Context) bool {
	if m.h == nil {
		return false
	}
	if strings.TrimSpace(m.h.Config().String(settingURL)) != "" {
		return true
	}
	owner := sourceOwner(ctx)
	if owner == "" || m.h.Store() == nil {
		return false
	}
	var n int
	err := m.h.Store().QueryRowContext(ctx, "SELECT COUNT(*) FROM chat_sources WHERE viewer=? AND kind='service'", owner).Scan(&n)
	return err == nil && n > 0
}

// sessionConnection is a Tether service this viewer may ask about a session.
type sessionConnection struct {
	label    string
	url      *url.URL
	token    string
	consumer string
}

// sessionConnections are the primary service and the viewer's own service connections, in that
// order. App and Exo connections speak other protocols and are left out.
func (m *mod) sessionConnections(ctx context.Context) []sessionConnection {
	if m.h == nil {
		return nil
	}
	var out []sessionConnection
	if u, token, err := m.target(); err == nil && u != nil {
		out = append(out, sessionConnection{label: "Primary", url: u, token: token, consumer: m.consumer()})
	}
	owner := sourceOwner(ctx)
	if owner == "" || m.h.Store() == nil {
		return out
	}
	rows, err := m.h.Store().QueryContext(ctx, "SELECT id, label FROM chat_sources WHERE viewer=? AND kind='service' ORDER BY label", owner)
	if err != nil {
		return out
	}
	type row struct{ id, label string }
	var found []row
	for rows.Next() {
		var r row
		if rows.Scan(&r.id, &r.label) == nil {
			found = append(found, r)
		}
	}
	_ = rows.Close()
	for _, r := range found {
		if u, token, kind, err := m.sourceTarget(ctx, r.id); err == nil && kind == "service" {
			out = append(out, sessionConnection{label: r.label, url: u, token: token, consumer: m.consumer()})
		}
	}
	return out
}

// tetherSession is what Tether answers for GET /sessions/{id}, as far as a card needs it.
type tetherSession struct {
	ID          string `json:"id"`
	Seat        string `json:"seat"`
	State       string `json:"state"`
	Title       string `json:"title"`
	Host        string `json:"host"`
	LaunchID    string `json:"launch_id"`
	CreatedAt   string `json:"created_at"`
	LastEventAt string `json:"last_event_at"`
	Archived    bool   `json:"archived"`
}

var errSessionUnknown = errors.New("session not found")

func (m *mod) resolveSessions(ctx context.Context, ids []string) (map[string]module.RefEntity, error) {
	conns := m.sessionConnections(ctx)
	if len(conns) == 0 {
		return nil, errors.New("no Tether connection is configured")
	}
	out := map[string]module.RefEntity{}
	var failed error
	answered := 0
	for _, id := range ids {
		if !sessionref.Valid(id) {
			continue
		}
		e, err := lookupSession(ctx, conns, id)
		switch {
		case err == nil:
			out[id] = e
			answered++
		case errors.Is(err, errSessionUnknown):
			answered++
		default:
			failed = err
		}
	}
	if failed != nil && answered == 0 {
		return nil, failed
	}
	return out, nil
}

// lookupSession asks each connection in turn; the first that knows the session answers. It is
// unknown when every connection that answered said so; an error when none could answer.
func lookupSession(ctx context.Context, conns []sessionConnection, id string) (module.RefEntity, error) {
	var last error
	for _, c := range conns {
		s, err := getSession(ctx, c, id)
		if err == nil {
			return sessionEntity(s, c.label), nil
		}
		if errors.Is(err, errSessionUnknown) {
			if last == nil {
				last = err
			}
			continue
		}
		if last == nil || errors.Is(last, errSessionUnknown) {
			last = err
		}
	}
	if last == nil {
		last = errSessionUnknown
	}
	return module.RefEntity{}, last
}

func getSession(ctx context.Context, c sessionConnection, id string) (tetherSession, error) {
	ctx, cancel := context.WithTimeout(ctx, sessionCiteTimeout)
	defer cancel()
	endpoint := strings.TrimRight(c.url.String(), "/") + "/sessions/" + url.PathEscape(id)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return tetherSession{}, err
	}
	if c.token != "" {
		req.Header.Set(proxyHeaderAuth, "Bearer "+c.token)
	}
	stampConsumerHeader(req.Header, c.consumer)
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		return tetherSession{}, err
	}
	defer res.Body.Close()
	switch {
	case res.StatusCode == http.StatusNotFound || res.StatusCode == http.StatusForbidden:
		return tetherSession{}, errSessionUnknown
	case res.StatusCode != http.StatusOK:
		return tetherSession{}, errors.New("Tether answered " + res.Status)
	}
	var s tetherSession
	if err := json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&s); err != nil || s.ID != id {
		return tetherSession{}, errors.New("unreadable session")
	}
	return s, nil
}

// sessionEntity is a session as the card shows it: seat and title, its state, where it runs and
// when it was last active.
func sessionEntity(s tetherSession, connection string) module.RefEntity {
	seat := s.Seat
	if seat == "" {
		seat = sessionref.Seat(s.ID)
	}
	title := seat
	if t := strings.TrimSpace(s.Title); t != "" && !strings.EqualFold(t, seat) {
		title = seat + " · " + t
	}
	host := s.Host
	if host == "" {
		host = connection
	}
	state := s.State
	if s.Archived {
		state = "archived"
	}
	e := module.RefEntity{
		Title: title, Subtitle: "Tether session", ChipLabel: title, UpdatedAt: s.LastEventAt,
	}
	if state != "" {
		e.Status = &module.RefStatus{Label: state, Tone: module.StatusTone(state)}
	}
	for _, f := range []module.RefField{
		{Label: "Seat", Value: seat, Mono: true},
		{Label: "Host", Value: host},
		{Label: "Session", Value: s.ID, Mono: true},
		{Label: "Last activity", Value: s.LastEventAt},
		{Label: "Opened by", Value: s.LaunchID, Mono: true},
	} {
		if strings.TrimSpace(f.Value) != "" {
			e.Fields = append(e.Fields, f)
		}
	}
	return e
}
