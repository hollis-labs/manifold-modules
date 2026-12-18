package examples_test

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/hollis-labs/manifold-modules/connect"
	costs "github.com/hollis-labs/manifold-modules/connect/examples/costs"
	tasks "github.com/hollis-labs/manifold-modules/connect/examples/tasks"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"testing"
	"time"
)

func TestReportingProjection(t *testing.T) {
	svr := demo.New()
	defer svr.Close()
	h := connect.HTTP{Base: svr.URL, Client: svr.Client()}
	ss, err := connect.Reporting(t.Context(), h, connect.Policy{})
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range ss {
		if s.Describe().ID != costs.SourceID {
			continue
		}
		c, err := costs.New(s)
		if err != nil {
			t.Fatal(err)
		}
		p, err := c.List(t.Context(), connect.Query{Limit: 1}, false)
		if err != nil {
			t.Fatal(err)
		}
		if !p.Truncated || p.Rows[0].CostUSD == nil || p.Rows[0].CostUSD.String() != "12.42" {
			t.Fatal("lost decimal or truncation information")
		}
		return
	}
	t.Fatal("daily costs unavailable")
}

func TestTorqueWriteAndReadBack(t *testing.T) {
	svr := demo.New()
	defer svr.Close()
	h := connect.HTTP{Base: svr.URL, Client: svr.Client()}
	s := connect.Torque(h, connect.Policy{TTL: time.Hour}, true)
	c, err := tasks.New(s)
	if err != nil {
		t.Fatal(err)
	}
	page, err := c.List(t.Context(), connect.Query{}, false)
	if err != nil {
		t.Fatal(err)
	}
	id := page.Rows[0].ID
	lookup := connect.Query{ID: id}
	if _, err = c.List(t.Context(), lookup, false); err != nil {
		t.Fatal(err)
	}
	if _, err = c.Rename(t.Context(), id, "Revised"); err != nil {
		t.Fatal(err)
	}
	if _, err = c.Transition(t.Context(), id, "done"); err != nil {
		t.Fatal(err)
	}
	page, err = c.List(t.Context(), connect.Query{}, false)
	if err != nil || page.Rows[0].Title != "Revised" || page.Rows[0].Status != "done" {
		t.Fatal("stale task after write", page, err)
	}
	detail, err := c.List(t.Context(), lookup, false)
	if err != nil || detail.Rows[0].ID != id || detail.Rows[0].Title != "Revised" || detail.State != "fresh" {
		t.Fatal(detail, err)
	}
	if _, err := c.List(t.Context(), connect.Query{ID: id, Cursor: "another-page"}, false); !errors.Is(err, connect.ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := connect.Torque(h, connect.Policy{}, false).Run(t.Context(), connect.Mutation{Action: "rename", ID: id, Value: "refused"}); err == nil {
		t.Fatal("unexpected write through read-only binding")
	}
}

func TestTaskResponseShape(t *testing.T) {
	var payload json.RawMessage
	s := connect.Bind(connect.Torque(connect.HTTP{}, connect.Policy{}, true).Describe(), connect.Policy{},
		func(context.Context, connect.Query) (connect.RawPage, error) {
			return connect.RawPage{Rows: []json.RawMessage{payload}}, nil
		},
		func(context.Context, connect.Mutation) (json.RawMessage, error) { return payload, nil })
	client, err := tasks.New(s)
	if err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{
		`{"id":"a","title":"demo","status":"todo"}`,
		`{"id":"a","title":"demo","status":"todo","priority":null}`,
		`{"id":"a","title":"demo","status":"todo","priority":"unranked"}`,
	} {
		payload = json.RawMessage(input)
		if _, err := client.List(t.Context(), connect.Query{}, false); !errors.Is(err, connect.ErrSchema) {
			t.Fatal("did not flag malformed read", err)
		}
		if _, err := client.Rename(t.Context(), "a", "demo"); !errors.Is(err, connect.ErrSchema) {
			t.Fatal("did not flag malformed write result", err)
		}
	}
	payload = json.RawMessage(`{"id":"a","title":"demo","status":"todo","priority":0,"new_field":true}`)
	if _, err := client.List(t.Context(), connect.Query{}, false); err != nil {
		t.Fatal("additive change or explicit zero refused", err)
	}
}
