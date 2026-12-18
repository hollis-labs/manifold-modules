package connect

import (
	"context"
	"encoding/json"
	"errors"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

var noteOp = Operation{
	ID: "set_labels", Version: 1, Revision: "rev", Idempotent: true,
	Input:       []Column{{Name: "labels", Type: "text"}, {Name: "token", Type: "text", Optional: true}},
	Sensitive:   []string{"token"},
	Invalidates: Invalidation{Detail: true, List: true},
}

func noteDesc() Descriptor {
	return Descriptor{ID: "notes", Filters: []string{"id"}, Key: []string{"id"},
		Columns:    []Column{{Name: "id", Type: "text"}, {Name: "labels", Type: "text"}, {Name: "rev", Type: "text"}},
		Actions:    []Action{{ID: "rename", Field: "labels"}},
		Operations: []Operation{noteOp}}
}

type fakeNotes struct {
	labels, rev string
	calls       atomic.Int32
	reads       atomic.Int32
	fail        error
	response    string
}

func (f *fakeNotes) fetch(_ context.Context, q Query) (RawPage, error) {
	f.reads.Add(1)
	return sample(`{"id":"n1","labels":"` + f.labels + `","rev":"` + f.rev + `"}`), nil
}

func (f *fakeNotes) op(_ context.Context, r WriteRequest) (json.RawMessage, error) {
	f.calls.Add(1)
	if f.fail != nil {
		return nil, f.fail
	}
	if r.ExpectedRevision != f.rev {
		return nil, &ConflictError{Current: f.rev}
	}
	var in struct{ Labels string }
	json.Unmarshal(r.Input, &in)
	f.labels, f.rev = in.Labels, f.rev+"1"
	if f.response != "" {
		return json.RawMessage(f.response), nil
	}
	return json.RawMessage(`{"id":"n1","labels":"` + f.labels + `","rev":"` + f.rev + `","internal_secret":"s3"}`), nil
}

func enabled(t *testing.T) (*Source, *fakeNotes) {
	t.Helper()
	f := &fakeNotes{labels: "a", rev: "r1"}
	s := Bind(noteDesc(), Policy{TTL: time.Hour}, f.fetch, func(context.Context, Mutation) (json.RawMessage, error) {
		return json.RawMessage(`{"id":"n1","labels":"a","rev":"r1"}`), nil
	})
	err := s.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 1}}, map[string]OperationFunc{"set_labels": f.op})
	if err != nil {
		t.Fatal(err)
	}
	return s, f
}

func cmd(key, rev, labels string) Command {
	return Command{Operation: "set_labels", Subject: "n1", ExpectedRevision: rev, IdempotencyKey: key, Input: json.RawMessage(`{"labels":"` + labels + `"}`)}
}

func TestWritesDisabledByDefault(t *testing.T) {
	f := &fakeNotes{labels: "a", rev: "r1"}
	s := Bind(noteDesc(), Policy{}, f.fetch, nil)
	if len(s.Describe().Operations) != 0 {
		t.Fatal("declared operations were published before enabling")
	}
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); !errors.Is(err, ErrWriteDisabled) {
		t.Fatal(err)
	}
	impl := map[string]OperationFunc{"set_labels": f.op}
	plan := ReviewedPlan{"notes", map[string]int{"set_labels": 1}}
	for name, c := range map[string]struct {
		app  AppBinding
		plan ReviewedPlan
		impl map[string]OperationFunc
		want error
	}{
		"read-only binding":  {AppBinding{"app", false}, plan, impl, ErrWriteDisabled},
		"anonymous":          {AppBinding{"", true}, plan, impl, ErrWriteDisabled},
		"other source":       {AppBinding{"app", true}, ReviewedPlan{"other", plan.Operations}, impl, ErrInvalid},
		"unreviewed version": {AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 2}}, impl, ErrInvalid},
		"undeclared":         {AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"drop_all": 1}}, map[string]OperationFunc{"drop_all": f.op}, ErrInvalid},
		"missing callback":   {AppBinding{"app", true}, plan, nil, ErrInvalid},
		"unplanned callback": {AppBinding{"app", true}, plan, map[string]OperationFunc{"set_labels": f.op, "x": f.op}, ErrInvalid},
	} {
		if err := s.EnableOperations(c.app, c.plan, c.impl); !errors.Is(err, c.want) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); !errors.Is(err, ErrWriteDisabled) || f.calls.Load() != 0 {
		t.Fatal("a refused enable allowed a write")
	}
	s2, _ := enabled(t)
	s2.DisableOperations()
	if _, err := s2.Execute(t.Context(), cmd("key-00001", "r1", "b")); !errors.Is(err, ErrWriteDisabled) {
		t.Fatal(err)
	}
}

func TestInputValidatedBeforeProvider(t *testing.T) {
	s, f := enabled(t)
	for name, c := range map[string]Command{
		"short key":     cmd("short", "r1", "b"),
		"no revision":   cmd("key-00001", "", "b"),
		"no subject":    {Operation: "set_labels", ExpectedRevision: "r1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"labels":"b"}`)},
		"unknown field": {Operation: "set_labels", Subject: "n1", ExpectedRevision: "r1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"labels":"b","admin":true}`)},
		"wrong type":    {Operation: "set_labels", Subject: "n1", ExpectedRevision: "r1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"labels":5}`)},
		"missing field": {Operation: "set_labels", Subject: "n1", ExpectedRevision: "r1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{}`)},
		"not an object": {Operation: "set_labels", Subject: "n1", ExpectedRevision: "r1", IdempotencyKey: "key-00001", Input: json.RawMessage(`[1]`)},
		"unknown op":    {Operation: "other", Subject: "n1", IdempotencyKey: "key-00001"},
	} {
		_, err := s.Execute(t.Context(), c)
		if name == "unknown op" {
			if !errors.Is(err, ErrWriteDisabled) {
				t.Fatal(name, err)
			}
		} else if !errors.Is(err, ErrInvalid) {
			t.Fatal(name, err)
		}
	}
	if f.calls.Load() != 0 {
		t.Fatal("invalid request reached the provider")
	}
}

func TestStaleRevisionIsTypedAndNotRetried(t *testing.T) {
	s, f := enabled(t)
	_, err := s.Execute(t.Context(), cmd("key-00001", "r0", "b"))
	var conflict *ConflictError
	if !errors.Is(err, ErrConflict) || !errors.As(err, &conflict) || conflict.Current != "r1" || f.calls.Load() != 1 {
		t.Fatal(err, f.calls.Load())
	}
	// A fresh attempt on the current revision, with a new key, succeeds.
	out, err := s.Execute(t.Context(), cmd("key-00002", "r1", "b"))
	if err != nil || out.Revision != "r11" {
		t.Fatal(out, err)
	}
}

func TestRedaction(t *testing.T) {
	s, f := enabled(t)
	out, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b"))
	if err != nil || strings.Contains(string(out.Row), "internal_secret") || strings.Contains(string(out.Row), "s3") {
		t.Fatal("undeclared provider field leaked", string(out.Row), err)
	}
	f.fail = errors.New("dial tcp: bearer hunter2 refused for https://internal.example")
	c := cmd("key-00002", "r11", "b")
	c.Input = json.RawMessage(`{"labels":"b","token":"hunter2"}`)
	_, err = s.Execute(t.Context(), c)
	if !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	for _, leak := range []string{"hunter2", "internal.example", "dial tcp"} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("error leaked %q: %v", leak, err)
		}
	}
	f.fail = ErrDenied
	if _, err = s.Execute(t.Context(), cmd("key-00003", "r11", "b")); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	f.fail = nil
	f.response = `{"id":"n1","labels":"b"}`
	_, err = s.Execute(t.Context(), cmd("key-00004", "r11", "b"))
	if !errors.Is(err, ErrUnknownOutcome) || strings.Contains(err.Error(), "missing") {
		t.Fatal("malformed success response must be an unknown outcome", err)
	}
}

func TestAmbiguousCompletionIsNeverBlindlyRetried(t *testing.T) {
	for _, idempotent := range []bool{false, true} {
		d := noteDesc()
		d.Operations = []Operation{noteOp}
		d.Operations[0].Idempotent = idempotent
		f := &fakeNotes{labels: "a", rev: "r1", fail: context.DeadlineExceeded}
		s := Bind(d, Policy{TTL: time.Hour, Retries: 3}, f.fetch, nil)
		if err := s.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 1}}, map[string]OperationFunc{"set_labels": f.op}); err != nil {
			t.Fatal(err)
		}
		_, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b"))
		var oe *OutcomeError
		if !errors.As(err, &oe) || !errors.Is(err, ErrUnknownOutcome) || oe.Idempotent != idempotent || f.calls.Load() != 1 {
			t.Fatal(err, f.calls.Load())
		}
		// Different request under the same key is refused outright.
		if _, err = s.Execute(t.Context(), cmd("key-00001", "r1", "other")); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
		f.fail = nil
		_, err = s.Execute(t.Context(), cmd("key-00001", "r1", "b"))
		if idempotent {
			// The caller may repeat with the same key; the provider deduplicates.
			if err != nil || f.calls.Load() != 2 {
				t.Fatal(err, f.calls.Load())
			}
			// Now recorded: a further repeat is answered locally.
			out, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b"))
			if err != nil || !out.Replayed || f.calls.Load() != 2 {
				t.Fatal(out, err)
			}
		} else if !errors.Is(err, ErrUnknownOutcome) || f.calls.Load() != 1 {
			t.Fatal("repeated a non-idempotent write after an unknown outcome", err, f.calls.Load())
		}
	}
}

func TestInFlightKeyIsRefused(t *testing.T) {
	s, f := enabled(t)
	started, release := make(chan struct{}), make(chan struct{})
	s.writes.enabled["set_labels"] = enabledOp{noteOp, func(ctx context.Context, r WriteRequest) (json.RawMessage, error) {
		close(started)
		<-release
		return f.op(ctx, r)
	}}
	done := make(chan error)
	go func() { _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); done <- err }()
	<-started
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); !errors.Is(err, ErrInFlight) {
		t.Fatal(err)
	}
	close(release)
	if err := <-done; err != nil || f.calls.Load() != 1 {
		t.Fatal(err)
	}
}

func TestInvalidationScopes(t *testing.T) {
	s, f := enabled(t)
	read := func(q Query) Result {
		t.Helper()
		r, err := s.Read(t.Context(), q, false)
		if err != nil {
			t.Fatal(err)
		}
		return r
	}
	read(Query{})
	read(Query{ID: "n1"})
	read(Query{ID: "n2"})
	if f.reads.Load() != 3 {
		t.Fatal(f.reads.Load())
	}
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); err != nil {
		t.Fatal(err)
	}
	if r := read(Query{ID: "n2"}); r.State != "cached" {
		t.Fatal("unrelated detail was dropped", r.State)
	}
	if r := read(Query{ID: "n1"}); r.State != "fresh" || !strings.Contains(string(r.Rows[0]), `"b"`) {
		t.Fatal("detail stayed stale", r.State)
	}
	if r := read(Query{}); r.State != "fresh" {
		t.Fatal("list stayed stale")
	}
	// A conflict means the caller's view is stale; the same views retire.
	read(Query{})
	if _, err := s.Execute(t.Context(), cmd("key-00002", "r0", "c")); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	if r := read(Query{}); r.State != "fresh" {
		t.Fatal("conflict left a stale list")
	}
	// Rejections apply nothing, so nothing is dropped.
	f.fail = ErrRejected
	if _, err := s.Execute(t.Context(), cmd("key-00003", "r11", "c")); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	if r := read(Query{}); r.State != "cached" {
		t.Fatal("rejection dropped the cache")
	}
	// Denial and unknown outcomes widen to the whole source.
	f.fail = ErrUnavailable
	s.Execute(t.Context(), cmd("key-00004", "r11", "c"))
	if r := read(Query{ID: "n2"}); r.State != "fresh" {
		t.Fatal("unknown outcome kept a cached view")
	}
}

func TestDetailOnlyInvalidationKeepsLists(t *testing.T) {
	d := noteDesc()
	d.Operations = []Operation{noteOp}
	d.Operations[0].Invalidates = Invalidation{Detail: true}
	f := &fakeNotes{labels: "a", rev: "r1"}
	s := Bind(d, Policy{TTL: time.Hour}, f.fetch, nil)
	if err := s.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 1}}, map[string]OperationFunc{"set_labels": f.op}); err != nil {
		t.Fatal(err)
	}
	s.Read(t.Context(), Query{}, false)
	s.Read(t.Context(), Query{ID: "n1"}, false)
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); err != nil {
		t.Fatal(err)
	}
	if r, _ := s.Read(t.Context(), Query{}, false); r.State != "cached" {
		t.Fatal("list was dropped")
	}
	if r, _ := s.Read(t.Context(), Query{ID: "n1"}, false); r.State != "fresh" {
		t.Fatal("detail was kept")
	}
}

func TestConcurrentReadCannotRepopulateStaleCache(t *testing.T) {
	f := &fakeNotes{labels: "a", rev: "r1"}
	started, release := make(chan struct{}), make(chan struct{})
	var first atomic.Bool
	s := Bind(noteDesc(), Policy{TTL: time.Hour}, func(ctx context.Context, q Query) (RawPage, error) {
		page, err := f.fetch(ctx, q) // snapshot taken before the write
		if first.CompareAndSwap(false, true) {
			close(started)
			<-release
		}
		return page, err
	}, nil)
	if err := s.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 1}}, map[string]OperationFunc{"set_labels": f.op}); err != nil {
		t.Fatal(err)
	}
	finished := make(chan struct{})
	go func() { defer close(finished); s.Read(t.Context(), Query{ID: "n1"}, false) }()
	<-started
	if _, err := s.Execute(t.Context(), cmd("key-00001", "r1", "b")); err != nil {
		t.Fatal(err)
	}
	close(release)
	<-finished
	r, err := s.Read(t.Context(), Query{ID: "n1"}, false)
	if err != nil || r.State == "cached" || !strings.Contains(string(r.Rows[0]), `"b"`) {
		t.Fatal("a read begun before the write repopulated the cache", r, err)
	}
}

func TestRelatedSourcesRetireThroughRegistry(t *testing.T) {
	d := noteDesc()
	d.Operations = []Operation{noteOp}
	d.Operations[0].Invalidates = Invalidation{Detail: true, Related: []string{"summary"}}
	f := &fakeNotes{labels: "a", rev: "r1"}
	notes := Bind(d, Policy{TTL: time.Hour}, f.fetch, nil)
	var summaryReads atomic.Int32
	summary := Bind(Descriptor{ID: "summary", Columns: []Column{{Name: "n", Type: "int4"}}}, Policy{TTL: time.Hour}, func(context.Context, Query) (RawPage, error) {
		summaryReads.Add(1)
		return sample(`{"n":1}`), nil
	}, nil)
	if err := notes.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"set_labels": 1}}, map[string]OperationFunc{"set_labels": f.op}); err != nil {
		t.Fatal(err)
	}
	if _, err := NewRegistry(notes); !errors.Is(err, ErrInvalid) {
		t.Fatal("a missing related source was accepted", err)
	}
	r, err := NewRegistry(notes, summary)
	if err != nil {
		t.Fatal(err)
	}
	summary.Read(t.Context(), Query{}, false)
	f.fail = context.DeadlineExceeded // even an unknown outcome retires related views
	if _, err := r.Execute(t.Context(), "notes", cmd("key-00001", "r1", "b")); !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	if got, _ := summary.Read(t.Context(), Query{}, false); got.State != "fresh" || summaryReads.Load() != 2 {
		t.Fatal("related view kept", got.State)
	}
	if _, err := r.Execute(t.Context(), "nope", cmd("key-00001", "r1", "b")); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestExistingActionsStillWork(t *testing.T) {
	s, _ := enabled(t)
	out, err := s.Run(t.Context(), Mutation{Action: "rename", ID: "n1", Value: "x"})
	if err != nil || !strings.Contains(string(out), "labels") {
		t.Fatal(out, err)
	}
	d := s.Describe()
	if len(d.Actions) != 1 || len(d.Operations) != 1 {
		t.Fatal(d)
	}
	// Mutating the returned description must not reach the binding.
	d.Operations[0].Input[0].Name = "x"
	d.Operations[0].Invalidates.Related = append(d.Operations[0].Invalidates.Related, "x")
	if s.Describe().Operations[0].Input[0].Name != "labels" || len(s.Describe().Operations[0].Invalidates.Related) != 0 {
		t.Fatal("description aliases binding")
	}
}

func TestOperationDefinitionValidation(t *testing.T) {
	mut := func(f func(*Descriptor)) error {
		d := noteDesc()
		d.Operations = []Operation{noteOp.clone()}
		f(&d)
		return d.Validate()
	}
	for name, f := range map[string]func(*Descriptor){
		"bad id":         func(d *Descriptor) { d.Operations[0].ID = "a b" },
		"action clash":   func(d *Descriptor) { d.Operations[0].ID = "rename" },
		"version":        func(d *Descriptor) { d.Operations[0].Version = 0 },
		"scope":          func(d *Descriptor) { d.Operations[0].Scope = "all" },
		"dup input":      func(d *Descriptor) { d.Operations[0].Input = append(d.Operations[0].Input, d.Operations[0].Input[0]) },
		"sensitive":      func(d *Descriptor) { d.Operations[0].Sensitive = []string{"ghost"} },
		"revision col":   func(d *Descriptor) { d.Operations[0].Revision = "ghost" },
		"collection rev": func(d *Descriptor) { d.Operations[0].Scope = ScopeCollection },
		"self related":   func(d *Descriptor) { d.Operations[0].Invalidates.Related = []string{"notes"} },
		"duplicate op":   func(d *Descriptor) { d.Operations = append(d.Operations, d.Operations[0]) },
	} {
		if err := mut(f); !errors.Is(err, ErrSchema) {
			t.Fatalf("%s: %v", name, err)
		}
	}
	if err := mut(func(*Descriptor) {}); err != nil {
		t.Fatal(err)
	}
}

func TestCollectionOperation(t *testing.T) {
	d := noteDesc()
	d.Operations = []Operation{{ID: "create", Version: 1, Scope: ScopeCollection, Input: []Column{{Name: "labels", Type: "text"}}, Idempotent: true, Invalidates: Invalidation{List: true}}}
	f := &fakeNotes{labels: "a", rev: "r1"}
	s := Bind(d, Policy{}, f.fetch, nil)
	var got WriteRequest
	err := s.EnableOperations(AppBinding{"app", true}, ReviewedPlan{"notes", map[string]int{"create": 1}}, map[string]OperationFunc{"create": func(_ context.Context, r WriteRequest) (json.RawMessage, error) {
		got = r
		return json.RawMessage(`{"id":"n9","labels":"z","rev":"1"}`), nil
	}})
	if err != nil {
		t.Fatal(err)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "create", Subject: "n1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"labels":"z"}`)}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "create", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"labels":"z"}`)}); err != nil || got.IdempotencyKey != "key-00001" {
		t.Fatal(err)
	}
}

func TestClientWriteAdapter(t *testing.T) {
	type in struct{ Labels string }
	type out struct {
		ID     string `json:"id"`
		Labels string `json:"labels"`
		Rev    string `json:"rev"`
	}
	fn := ClientWrite(func(_ context.Context, r WriteRequest, v in) (out, error) { return out{"n1", v.Labels, "r2"}, nil })
	raw, err := fn(t.Context(), WriteRequest{Input: json.RawMessage(`{"labels":"q"}`)})
	if err != nil || !strings.Contains(string(raw), `"q"`) {
		t.Fatal(raw, err)
	}
	if _, err := fn(t.Context(), WriteRequest{Input: json.RawMessage(`{"nope":1}`)}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

func TestCatalogDiffOfOperations(t *testing.T) {
	cat := func(f func(*Operation)) Catalog {
		d := noteDesc()
		op := noteOp.clone()
		if f != nil {
			f(&op)
		}
		d.Operations = []Operation{op}
		return Catalog{CatalogVersion, []Descriptor{d}}
	}
	base := cat(nil)
	for name, c := range map[string]struct {
		f        func(*Operation)
		breaking bool
		want     string
	}{
		"version":        {func(o *Operation) { o.Version = 2 }, true, "version changed"},
		"input removed":  {func(o *Operation) { o.Input, o.Sensitive = o.Input[:1], nil }, true, "input removed"},
		"required input": {func(o *Operation) { o.Input = append(o.Input, Column{Name: "x", Type: "text"}) }, true, "input added"},
		"optional input": {func(o *Operation) { o.Input = append(o.Input, Column{Name: "x", Type: "text", Optional: true}) }, false, "input added"},
		"input type":     {func(o *Operation) { o.Input[0].Type = "int4" }, true, "input type changed"},
		"result added":   {func(o *Operation) { o.Result = append(slicesOf(noteDesc().Columns), Column{Name: "x", Type: "text"}) }, false, "result added"},
		"result removed": {func(o *Operation) { o.Result, o.Revision = noteDesc().Columns[:2], "" }, true, "result removed"},
		"not idempotent": {func(o *Operation) { o.Idempotent = false }, true, "no longer idempotent"},
		"redaction":      {func(o *Operation) { o.Sensitive = nil }, true, "redaction removed"},
		"narrowed":       {func(o *Operation) { o.Invalidates.List = false }, true, "invalidation narrowed"},
		"widened":        {func(o *Operation) { o.Invalidates.Related = []string{"z"} }, false, "invalidation widened"},
		"revision":       {func(o *Operation) { o.Revision = "id" }, true, "revision field changed"},
	} {
		changes, err := base.Diff(cat(c.f))
		if err != nil {
			t.Fatal(name, err)
		}
		found := false
		for _, ch := range changes {
			if strings.Contains(ch.Detail, c.want) && ch.Breaking == c.breaking {
				found = true
			}
		}
		if !found {
			t.Fatalf("%s: %+v", name, changes)
		}
	}
	// Removing and adding an operation.
	empty := base
	empty.Sources = []Descriptor{func() Descriptor { d := noteDesc(); d.Operations = nil; return d }()}
	if ch, _ := base.Diff(empty); len(ch) != 1 || !ch[0].Breaking || ch[0].Detail != "operation removed: set_labels" {
		t.Fatal(ch)
	}
	if ch, _ := empty.Diff(base); len(ch) != 1 || ch[0].Breaking {
		t.Fatal(ch)
	}
}

func slicesOf(c []Column) []Column { return append([]Column(nil), c...) }
