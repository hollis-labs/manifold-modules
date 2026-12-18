package examples_test

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"os"
	"testing"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	writes "github.com/hollis-labs/manifold-modules/connect/examples/writes"
)

var update = flag.Bool("update", false, "rewrite examples/writes/client.go")

// notes is the disposable provider behind the generated client.
type notes struct {
	rev   int
	label string
	calls int
}

func (n *notes) row() json.RawMessage {
	b, _ := json.Marshal(map[string]any{"id": "n1", "label": n.label, "revision": n.rev, "owner_token": "never-exposed"})
	return b
}

func descriptor() connect.Descriptor {
	return connect.Descriptor{
		ID: "example.notes", Label: "Notes", Filters: []string{"id"}, Key: []string{"id"},
		Columns: []connect.Column{{Name: "id", Type: "text"}, {Name: "label", Type: "text"}, {Name: "revision", Type: "int4"}},
		Operations: []connect.Operation{{
			ID: "relabel", Version: 1, Revision: "revision", Idempotent: true,
			Input:       []connect.Column{{Name: "label", Type: "text"}, {Name: "note", Type: "text", Optional: true}},
			Invalidates: connect.Invalidation{Detail: true, List: true},
		}},
	}
}

func TestGeneratedWriteClientIsCurrent(t *testing.T) {
	src, err := connect.Generate(descriptor())
	if err != nil {
		t.Fatal(err)
	}
	if *update {
		if err := os.WriteFile("writes/client.go", src, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	have, err := os.ReadFile("writes/client.go")
	if err != nil || string(have) != string(src) {
		t.Fatal("examples/writes/client.go is stale; run go test ./examples -run Generated -update", err)
	}
}

func TestGeneratedWriteClient(t *testing.T) {
	n := &notes{rev: 1, label: "old"}
	s := connect.Bind(descriptor(), connect.Policy{TTL: time.Hour}, func(context.Context, connect.Query) (connect.RawPage, error) {
		return connect.RawPage{Rows: []json.RawMessage{n.row()}}, nil
	}, nil)
	if _, err := writes.New(s); !errors.Is(err, connect.ErrSchema) {
		t.Fatal("a client was built on a source that does not offer its writes", err)
	}
	err := s.EnableOperations(connect.AppBinding{App: "demo", Write: true}, connect.ReviewedPlan{Source: "example.notes", Operations: map[string]int{"relabel": 1}},
		map[string]connect.OperationFunc{"relabel": connect.ClientWrite(func(_ context.Context, r connect.WriteRequest, in writes.RelabelInput) (map[string]any, error) {
			n.calls++
			if r.ExpectedRevision != "1" && r.ExpectedRevision != "2" || r.ExpectedRevision == "1" && n.rev != 1 {
				return nil, &connect.ConflictError{Current: "2"}
			}
			n.label, n.rev = in.Label, n.rev+1
			return map[string]any{"id": "n1", "label": n.label, "revision": n.rev, "owner_token": "never-exposed"}, nil
		})})
	if err != nil {
		t.Fatal(err)
	}
	c, err := writes.New(s)
	if err != nil {
		t.Fatal(err)
	}
	before, err := c.List(t.Context(), connect.Query{}, false)
	if err != nil || before.Rows[0].Label != "old" {
		t.Fatal(before, err)
	}
	got, err := c.Relabel(t.Context(), "n1", "1", "client-key-1", writes.RelabelInput{Label: "new"})
	if err != nil || got.Label != "new" || got.Revision != 2 {
		t.Fatal(got, err)
	}
	after, err := c.List(t.Context(), connect.Query{}, false)
	if err != nil || after.State != "fresh" || after.Rows[0].Label != "new" {
		t.Fatal("list not refreshed after the write", after, err)
	}
	// A stale revision is a typed conflict and changes nothing.
	n.rev = 5
	_, err = c.Relabel(t.Context(), "n1", "1", "client-key-2", writes.RelabelInput{Label: "late"})
	var conflict *connect.ConflictError
	if !errors.As(err, &conflict) || n.label != "new" {
		t.Fatal(err)
	}
	// Invalid payloads never reach the provider.
	calls := n.calls
	if _, err = c.Relabel(t.Context(), "n1", "", "client-key-3", writes.RelabelInput{Label: "x"}); !errors.Is(err, connect.ErrInvalid) || n.calls != calls {
		t.Fatal(err)
	}
}
