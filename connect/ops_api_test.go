package connect

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

// opsFixture is a disposable stateless /mcp endpoint. reply gets the tool name
// and arguments and returns the structured content (or an HTTP status).
type opsFixture struct {
	mu    sync.Mutex
	calls []string
	args  []map[string]any
	reply func(tool string, args map[string]any) (status int, structured string)
}

func (f *opsFixture) serve(t *testing.T) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var call struct {
			ID     int
			Params struct {
				Name      string
				Arguments map[string]any
			}
		}
		if json.NewDecoder(r.Body).Decode(&call) != nil || r.URL.Path != "/mcp" {
			w.WriteHeader(400)
			return
		}
		f.mu.Lock()
		f.calls = append(f.calls, call.Params.Name)
		f.args = append(f.args, call.Params.Arguments)
		f.mu.Unlock()
		status, body := f.reply(call.Params.Name, call.Params.Arguments)
		if status != 200 {
			w.WriteHeader(status)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"jsonrpc":"2.0","id":%d,"result":{"structuredContent":%s}}`, call.ID, body)
	}))
	t.Cleanup(srv.Close)
	return HTTP{Base: srv.URL, Client: srv.Client()}
}

func (f *opsFixture) count(tool string) (n int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, c := range f.calls {
		if c == tool {
			n++
		}
	}
	return
}

const opsRow = `{"id":"item-one","rev":%d,"title":"One","stage":"%s","owner":"someone","notes":"private-note","links":[{"kind":"x"}]}`

func opsWritable(t *testing.T, f *opsFixture) *Source {
	h := f.serve(t)
	s := OpsItems(h, Policy{TTL: time.Hour})
	if err := EnableOpsWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	return s
}

func TestOpsWritesDisabledByDefault(t *testing.T) {
	f := &opsFixture{reply: func(string, map[string]any) (int, string) { return 200, `{"result":{"items":[]}}` }}
	h := f.serve(t)
	s := OpsItems(h, Policy{})
	if len(s.Describe().Operations) != 0 {
		t.Fatal("operations published before enabling")
	}
	if err := EnableOpsWrites(s, h, AppBinding{App: "desk"}); err == nil {
		t.Fatal("read-only binding enabled writes")
	}
	if err := EnableOpsWrites(OpsActivity(h, Policy{}), h, AppBinding{App: "desk", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrong source accepted", err)
	}
	_, err := s.Execute(t.Context(), Command{Operation: "update", Subject: "item-one", ExpectedRevision: "1", IdempotencyKey: "key-aaaaaaaa", Input: json.RawMessage(`{"title":"x"}`)})
	if !errors.Is(err, ErrWriteDisabled) || f.count("item_update") != 0 {
		t.Fatalf("write reached provider: %v", err)
	}
}

func TestOpsUpdateAndMove(t *testing.T) {
	stage := "queued"
	f := &opsFixture{}
	f.reply = func(tool string, a map[string]any) (int, string) {
		switch tool {
		case "item_list":
			return 200, `{"result":{"items":[{"id":"item-one","rev":3,"title":"One","stage":"` + stage + `"}]}}`
		case "item_get":
			return 200, `{"result":` + fmt.Sprintf(opsRow, 3, stage) + `}`
		case "item_update":
			if a["base_rev"] != float64(3) || a["id"] != "item-one" || a["title"] != "Renamed" || a["owner"] != "" {
				t.Errorf("update args %v", a)
			}
			return 200, `{"result":` + fmt.Sprintf(opsRow, 4, stage) + `}`
		case "item_move":
			if a["to"] != "in_flight" || a["why"] != "started" || a["base_rev"] != nil {
				t.Errorf("move args %v", a)
			}
			stage = "in_flight"
			return 200, `{"result":` + fmt.Sprintf(opsRow, 5, stage) + `}`
		}
		t.Errorf("unexpected tool %s", tool)
		return 400, ""
	}
	s := opsWritable(t, f)
	ctx := t.Context()
	if _, err := s.Read(ctx, Query{}, false); err != nil {
		t.Fatal(err)
	}
	if _, err := s.Read(ctx, Query{ID: "item-one"}, false); err != nil {
		t.Fatal(err)
	}
	out, err := s.Execute(ctx, Command{Operation: "update", Subject: "item-one", ExpectedRevision: "3", IdempotencyKey: "update-one-aaa",
		Input: json.RawMessage(`{"title":"Renamed","owner":""}`)})
	if err != nil || out.Revision != "4" || bytes.Contains(out.Row, []byte("private-note")) || bytes.Contains(out.Row, []byte("links")) {
		t.Fatalf("update: %+v %v", out, err)
	}
	// Both views were retired.
	if _, err := s.Read(ctx, Query{}, false); err != nil || f.count("item_list") != 2 {
		t.Fatalf("list not retired: %v %d", err, f.count("item_list"))
	}
	if _, err := s.Read(ctx, Query{ID: "item-one"}, false); err != nil || f.count("item_get") != 2 {
		t.Fatalf("detail not retired: %v %d", err, f.count("item_get"))
	}
	out, err = s.Execute(ctx, Command{Operation: "move", Subject: "item-one", IdempotencyKey: "move-one-aaaa", Input: json.RawMessage(`{"to":"in_flight","why":"started"}`)})
	if err != nil || !strings.Contains(string(out.Row), "in_flight") {
		t.Fatalf("move: %+v %v", out, err)
	}
	// A completed key is answered locally.
	again, err := s.Execute(ctx, Command{Operation: "move", Subject: "item-one", IdempotencyKey: "move-one-aaaa", Input: json.RawMessage(`{"to":"in_flight","why":"started"}`)})
	if err != nil || !again.Replayed || f.count("item_move") != 1 {
		t.Fatalf("replay: %+v %v", again, err)
	}
}

func TestOpsWriteValidationBeforeProvider(t *testing.T) {
	f := &opsFixture{reply: func(string, map[string]any) (int, string) { return 200, `{}` }}
	s := opsWritable(t, f)
	long := strings.Repeat("a", 201)
	for name, c := range map[string]Command{
		"missing revision": {Operation: "update", Subject: "item-one", Input: json.RawMessage(`{"title":"x"}`)},
		"bad revision":     {Operation: "update", Subject: "item-one", ExpectedRevision: "0", Input: json.RawMessage(`{"title":"x"}`)},
		"text revision":    {Operation: "update", Subject: "item-one", ExpectedRevision: "abc", Input: json.RawMessage(`{"title":"x"}`)},
		"empty update":     {Operation: "update", Subject: "item-one", ExpectedRevision: "1", Input: json.RawMessage(`{}`)},
		"empty title":      {Operation: "update", Subject: "item-one", ExpectedRevision: "1", Input: json.RawMessage(`{"title":""}`)},
		"long title":       {Operation: "update", Subject: "item-one", ExpectedRevision: "1", Input: json.RawMessage(`{"title":"` + long + `"}`)},
		"bad priority":     {Operation: "update", Subject: "item-one", ExpectedRevision: "1", Input: json.RawMessage(`{"priority":"p9"}`)},
		"unknown field":    {Operation: "update", Subject: "item-one", ExpectedRevision: "1", Input: json.RawMessage(`{"stage":"queued"}`)},
		"move stage":       {Operation: "move", Subject: "item-one", Input: json.RawMessage(`{"to":"nowhere","why":"x"}`)},
		"move blank why":   {Operation: "move", Subject: "item-one", Input: json.RawMessage(`{"to":"queued","why":"  "}`)},
		"move missing why": {Operation: "move", Subject: "item-one", Input: json.RawMessage(`{"to":"queued"}`)},
		"move revision":    {Operation: "move", Subject: "item-one", ExpectedRevision: "2", Input: json.RawMessage(`{"to":"queued","why":"x"}`)},
		"no subject":       {Operation: "move", Input: json.RawMessage(`{"to":"queued","why":"x"}`)},
	} {
		c.IdempotencyKey = "validation-key-1"
		if _, err := s.Execute(t.Context(), c); !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrRejected) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if len(f.calls) != 0 {
		t.Fatalf("provider called for invalid input: %v", f.calls)
	}
}

func TestOpsWriteFailures(t *testing.T) {
	cases := []struct {
		name   string
		status int
		body   string
		want   error
		known  bool
	}{
		{"conflict", 200, `{"error":{"code":"conflict","message":"private","details":{"current_rev":7}}}`, ErrConflict, true},
		{"denied", 200, `{"error":{"code":"forbidden","message":"private"}}`, ErrDenied, true},
		{"http denied", 403, ``, ErrDenied, true},
		{"validation", 200, `{"error":{"code":"validation","message":"private"}}`, ErrRejected, true},
		{"not found", 200, `{"error":{"code":"not_found"}}`, ErrRejected, true},
		{"backend", 200, `{"error":{"code":"backend_unavailable"}}`, ErrUnknownOutcome, false},
		{"server error", 502, ``, ErrUnknownOutcome, false},
		{"odd code", 200, `{"error":{"code":"mystery"}}`, ErrUnknownOutcome, false},
		{"wrong item", 200, `{"result":{"id":"other"}}`, ErrUnknownOutcome, false},
		{"empty", 200, `{"result":null}`, ErrUnknownOutcome, false},
	}
	for _, c := range cases {
		f := &opsFixture{reply: func(tool string, _ map[string]any) (int, string) {
			if tool == "item_list" {
				return 200, `{"result":{"items":[]}}`
			}
			return c.status, c.body
		}}
		s := opsWritable(t, f)
		if _, err := s.Read(t.Context(), Query{}, false); err != nil {
			t.Fatal(err)
		}
		_, err := s.Execute(t.Context(), Command{Operation: "update", Subject: "item-one", ExpectedRevision: "3", IdempotencyKey: "failure-key-aa", Input: json.RawMessage(`{"title":"x"}`)})
		if !errors.Is(err, c.want) {
			t.Errorf("%s: got %v want %v", c.name, err, c.want)
		}
		if strings.Contains(fmt.Sprint(err), "private") {
			t.Errorf("%s: provider text leaked", c.name)
		}
		var ce *ConflictError
		if c.name == "conflict" && (!errors.As(err, &ce) || ce.Current != "7") {
			t.Errorf("conflict lost current revision: %v", err)
		}
		if f.count("item_update") != 1 {
			t.Errorf("%s: write sent %d times", c.name, f.count("item_update"))
		}
		// Cache: a rejection leaves it; anything else retires it.
		if _, err := s.Read(t.Context(), Query{}, false); err != nil {
			t.Fatal(err)
		}
		wantReads := 2
		if c.want == ErrRejected {
			wantReads = 1
		}
		if f.count("item_list") != wantReads {
			t.Errorf("%s: list reads %d want %d", c.name, f.count("item_list"), wantReads)
		}
	}
}

func TestOpsNoBlindRetry(t *testing.T) {
	f := &opsFixture{reply: func(string, map[string]any) (int, string) { return 502, "" }}
	h := f.serve(t)
	s := OpsItems(h, Policy{Retries: 3})
	if err := EnableOpsWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	c := Command{Operation: "move", Subject: "item-one", IdempotencyKey: "retry-key-aaaa", Input: json.RawMessage(`{"to":"queued","why":"x"}`)}
	for range 2 {
		if _, err := s.Execute(t.Context(), c); !errors.Is(err, ErrUnknownOutcome) {
			t.Fatal(err)
		}
	}
	if f.count("item_move") != 1 {
		t.Fatalf("write repeated: %d", f.count("item_move"))
	}
}

func TestOpsCatalogDiscovery(t *testing.T) {
	h := HTTP{}
	s := OpsItems(h, Policy{})
	before := s.Describe()
	if len(before.Operations) != 0 {
		t.Fatal("published early")
	}
	if err := EnableOpsWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	ops := s.Describe().Operations
	if len(ops) != 2 || ops[0].ID != "move" || ops[0].Revision != "" || ops[1].ID != "update" || ops[1].Revision != "rev" {
		t.Fatalf("operations: %+v", ops)
	}
}

const opsActivityBody = `{"result":{"items":[
 {"at":"2026-12-18T21:00:00Z","source":"registry.correlation","kind":"correlation_registered","summary":"private summary","actor":"a","ref":"registry:correlation:X1","workstream_id":"workstream:01MA32A9GH4FX9RCRH0NV9T1K1","workstream_basis":"stamped","correlation_id":"correlation:01MA5P86Y8WGJ5Y55X3D4X4Y4A","session":"s","run":"r","evidence":[{"k":"private"}]},
 {"at":"2026-12-18T21:05:00Z","source":"torque.comment","kind":"comment","summary":"private","ref":"torque:CW-20261218-0088#1","task":"CW-20261218-0088","missing":["correlation_id"]}],
 "total":2,"returned":2,"truncated":false,
 "sources":{"registry.correlation":{"ok":true,"count":1},"tesseract.event":{"ok":false,"count":0,"error":"forbidden: project:surface"},"torque.comment":{"ok":true,"count":1,"partial":true,"dropped":3}}}}`

func TestOpsActivity(t *testing.T) {
	f := &opsFixture{reply: func(tool string, a map[string]any) (int, string) {
		if tool != "activity" || a["workstream_id"] != "workstream:01MA32A9GH4FX9RCRH0NV9T1K1" || a["correlation_id"] != nil || a["limit"] != float64(50) || a["since"] != "2026-12-01T00:00:00Z" {
			t.Errorf("activity call %s %v", tool, a)
		}
		return 200, opsActivityBody
	}}
	h := f.serve(t)
	q := Query{WorkstreamID: "workstream:01MA32A9GH4FX9RCRH0NV9T1K1", From: "2026-12-01"}
	page, err := OpsActivity(h, Policy{}).Read(t.Context(), q, false)
	if err != nil || len(page.Rows) != 2 || !page.Truncated {
		t.Fatalf("activity: %+v %v", page, err)
	}
	for _, r := range page.Rows {
		for _, hidden := range []string{"private", "evidence", `"session"`, `"run"`} {
			if bytes.Contains(r, []byte(hidden)) {
				t.Fatalf("row leaks %s: %s", hidden, r)
			}
		}
	}
	src, err := OpsActivitySources(h, Policy{}).Read(t.Context(), q, false)
	if err != nil || len(src.Rows) != 3 {
		t.Fatalf("sources: %+v %v", src, err)
	}
	for i, w := range []string{`"source":"registry.correlation"`, `"source":"tesseract.event"`, `"source":"torque.comment"`} {
		if !strings.Contains(string(src.Rows[i]), w) {
			t.Errorf("row %d: %s", i, src.Rows[i])
		}
		if strings.Contains(string(src.Rows[i]), "project:surface") {
			t.Error("provider error text leaked")
		}
	}
	for i, w := range []string{`"state":"ok"`, `"state":"refused"`, `"state":"partial"`} {
		if !strings.Contains(string(src.Rows[i]), w) {
			t.Errorf("row %d state: %s", i, src.Rows[i])
		}
	}
}

func TestOpsActivitySelectors(t *testing.T) {
	f := &opsFixture{reply: func(_ string, a map[string]any) (int, string) {
		if a["correlation_id"] != "correlation:01MA5P86Y8WGJ5Y55X3D4X4Y4A" || a["workstream_id"] != nil {
			t.Errorf("selector args %v", a)
		}
		return 200, opsActivityBody
	}}
	h := f.serve(t)
	s := OpsActivity(h, Policy{})
	if _, err := s.Read(t.Context(), Query{WorkstreamID: "correlation:01MA5P86Y8WGJ5Y55X3D4X4Y4A"}, false); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "launch", "workstream:short", "correlation:01MA5P86Y8WGJ5Y55X3D4X4Y4", "01MA5P86Y8WGJ5Y55X3D4X4Y4AA", "project:surface"} {
		if _, err := s.Read(t.Context(), Query{WorkstreamID: bad}, false); !errors.Is(err, ErrInvalid) {
			t.Errorf("%q accepted: %v", bad, err)
		}
	}
	if _, err := s.Read(t.Context(), Query{WorkstreamID: "01MA32A9GH4FX9RCRH0NV9T1K1", ID: "x"}, false); !errors.Is(err, ErrInvalid) {
		t.Error("ID lookup accepted")
	}
	if f.count("activity") != 1 {
		t.Fatalf("invalid selectors reached the provider: %d", f.count("activity"))
	}
}

// A caller outside the project:surface scope is refused by the provider; the
// refusal is a denial and retires the cache, never an empty roll-up.
func TestOpsActivityProjectSurfaceRefusal(t *testing.T) {
	refuse := false
	f := &opsFixture{reply: func(string, map[string]any) (int, string) {
		if refuse {
			return 200, `{"error":{"code":"forbidden","message":"project:surface is not readable"}}`
		}
		return 200, opsActivityBody
	}}
	s := OpsActivity(f.serve(t), Policy{TTL: time.Hour, StaleIfError: time.Hour})
	q := Query{WorkstreamID: "workstream:01MA32A9GH4FX9RCRH0NV9T1K1"}
	if _, err := s.Read(t.Context(), q, false); err != nil {
		t.Fatal(err)
	}
	refuse = true
	_, err := s.Read(t.Context(), q, true)
	if !errors.Is(err, ErrDenied) || strings.Contains(fmt.Sprint(err), "project:surface") {
		t.Fatalf("refusal: %v", err)
	}
	if _, err := s.Read(t.Context(), q, false); !errors.Is(err, ErrDenied) {
		t.Fatalf("stale roll-up served after refusal: %v", err)
	}
}

func TestOpsActivitySchema(t *testing.T) {
	for _, body := range []string{`{"result":{"items":null,"sources":{}}}`, `{"result":{"items":[]}}`, `{"result":{"sources":{}}}`} {
		f := &opsFixture{reply: func(string, map[string]any) (int, string) { return 200, body }}
		_, err := OpsActivity(f.serve(t), Policy{}).Read(t.Context(), Query{WorkstreamID: "01MA32A9GH4FX9RCRH0NV9T1K1"}, false)
		if !errors.Is(err, ErrSchema) {
			t.Errorf("%s: %v", body, err)
		}
	}
}
