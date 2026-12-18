package connect

import (
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// tetherFixture is a disposable Tether v2 host: presence reads and the launch
// surface for one principal, with a launch ledger keyed on launch_id.
type tetherFixture struct {
	mu       sync.Mutex
	launches map[string]string // launch_id -> session
	closed   map[string]bool
	owned    map[string]bool
	queued   bool
	calls    []string
	forceErr map[string]int // "METHOD path" -> status
}

func newTetherFixture() *tetherFixture {
	return &tetherFixture{launches: map[string]string{}, closed: map[string]bool{}, owned: map[string]bool{}, forceErr: map[string]int{}}
}

func (f *tetherFixture) count(prefix string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return
}

func (f *tetherFixture) serve(t *testing.T) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		key := r.Method + " " + r.URL.Path
		f.calls = append(f.calls, key)
		body, _ := io.ReadAll(r.Body)
		if st := f.forceErr[key]; st != 0 {
			w.WriteHeader(st)
			fmt.Fprint(w, `{"code":"launch_failed","message":"private-detail"}`)
			return
		}
		switch {
		case key == "GET /presence/v1/seats":
			fmt.Fprint(w, `{"host":"private","seats":[{"seat":"build","shape":"pool","model":"m","max_sessions":2,"open_sessions":1,"sessions":[{"id":"s1","state":"idle"}],"lock":"private"}]}`)
		case key == "GET /presence/v1/sessions/s1":
			fmt.Fprint(w, `{"id":"s1","seat":"build","launch_id":"key-00001","state":"idle","process_alive":true,"queued":0,"created_at":"2026-12-18T00:00:00Z","observed_at":"2026-12-18T01:00:00Z","launch_state":"started","title":"private","context":{"author_name":"private"},"facts":{"x":"private"},"cwd":"/private","recovery":{"state":"unreachable","error":"private"}}`)
		case key == "GET /presence/v1/events":
			after := r.URL.Query().Get("after")
			if after == "5" {
				fmt.Fprint(w, `{"events":[],"next":5,"epoch":"e1","missed":false}`)
				return
			}
			fmt.Fprint(w, `{"events":[{"seq":4,"kind":"started","session":"s1","seat":"build","at":"2026-12-18T00:00:00Z","last_status":"private","transcript_ref":"private","context":{"job":"private"}},{"seq":5,"kind":"closed","session":"s1","actor":"p1","at":"2026-12-18T00:01:00Z"}],"next":5,"epoch":"e1","missed":true}`)
		case key == "POST /launch/v1/seats/build/sessions":
			var in struct {
				LaunchID string            `json:"launch_id"`
				Context  map[string]string `json:"context"`
				Wait     *int              `json:"wait_seconds"`
			}
			_ = json.Unmarshal(body, &in)
			var all map[string]any
			_ = json.Unmarshal(body, &all)
			for k := range all {
				if k != "launch_id" && k != "context" && k != "wait_seconds" {
					http.Error(w, "unreviewed field", 400)
					return
				}
			}
			id, replayed := f.launches[in.LaunchID]
			if !replayed {
				id = fmt.Sprintf("s-%d", len(f.launches)+10)
				f.launches[in.LaunchID] = id
				f.owned[id] = true
			}
			fmt.Fprintf(w, `{"id":%q,"seat":"build","launch_id":%q,"state":"starting","launch_state":"started","replayed":%v,"created_at":"2026-12-18T00:00:00Z","title":"private","context":{"job":"private"}}`, id, in.LaunchID, replayed)
		case r.Method == "DELETE" && strings.HasPrefix(r.URL.Path, "/launch/v1/sessions/"):
			id := strings.TrimPrefix(r.URL.Path, "/launch/v1/sessions/")
			if !f.owned[id] {
				w.WriteHeader(403)
				fmt.Fprint(w, `{"code":"forbidden","message":"private"}`)
				return
			}
			f.closed[id] = true
			w.WriteHeader(204)
		case r.Method == "POST" && strings.HasSuffix(r.URL.Path, "/close"):
			id := strings.TrimSuffix(strings.TrimPrefix(r.URL.Path, "/launch/v1/sessions/"), "/close")
			var in map[string]any
			_ = json.Unmarshal(body, &in)
			switch {
			case !f.owned[id]:
				w.WriteHeader(403)
			case in["when"] != "idle":
				w.WriteHeader(400)
			case f.queued:
				w.WriteHeader(409)
				fmt.Fprint(w, `{"code":"queued_input","message":"private"}`)
			default:
				f.closed[id] = true
				fmt.Fprintf(w, `{"result":"closed","session":{"id":%q}}`, id)
			}
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return HTTP{Base: srv.URL, Client: srv.Client()}
}

func tetherWritable(t *testing.T, f *tetherFixture) (*Source, *Registry) {
	h := f.serve(t)
	s := TetherSessions(h, Policy{TTL: time.Hour})
	reg, err := NewRegistry(s, TetherSeats(h, Policy{TTL: time.Hour}), TetherSession(h, Policy{TTL: time.Hour}), TetherEvents(h, Policy{TTL: time.Hour}))
	if err != nil {
		t.Fatal(err)
	}
	if err := EnableTetherWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	return s, reg
}

func TestTetherReadSources(t *testing.T) {
	f := newTetherFixture()
	h := f.serve(t)
	seats, err := TetherSeats(h, Policy{}).Read(t.Context(), Query{}, false)
	if err != nil || len(seats.Rows) != 1 || strings.Contains(string(seats.Rows[0]), "private") {
		t.Fatal(seats, err)
	}
	view, err := TetherSession(h, Policy{}).Read(t.Context(), Query{ID: "s1"}, false)
	if err != nil || len(view.Rows) != 1 {
		t.Fatal(view, err)
	}
	if data := string(view.Rows[0]); strings.Contains(data, "private") || !strings.Contains(data, `"recovery_state":"unreachable"`) || !strings.Contains(data, `"launch_state":"started"`) {
		t.Fatal(data)
	}
	if _, err := TetherSession(h, Policy{}).Read(t.Context(), Query{}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("session read without an ID", err)
	}
	if _, err := TetherSession(h, Policy{}).Read(t.Context(), Query{ID: "../x"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("unsafe session ID", err)
	}
	ev, err := TetherEvents(h, Policy{}).Read(t.Context(), Query{Limit: 2}, false)
	if err != nil || len(ev.Rows) != 2 || ev.NextCursor != "5" || ev.ResumeCursor != "5" || !ev.Truncated {
		t.Fatalf("%+v %v", ev, err)
	}
	if data := string(ev.Rows[0]); strings.Contains(data, "private") || !strings.Contains(data, `"epoch":"e1"`) {
		t.Fatal(data)
	}
	caught, err := TetherEvents(h, Policy{}).Read(t.Context(), Query{Limit: 2, Cursor: "5"}, false)
	if err != nil || len(caught.Rows) != 0 || caught.NextCursor != "" || caught.ResumeCursor != "5" || caught.Truncated {
		t.Fatalf("%+v %v", caught, err)
	}
	if _, err := TetherEvents(h, Policy{}).Read(t.Context(), Query{Cursor: "5&x=1"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("cursor accepted", err)
	}
}

func TestTetherReadDenied(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(401) }))
	defer srv.Close()
	h := HTTP{Base: srv.URL, Client: srv.Client()}
	for _, s := range []*Source{TetherSessions(h, Policy{}), TetherSeats(h, Policy{}), TetherEvents(h, Policy{})} {
		if _, err := s.Read(t.Context(), Query{}, false); !errors.Is(err, ErrDenied) {
			t.Fatal(s.Describe().ID, err)
		}
	}
}

func TestTetherWritesDisabledByDefault(t *testing.T) {
	f := newTetherFixture()
	h := f.serve(t)
	s := TetherSessions(h, Policy{})
	if len(s.Describe().Operations) != 0 {
		t.Fatal("operations published before enabling")
	}
	if err := EnableTetherWrites(s, h, AppBinding{App: "desk"}); err == nil {
		t.Fatal("read-only binding enabled writes")
	}
	if err := EnableTetherWrites(TetherSeats(h, Policy{}), h, AppBinding{App: "desk", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrong source accepted", err)
	}
	_, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build"}`)})
	if !errors.Is(err, ErrWriteDisabled) || f.count("POST") != 0 {
		t.Fatal("write reached provider", err)
	}
}

func TestTetherLaunchReplayIsOneLaunch(t *testing.T) {
	f := newTetherFixture()
	s, _ := tetherWritable(t, f)
	cmd := Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build","context":{"workstream_id":"w1"}}`)}
	a, err := s.Execute(t.Context(), cmd)
	if err != nil || a.Replayed || !strings.Contains(string(a.Row), `"id":"s-10"`) || strings.Contains(string(a.Row), "private") {
		t.Fatal(a, err)
	}
	// Same process, same key: answered locally, no second provider call.
	b, err := s.Execute(t.Context(), cmd)
	if err != nil || !b.Replayed || f.count("POST /launch/v1/seats") != 1 {
		t.Fatal(b, err, f.count("POST /launch/v1/seats"))
	}
	// A fresh process (the local record is gone) repeating the key reaches the
	// provider, which replays its own ledger: still one session.
	s2, _ := tetherWritable(t, f)
	c, err := s2.Execute(t.Context(), cmd)
	if err != nil || !strings.Contains(string(c.Row), `"replayed":true`) || !strings.Contains(string(c.Row), `"id":"s-10"`) || len(f.launches) != 1 {
		t.Fatal(c, err, f.launches)
	}
	// A new key is a new launch.
	d, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00002", Input: json.RawMessage(`{"seat":"build"}`)})
	if err != nil || !strings.Contains(string(d.Row), `"id":"s-11"`) || len(f.launches) != 2 {
		t.Fatal(d, err)
	}
	// The same key with different input is refused locally.
	if _, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"other"}`)}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
}

// refusedLocally: the SDK reports a typed-payload failure as ErrInvalid and a
// callback's own refusal as ErrRejected; neither reaches the provider.
func refusedLocally(err error) bool { return errors.Is(err, ErrInvalid) || errors.Is(err, ErrRejected) }

func TestTetherLaunchRefusedBeforeProvider(t *testing.T) {
	f := newTetherFixture()
	s, _ := tetherWritable(t, f)
	long := strings.Repeat("v", 201)
	for name, in := range map[string]string{
		"bad seat":      `{"seat":"../x"}`,
		"empty seat":    `{"seat":""}`,
		"unknown field": `{"seat":"build","start":false}`,
		"workspace":     `{"seat":"build","workspace":{"mode":"new"}}`,
		"bad ctx key":   `{"seat":"build","context":{"Bad-Key":"v"}}`,
		"multiline":     `{"seat":"build","context":{"job":"a\nb"}}`,
		"long value":    `{"seat":"build","context":{"job":"` + long + `"}}`,
		"typed ctx":     `{"seat":"build","context":{"job":1}}`,
	} {
		if _, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00009", Input: json.RawMessage(in)}); !refusedLocally(err) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// A key the provider would refuse (must start alphanumeric).
	if _, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "-key-0001", Input: json.RawMessage(`{"seat":"build"}`)}); !refusedLocally(err) {
		t.Error(err)
	}
	if f.count("POST") != 0 {
		t.Fatal("refused input reached the provider")
	}
}

func TestTetherCloseOnlyOwned(t *testing.T) {
	f := newTetherFixture()
	s, _ := tetherWritable(t, f)
	if _, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build"}`)}); err != nil {
		t.Fatal(err)
	}
	out, err := s.Execute(t.Context(), Command{Operation: "close", Subject: "s-10", IdempotencyKey: "key-00003", Input: json.RawMessage(`{}`)})
	if err != nil || !strings.Contains(string(out.Row), `"closed":true`) || !f.closed["s-10"] {
		t.Fatal(out, err)
	}
	// A session another principal opened: the provider says 403.
	_, err = s.Execute(t.Context(), Command{Operation: "close", Subject: "s-99", IdempotencyKey: "key-00004", Input: json.RawMessage(`{}`)})
	if !errors.Is(err, ErrDenied) || strings.Contains(fmt.Sprint(err), "private") {
		t.Fatal(err)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "close", Subject: "../x", IdempotencyKey: "key-00005", Input: json.RawMessage(`{}`)}); !refusedLocally(err) {
		t.Fatal(err)
	}
}

func TestTetherCloseWhenIdle(t *testing.T) {
	f := newTetherFixture()
	s, _ := tetherWritable(t, f)
	f.owned["s-10"] = true
	f.queued = true
	_, err := s.Execute(t.Context(), Command{Operation: "close_when_idle", Subject: "s-10", IdempotencyKey: "key-00006", Input: json.RawMessage(`{}`)})
	if !errors.Is(err, ErrRejected) || f.closed["s-10"] {
		t.Fatal(err)
	}
	f.queued = false
	out, err := s.Execute(t.Context(), Command{Operation: "close_when_idle", Subject: "s-10", IdempotencyKey: "key-00007", Input: json.RawMessage(`{"expected_incarnation":"2026-12-18T00:00:00Z"}`)})
	if err != nil || !strings.Contains(string(out.Row), `"result":"closed"`) || !f.closed["s-10"] {
		t.Fatal(out, err)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "close_when_idle", Subject: "s-10", IdempotencyKey: "key-00008", Input: json.RawMessage(`{"expected_incarnation":"yesterday"}`)}); !refusedLocally(err) {
		t.Fatal(err)
	}
}

func TestTetherWriteFailureClassification(t *testing.T) {
	cases := []struct {
		status  int
		unknown bool
		want    error
	}{
		{401, false, ErrDenied}, {403, false, ErrDenied}, {400, false, ErrRejected}, {429, false, ErrRejected},
		{500, true, ErrUnknownOutcome}, {422, true, ErrUnknownOutcome}, {502, true, ErrUnknownOutcome},
	}
	for _, c := range cases {
		f := newTetherFixture()
		s, _ := tetherWritable(t, f)
		f.forceErr["POST /launch/v1/seats/build/sessions"] = c.status
		_, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build"}`)})
		if !errors.Is(err, c.want) || strings.Contains(fmt.Sprint(err), "private") {
			t.Errorf("%d: %v", c.status, err)
		}
		if f.count("POST /launch/v1/seats") != 1 {
			t.Errorf("%d: provider called %d times", c.status, f.count("POST /launch/v1/seats"))
		}
	}
}

func TestTetherUnknownOutcomeIsNotRetried(t *testing.T) {
	f := newTetherFixture()
	s, _ := tetherWritable(t, f)
	f.forceErr["DELETE /launch/v1/sessions/s-10"] = 500
	cmd := Command{Operation: "close", Subject: "s-10", IdempotencyKey: "key-00001", Input: json.RawMessage(`{}`)}
	if _, err := s.Execute(t.Context(), cmd); !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	// close is not idempotent: repeating the key is refused without a call.
	if _, err := s.Execute(t.Context(), cmd); !errors.Is(err, ErrUnknownOutcome) || f.count("DELETE") != 1 {
		t.Fatal(err, f.count("DELETE"))
	}
}

func TestTetherUnusableResponses(t *testing.T) {
	for name, handler := range map[string]http.HandlerFunc{
		"wrong launch": func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"id":"s1","launch_id":"other-key"}`) },
		"no id":        func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{"launch_id":"key-00001"}`) },
		"wrong seat": func(w http.ResponseWriter, r *http.Request) {
			fmt.Fprint(w, `{"id":"s1","launch_id":"key-00001","seat":"x"}`)
		},
		"not json": func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `nope`) },
		"created":  func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(201) },
	} {
		srv := httptest.NewServer(handler)
		h := HTTP{Base: srv.URL, Client: srv.Client()}
		s := TetherSessions(h, Policy{})
		if err := EnableTetherWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
			t.Fatal(err)
		}
		_, err := s.Execute(t.Context(), Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build"}`)})
		srv.Close()
		if !errors.Is(err, ErrUnknownOutcome) {
			t.Errorf("%s: %v", name, err)
		}
	}
}

func TestTetherWriteInvalidatesReads(t *testing.T) {
	f := newTetherFixture()
	s, reg := tetherWritable(t, f)
	read := func(id string, q Query) {
		src, err := reg.Lookup(id)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := src.Read(t.Context(), q, false); err != nil {
			t.Fatal(id, err)
		}
	}
	warm := func() {
		read("tether.seats", Query{})
		read("tether.events", Query{})
		read("tether.session", Query{ID: "s1"})
	}
	warm()
	warm()
	if f.count("GET /presence/v1/seats") != 1 {
		t.Fatal("reads were not cached")
	}
	if _, err := reg.Execute(t.Context(), "tether.sessions", Command{Operation: "launch", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"seat":"build"}`)}); err != nil {
		t.Fatal(err)
	}
	warm()
	if f.count("GET /presence/v1/seats") != 2 || f.count("GET /presence/v1/events") != 2 || f.count("GET /presence/v1/sessions/s1") != 2 {
		t.Fatal("a launch left related reads cached")
	}
	// An unknown outcome retires them as well.
	f.forceErr["DELETE /launch/v1/sessions/s-10"] = 500
	if _, err := reg.Execute(t.Context(), "tether.sessions", Command{Operation: "close", Subject: "s-10", IdempotencyKey: "key-00002", Input: json.RawMessage(`{}`)}); !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	warm()
	if f.count("GET /presence/v1/seats") != 3 {
		t.Fatal("an unknown outcome left related reads cached")
	}
	_ = s
}

func TestTetherWritesAreInTheCatalogOnlyWhenEnabled(t *testing.T) {
	f := newTetherFixture()
	h := f.serve(t)
	s := TetherSessions(h, Policy{})
	if _, err := Generate(s.Describe()); err != nil {
		t.Fatal(err)
	}
	if err := EnableTetherWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	ops := map[string]bool{}
	for _, o := range s.Describe().Operations {
		ops[o.ID] = true
		if strings.Contains(o.ID, "send") || strings.Contains(o.ID, "terminal") {
			t.Fatal("unreviewed operation", o.ID)
		}
	}
	if len(ops) != 3 || !ops["launch"] || !ops["close"] || !ops["close_when_idle"] {
		t.Fatal(ops)
	}
	if _, err := Generate(s.Describe()); err != nil {
		t.Fatal(err)
	}
}
