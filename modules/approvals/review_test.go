package approvals

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

// reviewItemsFixture is two items as Gatecrasher's card has them.
func reviewItemsFixture() []map[string]any {
	return []map[string]any{
		{
			"id": "tool:mcp/cerberus/cerberus_health", "digest": "sha256:" + strings.Repeat("a", 64), "title": "cerberus_health",
			"summary": "Proposed: read", "facts": []map[string]string{{"label": "effect", "value": "read"}},
			"flags":  []string{"signal_disagreement"},
			"fields": map[string]any{"approval_tier": "elevated", "read_only": false, "ttl": 600, "scopes": []string{"a", "b"}},
		},
		{"id": "tool:mcp/cerberus/cerberus_lockdown", "digest": "sha256:" + strings.Repeat("b", 64), "title": "cerberus_lockdown"},
	}
}

func reviewGateCard(t *testing.T, tier string, items []map[string]any) gateCard {
	t.Helper()
	raw, _ := json.Marshal(map[string]any{
		"version": cardVersion, "approval_id": "apr_r", "type": "review", "status": "pending", "tier": tier, "kind": "review",
		"source": "registry", "title": "registry: review 2 items", "summary": "tool catalog sync",
		"principal": map[string]string{"sub": "svc_registry", "kind": "service"}, "expires_at": time.Now().Add(time.Hour).UTC().Format(time.RFC3339),
		"items": items,
	})
	var c gateCard
	if err := json.Unmarshal(raw, &c); err != nil {
		t.Fatal(err)
	}
	return c
}

func TestSurfaceCardReview(t *testing.T) {
	sc, err := surfaceCard(reviewGateCard(t, "critical", reviewItemsFixture()))
	if err != nil {
		t.Fatal(err)
	}
	if sc.card.Kind != kindReview || sc.card.Risk != "high" || sc.card.Subject != "approval:apr_r" {
		t.Fatalf("%+v", sc.card)
	}
	var p map[string]any
	_ = json.Unmarshal(sc.card.Payload, &p)
	gate, _ := p["gate"].(map[string]any)
	if p["phrase"] != phrase || p["tier"] != "critical" || p["source"] != "registry" || p["kind"] != "review" || p["requested_by"] != "svc_registry (service)" ||
		p["summary"] != "tool catalog sync" || p["expires"] == "" || gate["tier"] != "critical" || gate["source"] != "registry" || gate["kind"] != "review" {
		t.Fatalf("payload: %v", p)
	}
	items, _ := p["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("items: %v", p["items"])
	}
	first := items[0].(map[string]any)
	if first["title"] != "cerberus_health" || len(first["facts"].([]any)) != 1 || len(first["flags"].([]any)) != 1 || first["fields"].(map[string]any)["ttl"] != float64(600) {
		t.Fatalf("first item: %v", first)
	}
	if _, ok := first["digest"]; ok {
		t.Fatal("the digest is Gatecrasher's business, not the card's")
	}
	if len(sc.items) != 2 || sc.items[0].ID != "tool:mcp/cerberus/cerberus_health" || len(sc.items[0].Fields) != 4 || len(sc.items[1].Fields) != 0 {
		t.Fatalf("kept: %+v", sc.items)
	}
	// Not critical: no phrase.
	sc, _ = surfaceCard(reviewGateCard(t, "elevated", reviewItemsFixture()))
	if strings.Contains(string(sc.card.Payload), `"phrase"`) {
		t.Fatal("an elevated review asks for the phrase")
	}
	// Not showable: no items, a repeated id, a field that is not a scalar or list of strings.
	dup := reviewItemsFixture()
	dup[1]["id"] = dup[0]["id"]
	nested := reviewItemsFixture()
	nested[1]["fields"] = map[string]any{"deep": map[string]any{"x": 1}}
	for name, items := range map[string][]map[string]any{"none": nil, "repeated": dup, "nested field": nested} {
		if _, serr := surfaceCard(reviewGateCard(t, "elevated", items)); serr == nil {
			t.Errorf("%s: shown", name)
		}
	}
	// Every other kind carries the gate too.
	approve := reviewGateCard(t, "elevated", nil)
	approve.Type, approve.Kind = "approve", "credential_grant"
	sc, err = surfaceCard(approve)
	if err != nil {
		t.Fatal(err)
	}
	_ = json.Unmarshal(sc.card.Payload, &p)
	if g, _ := p["gate"].(map[string]any); g["kind"] != "credential_grant" || g["tier"] != "elevated" || g["source"] != "registry" {
		t.Fatalf("approval payload gate: %v", p)
	}
}

func TestReviewDecisions(t *testing.T) {
	sc, err := surfaceCard(reviewGateCard(t, "elevated", reviewItemsFixture()))
	if err != nil {
		t.Fatal(err)
	}
	sh := shownRow{items: sc.items}
	const a, b = "tool:mcp/cerberus/cerberus_health", "tool:mcp/cerberus/cerberus_lockdown"
	answer := func(items ...map[string]any) module.Card {
		list := make([]any, len(items))
		for i, it := range items {
			list[i] = it
		}
		return module.Card{Kind: kindReview, Status: "submitted", Outcome: &module.CardOutcome{Status: "submitted", Data: map[string]any{"items": list}}}
	}
	item := func(id, outcome string, edits map[string]any) map[string]any {
		m := map[string]any{"id": id, "outcome": outcome}
		if edits != nil {
			m["edits"] = edits
		}
		return m
	}

	// All approved.
	d, ok, err := decision(answer(item(a, "approved", nil), item(b, "approved", nil)), sh)
	if err != nil || !ok || d.Outcome != "approved" || len(d.Items) != 2 || d.Items[0].Edits != nil {
		t.Fatalf("all approved: %+v %v %v", d, ok, err)
	}
	// One approved with edits (one equal to the proposed value, dropped), one rejected with a
	// note; given out of order, sent in the review's order.
	d, ok, err = decision(answer(
		map[string]any{"id": b, "outcome": "denied", "note": "not now"},
		item(a, "approved", map[string]any{"approval_tier": "critical", "read_only": false, "ttl": 300, "scopes": []any{"a"}}),
	), sh)
	if err != nil || !ok || d.Outcome != "approved" || len(d.Items) != 2 || d.Items[0].ID != a || d.Items[1].Note != "not now" {
		t.Fatalf("partial: %+v %v %v", d, ok, err)
	}
	if e := d.Items[0].Edits; len(e) != 3 || e["approval_tier"] != "critical" || e["ttl"] != float64(300) {
		t.Fatalf("edits: %+v", e)
	}
	raw, _ := json.Marshal(d)
	if !strings.Contains(string(raw), `"items":[{"id":"`+a+`","outcome":"approved","edits":{`) || strings.Contains(string(raw), `"read_only"`) {
		t.Fatalf("decide body: %s", raw)
	}
	// All rejected: denied, still with the items.
	d, _, err = decision(answer(item(a, "denied", nil), item(b, "denied", map[string]any{})), sh)
	if err != nil || d.Outcome != "denied" || len(d.Items) != 2 {
		t.Fatalf("all denied: %+v %v", d, err)
	}
	// Dismissed: every item denied (no items: each takes the overall outcome).
	d, ok, err = decision(module.Card{Kind: kindReview, Status: "canceled"}, sh)
	if err != nil || !ok || d.Outcome != "denied" || d.Items != nil {
		t.Fatalf("canceled: %+v %v %v", d, ok, err)
	}
	// Expired: nothing.
	if _, eok, eerr := decision(module.Card{Kind: kindReview, Status: "expired"}, sh); eok || eerr != nil {
		t.Fatal("an expired review decided something")
	}

	invalid := map[string]module.Card{
		"unknown id":       answer(item(a, "approved", nil), item(b, "approved", nil), item("tool:other", "approved", nil)),
		"missing id":       answer(item(a, "approved", nil)),
		"duplicate":        answer(item(a, "approved", nil), item(a, "denied", nil), item(b, "denied", nil)),
		"bad outcome":      answer(item(a, "maybe", nil), item(b, "denied", nil)),
		"unknown key":      answer(item(a, "approved", map[string]any{"owner": "x"}), item(b, "approved", nil)),
		"edit on rejected": answer(item(a, "denied", map[string]any{"approval_tier": "low"}), item(b, "approved", nil)),
		"key of no item":   answer(item(a, "approved", nil), item(b, "approved", map[string]any{"approval_tier": "low"})),
		"non-scalar edit":  answer(item(a, "approved", map[string]any{"approval_tier": map[string]any{"x": 1}}), item(b, "approved", nil)),
		"mixed list edit":  answer(item(a, "approved", map[string]any{"scopes": []any{"a", 1}}), item(b, "approved", nil)),
		"wrong type edit":  answer(item(a, "approved", map[string]any{"read_only": "yes"}), item(b, "approved", nil)),
		"edits not object": answer(item(a, "approved", nil), map[string]any{"id": b, "outcome": "approved", "edits": "x"}),
		"long note":        answer(item(a, "approved", nil), map[string]any{"id": b, "outcome": "denied", "note": strings.Repeat("n", noteLimit+1)}),
		"no items":         {Kind: kindReview, Status: "submitted", Outcome: &module.CardOutcome{Status: "submitted", Decisions: []module.CardDecision{{ItemID: "approval", Action: "approve"}}}},
	}
	for name, c := range invalid {
		if bad, bok, berr := decision(c, sh); berr == nil || bok {
			t.Errorf("%s: accepted %+v", name, bad)
		}
	}
	// Nothing kept for the approval: nothing is checked against the card's payload.
	if _, _, nerr := decision(answer(item(a, "approved", nil), item(b, "approved", nil)), shownRow{}); nerr == nil {
		t.Fatal("a review with nothing kept was decided")
	}
}

func TestAReviewIsShownDecidedAndKept(t *testing.T) {
	f := newFake(t)
	h, m := start(t, f)
	f.submit("apr_r", "review", "elevated", map[string]any{"kind": "review", "items": reviewItemsFixture()})
	eventually(t, "the review shows", func() bool { return len(openCards(h)) == 1 })
	c := openCards(h)[0]
	if c.Kind != kindReview {
		t.Fatalf("%+v", c)
	}
	// The migration's column holds what the answer is checked against.
	var stored string
	if err := m.db.QueryRow(`SELECT items FROM shown WHERE approval_id='apr_r'`).Scan(&stored); err != nil || !strings.Contains(stored, `"approval_tier"`) {
		t.Fatalf("items column: %q %v", stored, err)
	}
	sh, _ := m.shown(context.Background(), "apr_r")
	if len(sh.items) != 2 {
		t.Fatalf("kept: %+v", sh)
	}

	// An answer that does not fit is not sent: the owner is told and the review shows again.
	bad := answer(c, module.CardOutcome{Data: map[string]any{"items": []any{map[string]any{"id": "tool:mcp/cerberus/cerberus_health", "outcome": "approved"}}}})
	_, _ = h.CardStore.Respond(context.Background(), c.ID, *bad.Outcome)
	m.answered(context.Background(), bad)
	f.mu.Lock()
	_, decided := f.decided["apr_r"]
	f.mu.Unlock()
	if decided {
		t.Fatal("a partial answer was sent")
	}
	var again module.Card
	var told bool
	for _, x := range openCards(h) {
		if x.Kind == kindReview {
			again = x
		}
		if x.Kind == "error" && x.Subject == "approval-error:apr_r" {
			told = true
		}
	}
	if again.ID == "" || again.ID == c.ID || !told {
		t.Fatalf("not shown again with an error: %+v", openCards(h))
	}

	// A card the module did not show decides nothing.
	good := module.CardOutcome{Data: map[string]any{"items": []any{
		map[string]any{"id": "tool:mcp/cerberus/cerberus_health", "outcome": "approved", "edits": map[string]any{"approval_tier": "critical"}},
		map[string]any{"id": "tool:mcp/cerberus/cerberus_lockdown", "outcome": "denied"},
	}}}
	m.answered(context.Background(), answer(module.Card{ID: "forged", Kind: kindReview, Subject: "approval:apr_r"}, good))
	f.mu.Lock()
	_, decided = f.decided["apr_r"]
	f.mu.Unlock()
	if decided {
		t.Fatal("a forged card decided the review")
	}
	m.answered(context.Background(), answer(again, good))
	f.mu.Lock()
	d := f.decided["apr_r"]
	f.mu.Unlock()
	if d.Outcome != "approved" || len(d.Items) != 2 || d.Items[0].Edits["approval_tier"] != "critical" || d.Items[1].Outcome != "denied" {
		t.Fatalf("decide: %+v", d)
	}
	if r, _ := m.shown(context.Background(), "apr_r"); r.status != "approved" {
		t.Fatalf("status %q", r.status)
	}
}

func TestTheEnvironmentStandsInForEmptySettings(t *testing.T) {
	f := newFake(t)
	keyFile := filepath.Join(t.TempDir(), "owner.key")
	if err := os.WriteFile(keyFile, []byte(ownerKey+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(envURL, f.srv.URL)
	t.Setenv(envKeyFile, keyFile)
	m := &mod{}
	h := moduletest.Start(t, m)
	m.reconnect()
	f.submit("apr_1", "approve", "elevated", nil)
	eventually(t, "followed from the environment", func() bool { return len(openCards(h)) == 1 })
	// A setting wins over the environment, and is checked the same way.
	_ = h.Settings.Set(context.Background(), "url", "http://gate.example.test")
	if _, err := m.gate(); err == nil {
		t.Fatal("the setting did not win, or plain http to a non-loopback host was accepted")
	}
	t.Setenv(envURL, "http://gate.example.test")
	_ = h.Settings.Set(context.Background(), "url", "")
	if _, err := m.gate(); err == nil {
		t.Fatal("the environment's address was not checked")
	}
}
