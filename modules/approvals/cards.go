package approvals

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"reflect"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

// An approval is shown as a card, drawn by the page:
//
//	approve         the core's approval card: what is asked for, by whom, and why; one change
//	                per requested scope, so the owner can approve some and drop the rest
//	                (Gatecrasher's narrowed scopes); a critical one asks for the phrase
//	choose          the core's choice card, with Decline
//	answer          the core's prompt card; Skip declines
//	request_secret  this module's own kind, approvals.secret: a one-field form that posts the
//	                value from the page straight to the producer's intake. The intake is not
//	                in the card: the page asks this module for it (GET form/{card}), which
//	                answers from what Gatecrasher said. The card's answer is only declined;
//	                a provided secret is reported by the producer, and the card goes then.
//	review          this module's own kind, approvals.review: a batch of items, each approved
//	                or rejected on its own, an approved one optionally with edited fields. The
//	                answer is data.items [{id, outcome, edits?, note?}], checked against the
//	                item ids and field keys kept from Gatecrasher's card; one that does not fit
//	                is not sent, the owner is told and the review is shown again.
//
// Every card's payload carries gate {tier, source, kind}, for the page to filter by.
//
// The owner's answer counts only on the card this module showed for that approval, and is
// checked against what this module kept from Gatecrasher, never against the card's payload:
// the agent and outside clients can show cards, and a card's payload is not the module's word.

const (
	kindForm   = "approvals.secret" // the secret-request card
	kindReview = "approvals.review" // the review-batch card
	// noteLimit is the longest note Gatecrasher takes on one item.
	noteLimit = 2000
	// declineID is the choice card's Decline. A producer's choice with this id is dropped.
	declineID = "approvals:decline"
	phrase    = "approve"
)

// risk maps a tier to the card's risk.
func risk(tier string) string {
	switch tier {
	case "critical":
		return "high"
	case "elevated":
		return "medium"
	}
	return "low"
}

// shownCard is a Gatecrasher card as a Surface card, with what the answer is checked against.
type shownCard struct {
	card   module.Card
	scopes []string
	post   string // a secret request's intake
	field  string
	items  []keptItem // a review's items
}

func surfaceCard(c gateCard) (shownCard, error) {
	sc := module.Card{
		Title:     c.Title,
		Subject:   "approval:" + c.ApprovalID,
		Risk:      risk(c.Tier),
		ExpiresAt: c.ExpiresAt.UTC().Format(time.RFC3339),
	}
	out := shownCard{}
	who := c.Principal.Sub
	if c.Principal.Kind != "" {
		who += " (" + c.Principal.Kind + ")"
	}
	head := fmt.Sprintf("%s · %s · from %s", c.Tier, c.Kind, c.Source)
	var payload map[string]any
	switch c.Type {
	case "approve":
		sc.Kind = "approval"
		summary := strings.TrimSpace(c.Summary)
		if summary == "" {
			summary = c.Title
		}
		var changes []map[string]string
		if r := c.Requested; r != nil {
			summary += fmt.Sprintf("\n\n%s. Audience %s, for %s.", head, r.Audience, ttl(r.TTLSeconds))
			for i, s := range r.Scopes {
				changes = append(changes, map[string]string{
					"id":    fmt.Sprintf("change:%d", i),
					"label": "scope",
					"path":  "scopes",
					"op":    "added",
					"after": s,
				})
			}
			out.scopes = append([]string(nil), r.Scopes...)
		} else {
			summary += "\n\n" + head + "."
		}
		for i, ch := range c.Changes {
			id := ch.ID
			if id == "" {
				id = fmt.Sprintf("change:%d", len(changes)+i)
			}
			entry := map[string]string{"id": id, "label": ch.Label}
			if ch.Path != "" {
				entry["path"] = ch.Path
			}
			if ch.Op != "" {
				entry["op"] = ch.Op
			}
			if ch.Before != "" {
				entry["before"] = ch.Before
			}
			if ch.After != "" {
				entry["after"] = ch.After
			}
			if ch.Impact != "" {
				entry["impact"] = ch.Impact
			}
			changes = append(changes, entry)
		}
		if ev := evidence(c.Evidence); ev != "" {
			summary += " Evidence: " + ev + "."
		}
		payload = map[string]any{"summary": summary, "requested_by": who, "changes": changes, "per_change": len(out.scopes) > 1}
		if c.ViewMode != "" {
			payload["view_mode"] = c.ViewMode
		}
		if c.BeforeSnapshot != nil {
			payload["before_snapshot"] = c.BeforeSnapshot
		}
		if c.AfterSnapshot != nil {
			payload["after_snapshot"] = c.AfterSnapshot
		}
		if len(c.Callouts) > 0 {
			payload["callouts"] = c.Callouts
		}
		if c.Tier == "critical" {
			payload["phrase"] = phrase
		}
	case "choose":
		if c.Prompt == nil || len(c.Prompt.Choices) == 0 {
			return out, permanent{errors.New("a choice card without its question or choices")}
		}
		sc.Kind = "choice"
		var opts []map[string]string
		for _, ch := range c.Prompt.Choices {
			if ch.ID == declineID || ch.ID == "" {
				continue
			}
			opts = append(opts, map[string]string{"id": ch.ID, "label": ch.Label})
		}
		opts = append(opts, map[string]string{"id": declineID, "label": "Decline"})
		payload = map[string]any{"question": c.Prompt.Question, "options": opts, "body": head + " · asked by " + who}
	case "answer":
		if c.Prompt == nil {
			return out, permanent{errors.New("a question card without its question")}
		}
		sc.Kind = "prompt"
		payload = map[string]any{"question": c.Prompt.Question, "body": head + " · asked by " + who + ". Skip declines it.", "multiline": true}
	case "request_secret":
		s := c.Secret
		if s == nil {
			return out, permanent{errors.New("a secret request without its form")}
		}
		if _, err := intakeOrigin(s.PostURL); err != nil {
			return out, permanent{err}
		}
		out.post, out.field = s.PostURL, s.Field
		if out.field == "" {
			out.field = "value"
		}
		sc.Kind = kindForm
		sc.Blocking = true // a secret request is always critical
		payload = map[string]any{"summary": strings.TrimSpace(c.Summary), "head": head, "requested_by": who}
	case "review":
		items, kept, err := reviewItems(c.Items)
		if err != nil {
			return out, permanent{err}
		}
		out.items = kept
		sc.Kind = kindReview
		payload = map[string]any{
			"summary": strings.TrimSpace(c.Summary), "head": head, "requested_by": who,
			"tier": c.Tier, "source": c.Source, "kind": c.Kind, "expires": sc.ExpiresAt, "items": items,
		}
		if c.Tier == "critical" {
			payload["phrase"] = phrase
		}
	default:
		return out, permanent{fmt.Errorf("a card of type %q", c.Type)}
	}
	// Every card says which Gatecrasher approval it is, for the page's filters.
	payload["gate"] = map[string]string{"tier": c.Tier, "source": c.Source, "kind": c.Kind}
	raw, err := json.Marshal(payload)
	if err != nil {
		return out, permanent{err}
	}
	sc.Payload = raw
	out.card = sc
	return out, nil
}

// reviewItems are a review card's items for the page, and what their answer is checked
// against (ids and proposed fields). An item without an id, or an id twice, is not shown.
func reviewItems(in []gateItem) ([]map[string]any, []keptItem, error) {
	if len(in) == 0 {
		return nil, nil, errors.New("a review without items")
	}
	seen := map[string]bool{}
	items := make([]map[string]any, 0, len(in))
	kept := make([]keptItem, 0, len(in))
	for _, it := range in {
		if it.ID == "" || seen[it.ID] {
			return nil, nil, fmt.Errorf("a review whose item id %q is empty or repeated", it.ID)
		}
		seen[it.ID] = true
		fields := map[string]any{}
		for k, v := range it.Fields {
			if !editable(v) {
				return nil, nil, fmt.Errorf("a review item %q whose field %q is not a scalar or a list of strings", it.ID, k)
			}
			fields[k] = v
		}
		facts := make([]map[string]string, 0, len(it.Facts))
		for _, f := range it.Facts {
			facts = append(facts, map[string]string{"label": f.Label, "value": f.Value})
		}
		flags := it.Flags
		if flags == nil {
			flags = []string{}
		}
		title := it.Title
		if title == "" {
			title = it.ID
		}
		items = append(items, map[string]any{"id": it.ID, "title": title, "summary": it.Summary, "facts": facts, "flags": flags, "fields": fields})
		kept = append(kept, keptItem{ID: it.ID, Fields: fields})
	}
	return items, kept, nil
}

// normal is a JSON value as decoding gives it (float64 numbers, []any lists), whatever Go
// value it came as.
func normal(v any) (any, bool) {
	raw, err := json.Marshal(v)
	if err != nil {
		return nil, false
	}
	var out any
	if json.Unmarshal(raw, &out) != nil {
		return nil, false
	}
	return out, true
}

// editable: a JSON scalar (string, number, bool) or a list of strings.
func editable(v any) bool {
	n, ok := normal(v)
	if !ok {
		return false
	}
	switch x := n.(type) {
	case string, float64, bool:
		return true
	case []any:
		for _, e := range x {
			if _, ok := e.(string); !ok {
				return false
			}
		}
		return true
	}
	return false
}

// sameShape: an edit has the proposed value's type (a null proposal takes any).
func sameShape(proposed, edit any) bool {
	if proposed == nil {
		return true
	}
	return reflect.TypeOf(proposed) == reflect.TypeOf(edit)
}

// reviewDecision is the decide call for a review card's answer: data.items, every item kept
// for the review exactly once, edits only on approved items and only to their fields. An
// answer that does not fit is an error, and nothing is sent.
func reviewDecision(o *module.CardOutcome, sh shownRow) (decideRequest, error) {
	if len(sh.items) == 0 {
		return decideRequest{}, errors.New("no items were kept for this review")
	}
	raw, ok := o.Data["items"].([]any)
	if !ok {
		return decideRequest{}, errors.New("the answer has no per-item decisions")
	}
	given := map[string]itemDecision{}
	kept := map[string]keptItem{}
	for _, k := range sh.items {
		kept[k.ID] = k
	}
	for _, r := range raw {
		e, ok := r.(map[string]any)
		if !ok {
			return decideRequest{}, errors.New("an item decision is not an object")
		}
		id, _ := e["id"].(string)
		k, known := kept[id]
		if !known {
			return decideRequest{}, fmt.Errorf("item %q is not in this review", id)
		}
		if _, dup := given[id]; dup {
			return decideRequest{}, fmt.Errorf("item %q is decided twice", id)
		}
		d := itemDecision{ID: id}
		d.Outcome, _ = e["outcome"].(string)
		if d.Outcome != "approved" && d.Outcome != "denied" {
			return decideRequest{}, fmt.Errorf("item %q: the outcome is neither approved nor denied", id)
		}
		if n, present := e["note"]; present && n != nil {
			s, ok := n.(string)
			if !ok || len(s) > noteLimit {
				return decideRequest{}, fmt.Errorf("item %q: the note is not text of at most %d bytes", id, noteLimit)
			}
			d.Note = s
		}
		if ed, present := e["edits"]; present && ed != nil {
			edits, ok := ed.(map[string]any)
			if !ok {
				return decideRequest{}, fmt.Errorf("item %q: the edits are not an object", id)
			}
			if len(edits) > 0 && d.Outcome != "approved" {
				return decideRequest{}, fmt.Errorf("item %q: a rejected item cannot be edited", id)
			}
			for key, v := range edits {
				proposed, has := k.Fields[key]
				if !has {
					return decideRequest{}, fmt.Errorf("item %q has no field %q to edit", id, key)
				}
				nv, ok := normal(v)
				if !ok || !editable(nv) {
					return decideRequest{}, fmt.Errorf("item %q: the edit of %q is not a scalar or a list of strings", id, key)
				}
				np, _ := normal(proposed)
				if !sameShape(np, nv) {
					return decideRequest{}, fmt.Errorf("item %q: the edit of %q is not of the proposed value's type", id, key)
				}
				if reflect.DeepEqual(np, nv) {
					continue // the proposed value: not an edit
				}
				if d.Edits == nil {
					d.Edits = map[string]any{}
				}
				d.Edits[key] = nv
			}
		}
		given[id] = d
	}
	out := decideRequest{Outcome: "denied", Items: make([]itemDecision, 0, len(sh.items))}
	for _, k := range sh.items {
		d, ok := given[k.ID]
		if !ok {
			return decideRequest{}, fmt.Errorf("item %q is not decided", k.ID)
		}
		if d.Outcome == "approved" {
			out.Outcome = "approved"
		}
		out.Items = append(out.Items, d)
	}
	return out, nil
}

// intakeOrigin is the origin the page posts a secret to: https, or http on loopback.
func intakeOrigin(post string) (string, error) {
	u, err := url.Parse(post)
	if err != nil || u.Host == "" || u.User != nil || !secure(u) {
		return "", errors.New("the secret intake is not an https address")
	}
	return u.Scheme + "://" + u.Host, nil
}

func ttl(s int64) string {
	switch {
	case s <= 0:
		return "no set time"
	case s%3600 == 0:
		return fmt.Sprintf("%d h", s/3600)
	case s%60 == 0:
		return fmt.Sprintf("%d min", s/60)
	}
	return fmt.Sprintf("%d s", s)
}

func evidence(e map[string]string) string {
	var parts []string
	for _, k := range []string{"task_id", "session_id", "policy_rule"} {
		if v := e[k]; v != "" {
			parts = append(parts, k+" "+v)
		}
	}
	return strings.Join(parts, ", ")
}

// show puts a pending approval in front of the owner, once. A permanent error means it can
// never be shown as it is.
func (m *mod) show(ctx context.Context, g *gate, id string) error {
	m.showMu.Lock()
	defer m.showMu.Unlock()
	if err := ctx.Err(); err != nil {
		return err
	}
	if sh, ok := m.shown(ctx, id); ok {
		if sh.card != "" {
			if c, found, _ := m.h.Cards().Get(ctx, sh.card); found && c.Status == "" {
				return nil // already shown and open
			}
		}
		if sh.status != "pending" && sh.status != "unshowable" {
			return nil // decided here already, or closed: the stream's event says the rest
		}
	}
	c, err := g.card(ctx, id)
	if err != nil {
		return err
	}
	if c.Status != "pending" {
		m.close(ctx, id, c.Status)
		return nil
	}
	sc, err := surfaceCard(c)
	if err != nil {
		return err
	}
	shown, err := m.h.Cards().Show(ctx, sc.card)
	if err != nil {
		return permanent{fmt.Errorf("the card was refused: %w", err)}
	}
	// Show has committed: a reconnect may now cancel ctx, but must not erase the
	// association needed to recognize this card and accept its answer on replay.
	// Bound this local write independently; network reads still use the stream context.
	keep, cancel := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
	defer cancel()
	if err := m.remember(keep, shownRow{id: id, card: shown.ID, typ: c.Type, status: "pending", title: c.Title, scopes: sc.scopes, post: sc.post, field: sc.field, items: sc.items}); err != nil {
		return fmt.Errorf("record shown approval: %w", err)
	}
	m.h.Events().Publish("approvals.changed", map[string]string{"approval_id": id, "status": "pending"})
	return nil
}

// unshowable tells the owner of an approval that cannot be shown, so it is not silently lost.
func (m *mod) unshowable(ctx context.Context, id string, err error) {
	if sh, ok := m.shown(ctx, id); ok && sh.status == "unshowable" {
		return // reported already
	}
	m.h.Log().Warn("approvals: an approval cannot be shown", "approval", id, "err", err)
	body, _ := json.Marshal(map[string]string{"body": "Approval " + id + " is waiting in Gatecrasher but cannot be shown here: " + err.Error() + ". Decide it in another surface, or ask its producer."})
	_, _ = m.h.Cards().Show(ctx, module.Card{Kind: "error", Title: "An approval cannot be shown", Subject: "approval-error:" + id, Payload: body})
	_ = m.remember(ctx, shownRow{id: id, typ: "unknown", status: "unshowable", title: id})
}

// close takes an approval's card away when Gatecrasher closed it (decided here or elsewhere,
// expired, withdrawn, a secret provided).
func (m *mod) close(ctx context.Context, id, status string) {
	sh, ok := m.shown(ctx, id)
	if !ok {
		return
	}
	if sh.card != "" {
		if c, found, _ := m.h.Cards().Get(ctx, sh.card); found && c.Status == "" {
			end := "superseded"
			if status == "expired" {
				end = "expired"
			}
			_, _ = m.h.Cards().End(ctx, sh.card, end)
		}
	}
	sh.status = status
	_ = m.remember(ctx, sh)
	m.h.Events().Publish("approvals.changed", map[string]string{"approval_id": id, "status": status})
}

// answered sends the owner's answer on a card to Gatecrasher. It acts only on the card this
// module showed for that approval while it is still pending here.
func (m *mod) answered(ctx context.Context, c module.Card) {
	id, ok := strings.CutPrefix(c.Subject, "approval:")
	if !ok {
		return
	}
	// show holds showMu from showing the card until it has recorded which card it showed: an
	// answer that comes in between waits for that record instead of finding none and being lost.
	m.showMu.Lock()
	sh, ok := m.shown(ctx, id)
	m.showMu.Unlock()
	if !ok || sh.status != "pending" || sh.card == "" || c.ID != sh.card {
		return
	}
	d, ok, err := decision(c, sh)
	if err != nil {
		m.notSent(ctx, sh, err)
		return
	}
	if !ok {
		return
	}
	g, err := m.gate()
	if err != nil {
		m.notDelivered(ctx, sh, err)
		return
	}
	switch err := g.decide(ctx, id, d); {
	case err == nil:
		sh.status = d.Outcome
		_ = m.remember(ctx, sh)
		m.h.Events().Publish("approvals.changed", map[string]string{"approval_id": id, "status": d.Outcome})
	case errors.Is(err, errTerminal):
		// Closed elsewhere first: keep what Gatecrasher says, not what was answered here.
		status := "closed"
		if gc, cerr := g.card(ctx, id); cerr == nil {
			status = gc.Status
		}
		m.close(ctx, id, status)
	default:
		m.notDelivered(ctx, sh, err)
	}
}

// notDelivered tells the owner their answer did not reach Gatecrasher, and shows the approval
// again: it is still waiting.
func (m *mod) notDelivered(ctx context.Context, sh shownRow, err error) {
	m.h.Log().Warn("approvals: the owner's answer did not reach Gatecrasher", "approval", sh.id, "err", err)
	m.showAgain(ctx, sh, "An approval answer did not go through", "Your answer on \""+sh.title+"\" did not reach Gatecrasher ("+err.Error()+"). The approval is still waiting; it is shown again as soon as Gatecrasher answers.")
}

// notSent tells the owner their answer could not be sent as it was (a review answer that does
// not fit the review), and shows the approval again: nothing was sent, it is still waiting.
func (m *mod) notSent(ctx context.Context, sh shownRow, err error) {
	m.h.Log().Warn("approvals: an answer that does not fit its approval was not sent", "approval", sh.id, "err", err)
	m.showAgain(ctx, sh, "An approval answer was not sent", "Your answer on \""+sh.title+"\" was not sent to Gatecrasher: "+err.Error()+". The approval is still waiting; it is shown again.")
}

// showAgain reports why an answer did not count, and shows the approval again.
func (m *mod) showAgain(ctx context.Context, sh shownRow, title, msg string) {
	body, _ := json.Marshal(map[string]string{"body": msg})
	_, _ = m.h.Cards().Show(ctx, module.Card{Kind: "error", Title: title, Subject: "approval-error:" + sh.id, Payload: body})
	sh.card = ""
	_ = m.remember(ctx, sh)
	if g, gerr := m.gate(); gerr == nil && m.show(ctx, g, sh.id) == nil {
		return
	}
	// Gatecrasher did not answer: the next connection shows it again (reshow).
	m.reconnect()
}

// reshow shows again each approval still waiting here without a card (one whose answer did
// not go through, or that could not be shown): on every connection.
func (m *mod) reshow(ctx context.Context, g *gate) {
	rows, err := m.db.QueryContext(ctx, `SELECT approval_id FROM shown WHERE (status='pending' AND card_id='') OR status='unshowable'`)
	if err != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) == nil {
			ids = append(ids, id)
		}
	}
	_ = rows.Close()
	for _, id := range ids {
		if err := m.show(ctx, g, id); err != nil {
			m.h.Log().Debug("approvals: not shown again yet", "approval", id, "err", err)
		}
	}
}

// decision is the decide call an answered card makes; false for none. Dismissing a card
// (canceled) declines it: an approval left unanswered in Gatecrasher would wait unseen (a
// review: every item denied). An error is an answer that does not fit what was kept for the
// approval: nothing is sent.
func decision(c module.Card, sh shownRow) (decideRequest, bool, error) {
	if c.Kind == kindReview && c.Status == "submitted" && c.Outcome != nil {
		d, err := reviewDecision(c.Outcome, sh)
		if err != nil {
			return decideRequest{}, false, err
		}
		return d, true, nil
	}
	d, ok := decide(c, sh)
	return d, ok, nil
}

func decide(c module.Card, sh shownRow) (decideRequest, bool) {
	if c.Status == "canceled" {
		return decideRequest{Outcome: "denied", Note: "dismissed by the owner"}, true
	}
	o := c.Outcome
	if c.Status != "submitted" || o == nil {
		return decideRequest{}, false // expired, superseded: Gatecrasher closes it on its own
	}
	switch c.Kind {
	case "approval":
		approved := map[int]bool{}
		for _, d := range o.Decisions {
			if d.ItemID == "approval" {
				if d.Action == "approve" {
					return decideRequest{Outcome: "approved"}, true
				}
				return decideRequest{Outcome: "denied"}, true
			}
			var i int
			if _, err := fmt.Sscanf(d.ItemID, "change:%d", &i); err == nil && d.Action == "approve" && i >= 0 && i < len(sh.scopes) {
				approved[i] = true
			}
		}
		var keep []string
		for i, s := range sh.scopes {
			if approved[i] {
				keep = append(keep, s)
			}
		}
		switch {
		case len(keep) == 0:
			return decideRequest{Outcome: "denied"}, true
		case len(keep) == len(sh.scopes):
			return decideRequest{Outcome: "approved"}, true
		}
		return decideRequest{Outcome: "approved", Narrowed: &narrowed{Scopes: keep}}, true
	case "choice":
		if len(o.Answers) == 0 {
			return decideRequest{Outcome: "denied"}, true
		}
		v, _ := o.Answers[0].Value.(string)
		if v == "" || v == declineID {
			return decideRequest{Outcome: "denied", Note: o.Answers[0].Note}, true
		}
		return decideRequest{Outcome: "approved", Choice: v}, true
	case "prompt":
		if len(o.Answers) == 0 {
			return decideRequest{Outcome: "denied"}, true
		}
		v, _ := o.Answers[0].Value.(string)
		if strings.TrimSpace(v) == "" {
			return decideRequest{Outcome: "denied"}, true
		}
		return decideRequest{Outcome: "approved", Answer: v}, true
	case kindForm:
		if declined, _ := o.Data["declined"].(bool); declined {
			return decideRequest{Outcome: "denied"}, true
		}
	}
	return decideRequest{}, false
}
