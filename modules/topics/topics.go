// Package topics keeps what an agent and the owner are working through together. A topic
// belongs to a seat and has a list of items, and one chat session at a time manages it. With
// it the agent keeps the story so far, so that its next session can pick the topic up. Agent
// Chat shows the topics beside the conversation.
package topics

import (
	"context"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

//go:embed migrations/*.sql
var migrations embed.FS

func init() { module.Register(&mod{}) }

type mod struct {
	module.Base
	h    module.Host
	st   *store
	stop func()
}

func (m *mod) Manifest() module.Manifest {
	return module.Manifest{
		ID: "topics", Title: "Topics", Version: "0.1.0",
		About: "What each agent is working through with the owner: topics, their items, and the story so far.",
		Store: &module.Store{Migrations: migrations, Dir: "migrations"},
		Settings: []module.Setting{{
			// The chat module reads this; with the module not selected it is undefined, and there is no panel.
			Key: "in_chat", Title: "Show Topics in Chat", About: "Adds the Topics button and panel to each conversation.",
			Type: module.SettingBool, Default: true,
		}},
		Tools: m.tools(),
	}
}

func (m *mod) Start(_ context.Context, h module.Host) error {
	m.h, m.st = h, &store{db: h.Store()}
	h.Handle("GET /topics", http.HandlerFunc(m.list))
	h.Handle("POST /topics", http.HandlerFunc(m.create))
	h.Handle("POST /order", http.HandlerFunc(m.order))
	h.Handle("POST /topics/{topic}", http.HandlerFunc(m.rename))
	h.Handle("POST /topics/{topic}/claim", http.HandlerFunc(m.claim))
	h.Handle("POST /topics/{topic}/settle", http.HandlerFunc(m.settle))
	h.Handle("POST /topics/{topic}/reopen", http.HandlerFunc(m.reopen))
	h.Handle("POST /topics/{topic}/items", http.HandlerFunc(m.items))
	h.Handle("DELETE /topics/{topic}/items/{item}", http.HandlerFunc(m.removeItem))
	// The chat module says when a session is archived or deleted. Subscribers must not block.
	m.stop = h.Events().Subscribe("chat.session.archived", func(e module.Event) { go m.sessionArchived(e) })
	return nil
}

func (m *mod) Stop(context.Context) error {
	if m.stop != nil {
		m.stop()
	}
	return nil
}

func (m *mod) sessionArchived(e module.Event) {
	var in struct {
		Session string `json:"session"`
	}
	if json.Unmarshal(e.Data, &in) != nil {
		return
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	n, err := m.st.releaseSession(ctx, in.Session)
	if err != nil {
		m.h.Log().Warn("topics: could not release an archived session's topics", "session", in.Session, "err", err)
		return
	}
	if n > 0 {
		m.changed(seatOf(in.Session))
	}
}

func (m *mod) changed(seat string) {
	m.h.Events().Publish("topics.changed", map[string]any{"seat": seat})
}

// seatOf is the seat a Tether session belongs to: session ids are "<seat>.<unique>".
func seatOf(session string) string {
	i := strings.LastIndexByte(session, '.')
	if i <= 0 || i == len(session)-1 {
		return ""
	}
	return session[:i]
}

// ---- The owner's routes ----

func write(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}

func fail(w http.ResponseWriter, err error) {
	code := http.StatusInternalServerError
	switch {
	case errors.Is(err, errNotFound):
		code = http.StatusNotFound
	case errors.Is(err, errConflict):
		code = http.StatusConflict
	case errors.Is(err, errBadInput):
		code = http.StatusBadRequest
	}
	write(w, code, map[string]string{"error": err.Error()})
}

func body(w http.ResponseWriter, r *http.Request, v any) bool {
	err := json.NewDecoder(http.MaxBytesReader(w, r.Body, 512<<10)).Decode(v)
	if err != nil && !errors.Is(err, io.EOF) {
		fail(w, fmt.Errorf("%w: %w", errBadInput, err))
		return false
	}
	return true
}

func (m *mod) list(w http.ResponseWriter, r *http.Request) {
	out, err := m.st.list(r.Context(), r.URL.Query().Get("seat"), r.URL.Query().Get("settled") == "1")
	if err != nil {
		fail(w, err)
		return
	}
	write(w, http.StatusOK, map[string]any{"topics": out})
}

func (m *mod) done(w http.ResponseWriter, t Topic, err error) {
	if err != nil {
		fail(w, err)
		return
	}
	m.changed(t.Seat)
	write(w, http.StatusOK, t)
}

func (m *mod) create(w http.ResponseWriter, r *http.Request) {
	var in struct{ Seat, Title, Summary string }
	if !body(w, r, &in) {
		return
	}
	t, err := m.st.create(r.Context(), in.Seat, "", in.Title, in.Summary, nil)
	m.done(w, t, err)
}

func (m *mod) order(w http.ResponseWriter, r *http.Request) {
	var in struct {
		Seat string
		IDs  []string
	}
	if !body(w, r, &in) {
		return
	}
	if err := m.st.order(r.Context(), in.Seat, in.IDs); err != nil {
		fail(w, err)
		return
	}
	m.changed(in.Seat)
	write(w, http.StatusOK, map[string]bool{"ok": true})
}

// own runs one of the owner's changes; the owner needs no claim.
func (m *mod) own(w http.ResponseWriter, r *http.Request, fn func(q querier, t Topic) error) {
	t, err := m.st.change(r.Context(), r.PathValue("topic"), "", "", fn)
	m.done(w, t, err)
}

func (m *mod) rename(w http.ResponseWriter, r *http.Request) {
	var in struct{ Title, Summary *string }
	if !body(w, r, &in) {
		return
	}
	m.own(w, r, func(q querier, t Topic) error { return rename(r.Context(), q, t.ID, in.Title, in.Summary) })
}

// claim gives the topic to a session of its seat, taking it from another if need be. An empty
// session releases it.
func (m *mod) claim(w http.ResponseWriter, r *http.Request) {
	var in struct{ Session string }
	if !body(w, r, &in) {
		return
	}
	if in.Session == "" {
		m.own(w, r, func(q querier, t Topic) error { return release(r.Context(), q, t.ID) })
		return
	}
	t, err := m.st.claim(r.Context(), r.PathValue("topic"), seatOf(in.Session), in.Session, true)
	m.done(w, t, err)
}

func (m *mod) settle(w http.ResponseWriter, r *http.Request) {
	m.own(w, r, func(q querier, t Topic) error { return settle(r.Context(), q, t.ID) })
}

func (m *mod) reopen(w http.ResponseWriter, r *http.Request) {
	m.own(w, r, func(q querier, t Topic) error { return reopen(r.Context(), q, t) })
}

func (m *mod) items(w http.ResponseWriter, r *http.Request) {
	var in itemsChange
	if !body(w, r, &in) {
		return
	}
	m.own(w, r, func(q querier, t Topic) error { return applyItems(r.Context(), q, t.ID, in, "owner") })
}

func (m *mod) removeItem(w http.ResponseWriter, r *http.Request) {
	m.own(w, r, func(q querier, t Topic) error { return removeItem(r.Context(), q, t.ID, r.PathValue("item")) })
}
