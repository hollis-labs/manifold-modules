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

// pipelineFixture is a disposable pipeline document intake: a request is
// keyed by its body (the item) and its full text (the capture), as the provider does.
type pipelineFixture struct {
	mu      sync.Mutex
	posts   int
	reads   int
	bodies  []string
	seen    map[string]bool // request -> accepted
	items   map[string]int  // content -> revisions
	force   map[string]int  // content marker -> status
	garbled bool
}

func newPipelineFixture() *pipelineFixture {
	return &pipelineFixture{seen: map[string]bool{}, items: map[string]int{}, force: map[string]int{}}
}

func (f *pipelineFixture) serve(t *testing.T) HTTP {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.mu.Lock()
		defer f.mu.Unlock()
		if r.Method == "GET" {
			f.reads++
			fmt.Fprint(w, `{"items":[{"item_id":"item-a","status":"received","source_type":"document","ingest":"agent-document","current_revision_id":"rev-a1","created_at":"2026-12-18T00:00:00Z","updated_at":"2026-12-18T00:00:00Z"}]}`)
			return
		}
		if r.Method != "POST" || r.URL.Path != "/v1/documents" {
			t.Errorf("unexpected %s %s", r.Method, r.URL)
		}
		f.posts++
		raw, _ := io.ReadAll(r.Body)
		f.bodies = append(f.bodies, string(raw))
		var req struct {
			ContractVersion string `json:"contract_version"`
			Content         string `json:"content"`
		}
		json.Unmarshal(raw, &req)
		for marker, st := range f.force {
			if strings.Contains(req.Content, marker) {
				w.Header().Set("Content-Type", "application/problem+json")
				w.WriteHeader(st)
				code := map[int]string{400: "validation_failed", 409: "conflict", 503: "capability_unavailable", 403: "forbidden"}[st]
				fmt.Fprintf(w, `{"status":%d,"code":%q,"detail":"private"}`, st, code)
				return
			}
		}
		if req.ContractVersion != "pipeline.document.v1" {
			w.WriteHeader(400)
			return
		}
		if f.garbled {
			fmt.Fprint(w, `{"nope":1}`)
			return
		}
		replay, status := f.seen[string(raw)], 201
		outcome := "inserted"
		if replay {
			status = 200
		} else {
			f.seen[string(raw)] = true
			f.items[req.Content]++
			if f.items[req.Content] > 1 {
				outcome = "updated"
			}
		}
		item := "item-" + strings.Fields(req.Content)[0]
		w.WriteHeader(status)
		fmt.Fprintf(w, `{"schema_version":"pipeline.document.result.v1","document_id":"doc-%d","item_id":%q,"revision_id":"rev-%s%d","outcome":%q,"status":"received","title":"private","source":"agent","doc_type":"document","tags":["private"],"notify_now":false,"inbox_ref":"/v1/inbox/x","idempotent_replay":%v}`,
			len(f.seen), item, strings.Fields(req.Content)[0], f.items[req.Content], outcome, replay)
	}))
	t.Cleanup(srv.Close)
	return HTTP{Base: srv.URL, Client: srv.Client()}
}

func pipelineWritable(t *testing.T, f *pipelineFixture) (*Source, *Registry) {
	h := f.serve(t)
	s := PipelineItems(h, Policy{TTL: time.Hour, Retries: 3})
	reg, err := NewRegistry(s)
	if err != nil {
		t.Fatal(err)
	}
	if err := EnablePipelineWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	return s, reg
}

const pipelineDoc = `{"content":"alpha body","title":"T","tags":["a","b"]}`

func TestPipelineWritesDisabledByDefault(t *testing.T) {
	f := newPipelineFixture()
	h := f.serve(t)
	s := PipelineItems(h, Policy{})
	if len(s.Describe().Operations) != 0 {
		t.Fatal("operations published before enabling")
	}
	if err := EnablePipelineWrites(s, h, AppBinding{App: "desk"}); err == nil {
		t.Fatal("read-only binding enabled writes")
	}
	if err := EnablePipelineWrites(FleetBulletin(h, Policy{}), h, AppBinding{App: "desk", Write: true}); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	_, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)})
	if !errors.Is(err, ErrWriteDisabled) || f.posts != 0 {
		t.Fatal(err)
	}
}

func TestPipelineSubmitAcceptedThenReplayed(t *testing.T) {
	f := newPipelineFixture()
	s, _ := pipelineWritable(t, f)
	out, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)})
	if err != nil || !strings.Contains(string(out.Row), `"outcome":"inserted"`) || !strings.Contains(string(out.Row), `"idempotent_replay":false`) || strings.Contains(string(out.Row), "private") {
		t.Fatal(string(out.Row), err)
	}
	if b := f.bodies[0]; !strings.Contains(b, `"contract_version":"pipeline.document.v1"`) || !strings.Contains(b, `"content":"alpha body"`) {
		t.Fatal(b)
	}
	// Same key: answered locally, no second POST.
	again, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)})
	if err != nil || !again.Replayed || f.posts != 1 {
		t.Fatal(again, err, f.posts)
	}
	// A new key with the identical request reaches the provider, which replays.
	rep, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00002", Input: json.RawMessage(pipelineDoc)})
	if err != nil || !strings.Contains(string(rep.Row), `"idempotent_replay":true`) || f.posts != 2 {
		t.Fatal(string(rep.Row), err)
	}
	// The same key with another payload is refused locally.
	if _, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(`{"content":"other"}`)}); !errors.Is(err, ErrInvalid) || f.posts != 2 {
		t.Fatal(err)
	}
}

func TestPipelineReviseNewRevision(t *testing.T) {
	f := newPipelineFixture()
	s, _ := pipelineWritable(t, f)
	first, _ := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)})
	if !strings.Contains(string(first.Row), `"revision_id":"rev-alpha1"`) {
		t.Fatal(string(first.Row))
	}
	out, err := s.Execute(t.Context(), Command{Operation: "revise", Subject: "item-alpha", ExpectedRevision: "rev-alpha1", IdempotencyKey: "key-00002",
		Input: json.RawMessage(`{"content":"alpha body","title":"T2","tags":["a","b","c"]}`)})
	if err != nil || out.Revision != "rev-alpha2" || !strings.Contains(string(out.Row), `"outcome":"updated"`) {
		t.Fatal(out, err)
	}
	// Missing item or revision is refused before any request.
	n := f.posts
	for _, c := range []Command{
		{Operation: "revise", ExpectedRevision: "rev-alpha1", IdempotencyKey: "key-00003", Input: json.RawMessage(pipelineDoc)},
		{Operation: "revise", Subject: "item-alpha", IdempotencyKey: "key-00004", Input: json.RawMessage(pipelineDoc)},
	} {
		if _, err := s.Execute(t.Context(), c); !errors.Is(err, ErrInvalid) {
			t.Fatal(err)
		}
	}
	if f.posts != n {
		t.Fatal("refused revise reached provider")
	}
}

func TestPipelineReviseOtherItemIsUnknownOutcome(t *testing.T) {
	f := newPipelineFixture()
	s, _ := pipelineWritable(t, f)
	// A changed body is a different item: applied, so never reported as success or retried.
	_, err := s.Execute(t.Context(), Command{Operation: "revise", Subject: "item-alpha", ExpectedRevision: "rev-alpha1", IdempotencyKey: "key-00001",
		Input: json.RawMessage(`{"content":"beta body"}`)})
	var oe *OutcomeError
	if !errors.Is(err, ErrUnknownOutcome) || !errors.As(err, &oe) || f.posts != 1 {
		t.Fatal(err)
	}
}

func TestPipelineDenialInvalidAndConflict(t *testing.T) {
	f := newPipelineFixture()
	f.force["denied"], f.force["bad"], f.force["clash"], f.force["off"], f.force["boom"] = 403, 400, 409, 503, 500
	s, _ := pipelineWritable(t, f)
	run := func(content, key string) error {
		_, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: key, Input: json.RawMessage(fmt.Sprintf(`{"content":%q}`, content))})
		return err
	}
	if err := run("denied", "key-00001"); !errors.Is(err, ErrDenied) {
		t.Fatal(err)
	}
	if err := run("bad", "key-00002"); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	if err := run("off", "key-00003"); !errors.Is(err, ErrRejected) {
		t.Fatal(err)
	}
	if err := run("clash", "key-00004"); !errors.Is(err, ErrConflict) {
		t.Fatal(err)
	}
	// An unclassified failure is an unknown outcome and a repeat of the key is not sent twice blindly.
	n := f.posts
	if err := run("boom", "key-00005"); !errors.Is(err, ErrUnknownOutcome) || f.posts != n+1 {
		t.Fatal(err)
	}
	var oe *OutcomeError
	if err := run("boom", "key-00005"); !errors.As(err, &oe) || !oe.Idempotent {
		t.Fatal(err)
	}
	if strings.Contains(fmt.Sprint(oe), "private") {
		t.Fatal("provider text leaked")
	}
}

func TestPipelineInvalidInputNeverReachesProvider(t *testing.T) {
	f := newPipelineFixture()
	s, _ := pipelineWritable(t, f)
	for _, in := range []string{
		`{}`, `{"content":"  "}`, `{"content":"x","url":"https://example.invalid/a"}`, `{"content":"x","doc_type":"Bad Type"}`,
		`{"content":"x","source":"../x"}`, `{"content":"x","tags":["a,b"]}`, `{"content":"x","tags":"a"}`, `{"content":"x","contract_version":"v9"}`,
	} {
		_, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-0000a", Input: json.RawMessage(in)})
		if !errors.Is(err, ErrInvalid) && !errors.Is(err, ErrRejected) {
			t.Fatal(in, err)
		}
	}
	if f.posts != 0 {
		t.Fatal("invalid input reached the provider")
	}
}

func TestPipelineUnusableResponseIsUnknown(t *testing.T) {
	f := newPipelineFixture()
	f.garbled = true
	s, _ := pipelineWritable(t, f)
	_, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)})
	if !errors.Is(err, ErrUnknownOutcome) {
		t.Fatal(err)
	}
}

func TestPipelineWriteRefreshesItems(t *testing.T) {
	f := newPipelineFixture()
	s, _ := pipelineWritable(t, f)
	read := func() { // cached for an hour
		if _, err := s.Read(t.Context(), Query{Limit: 10}, false); err != nil {
			t.Fatal(err)
		}
	}
	read()
	read()
	if f.reads != 1 {
		t.Fatal("not cached", f.reads)
	}
	if _, err := s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00001", Input: json.RawMessage(pipelineDoc)}); err != nil {
		t.Fatal(err)
	}
	read()
	if f.reads != 2 {
		t.Fatal("list not refreshed after write", f.reads)
	}
	// A refused write leaves the cache; a denial or unknown outcome retires it.
	f.force["denied"] = 403
	s.Execute(t.Context(), Command{Operation: "submit", IdempotencyKey: "key-00002", Input: json.RawMessage(`{"content":"denied"}`)})
	read()
	if f.reads != 3 {
		t.Fatal("denial did not retire the source", f.reads)
	}
}

func TestPipelineOperationsInCatalogOnlyWhenEnabled(t *testing.T) {
	f := newPipelineFixture()
	h := f.serve(t)
	s := PipelineItems(h, Policy{})
	if b, _ := json.Marshal(s.Describe()); strings.Contains(string(b), "submit") {
		t.Fatal("published early")
	}
	if err := EnablePipelineWrites(s, h, AppBinding{App: "desk", Write: true}); err != nil {
		t.Fatal(err)
	}
	if b, _ := json.Marshal(s.Describe()); !strings.Contains(string(b), `"submit"`) || !strings.Contains(string(b), `"revise"`) {
		t.Fatal(string(b))
	}
	s.DisableOperations()
	if len(s.Describe().Operations) != 0 {
		t.Fatal("not withdrawn")
	}
}
