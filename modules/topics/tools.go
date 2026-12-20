package topics

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/hollis-labs/surface/module"
)

// caller is the seat and session a tool call comes from. The seat host sets the session on
// every call it passes on, so an agent cannot name another's.
func caller(ctx context.Context) (seat, session string, err error) {
	session = module.AgentOf(ctx).ReplyTo
	if seat = seatOf(session); seat == "" {
		return "", "", errors.New("topics belong to an agent's chat session; this call did not come from one")
	}
	return seat, session, nil
}

// brief is a topic as topic_list shows it: enough to choose one, without its whole story.
type brief struct {
	ID        string `json:"id"`
	Title     string `json:"title"`
	Summary   string `json:"summary,omitempty"`
	Claim     string `json:"claim"`
	Session   string `json:"session,omitempty"`
	Open      int    `json:"open_items"`
	Done      int    `json:"done_items"`
	Focus     string `json:"focus,omitempty"`
	LeftOff   string `json:"left_off,omitempty"`
	UpdatedAt string `json:"updated_at"`
	SettledAt string `json:"settled_at,omitempty"`
}

func briefly(t Topic, session string) brief {
	b := brief{ID: t.ID, Title: t.Title, Summary: t.Summary, Claim: "none", Session: t.Session, UpdatedAt: t.UpdatedAt, SettledAt: t.SettledAt}
	switch t.Session {
	case "":
	case session:
		b.Claim = "this chat"
	default:
		b.Claim = "another chat"
	}
	for _, it := range t.Items {
		if it.Done {
			b.Done++
		} else {
			b.Open++
		}
		if it.ID == t.Focus {
			b.Focus = it.Title
		}
	}
	if t.Context != nil {
		b.LeftOff = t.Context.LeftOff
	}
	return b
}

// The tools that write are LevelAct: a topic is the agent's own working list, shown to the
// owner as it changes. They reach nothing outside this module, cannot delete, and every
// saved context is kept, so a standing question on each call would add nothing.
func (m *mod) tools() []module.Tool {
	const (
		id    = `"id":{"type":"string","description":"The topic's id."}`
		title = `"title":{"type":"string"}`
		note  = `"note":{"type":"string"}`
		texts = `"narrative":{"type":"string","description":"The story so far, for an agent who was not there: what we set out to do, what was tried and ruled out, what was decided and why."},` +
			`"left_off":{"type":"string","description":"Where it stands right now and the next step. A few lines."},` +
			`"practices":{"type":"string","description":"How the owner wants this topic worked: process and preferences agreed for it."},` +
			`"related":{"type":"array","description":"Everything this topic touches. Replaces the last list.","items":{"type":"object","required":["kind","ref"],"properties":{"kind":{"type":"string","description":"task, workstream, note, pr, repo, file, chat, artifact…"},"ref":{"type":"string","description":"Its id, address, path or URL."},"title":{"type":"string"}}}}`
	)
	schema := func(required, props string) json.RawMessage {
		return json.RawMessage(`{"type":"object","required":[` + required + `],"properties":{` + props + `}}`)
	}
	return []module.Tool{
		tool("topic_list", module.LevelRead,
			"List your topics with the owner, in priority order: what is open, which chat manages each, and where it was left. settled=true lists the settled ones.",
			schema(``, `"settled":{"type":"boolean"}`),
			func(ctx context.Context, seat, session string, in struct{ Settled bool }) (any, error) {
				all, err := m.st.list(ctx, seat, in.Settled)
				out := make([]brief, 0, len(all))
				for _, t := range all {
					out = append(out, briefly(t, session))
				}
				return map[string]any{"this_session": session, "topics": out}, err
			}),
		tool("topic_get", module.LevelRead,
			"Read one of your topics in full: its items, the narrative, where it was left, agreed practices and related objects. history=true adds earlier versions of the context.",
			schema(`"id"`, id+`,"history":{"type":"boolean"}`),
			func(ctx context.Context, seat, _ string, in struct {
				ID      string
				History bool
			}) (any, error) {
				t, err := m.st.get(ctx, in.ID)
				if err == nil && t.Seat != seat {
					err = fmt.Errorf("topic %w", errNotFound)
				}
				if err != nil || !in.History {
					return t, err
				}
				past, err := m.st.history(ctx, t.ID)
				return map[string]any{"topic": t, "history": past}, err
			}),
		tool("topic_create", module.LevelAct,
			"Start a topic with the owner, with its first items in priority order. This chat claims it.",
			schema(`"title"`, title+`,"summary":{"type":"string"},"items":{"type":"array","items":{"type":"object","required":["title"],"properties":{`+title+`,`+note+`}}}`),
			func(ctx context.Context, seat, session string, in struct {
				Title, Summary string
				Items          []itemInput
			}) (any, error) {
				t, err := m.st.create(ctx, seat, session, in.Title, in.Summary, in.Items)
				return m.saved(t, err)
			}),
		tool("topic_claim", module.LevelAct,
			"Claim a topic for this chat before working on it, and get all of it back. One chat manages a topic at a time. When another chat holds it, ask the owner; they can move it here in the Topics panel.",
			schema(`"id"`, id),
			func(ctx context.Context, seat, session string, in struct{ ID string }) (any, error) {
				t, err := m.st.claim(ctx, in.ID, seat, session, false)
				return m.saved(t, err)
			}),
		tool("topic_release", module.LevelAct,
			"Let go of a topic so another chat can claim it. Save its context first.",
			schema(`"id"`, id),
			func(ctx context.Context, seat, session string, in struct{ ID string }) (any, error) {
				t, err := m.st.change(ctx, in.ID, seat, session, func(q querier, t Topic) error { return release(ctx, q, t.ID) })
				return m.saved(t, err)
			}),
		tool("topic_update", module.LevelAct,
			"Change a topic this chat manages: its title or summary; items to add, change or check off; their priority order; and the one in focus. "+
				"Order lists item ids, highest priority first; items left out follow. Set focus to the item being worked on now, or to an empty string for none.",
			schema(`"id"`, id+`,`+title+`,"summary":{"type":"string"},`+
				`"add":{"type":"array","items":{"type":"object","required":["title"],"properties":{`+title+`,`+note+`,"done":{"type":"boolean"}}}},`+
				`"update":{"type":"array","items":{"type":"object","required":["id"],"properties":{"id":{"type":"string"},`+title+`,`+note+`,"done":{"type":"boolean"}}}},`+
				`"order":{"type":"array","items":{"type":"string"}},"focus":{"type":"string"}`),
			func(ctx context.Context, seat, session string, in struct {
				ID             string
				Title, Summary *string
				itemsChange
			}) (any, error) {
				t, err := m.st.change(ctx, in.ID, seat, session, func(q querier, t Topic) error {
					if err := rename(ctx, q, t.ID, in.Title, in.Summary); err != nil {
						return err
					}
					return applyItems(ctx, q, t.ID, in.itemsChange, "agent")
				})
				return m.saved(t, err)
			}),
		tool("topic_remember", module.LevelAct,
			"Save what your next session needs to pick this topic up. Give the fields that changed; the others are carried forward, and earlier versions are kept. "+
				"Write it as things happen, not at the end: a chat can close without warning. Write down reasons, because state alone does not show them.",
			schema(`"id"`, id+`,`+texts),
			func(ctx context.Context, seat, session string, in struct {
				ID string
				contextPatch
			}) (any, error) {
				t, err := m.st.change(ctx, in.ID, seat, session, func(q querier, t Topic) error { return saveContext(ctx, q, t, session, in.contextPatch) })
				return m.saved(t, err)
			}),
		tool("topic_order", module.LevelAct,
			"Set the priority order of your topics: ids, highest first. Topics left out follow.",
			schema(`"ids"`, `"ids":{"type":"array","items":{"type":"string"}}`),
			func(ctx context.Context, seat, _ string, in struct{ IDs []string }) (any, error) {
				if err := m.st.order(ctx, seat, in.IDs); err != nil {
					return nil, err
				}
				m.changed(seat)
				return map[string]bool{"ok": true}, nil
			}),
		tool("topic_settle", module.LevelAct,
			"Settle and archive a topic once the owner says it needs no more discussion. Open items stay open, and the owner can reopen it. Save its context first.",
			schema(`"id"`, id),
			func(ctx context.Context, seat, session string, in struct{ ID string }) (any, error) {
				t, err := m.st.change(ctx, in.ID, seat, session, func(q querier, t Topic) error { return settle(ctx, q, t.ID) })
				return m.saved(t, err)
			}),
	}
}

func (m *mod) saved(t Topic, err error) (any, error) {
	if err != nil {
		return nil, err
	}
	m.changed(t.Seat)
	return t, nil
}

func tool[T any](name string, level module.Level, about string, input json.RawMessage, run func(ctx context.Context, seat, session string, in T) (any, error)) module.Tool {
	return module.Tool{Name: name, Level: level, Description: about, Input: input,
		Run: func(ctx context.Context, _ module.Host, raw json.RawMessage) (any, error) {
			seat, session, err := caller(ctx)
			if err != nil {
				return nil, err
			}
			var in T
			if len(raw) > 0 {
				if err := json.Unmarshal(raw, &in); err != nil {
					return nil, fmt.Errorf("%w: %w", errBadInput, err)
				}
			}
			return run(ctx, seat, session, in)
		}}
}
