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

// fleetFixture is a disposable Registry fleet surface. "fs_other1" belongs to
// somebody else and is refused with 403, as a Warden caller would be.
type fleetFixture struct {
	mu       sync.Mutex
	sessions map[string]string // session id -> state
	calls    []string
	bodies   []string
	force    map[string]int // "METHOD path" -> status, with the matching error code
	enroll   bool
}

func newFleetFixture() *fleetFixture {
	return &fleetFixture{sessions: map[string]string{"fs_other1": "online"}, force: map[string]int{}}
}

func (f *fleetFixture) count(prefix string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return
}

func fleetSessionJSON(id, state string) string {
	logout := ""
	if state == "offline" {
		logout = `,"logout_at":"2026-12-18T01:00:00Z"`
	}
	return fmt.Sprintf(`{"session_id":%q,"name":"private","address":"private","runtime":"cli","host":"private","record_id":"agent:fleet/example","login_at":"2026-12-18T00:00:00Z","last_seen":"2026-12-18T00:30:00Z","state":%q,"note":"private","handoff_ref":"private"%s}`, id, state, logout)
}

func (f *fleetFixture) serve(t *testing.T) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		key := r.Method + " " + r.URL.Path
		f.calls = append(f.calls, key)
		body, _ := io.ReadAll(r.Body)
		f.bodies = append(f.bodies, string(body))
		if st := f.force[key]; st != 0 {
			w.WriteHeader(st)
			code := map[int]string{400: "validation_error", 404: "not_found", 409: "version_conflict", 503: "not_configured", 403: "forbidden"}[st]
			fmt.Fprintf(w, `{"error":{"code":%q,"message":"private-detail"}}`, code)
			return
		}
		var in struct {
			SessionID string `json:"session_id"`
		}
		_ = json.Unmarshal(body, &in)
		switch key {
		case "GET /v1/fleet/who":
			fmt.Fprintf(w, `{"online":[%s,%s],"stale":[],"offline":[],"stale_after":"15m0s"}`, fleetSessionJSON("fs_test01", "online"), fleetSessionJSON("fs_test02", "online"))
		case "GET /v1/fleet/bulletin":
			const n = 3
			fmt.Fprint(w, `{"bulletin":[`)
			for i := 0; i < n; i++ {
				if i > 0 {
					fmt.Fprint(w, ",")
				}
				fmt.Fprintf(w, `{"id":%d,"posted_at":"2026-12-18T00:00:00Z","author":"agent:fleet/example","text":"hello %d"}`, n-i, i)
			}
			fmt.Fprint(w, `]}`)
		case "POST /v1/fleet/login":
			if f.enroll {
				fmt.Fprintf(w, `{"agent":{"id":"agent:fleet/example"},"session_id":%q,"first_login":true,"new_session":true,"credential":"enrollment","credential_enrollment":{"poll_url":"private","interval":1}}`, in.SessionID)
				return
			}
			_, existed := f.sessions[in.SessionID]
			f.sessions[in.SessionID] = "online"
			fmt.Fprintf(w, `{"agent":{"id":"agent:fleet/example","address":"private"},"session_id":%q,"first_login":false,"new_session":%v,"credential":"ready","previous_handoff":"private","bulletin":[],"online":[],"stale_after":"15m0s","caller":"warden:private"}`, in.SessionID, !existed)
		case "POST /v1/fleet/heartbeat", "POST /v1/fleet/logout":
			st, ok := f.sessions[in.SessionID]
			switch {
			case !ok:
				w.WriteHeader(404)
				fmt.Fprint(w, `{"error":{"code":"not_found","message":"private"}}`)
			case in.SessionID == "fs_other1":
				w.WriteHeader(403)
				fmt.Fprint(w, `{"error":{"code":"forbidden","message":"private"}}`)
			case key == "POST /v1/fleet/heartbeat" && st == "offline":
				w.WriteHeader(409)
				fmt.Fprint(w, `{"error":{"code":"version_conflict","message":"private"}}`)
			default:
				if key == "POST /v1/fleet/logout" {
					f.sessions[in.SessionID] = "offline"
				}
				fmt.Fprint(w, fleetSessionJSON(in.SessionID, f.sessions[in.SessionID]))
			}
		default:
			w.WriteHeader(404)
		}
	}))
	t.Cleanup(srv.Close)
	return HTTP{Base: srv.URL, Client: srv.Client()}
}

func fleetWritable(t *testing.T, f *fleetFixture, own ...string) (*Source, *Registry) {
	h := f.serve(t)
	s := FleetPresence(h, Policy{TTL: time.Hour, Retries: 3})
	reg, err := NewRegistry(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := EnableFleetWrites(s, h, AppBinding{App: "desk", Write: true}, own...); err != nil {
		t.Fatal(err)
	}
	return s, reg
}

const fleetLoginIn = `{"session_id":"fs_test01","runtime":"cli","host":"h1"}`

func TestFleetSeveralSessionsPerIdentity(t *testing.T) {
	f := newFleetFixture()
	h := f.serve(t)
	page, err := FleetPresence(h, Policy{}).Read(t.Context(), Query{}, false)
	if err != nil || len(page.Rows) != 2 || page.Truncated {
		t.Fatal(page, err)
	}
	// Both sessions of one identity are listed. Session IDs stay private, so a
	// presence read cannot be used to act on somebody else's session.
	for _, r := range page.Rows {
		if !strings.Contains(string(r), `"record_id":"agent:fleet/example"`) || strings.Contains(string(r), "fs_test") || strings.Contains(string(r), "private") {
			t.Fatal(string(r))
		}
	}
	if f.count("GET /v1/fleet/who") != 1 || f.count("POST") != 0 {
		t.Fatal(f.calls)
	}
}

func TestFleetWritesDisabledByDefault(t *testing.T) {
	f := newFleetFixture()
	h := f.serve(t)
	s := FleetPresence(h, Policy{})
	if len(s.Describe().Operations) != 0 {
		t.Fatal("operations published before enabling")
	}
	if err := EnableFleetWrites(s, h, AppBinding{App: "desk"}); err == nil {
		t.Fatal("read-only binding enabled writes")
	}
	if err := EnableFleetWrites(FleetBulletin(h, Policy{}), h, AppBinding{App: "desk", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrong source accepted", err)
	}
	if err := EnableFleetWrites(s, h, AppBinding{App: "desk", Write: true}, "../x"); !errors.Is(err, ErrInvalid) {
		t.Fatal("bad owned session accepted", err)
	}
	_, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)})
	if !errors.Is(err, ErrWriteDisabled) || f.count("POST") != 0 {
		t.Fatal("write reached provider", err)
	}
}

func TestFleetOwnLifecycle(t *testing.T) {
	f := newFleetFixture()
	s, _ := fleetWritable(t, f)
	out, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)})
	if err != nil || !strings.Contains(string(out.Row), `"session_id":"fs_test01"`) || !strings.Contains(string(out.Row), `"new_session":true`) || strings.Contains(string(out.Row), "private") {
		t.Fatal(out, err)
	}
	// The login carries no name: the provider derives the identity from the token.
	if b := strings.TrimSpace(f.bodies[len(f.bodies)-1]); b != `{"session_id":"fs_test01","runtime":"cli","host":"h1"}` {
		t.Fatal(b)
	}
	hb, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "fs_test01", IdempotencyKey: "key-00002"})
	if err != nil || !strings.Contains(string(hb.Row), `"state":"online"`) || strings.Contains(string(hb.Row), "private") || strings.Contains(string(hb.Row), "address") {
		t.Fatal(hb, err)
	}
	lo, err := s.Execute(t.Context(), Command{Operation: "logout", Subject: "fs_test01", IdempotencyKey: "key-00003", Input: json.RawMessage(`{"handoff_ref":"h-1","note":"done"}`)})
	if err != nil || !strings.Contains(string(lo.Row), `"state":"offline"`) || !strings.Contains(string(lo.Row), "logout_at") || strings.Contains(string(lo.Row), "private") {
		t.Fatal(lo, err)
	}
	if b := strings.TrimSpace(f.bodies[len(f.bodies)-1]); b != `{"session_id":"fs_test01","handoff_ref":"h-1","note":"done"}` {
		t.Fatal(b)
	}
	// A heartbeat after logout is refused by the provider: nothing applied.
	if _, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "fs_test01", IdempotencyKey: "key-00004"}); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
}

func TestFleetOnlyOwnSessions(t *testing.T) {
	f := newFleetFixture()
	s, _ := fleetWritable(t, f, "fs_named1")
	for _, op := range []string{"heartbeat", "logout"} {
		if _, err := s.Execute(t.Context(), Command{Operation: op, Subject: "fs_other1", IdempotencyKey: "key-00001"}); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrRejected) {
			t.Fatal(op, err)
		}
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "../x", IdempotencyKey: "key-00002"}); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	if f.count("POST") != 0 {
		t.Fatal("another session reached the provider", f.calls)
	}
	// A session the host names is allowed (the fixture does not know it).
	if _, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "fs_named1", IdempotencyKey: "key-00003"}); !errors.Is(err, ErrRejected) || f.count("POST /v1/fleet/heartbeat") != 1 {
		t.Fatal(err, f.calls)
	}
}

func TestFleetRefusedInputNeverReachesProvider(t *testing.T) {
	f := newFleetFixture()
	s, _ := fleetWritable(t, f)
	long := strings.Repeat("v", 2001)
	for name, in := range map[string]string{
		"name":          `{"session_id":"fs_test01","runtime":"cli","host":"h1","name":"agent:fleet/other"}`,
		"no session":    `{"runtime":"cli","host":"h1"}`,
		"bad session":   `{"session_id":"a b","runtime":"cli","host":"h1"}`,
		"bad runtime":   `{"session_id":"fs_test01","runtime":"root","host":"h1"}`,
		"blank host":    `{"session_id":"fs_test01","runtime":"cli","host":"  "}`,
		"typed session": `{"session_id":1,"runtime":"cli","host":"h1"}`,
	} {
		if _, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00009", Input: json.RawMessage(in)}); !refusedLocally(err) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)}); err != nil {
		t.Fatal(err)
	}
	for name, in := range map[string]string{
		"long note": `{"note":"` + long + `"}`, "unknown": `{"bulletin":"x"}`, "typed": `{"note":1}`,
	} {
		if _, err := s.Execute(t.Context(), Command{Operation: "logout", Subject: "fs_test01", IdempotencyKey: "key-00009", Input: json.RawMessage(in)}); !refusedLocally(err) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if f.count("POST") != 1 {
		t.Fatal("refused input reached the provider", f.calls)
	}
}

func TestFleetFailureClassification(t *testing.T) {
	for status, check := range map[int]func(error) bool{
		403: func(e error) bool { return errors.Is(e, ErrDenied) },
		400: func(e error) bool { return errors.Is(e, ErrRejected) },
		404: func(e error) bool { return errors.Is(e, ErrRejected) },
		409: func(e error) bool { return errors.Is(e, ErrRejected) && !errors.Is(e, ErrConflict) },
		503: func(e error) bool { return errors.Is(e, ErrRejected) },
		500: func(e error) bool { return errors.Is(e, ErrUnknownOutcome) },
		502: func(e error) bool { return errors.Is(e, ErrUnknownOutcome) },
	} {
		f := newFleetFixture()
		s, _ := fleetWritable(t, f)
		f.force["POST /v1/fleet/login"] = status
		_, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)})
		if !check(err) || strings.Contains(fmt.Sprint(err), "private") {
			t.Errorf("status %d: %v", status, err)
		}
	}
}

func TestFleetUnknownOutcomeIsNotRetried(t *testing.T) {
	f := newFleetFixture()
	s, _ := fleetWritable(t, f)
	f.force["POST /v1/fleet/login"] = 500
	cmd := Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)}
	_, err := s.Execute(t.Context(), cmd)
	var oe *OutcomeError
	if !errors.As(err, &oe) || !oe.Idempotent || f.count("POST /v1/fleet/login") != 1 {
		t.Fatal(err, f.calls)
	}
	// Policy.Retries is 3, yet there was one request. After reconciling, the
	// caller may repeat the same key: login converges on the same session.
	delete(f.force, "POST /v1/fleet/login")
	if _, err := s.Execute(t.Context(), cmd); err != nil || f.count("POST /v1/fleet/login") != 2 {
		t.Fatal(err, f.calls)
	}
}

func TestFleetEnrollmentIsNotSwallowed(t *testing.T) {
	f := newFleetFixture()
	s, _ := fleetWritable(t, f)
	f.enroll = true
	_, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)})
	if !errors.Is(err, ErrUnknownOutcome) || strings.Contains(fmt.Sprint(err), "private") {
		t.Fatal(err)
	}
	// The session is open, so it is this binding's to close.
	f.enroll = false
	f.sessions["fs_test01"] = "online"
	if _, err := s.Execute(t.Context(), Command{Operation: "logout", Subject: "fs_test01", IdempotencyKey: "key-00002"}); err != nil {
		t.Fatal(err)
	}
}

func TestFleetUnusableResponses(t *testing.T) {
	for name, body := range map[string]string{
		"other session": `{"agent":{"id":"agent:fleet/example"},"session_id":"fs_other1"}`,
		"no agent":      `{"session_id":"fs_test01"}`,
		"not json":      `ok`,
	} {
		srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, body) }))
		h := HTTP{Base: srv.URL, Client: srv.Client()}
		s := FleetPresence(h, Policy{})
		if err := EnableFleetWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
			t.Fatal(err)
		}
		_, err := s.Execute(t.Context(), Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)})
		if !errors.Is(err, ErrUnknownOutcome) {
			t.Errorf("%s: %v", name, err)
		}
		srv.Close()
	}
}

func TestFleetWriteInvalidatesPresence(t *testing.T) {
	f := newFleetFixture()
	s, reg := fleetWritable(t, f)
	read := func() {
		if _, err := s.Read(t.Context(), Query{}, false); err != nil {
			t.Fatal(err)
		}
	}
	read()
	read()
	if f.count("GET /v1/fleet/who") != 1 {
		t.Fatal("presence not cached", f.calls)
	}
	if _, err := reg.Execute(t.Context(), "fleet.presence", Command{Operation: "login", IdempotencyKey: "key-00001", Input: json.RawMessage(fleetLoginIn)}); err != nil {
		t.Fatal(err)
	}
	read()
	if f.count("GET /v1/fleet/who") != 2 {
		t.Fatal("login did not retire presence", f.calls)
	}
	// A refusal that applied nothing leaves the cache alone.
	f.force["POST /v1/fleet/heartbeat"] = 409
	if _, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "fs_test01", IdempotencyKey: "key-00002"}); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	read()
	if f.count("GET /v1/fleet/who") != 2 {
		t.Fatal("a rejected write retired the cache", f.calls)
	}
	// An unknown outcome retires it.
	f.force["POST /v1/fleet/heartbeat"] = 500
	if _, err := s.Execute(t.Context(), Command{Operation: "heartbeat", Subject: "fs_test01", IdempotencyKey: "key-00003"}); !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	read()
	if f.count("GET /v1/fleet/who") != 3 {
		t.Fatal("an unknown outcome kept the cache", f.calls)
	}
}

func TestFleetOperationsInCatalogOnlyWhenEnabled(t *testing.T) {
	f := newFleetFixture()
	h := f.serve(t)
	s := FleetPresence(h, Policy{})
	if len(s.Describe().Operations) != 0 {
		t.Fatal("published early")
	}
	if err := EnableFleetWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	var ids []string
	for _, o := range s.Describe().Operations {
		ids = append(ids, o.ID)
	}
	if strings.Join(ids, ",") != "heartbeat,login,logout" {
		t.Fatal(ids)
	}
}

func TestFleetBulletin(t *testing.T) {
	f := newFleetFixture()
	h := f.serve(t)
	s := FleetBulletin(h, Policy{})
	page, err := s.Read(t.Context(), Query{Limit: 2}, false)
	if err != nil || len(page.Rows) != 2 || !page.Truncated {
		t.Fatal(page, err)
	}
	page, err = s.Read(t.Context(), Query{Limit: 10}, false)
	if err != nil || len(page.Rows) != 3 || page.Truncated {
		t.Fatal(page, err)
	}
	if f.count("GET /v1/fleet/bulletin") != 2 || f.count("POST") != 0 {
		t.Fatal(f.calls)
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, `{}`) }))
	defer srv.Close()
	if _, err := FleetBulletin(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{}).Read(t.Context(), Query{}, false); !errors.Is(err, ErrSchema) {
		t.Fatal(err)
	}
	// A presence-only credential is refused by the provider.
	den := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) { w.WriteHeader(403) }))
	defer den.Close()
	if _, err := FleetBulletin(HTTP{Base: den.URL, Client: den.Client()}, Policy{}).Read(t.Context(), Query{}, false); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
}
