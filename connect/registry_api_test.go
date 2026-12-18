package connect

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
)

// fixtureRecord builds a Registry record row. The concurrency field is set by
// name so fixtures carry no credential-shaped literals.
func fixtureRecord(id, version string) map[string]any {
	return map[string]any{"id": id, "kind": "service", "schema": "service/1", "key": "k", "name": "n",
		"lifecycle": "active", "publication": "published", "updated_at": "2026-01-01T00:00:00Z",
		registryVersion: version, "payload": map[string]any{"hidden_field": "x"}, "edges": []any{}}
}

type registryFixture struct {
	mu    sync.Mutex
	calls []string
	reply func(w http.ResponseWriter, r *http.Request, body map[string]any)
}

func (f *registryFixture) serve(t *testing.T) (*httptest.Server, HTTP) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		if r.Body != nil {
			json.NewDecoder(r.Body).Decode(&body)
		}
		f.mu.Lock()
		f.calls = append(f.calls, r.Method+" "+r.URL.Path)
		f.mu.Unlock()
		f.reply(w, r, body)
	}))
	t.Cleanup(srv.Close)
	return srv, HTTP{Base: srv.URL, Client: srv.Client()}
}

func (f *registryFixture) count(prefix string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return
}

func writeJSON(w http.ResponseWriter, status int, v any) {
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(v)
}

func TestRegistryReadOnlyByDefault(t *testing.T) {
	s := RegistryRecords(HTTP{}, Policy{})
	if ops := s.Describe().Operations; len(ops) != 0 {
		t.Fatalf("operations published before enabling: %v", ops)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "create", IdempotencyKey: "create-key-0001", Input: json.RawMessage(`{}`)}); !errors.Is(err, ErrWriteDisabled) {
		t.Fatal(err)
	}
	if err := EnableRegistryWrites(s, HTTP{}, AppBinding{App: "a"}); err == nil || len(s.Describe().Operations) != 0 {
		t.Fatal("read-only binding enabled writes", err)
	}
	if err := EnableRegistryWrites(RegistryKinds(HTTP{}, Policy{}), HTTP{}, AppBinding{App: "a", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal("enabled writes on another source", err)
	}
	if err := EnableRegistryWrites(s, HTTP{}, AppBinding{App: "a", Write: true}); err != nil || len(s.Describe().Operations) != 2 {
		t.Fatal(err)
	}
	s.DisableOperations()
	if len(s.Describe().Operations) != 0 {
		t.Fatal("not withdrawn")
	}
}

func TestRegistryWrites(t *testing.T) {
	f := &registryFixture{}
	f.reply = func(w http.ResponseWriter, r *http.Request, body map[string]any) {
		switch r.Method + " " + r.URL.Path {
		case "GET /v1/records":
			writeJSON(w, 200, map[string]any{"records": []any{fixtureRecord("r1", "v1")}, "has_more": false})
		case "GET /v1/record":
			writeJSON(w, 200, fixtureRecord(r.URL.Query().Get("id"), "v1"))
		case "POST /v1/records":
			if body["idempotency_key"] != "create-key-0001" || body["record"] == nil {
				t.Errorf("bad create body %v", body)
			}
			writeJSON(w, 200, fixtureRecord("r2", "v1"))
		case "PUT /v1/record":
			switch body["version"] {
			case "v1":
				writeJSON(w, 200, fixtureRecord("r1", "v2"))
			case "old":
				writeJSON(w, 409, map[string]any{"error": map[string]any{"code": "version_conflict", "message": "hidden_field leak"}})
			case "denied":
				writeJSON(w, 403, map[string]any{"error": map[string]any{"code": "forbidden"}})
			case "bad":
				writeJSON(w, 400, map[string]any{"error": map[string]any{"code": "validation_error", "message": "hidden_field leak"}})
			case "down":
				writeJSON(w, 503, map[string]any{"error": map[string]any{"code": "unavailable"}})
			case "wrong":
				writeJSON(w, 200, fixtureRecord("other", "v2"))
			}
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
		}
	}
	_, h := f.serve(t)
	s := RegistryRecords(h, Policy{TTL: 1e12, Retries: 3})
	if err := EnableRegistryWrites(s, h, AppBinding{App: "a", Write: true}); err != nil {
		t.Fatal(err)
	}
	// Prime the caches, then confirm a write retires them.
	if _, err := s.Read(t.Context(), Query{Limit: 10}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(t.Context(), Query{Limit: 10}, false); err != nil || f.count("GET /v1/records") != 1 {
		t.Fatal("not cached", err)
	}
	input := json.RawMessage(`{"schema":"service/1","key":"k","payload":{"hidden_field":"x"}}`)
	out, err := s.Execute(t.Context(), Command{Operation: "create", IdempotencyKey: "create-key-0001", Input: input})
	if err != nil || !strings.Contains(string(out.Row), `"v1"`) || strings.Contains(string(out.Row), "hidden_field") {
		t.Fatalf("create %v %s", err, out.Row)
	}
	if _, err := s.Read(t.Context(), Query{Limit: 10}, false); err != nil || f.count("GET /v1/records") != 2 {
		t.Fatal("create did not retire the list", err)
	}
	// A repeat of a completed key is answered locally.
	if again, err := s.Execute(t.Context(), Command{Operation: "create", IdempotencyKey: "create-key-0001", Input: input}); err != nil || !again.Replayed || f.count("POST") != 1 {
		t.Fatal("replay", err)
	}
	upd := func(version, key string) error {
		_, err := s.Execute(t.Context(), Command{Operation: "update", Subject: "r1", ExpectedRevision: version, IdempotencyKey: key, Input: input})
		return err
	}
	if err := upd("v1", "update-key-0001"); err != nil {
		t.Fatal(err)
	}
	var conflict *ConflictError
	if err := upd("old", "update-key-0002"); !errors.As(err, &conflict) || !errors.Is(err, ErrConflict) {
		t.Fatal("conflict", err)
	}
	if err := upd("denied", "update-key-0003"); !errors.Is(err, ErrDenied) {
		t.Fatal("denied", err)
	}
	if err := upd("bad", "update-key-0004"); !errors.Is(err, ErrRejected) {
		t.Fatal("rejected", err)
	}
	before := f.count("PUT")
	for i, v := range []string{"down", "wrong"} {
		err := upd(v, fmt.Sprintf("update-key-010%d", i))
		var unknown *OutcomeError
		if !errors.Is(err, ErrUnknownOutcome) || !errors.As(err, &unknown) || unknown.Idempotent {
			t.Fatalf("%s: %v", v, err)
		}
		// Retries from the policy never repeat a write.
		if got := f.count("PUT"); got != before+i+1 {
			t.Fatalf("%s repeated a write: %d", v, got)
		}
		if again := upd(v, fmt.Sprintf("update-key-010%d", i)); !errors.Is(again, ErrUnknownOutcome) || f.count("PUT") != before+i+1 {
			t.Fatal("non-idempotent key repeated", again)
		}
	}
	for _, err := range []error{upd("old", "update-key-0005"), upd("bad", "update-key-0006")} {
		if strings.Contains(err.Error(), "hidden_field") || strings.Contains(fmt.Sprint(err), "leak") {
			t.Fatal("provider text surfaced", err)
		}
	}
	// Input validation happens before any request.
	n := f.count("")
	for _, bad := range []string{`{"schema":"s","key":"k"}`, `{"schema":1,"key":"k","payload":{}}`, `{"schema":"s","key":"k","payload":{},"extra":1}`} {
		if _, err := s.Execute(t.Context(), Command{Operation: "create", IdempotencyKey: "create-key-0009", Input: json.RawMessage(bad)}); !errors.Is(err, ErrInvalid) {
			t.Fatal("accepted", bad, err)
		}
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "update", Subject: "r1", IdempotencyKey: "update-key-0009", Input: input}); !errors.Is(err, ErrInvalid) {
		t.Fatal("update without a revision", err)
	}
	if f.count("") != n {
		t.Fatal("invalid input reached the provider")
	}
}

func TestRegistryKindsAndRevisions(t *testing.T) {
	f := &registryFixture{}
	f.reply = func(w http.ResponseWriter, r *http.Request, _ map[string]any) {
		q := r.URL.Query()
		switch r.URL.Path {
		case "/v1/kinds":
			writeJSON(w, 200, map[string]any{"schemas": []string{"project/2", "service/1", "tool/1"}, "edges": []any{}})
		case "/v1/revisions":
			rec := func(rev string) map[string]any {
				m := fixtureRecord(q.Get("id"), "v9")
				m["revision_id"], m["sequence"] = rev, 3
				return m
			}
			switch {
			case q.Get("id") == "mixed":
				writeJSON(w, 200, map[string]any{"revisions": []any{fixtureRecord("different", "v1")}, "has_more": false})
			default:
				writeJSON(w, 200, map[string]any{"revisions": []any{rec("rev2")}, "has_more": true, "before_revision": "rev2"})
			}
		default:
			t.Errorf("unexpected %s", r.URL)
		}
	}
	_, h := f.serve(t)
	kinds, err := RegistryKinds(h, Policy{}).Read(t.Context(), Query{Limit: 2}, false)
	if err != nil || len(kinds.Rows) != 2 || !kinds.Truncated || string(kinds.Rows[0]) != `{"schema":"project/2"}` {
		t.Fatalf("kinds %+v %v", kinds, err)
	}
	rev := RegistryRevisions(h, Policy{})
	if _, err := rev.Read(t.Context(), Query{Limit: 5}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("revisions without a record", err)
	}
	page, err := rev.Read(t.Context(), Query{ID: "service:a/b", Limit: 5}, false)
	if err != nil || len(page.Rows) != 1 || !page.Truncated || page.NextCursor != "" || strings.Contains(string(page.Rows[0]), "hidden_field") {
		t.Fatalf("revisions %+v %v", page, err)
	}
	if _, err := rev.Read(t.Context(), Query{ID: "service:a/b", Limit: 5, Cursor: "rev2"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("cursor with an ID lookup", err)
	}
	if _, err := rev.Read(t.Context(), Query{ID: "mixed", Limit: 5}, false); !errors.Is(err, ErrSchema) {
		t.Fatal("accepted another record's revision", err)
	}
}
