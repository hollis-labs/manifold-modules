package connect

import (
	"context"
	"encoding/json"
	"errors"
	"testing"
	"time"
)

func sample(value string) RawPage { return RawPage{Rows: []json.RawMessage{json.RawMessage(value)}} }

func TestFreshnessAndTransientFallback(t *testing.T) {
	now := time.Now()
	value := "1"
	var failure error
	s := Bind(Descriptor{}, Policy{TTL: time.Minute, StaleIfError: time.Minute}, func(context.Context, Query) (RawPage, error) { return sample(value), failure }, nil)
	s.now = func() time.Time { return now }
	read := func(q Query, refresh bool, state, want string) {
		t.Helper()
		r, err := s.Read(t.Context(), q, refresh)
		if err != nil || r.State != state || string(r.Rows[0]) != want {
			t.Fatalf("read %+v %v", r, err)
		}
		r.Rows[0][0] = '9'
	}
	read(Query{}, false, "fresh", "1")
	value = "2"
	read(Query{}, false, "cached", "1")
	read(Query{Limit: 2}, false, "fresh", "2")
	read(Query{}, true, "fresh", "2")
	now = now.Add(time.Minute)
	failure = errors.New("refused")
	if _, err := s.Read(t.Context(), Query{}, false); !errors.Is(err, failure) {
		t.Fatal("masked a refusal")
	}
	failure = ErrUnavailable
	read(Query{}, false, "stale", "2")
	now = now.Add(time.Minute)
	if _, err := s.Read(t.Context(), Query{}, false); !errors.Is(err, ErrUnavailable) {
		t.Fatal("served a stale result beyond the window")
	}
}

func TestWriteRetiresInFlightRead(t *testing.T) {
	started, release, finished := make(chan struct{}), make(chan struct{}), make(chan struct{})
	value := "1"
	s := Bind(Descriptor{Actions: []Action{{ID: "update"}}}, Policy{TTL: time.Minute}, func(context.Context, Query) (RawPage, error) {
		snapshot := value
		if snapshot == "1" {
			close(started)
			<-release
		}
		return sample(snapshot), nil
	}, func(context.Context, Mutation) (json.RawMessage, error) { value = "2"; return nil, nil })
	go func() { defer close(finished); s.Read(t.Context(), Query{}, false) }()
	<-started
	if _, err := s.Run(t.Context(), Mutation{"update", "id", "2"}); err != nil {
		t.Fatal(err)
	}
	r, err := s.Read(t.Context(), Query{}, false)
	if err != nil || string(r.Rows[0]) != "2" {
		t.Fatal("new query missed write", r, err)
	}
	close(release)
	<-finished
	r, err = s.Read(t.Context(), Query{}, false)
	if err != nil || string(r.Rows[0]) != "2" || r.State != "cached" {
		t.Fatal("old response replaced current result", r, err)
	}
}

func TestIsolatedConnectionsAndNoCache(t *testing.T) {
	value := "1"
	bind := func(ttl time.Duration) *Source {
		return Bind(Descriptor{ID: "same"}, Policy{TTL: ttl}, func(context.Context, Query) (RawPage, error) { return sample(value), nil }, nil)
	}
	a, b, c := bind(time.Hour), bind(time.Hour), bind(0)
	for _, s := range []*Source{a, c} {
		if _, err := s.Read(t.Context(), Query{}, false); err != nil {
			t.Fatal(err)
		}
	}
	value = "2"
	for _, s := range []*Source{b, c} {
		r, err := s.Read(t.Context(), Query{}, false)
		if err != nil || string(r.Rows[0]) != "2" {
			t.Fatal("inappropriate reuse", r, err)
		}
	}
}

func TestGeneratedNameCollision(t *testing.T) {
	_, err := Generate(Descriptor{ID: "example", Columns: []Column{{Name: "a_b", Type: "text"}, {Name: "a__b", Type: "text"}}})
	if err == nil {
		t.Fatal("ambiguous client")
	}
}

func TestBindingProtectsActionDefinitions(t *testing.T) {
	d := Descriptor{Actions: []Action{{ID: "transition", Options: []string{"review"}}}}
	s := Bind(d, Policy{}, nil, func(context.Context, Mutation) (json.RawMessage, error) { return nil, nil })
	d.Actions[0].ID = "delete"
	s.Describe().Actions[0].Options[0] = "retired"
	if _, err := s.Run(t.Context(), Mutation{"transition", "task", "review"}); err != nil {
		t.Fatal(err)
	}
	for _, m := range []Mutation{{"delete", "task", "review"}, {"transition", "task", "retired"}} {
		if _, err := s.Run(t.Context(), m); !errors.Is(err, ErrInvalid) {
			t.Fatal("accepted altered action", m)
		}
	}
}

func TestCachedRowsSurviveProviderBufferReuse(t *testing.T) {
	page := sample("1")
	s := Bind(Descriptor{}, Policy{TTL: time.Minute}, func(context.Context, Query) (RawPage, error) { return page, nil }, nil)
	if _, err := s.Read(t.Context(), Query{}, false); err != nil {
		t.Fatal(err)
	}
	page.Rows[0][0] = '2'
	r, err := s.Read(t.Context(), Query{}, false)
	if err != nil || string(r.Rows[0]) != "1" {
		t.Fatal("provider mutated a prior snapshot", r, err)
	}
}

func TestNullableField(t *testing.T) {
	var dst *int
	if err := DecodeField(map[string]json.RawMessage{"cost": json.RawMessage("null")}, "cost", true, &dst); err != nil || dst != nil {
		t.Fatal("expected nullable value", err)
	}
	if err := DecodeField(nil, "cost", true, &dst); !errors.Is(err, ErrSchema) {
		t.Fatal("missing field accepted")
	}
}
