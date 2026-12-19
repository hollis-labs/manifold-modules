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

// pipelineReadFixture is a disposable provider. It records "METHOD path?query"
// for every call and answers canned bodies, including private fields that must
// not survive projection.
type pipelineReadFixture struct {
	mu    sync.Mutex
	calls []string
	posts []string
	force map[string]int // path -> status
}

func (f *pipelineReadFixture) serve(t *testing.T) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		f.calls = append(f.calls, r.Method+" "+r.URL.RequestURI())
		if st := f.force[r.URL.Path]; st != 0 {
			code := map[int]string{404: "not_found", 409: "conflict", 400: "validation_failed", 403: "forbidden"}[st]
			w.WriteHeader(st)
			fmt.Fprintf(w, `{"code":%q,"detail":"private-detail"}`, code)
			return
		}
		if r.Method == "POST" {
			b := make([]byte, 4096)
			n, _ := r.Body.Read(b)
			f.posts = append(f.posts, string(b[:n]))
		}
		var body string
		switch p := r.URL.Path; {
		case p == "/v1/capabilities":
			body = `{"schema_version":"v1","server_version":"1","contracts":[],"operations":{},"capture":{},"reader":{"x":"private"},"providers":[],"optional_tools":[]}`
		case strings.HasPrefix(p, "/v1/reader/items/"):
			body = `{"fragment_id":"it1","fragment_revision_id":"rv1","revision":2,"renderer":"article","capture_count":1,"article":{"body":"private-body"}}`
		case strings.HasSuffix(p, "/stages"):
			body = `{"item_id":"it1","status":"done","runs":[],"outcomes":[{"revision_id":"rv1","stage":"route","attempt":1,"status":"succeeded","detail":{"x":"private"},"started_at":"2026-12-19T00:00:00Z"},{"revision_id":"rv1","stage":"publish","attempt":1,"status":"failed","error_class":"timeout","started_at":"2026-12-19T00:00:00Z"}]}`
		case strings.HasSuffix(p, "/deliveries"):
			body = `{"item_id":"it1","deliveries":[{"id":"d1","item_id":"it1","revision_id":"rv1","destination":"objects","state":"dead","attempts":3,"replays":0,"last_error":"private-error","last_error_class":"http","created_at":"2026-12-19T00:00:00Z","updated_at":"2026-12-19T00:00:00Z","receipts":[{"x":1}]}]}`
		case p == "/v1/inbox":
			body = `{"items":[` + inboxEntry + `],"next_cursor":"c2"}`
		case strings.HasPrefix(p, "/v1/inbox/") && r.Method == "GET":
			body = inboxEntry
		case strings.HasPrefix(p, "/v1/inbox/") && r.Method == "POST":
			body = strings.Replace(inboxEntry, `"state":"open"`, `"state":"resolved","resolution":"accepted"`, 1)
		case p == "/v1/ledger/decisions":
			body = `{"items":[{"record":{"decision_id":"dec1","stage":"classifier","subject_ref":"revision/rv1","disposition":"auto","created_at":"2026-12-19T00:00:00Z","input":{"text":"private-input"},"output":{"x":1}},"events":[{"a":1}]}]}`
		case p == "/v1/admin/status":
			body = `{"app":"pipeline","version":"1","store":"pg","database":"ok","delivery":{"dead_letters":1}}`
		case p == "/v1/admin/config":
			body = `{"generation":7,"loaded_at":"2026-12-19T00:00:00Z","files":{"/etc/x":"abc"},"route":{"rules":2},"recipes":{"url":"http://private-url"},"reload":{"last_error":"private-error"},"pending_restart":[]}`
		case p == "/v1/pull/sources":
			body = `{"items":[{"name":"gh","kind":"github","enabled":true,"source":"github:x","streams":1,"streams_with_errors":0,"records":5,"dead_letters":0,"checkpoints":[{"cursor":"private-cursor"}]}]}`
		case strings.HasPrefix(p, "/v1/pull/sources/"):
			body = `{"name":"gh","kind":"github","enabled":true,"source":"github:x","streams":1,"streams_with_errors":0,"records":5,"dead_letters":0}`
		case p == "/v1/pull/runs":
			body = `{"items":[{"id":"r1","source":"gh","trigger":"manual","dry_run":false,"status":"ok","started_at":"2026-12-19T00:00:00Z","streams":1,"batches":1,"records":1,"delivered":1,"duplicates":0,"rejected":0,"error":"private-error"}]}`
		case strings.HasSuffix(p, "/rerun"):
			body = `{"item_id":"it1","revision_id":"rv1","from":"recipes","stages":["recipes","publish"],"recipes_reset":0}`
		case strings.HasSuffix(p, "/replay"):
			body = `{"id":"d1","replayed":true,"state":"pending","delivery":{"last_error":"private-error"}}`
		default:
			t.Errorf("unexpected %s %s", r.Method, r.URL)
			w.WriteHeader(500)
			return
		}
		fmt.Fprint(w, body)
	}))
	t.Cleanup(srv.Close)
	return HTTP{Base: srv.URL, Client: srv.Client()}
}

const inboxEntry = `{"id":"rv1","item_id":"it1","fragment_id":"fr1","title":"private-title","source":"s","source_type":"document","canonical_url":"http://private-url","reasons":["low_confidence"],"detail":{"x":"private"},"state":"open","note":"private-note","created_at":"2026-12-19T00:00:00Z","updated_at":"2026-12-19T00:00:00Z","facets":[{"label":"private"}]}`

func (f *pipelineReadFixture) count(prefix string) (n int) {
	for _, c := range f.calls {
		if strings.HasPrefix(c, prefix) {
			n++
		}
	}
	return
}

func noPrivate(t *testing.T, rows ...json.RawMessage) {
	t.Helper()
	for _, r := range rows {
		if strings.Contains(string(r), "private") {
			t.Fatalf("private data projected: %s", r)
		}
	}
}

func TestPipelineReads(t *testing.T) {
	f := &pipelineReadFixture{force: map[string]int{}}
	h := f.serve(t)
	ctx := t.Context()
	read := func(s *Source, q Query) Result {
		t.Helper()
		r, err := s.Read(ctx, q, true)
		if err != nil {
			t.Fatal(s.Describe().ID, err)
		}
		noPrivate(t, r.Rows...)
		return r
	}
	if r := read(PipelineCapabilities(h, Policy{}), Query{}); len(r.Rows) != 1 {
		t.Fatal(r)
	}
	read(PipelineReaderItem(h, Policy{}), Query{ID: "it1"})
	if r := read(mustSrc(PipelineItemStages(h, Policy{}, "it1")), Query{}); len(r.Rows) != 2 || !strings.Contains(string(r.Rows[0]), `"item_status":"done"`) {
		t.Fatal(r)
	}
	if r := read(mustSrc(PipelineItemStages(h, Policy{}, "it1")), Query{Limit: 1}); len(r.Rows) != 1 || !r.Truncated {
		t.Fatal(r)
	}
	read(mustSrc(PipelineItemDeliveries(h, Policy{}, "it1")), Query{})
	inbox, err := PipelineInbox(h, Policy{}, PipelineInboxSelection{})
	if err != nil {
		t.Fatal(err)
	}
	if r := read(inbox, Query{Limit: 500 - 300}); len(r.Rows) != 1 || r.NextCursor != "c2" {
		t.Fatal(r)
	}
	read(inbox, Query{ID: "rv1"})
	ok := true
	led, err := PipelineLedger(h, Policy{}, PipelineLedgerSelection{Stage: "classifier", Corrected: &ok, Subject: "revision/rv1"})
	if err != nil {
		t.Fatal(err)
	}
	if r := read(led, Query{}); len(r.Rows) != 1 || !strings.Contains(string(r.Rows[0]), `"events":1`) {
		t.Fatal(r)
	}
	read(PipelineAdminStatus(h, Policy{}), Query{})
	cfg := read(PipelineAdminConfig(h, Policy{}), Query{})
	if strings.Contains(string(cfg.Rows[0]), "/etc") || !strings.Contains(string(cfg.Rows[0]), `"generation":7`) {
		t.Fatal(string(cfg.Rows[0]))
	}
	ps := PipelinePullSources(h, Policy{})
	read(ps, Query{})
	read(ps, Query{ID: "gh"})
	pr, _ := PipelinePullRuns(h, Policy{}, "gh")
	read(pr, Query{Limit: 1})

	for _, want := range []string{"GET /v1/capabilities", "GET /v1/reader/items/it1", "GET /v1/items/it1/stages", "GET /v1/items/it1/deliveries",
		"GET /v1/inbox?cursor", "GET /v1/inbox?limit=200&state=open", "GET /v1/inbox/rv1", "GET /v1/ledger/decisions?corrected=true&limit=50&stage=classifier&subject=revision%2Frv1",
		"GET /v1/admin/status", "GET /v1/admin/config", "GET /v1/pull/sources/gh", "GET /v1/pull/runs?limit=1&source=gh"} {
		if f.count(want) == 0 && want != "GET /v1/inbox?cursor" {
			t.Errorf("missing call %q in %v", want, f.calls)
		}
	}
	if f.count("POST") != 0 {
		t.Fatal("a read wrote")
	}
}

func TestPipelineReadsRejectBadInput(t *testing.T) {
	f := &pipelineReadFixture{force: map[string]int{}}
	h := f.serve(t)
	ctx := t.Context()
	for _, id := range []string{"", "../x", "a/b", "a?b=1", "http://evil", "a b", strings.Repeat("a", 300)} {
		if _, err := PipelineItemStages(h, Policy{}, id); !errors.Is(err, ErrInvalid) {
			t.Errorf("stages id %q accepted", id)
		}
		if _, err := PipelineItemDeliveries(h, Policy{}, id); !errors.Is(err, ErrInvalid) {
			t.Errorf("deliveries id %q accepted", id)
		}
		if id != "" {
			if _, err := PipelineReaderItem(h, Policy{}).Read(ctx, Query{ID: id}, true); err == nil {
				t.Errorf("reader id %q accepted", id)
			}
		}
	}
	if _, err := PipelineReaderItem(h, Policy{}).Read(ctx, Query{}, true); !errors.Is(err, ErrInvalid) {
		t.Fatal("missing id", err)
	}
	if _, err := PipelineInbox(h, Policy{}, PipelineInboxSelection{State: "bogus"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := PipelineInbox(h, Policy{}, PipelineInboxSelection{Reason: "a&b=c"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := PipelineLedger(h, Policy{}, PipelineLedgerSelection{Subject: "../../x"}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := PipelinePullRuns(h, Policy{}, "a/b"); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if len(f.calls) != 0 {
		t.Fatal("invalid input reached the provider", f.calls)
	}
}

func TestPipelineReadErrors(t *testing.T) {
	f := &pipelineReadFixture{force: map[string]int{"/v1/items/gone/stages": 404, "/v1/admin/status": 403}}
	h := f.serve(t)
	gone, _ := PipelineItemStages(h, Policy{}, "gone")
	_, err := gone.Read(t.Context(), Query{}, true)
	var he *HTTPError
	if !errors.As(err, &he) || he.Status != 404 || strings.Contains(err.Error(), "private") {
		t.Fatal(err)
	}
	if _, err := PipelineAdminStatus(h, Policy{}).Read(t.Context(), Query{}, true); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
}

func TestPipelineManagement(t *testing.T) {
	f := &pipelineReadFixture{force: map[string]int{}}
	h := f.serve(t)
	ctx := t.Context()
	inbox, _ := PipelineInbox(h, Policy{}, PipelineInboxSelection{})
	stages, deliveries := mustSrc(PipelineItemStages(h, Policy{}, "it1")), mustSrc(PipelineItemDeliveries(h, Policy{}, "it1"))
	for _, s := range []*Source{inbox, stages, deliveries} {
		if len(s.Describe().Operations) != 0 {
			t.Fatal("operations published before enabling")
		}
	}
	if err := EnablePipelineManagement(inbox, stages, deliveries, h, AppBinding{App: "desk"}); err == nil {
		t.Fatal("read-only binding enabled writes")
	}
	if err := EnablePipelineManagement(stages, nil, nil, h, AppBinding{App: "desk", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal("wrong source accepted", err)
	}
	_, err := inbox.Execute(ctx, Command{Operation: "resolve", Subject: "rv1", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"action":"accept"}`)})
	if !errors.Is(err, ErrWriteDisabled) || f.count("POST") != 0 {
		t.Fatal("write reached provider", err)
	}
	if err := EnablePipelineManagement(inbox, stages, deliveries, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	exec := func(s *Source, op, subject, in string) (Outcome, error) {
		return s.Execute(ctx, Command{Operation: op, Subject: subject, IdempotencyKey: "key-00-" + op + subject, Input: json.RawMessage(in)})
	}
	out, err := exec(inbox, "resolve", "rv1", `{"action":"accept","note":"ok"}`)
	if err != nil || !strings.Contains(string(out.Row), `"resolution":"accepted"`) {
		t.Fatal(out, err)
	}
	noPrivate(t, out.Row)
	if _, err := exec(inbox, "correct", "rv1", `{"facet":"topic","label":"x"}`); err != nil {
		t.Fatal(err)
	}
	if out, err := exec(stages, "rerun", "it1", `{"stage":"publish"}`); err != nil || !strings.Contains(string(out.Row), `"stages":["recipes","publish"]`) {
		t.Fatal(out, err)
	}
	if out, err := exec(deliveries, "replay", "d1", `{}`); err != nil || !strings.Contains(string(out.Row), `"replayed":true`) {
		t.Fatal(out, err)
	} else {
		noPrivate(t, out.Row)
	}
	for _, want := range []string{"POST /v1/inbox/rv1/resolve", "POST /v1/inbox/rv1/corrections", "POST /v1/items/it1/rerun", "POST /v1/deliveries/d1/replay"} {
		if f.count(want) != 1 {
			t.Errorf("want one %q in %v", want, f.calls)
		}
	}
	// Invalid input never reaches the provider.
	before := f.count("POST")
	for i, c := range []struct {
		s       *Source
		op, sub string
		in      string
	}{
		{inbox, "resolve", "rv1", `{"action":"delete"}`},
		{inbox, "resolve", "../x", `{"action":"accept"}`},
		{inbox, "correct", "rv1", `{}`},
		{inbox, "correct", "rv1", `{"facet":"a","label":"b","destinations":["x"]}`},
		{inbox, "correct", "rv1", `{"destinations":["../x"]}`},
		{inbox, "correct", "rv1", `{"label":"x"}`},
		{stages, "rerun", "it1", `{"stage":"nope"}`},
		{stages, "rerun", "it1", `{"url":"http://x"}`},
		{deliveries, "replay", "a/b", `{}`},
	} {
		if _, err := exec(c.s, c.op, c.sub, c.in); err == nil {
			t.Errorf("case %d accepted", i)
		}
	}
	if f.count("POST") != before {
		t.Fatal("invalid input reached provider", f.posts)
	}
}

func TestPipelineManagementFailures(t *testing.T) {
	f := &pipelineReadFixture{force: map[string]int{"/v1/inbox/rv9/resolve": 409, "/v1/inbox/rv8/resolve": 404, "/v1/deliveries/d9/replay": 403}}
	h := f.serve(t)
	inbox, _ := PipelineInbox(h, Policy{}, PipelineInboxSelection{})
	dl := mustSrc(PipelineItemDeliveries(h, Policy{}, "it9"))
	if err := EnablePipelineManagement(inbox, nil, dl, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	run := func(s *Source, op, sub, in string) error {
		_, err := s.Execute(t.Context(), Command{Operation: op, Subject: sub, IdempotencyKey: "key-00-" + sub, Input: json.RawMessage(in)})
		return err
	}
	if err := run(inbox, "resolve", "rv9", `{"action":"accept"}`); !errors.Is(err, ErrConflict) {
		t.Fatal("conflict", err)
	}
	if err := run(inbox, "resolve", "rv8", `{"action":"accept"}`); !errors.Is(err, ErrRejected) {
		t.Fatal("not found", err)
	}
	if err := run(dl, "replay", "d9", `{}`); !errors.Is(err, ErrDenied) {
		t.Fatal("denied", err)
	}
	// Not idempotent: a repeat after an unknown outcome is refused locally.
	f.force["/v1/inbox/rv7/resolve"] = 500
	err := run(inbox, "resolve", "rv7", `{"action":"accept"}`)
	if !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
	n := f.count("POST /v1/inbox/rv7")
	if err := run(inbox, "resolve", "rv7", `{"action":"accept"}`); !errors.Is(err, ErrUnknownOutcome) || f.count("POST /v1/inbox/rv7") != n {
		t.Fatal("blind retry", err)
	}
}

func mustSrc(s *Source, err error) *Source {
	if err != nil {
		panic(err)
	}
	return s
}
