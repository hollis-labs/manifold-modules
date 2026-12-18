package connect

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/synctest"
	"time"
)

func TestConcurrentWaiterCancellation(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		release := make(chan struct{})
		started := make(chan struct{})
		s := Bind(Descriptor{}, Policy{}, func(ctx context.Context, q Query) (RawPage, error) {
			close(started)
			select {
			case <-ctx.Done():
				return RawPage{}, ctx.Err()
			case <-release:
				return sample("2"), nil
			}
		}, nil)
		ctx, cancel := context.WithCancel(t.Context())
		defer cancel()
		first := make(chan error, 1)
		go func() { _, e := s.Read(ctx, Query{}, false); first <- e }()
		<-started
		next := make(chan error, 1)
		go func() { _, e := s.Read(t.Context(), Query{}, false); next <- e }()
		synctest.Wait()
		cancel()
		if err := <-first; !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
		close(release)
		if err := <-next; err != nil {
			t.Fatal(err)
		}
	})
}

func TestBackgroundRefresh(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		value := "1"
		s := Bind(Descriptor{}, Policy{TTL: time.Minute, StaleWhileRevalidate: time.Minute}, func(context.Context, Query) (RawPage, error) { return sample(value), nil }, nil)
		read := func() Result {
			r, err := s.Read(t.Context(), Query{}, false)
			if err != nil {
				t.Fatal(err)
			}
			return r
		}
		read()
		value = "2"
		time.Sleep(time.Minute)
		if r := read(); r.State != "refreshing" || string(r.Rows[0]) != "1" {
			t.Fatal(r)
		}
		synctest.Wait()
		if r := read(); r.State != "cached" || string(r.Rows[0]) != "2" {
			t.Fatal(r)
		}
	})
}

func TestReadRetryAndAmbiguousWrite(t *testing.T) {
	outage := true
	written := false
	s := Bind(Descriptor{Actions: []Action{{ID: "edit"}}}, Policy{Retries: 2, Backoff: time.Millisecond, TTL: time.Hour}, func(context.Context, Query) (RawPage, error) {
		if outage {
			outage = false
			return RawPage{}, ErrUnavailable
		}
		if written {
			return sample("2"), nil
		}
		return sample("1"), nil
	}, func(context.Context, Mutation) (json.RawMessage, error) {
		if written {
			t.Fatal("replayed mutation")
		}
		written = true
		return nil, ErrUnavailable
	})
	if _, err := s.Read(t.Context(), Query{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Run(t.Context(), Mutation{"edit", "1", "2"}); !errors.Is(err, ErrUnavailable) {
		t.Fatal(err)
	}
	if r, err := s.Read(t.Context(), Query{}, false); err != nil || string(r.Rows[0]) != "2" {
		t.Fatal(r, err)
	}
}

func TestCallbackDispatch(t *testing.T) {
	value := "1"
	s := Bind(Descriptor{ID: "tasks", Columns: []Column{{Name: "id", Type: "int4"}}}, Policy{TTL: time.Hour}, func(context.Context, Query) (RawPage, error) {
		return sample(`{"id":` + value + `,"internal":true}`), nil
	}, nil)
	r, err := NewRegistry(s)
	if err != nil {
		t.Fatal(err)
	}
	events, err := r.NewEvents(map[string][]string{"changed": {"tasks"}})
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	sub := events.Subscribe(ctx)
	handler, err := events.Webhook(func(ctx context.Context, h http.Header, body []byte) (Event, error) {
		if string(body) != "verified fixture" {
			return Event{}, ErrDenied
		}
		return Event{ID: "delivery", Topic: "changed"}, nil
	})
	if err != nil {
		t.Fatal(err)
	}
	send := func(body string, want int) {
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, httptest.NewRequest("POST", "/", strings.NewReader(body)))
		if w.Code != want {
			t.Fatal(w.Code)
		}
	}
	read := func(want string) {
		r, e := s.Read(ctx, Query{}, false)
		if e != nil || string(r.Rows[0]) != `{"id":`+want+`}` {
			t.Fatal(r, e)
		}
	}
	read("1")
	value = "2"
	send("invalid", 401)
	read("1")
	send("verified fixture", 204)
	select {
	case <-sub:
	default:
		t.Fatal("no invalidation")
	}
	read("2")
	value = "3"
	send("verified fixture", 204)
	read("2")
}

func TestWalkIncompleteAndCycle(t *testing.T) {
	s := Bind(Descriptor{Cursor: true}, Policy{}, func(ctx context.Context, q Query) (RawPage, error) {
		switch q.Cursor {
		case "a":
			return RawPage{NextCursor: "b"}, nil
		case "b":
			return RawPage{NextCursor: "a"}, nil
		}
		return RawPage{Truncated: true}, nil
	}, nil)
	visitor := func(Result) error { return nil }
	if err := s.Walk(t.Context(), Query{}, 5, visitor); !errors.Is(err, ErrIncomplete) {
		t.Fatal(err)
	}
	if err := s.Walk(t.Context(), Query{Cursor: "a"}, 5, visitor); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
}

func TestProjectionCompatibility(t *testing.T) {
	d := Descriptor{ID: "items", Columns: []Column{{Name: "id", Type: "int8"}}}
	snapshot, err := json.Marshal(Catalog{CatalogVersion, []Descriptor{d}})
	if err != nil {
		t.Fatal(err)
	}
	d.Columns = append(d.Columns, Column{Name: "note", Type: "text", Nullable: true})
	if err := Bind(d, Policy{}, nil, nil).Require(string(snapshot)); err != nil {
		t.Fatal(err)
	}
	d.Columns[0].Nullable = true
	if err := Bind(d, Policy{}, nil, nil).Require(string(snapshot)); !errors.Is(err, ErrSchema) {
		t.Fatal("unexpected compatibility", err)
	}
}

func TestSDKBinding(t *testing.T) {
	type device struct {
		Title string `json:"title"`
	}
	current := device{"initial"}
	s, err := BindClient(Descriptor{ID: "devices", Columns: []Column{{Name: "title", Type: "text"}}, Actions: []Action{{ID: "rename", Field: "title"}}}, Policy{TTL: time.Hour}, ClientOps[device]{
		List:  func(context.Context, Query) (Page[device], error) { return Page[device]{Rows: []device{current}}, nil },
		Apply: func(_ context.Context, m Mutation) (device, error) { current.Title = m.Value; return current, nil },
	})
	if err != nil {
		t.Fatal(err)
	}
	if _, err = s.Read(t.Context(), Query{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err = s.Run(t.Context(), Mutation{"rename", "a", "updated"}); err != nil {
		t.Fatal(err)
	}
	r, err := s.Read(t.Context(), Query{}, false)
	if err != nil {
		t.Fatal(err)
	}
	var got device
	if json.Unmarshal(r.Rows[0], &got) != nil || got.Title != "updated" {
		t.Fatal(got)
	}
}
