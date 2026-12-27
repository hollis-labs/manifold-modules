package chat

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// The trial reads only committed history. It has no send, lease, mailbox
// collection or agent-run path. A proposal cannot be submitted as a reply.
type shadowState struct {
	Origin   string   `json:"origin"`
	Since    string   `json:"since"`
	Revision int64    `json:"revision"`
	Warning  string   `json:"warning,omitempty"`
	Samples  []sample `json:"samples"`
}
type sample struct {
	kind       string
	Position   int    `json:"position"`
	Total      int    `json:"total"`
	ID         int64  `json:"id"`
	Thread     string `json:"thread"`
	Message    string `json:"message"`
	Observed   string `json:"observed"`
	Excerpt    string `json:"excerpt"`
	Proposal   string `json:"proposal"`
	Correction string `json:"correction"`
}

var ownerDecision = regexp.MustCompile(`(?i)\b(approv\w*|spend\w*|pay|purchase|budget|destruct\w*|delet\w*|destroy|deploy\w*|release|commit\w*|scope|permission|authorize|urgent|blocked|escalat\w*)\b`)
var missingOptions = regexp.MustCompile(`(?i)\b(which|options?|choose|prefer|alternatives?)\b`)

func proposal(kind, text string) string {
	switch {
	case kind == "approval" || kind == "escalation" || kind == "decision" || ownerDecision.MatchString(text):
		return "owner"
	case strings.Contains(text, "?") && missingOptions.MatchString(text) && !strings.Contains(strings.ToLower(text), "recommend"):
		return "clarify"
	case kind == "request" || strings.Contains(text, "?"):
		return "owner"
	default:
		return "digest"
	}
}

func (s *shadowState) add(thread, id, at, kind, body string) {
	when, err := time.Parse(time.RFC3339Nano, at)
	since, e := time.Parse(time.RFC3339Nano, s.Since)
	if err != nil || e != nil || id == "" || thread == "" {
		s.Warning = "Some history lacked an identity or timestamp. Check the original thread."
		return
	}
	if when.Before(since) || strings.TrimSpace(body) == "" {
		return
	}
	s.Samples = append(s.Samples, sample{Thread: thread, Message: id, Observed: at, Excerpt: strings.TrimSpace(body), kind: kind})

}

func (m *mod) shadowMail(ctx context.Context, s *shadowState, key string) error {
	box := userMailbox(ctx)
	if box == nil || !m.selected(ctx, key) {
		return errMail
	}
	box.consumer = m.consumer()
	if err := box.verify(ctx); err != nil {
		return err
	}
	eps, err := box.endpoints(ctx)
	if err != nil {
		return err
	}
	for _, ep := range eps {
		if box.ref(ep) != key {
			continue
		}
		var history struct{ Messages []mailItem }
		if err := box.call(ctx, "messages?limit=100&with="+url.QueryEscape(ep.Address), nil, &history); err != nil {
			return err
		}
		if len(history.Messages) >= 100 {
			s.Warning = "Mail history is limited to 100 messages. Check for earlier gaps."
		}
		for i := len(history.Messages) - 1; i >= 0; i-- {
			v := history.Messages[i]
			if v.From == ep.Address && v.To == box.Address {
				thread := v.ReplyTo
				if thread == "" {
					thread = v.ID
				}
				s.add(thread, v.ID, v.Created, v.Kind, v.Text)
			}
		}
		return nil
	}
	return errMail
}

type historyEvent struct {
	Verb, Role, Kind, Time string
	Parent                 string `json:"parent_run_id"`
	Run                    string `json:"run_id"`
	Message                string `json:"message_id"`
	Part                   string `json:"part_id"`
	Final                  json.RawMessage
	Meta                   map[string]any
}

func (s *shadowState) readHistory(thread string, events []historyEvent) {
	// Parts can interleave. Bind each text part to its own assistant message.
	type message struct {
		at   string
		text strings.Builder
	}
	messages := map[string]*message{}
	parts := map[string]string{}
	current := ""
	hiddenRun := false
	for _, ev := range events {
		key := url.PathEscape(ev.Run) + "/" + url.PathEscape(ev.Message)
		if ev.Message == "" && ev.Verb == "part.start" {
			key = current
		}
		part := url.PathEscape(ev.Run) + "/" + url.PathEscape(ev.Part)
		switch ev.Verb {
		case "run.start":
			hiddenRun = ev.Parent != "" || !visibleOutput(ev.Meta)
			clear(messages)
			clear(parts)
			current = ""
		case "message.start":
			if ev.Role == "user" && !visibleOutput(ev.Meta) {
				hiddenRun = true
			}
			current = key
			delete(messages, key)
			if !hiddenRun && ev.Role == "assistant" && ev.Message != "" && ev.Run != "" && visibleOutput(ev.Meta) {
				messages[key] = &message{at: ev.Time}
			}
		case "part.start":
			delete(parts, part)
			if ev.Part != "" && ev.Kind == "text" && messages[key] != nil && visibleOutput(ev.Meta) {
				parts[part] = key
			}
		case "part.end":
			parent, ok := parts[part]
			delete(parts, part)
			msg := messages[parent]
			if !ok || msg == nil || !visibleOutput(ev.Meta) {
				continue
			}
			var final struct{ Text string }
			if json.Unmarshal(ev.Final, &final) == nil && final.Text != "" {
				if msg.text.Len() > 0 {
					msg.text.WriteString("\n")
				}
				msg.text.WriteString(final.Text)
			}
		case "message.end":
			current = ""
			if msg := messages[key]; msg != nil && visibleOutput(ev.Meta) {
				at := ev.Time
				if at == "" {
					at = msg.at
				}
				s.add(thread, key, at, "", msg.text.String())
			}
			delete(messages, key)
		}
	}
}

func visibleOutput(meta map[string]any) bool {
	for _, k := range []string{"audience", "reply_audience"} {
		if v, ok := meta[k]; ok && v != "owner" && v != "user" {
			return false
		}
	}
	if sub, ok := meta["meta"].(map[string]any); ok && !visibleOutput(sub) {
		return false
	}
	if meta["kind"] == "peer" || meta["internal"] != nil {
		return false
	}
	switch meta["auto"] {
	case nil, false, "":
		return true
	}
	return false
}

func (m *mod) shadowRead(ctx context.Context, s *shadowState) error {
	source, agent, ok := strings.Cut(s.Origin, ":")
	if !ok || source == "" || agent == "" {
		return errSourceUnavailable
	}
	if source == "mail" {
		return m.shadowMail(ctx, s, agent)
	}
	if source != m.primaryID() && !m.selectedRef(ctx, s.Origin) {
		return errSourceUnavailable
	}
	var roster struct {
		Seats []struct {
			Seat, Transport string
			Sessions        []struct {
				ID           string
				Conversation string `json:"conversation_id"`
			}
		}
	}
	if err := m.hostGet(ctx, source, "/seats", &roster); err != nil {
		return err
	}
	seen := map[string]bool{}
	found := false
	for _, seat := range roster.Seats {
		if seat.Seat != agent || seat.Transport == "terminal" {
			continue
		}
		if found {
			return errSourceUnavailable
		}
		found = true
		for _, session := range seat.Sessions {
			id := session.Conversation
			if id == "" || session.ID == "" || strings.ContainsAny(id, "/%\\?#") || id == "." || id == ".." || seen[id] {
				s.Warning = "Some sessions lack a unique conversation. Check the original chat."
				continue
			}
			seen[id] = true
			var history struct {
				Events []historyEvent
				More   bool
			}
			path := "/chat/v1/conversations/" + url.PathEscape(id) + "/history?runs=25"
			if err := m.hostGet(ctx, source, path, &history); err != nil {
				s.Warning = "Some sessions could not be checked. Check the original chat."
				continue
			}
			if history.More {
				s.Warning = "Only the latest 25 runs per session were checked. Older gaps are possible."
			}
			s.readHistory(url.PathEscape(session.ID)+"/"+url.PathEscape(id), history.Events)
		}
	}
	if !found {
		return errSourceUnavailable
	}
	return nil
}

func (m *mod) shadow(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
	defer cancel()
	viewer := sourceOwner(ctx)
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"message": msg}) }
	if viewer == "" || !m.h.Config().Bool("front_desk_trial") {
		fail(403, "Owner only.")
		return
	}
	db := m.h.Store()
	unavailable := func() { fail(503, "Shadow review unavailable. Direct delivery continues.") }
	stale := func() { fail(409, "The pilot changed. Refresh before trying again.") }
	var state shadowState
	err := db.QueryRowContext(ctx, "SELECT origin,since,revision FROM chat_shadow WHERE viewer=?", viewer).Scan(&state.Origin, &state.Since, &state.Revision)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		unavailable()
		return
	}
	var in struct {
		Revision           int64
		Origin, Correction string
		ID                 int64
	}
	if r.Method != http.MethodGet {
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 2048))
		dec.DisallowUnknownFields()
		if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF || len(in.Origin) > 512 {
			fail(400, "Invalid pilot request.")
			return
		}
		if in.Revision != state.Revision {
			stale()
			return
		}
	}
	switch {
	case r.Method == http.MethodPut:
		if state.Origin != "" && in.Origin != "" {
			stale()
			return
		}
		next := shadowState{Origin: in.Origin, Since: time.Now().UTC().Format(time.RFC3339Nano), Revision: state.Revision + 1}
		if next.Origin != "" {
			// Confirm the selected source before opting in. No history is imported.
			if err := m.shadowRead(ctx, &next); err != nil {
				fail(422, "Cannot verify this agent. Direct delivery continues.")
				return
			}
		}
		result, err := db.ExecContext(ctx, `INSERT INTO chat_shadow(viewer,origin,since,revision) VALUES (?,?,?,?)
   ON CONFLICT(viewer) DO UPDATE SET origin=excluded.origin,since=excluded.since,revision=excluded.revision
   WHERE chat_shadow.revision=?`, viewer, next.Origin, next.Since, next.Revision, state.Revision)
		if err != nil {
			unavailable()
			return
		}
		if n, _ := result.RowsAffected(); n != 1 {
			stale()
			return
		}
		state = next
		m.h.Events().Publish("chat.shadow.changed", struct{}{})
	case r.Method == http.MethodPost && state.Origin == "":
		stale()
		return
	case r.Method == http.MethodPost && strings.HasSuffix(r.URL.Path, "/review"):
		switch in.Correction {
		case "owner", "clarify", "digest", "":
		default:
			fail(400, "Invalid correction.")
			return
		}
		result, err := db.ExecContext(ctx, `UPDATE chat_shadow_items SET correction=? WHERE sample IN (SELECT id FROM chat_shadow_samples WHERE viewer=? AND origin=?) AND id=?
   AND EXISTS (SELECT 1 FROM chat_shadow WHERE viewer=? AND revision=?)`, in.Correction, viewer, state.Origin, in.ID, viewer, state.Revision)
		if err != nil {
			unavailable()
			return
		}
		if n, _ := result.RowsAffected(); n != 1 {
			stale()
			return
		}
		m.h.Events().Publish("chat.shadow.changed", struct{}{})
	case r.Method == http.MethodPost:
		if err := m.shadowRead(ctx, &state); err != nil {
			unavailable()
			return
		}
		tx, err := db.BeginTx(ctx, nil)
		if err != nil {
			unavailable()
			return
		}
		defer tx.Rollback()
		var current int64
		if err := tx.QueryRowContext(ctx, "SELECT revision FROM chat_shadow WHERE viewer=?", viewer).Scan(&current); err != nil || current != state.Revision {
			stale()
			return
		}
		for _, v := range state.Samples {
			if err := saveSample(ctx, tx, viewer, state.Origin, v); err != nil {
				unavailable()
				return
			}
		}
		if err := tx.Commit(); err != nil {
			unavailable()
			return
		}
	}
	state.Samples = nil
	if state.Origin != "" {
		rows, err := db.QueryContext(ctx, `SELECT i.id,s.thread,s.message,s.observed,i.excerpt,i.proposal,i.correction,i.position,i.total
  FROM chat_shadow_samples s JOIN chat_shadow_items i ON i.sample=s.id
  WHERE s.viewer=? AND s.origin=? ORDER BY s.id DESC,i.position LIMIT 101`, viewer, state.Origin)
		if err != nil {
			unavailable()
			return
		}
		defer rows.Close()
		for rows.Next() {
			if len(state.Samples) == 100 {
				state.Warning += " Showing the latest 100 proposals. Older items remain stored."
				break
			}
			var v sample
			if rows.Scan(&v.ID, &v.Thread, &v.Message, &v.Observed, &v.Excerpt, &v.Proposal, &v.Correction, &v.Position, &v.Total) != nil {
				unavailable()
				return
			}
			state.Samples = append(state.Samples, v)
		}
		if rows.Err() != nil {
			unavailable()
			return
		}
	}
	writeJSON(w, 200, state)
}
