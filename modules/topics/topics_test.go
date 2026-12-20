package topics

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

type rig struct {
	t *testing.T
	m *mod
	h *moduletest.Host
}

func start(t *testing.T) rig {
	m := &mod{}
	return rig{t, m, moduletest.Start(t, m)}
}

// call runs a tool as the seat host passes it on for a session.
func (r rig) call(session, name, input string) (any, error) {
	ctx := module.WithAgent(context.Background(), module.AgentRef{Name: "any display name", ReplyTo: session})
	for _, tl := range r.m.tools() {
		if tl.Name == name {
			return tl.Run(ctx, r.h, json.RawMessage(input))
		}
	}
	r.t.Fatalf("no tool %s", name)
	return nil, nil
}

func (r rig) topic(session, name, input string) Topic {
	r.t.Helper()
	out, err := r.call(session, name, input)
	if err != nil {
		r.t.Fatalf("%s: %v", name, err)
	}
	return out.(Topic)
}

func (r rig) refused(session, name, input, why string) {
	r.t.Helper()
	if _, err := r.call(session, name, input); err == nil || !strings.Contains(err.Error(), why) {
		r.t.Fatalf("%s from %q: got %v, want an error about %q", name, session, err, why)
	}
}

// owner calls one of the panel's routes.
func (r rig) owner(method, path, in string, want int) Topic {
	r.t.Helper()
	code, body := r.h.Do(method, path, in)
	if code != want {
		r.t.Fatalf("%s %s: %d %s, want %d", method, path, code, body, want)
	}
	var t Topic
	_ = json.Unmarshal([]byte(body), &t)
	return t
}

func titles(t Topic) string {
	var out []string
	for _, it := range t.Items {
		out = append(out, it.Title)
	}
	return strings.Join(out, ",")
}

func in(format string, a ...any) string { return fmt.Sprintf(format, a...) }

const one, two, other = "tachyon.aaa1", "tachyon.bbb2", "homebrew.ccc3"

func TestOneSessionManagesATopic(t *testing.T) {
	r := start(t)
	top := r.topic(one, "topic_create", `{"title":"Roster","items":[{"title":"a"},{"title":"b"}]}`)
	id := in(`{"id":%q}`, top.ID)
	if top.Seat != "tachyon" || top.Session != one || titles(top) != "a,b" {
		t.Fatalf("created: %+v", top)
	}
	r.refused(two, "topic_claim", id, "chat "+one+" manages")
	r.refused(two, "topic_update", in(`{"id":%q,"title":"mine"}`, top.ID), "manages this topic")
	r.refused(other, "topic_claim", id, "not found")
	r.refused(other, "topic_get", id, "not found")
	r.refused("", "topic_list", `{}`, "did not come from one")
	if got, err := r.call(two, "topic_get", id); err != nil || got.(Topic).Title != "Roster" {
		t.Fatalf("another chat of the seat may read it: %v", err)
	}

	r.topic(one, "topic_release", id)
	r.refused(one, "topic_update", in(`{"id":%q,"title":"x"}`, top.ID), "claim this topic first")
	if got := r.topic(two, "topic_claim", id); got.Session != two {
		t.Fatalf("claimed by %q", got.Session)
	}
	// Only the owner takes it from a chat that holds it, and only for the seat it belongs to.
	if got := r.owner("POST", "/topics/"+top.ID+"/claim", in(`{"session":%q}`, one), 200); got.Session != one {
		t.Fatalf("moved to %q", got.Session)
	}
	r.owner("POST", "/topics/"+top.ID+"/claim", in(`{"session":%q}`, other), 404)
}

func TestArchivingASessionReleasesOnlyItsTopics(t *testing.T) {
	r := start(t)
	a := r.topic(one, "topic_create", `{"title":"a"}`)
	b := r.topic(two, "topic_create", `{"title":"b"}`)
	r.h.Events().Publish("chat.session.archived", map[string]string{"session": one})
	end := time.Now().Add(5 * time.Second)
	for {
		got, err := r.m.st.get(context.Background(), a.ID)
		if err != nil {
			t.Fatal(err)
		}
		if got.Session == "" {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the archived session still holds its topic")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if got, _ := r.m.st.get(context.Background(), b.ID); got.Session != two {
		t.Fatalf("another session lost its topic: %+v", got)
	}
}

func TestItemsFocusAndOrder(t *testing.T) {
	r := start(t)
	top := r.topic(one, "topic_create", `{"title":"t","items":[{"title":"a"},{"title":"b"},{"title":"c"}]}`)
	a, b, c := top.Items[0].ID, top.Items[1].ID, top.Items[2].ID
	got := r.topic(one, "topic_update", in(`{"id":%q,"order":[%q],"focus":%q}`, top.ID, c, b))
	if titles(got) != "c,a,b" || got.Focus != b {
		t.Fatalf("agent order: %s focus %s", titles(got), got.Focus)
	}
	got = r.owner("POST", "/topics/"+top.ID+"/items", in(`{"order":[%q,%q,%q]}`, a, b, c), 200)
	if titles(got) != "a,b,c" || got.Focus != b {
		t.Fatalf("owner order: %s", titles(got))
	}
	// Checking off the item in focus clears the focus.
	got = r.owner("POST", "/topics/"+top.ID+"/items", in(`{"update":[{"id":%q,"done":true}]}`, b), 200)
	if got.Focus != "" || !got.Items[1].Done || got.Items[1].DoneBy != "owner" {
		t.Fatalf("done: %+v", got)
	}
	r.refused(one, "topic_update", in(`{"id":%q,"focus":%q}`, top.ID, b), "open item")
	// A change that fails part way leaves nothing behind.
	r.refused(one, "topic_update", in(`{"id":%q,"title":"lost","add":[{"title":"d"}],"update":[{"id":"itm_none","done":true}]}`, top.ID), "not found")
	if now, _ := r.m.st.get(context.Background(), top.ID); now.Title != "t" || titles(now) != "a,b,c" {
		t.Fatalf("half applied: %+v", now)
	}
	if got = r.owner("DELETE", "/topics/"+top.ID+"/items/"+a, "", 200); titles(got) != "b,c" {
		t.Fatalf("removed: %s", titles(got))
	}
}

func TestSettleKeepsOpenItems(t *testing.T) {
	r := start(t)
	top := r.topic(one, "topic_create", `{"title":"t","items":[{"title":"a"},{"title":"b","done":true}]}`)
	got := r.owner("POST", "/topics/"+top.ID+"/settle", "", 200)
	if got.SettledAt == "" || got.Session != "" || got.Items[0].Done || !got.Items[1].Done {
		t.Fatalf("settled: %+v", got)
	}
	if _, body := r.h.Do("GET", "/topics?seat=tachyon", ""); strings.Contains(body, top.ID) {
		t.Fatal("a settled topic is still on the active list")
	}
	if _, body := r.h.Do("GET", "/topics?seat=tachyon&settled=1", ""); !strings.Contains(body, top.ID) {
		t.Fatal("a settled topic cannot be found")
	}
	r.refused(one, "topic_claim", in(`{"id":%q}`, top.ID), "settled")
	if got = r.owner("POST", "/topics/"+top.ID+"/reopen", "", 200); got.SettledAt != "" || got.Items[0].Done {
		t.Fatalf("reopened: %+v", got)
	}
}

func TestContextCarriesForwardAndKeepsHistory(t *testing.T) {
	r := start(t)
	top := r.topic(one, "topic_create", `{"title":"t"}`)
	r.topic(one, "topic_remember", in(`{"id":%q,"narrative":"why","practices":"small steps","related":[{"kind":"task","ref":"CW-1"}]}`, top.ID))
	got := r.topic(one, "topic_remember", in(`{"id":%q,"left_off":"next: b"}`, top.ID)).Context
	if got.Revision != 2 || got.Narrative != "why" || got.Practices != "small steps" || got.LeftOff != "next: b" || len(got.Related) != 1 || got.Session != one {
		t.Fatalf("context: %+v", got)
	}
	past, err := r.m.st.history(context.Background(), top.ID)
	if err != nil || len(past) != 2 || past[1].LeftOff != "" {
		t.Fatalf("history: %+v %v", past, err)
	}
	r.refused(one, "topic_remember", in(`{"id":%q,"related":[{"kind":"task"}]}`, top.ID), "kind and a ref")
	// The next session reads where it was left before it claims anything.
	out, err := r.call(two, "topic_list", `{}`)
	raw, _ := json.Marshal(out)
	if err != nil || !strings.Contains(string(raw), `"left_off":"next: b"`) || !strings.Contains(string(raw), `"claim":"another chat"`) {
		t.Fatalf("list: %s %v", raw, err)
	}
}

func TestTopicOrder(t *testing.T) {
	r := start(t)
	a := r.topic(one, "topic_create", `{"title":"a"}`)
	b := r.topic(one, "topic_create", `{"title":"b"}`)
	first := func() string {
		all, err := r.m.st.list(context.Background(), "tachyon", false)
		if err != nil || len(all) != 2 {
			t.Fatalf("%v %v", all, err)
		}
		return all[0].ID
	}
	if _, err := r.call(one, "topic_order", in(`{"ids":[%q]}`, b.ID)); err != nil || first() != b.ID {
		t.Fatalf("agent order: %v", err)
	}
	r.owner("POST", "/order", in(`{"seat":"tachyon","ids":[%q,%q]}`, a.ID, b.ID), 200)
	if first() != a.ID {
		t.Fatal("the owner's order was not kept")
	}
	r.refused(other, "topic_order", in(`{"ids":[%q]}`, a.ID), "not found")
}
