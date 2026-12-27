package tether

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

// Fabricated ids only.
const (
	httpTask      = "CW-19990101-0001"
	httpPlan      = "CW-19990101-0002"
	httpEpic      = "EP-19990101-0001"
	httpProject   = "PRJ-19990101-0001"
	httpSprint    = "SP-19990101-0001"
	httpItem      = "07ZZZZZZZZZZZZZZZZZZZZZZZA"
	httpWorkspace = "07ZZZZZZZZZZZZZZZZZZZZZZZB"
	httpMissing   = "07ZZZZZZZZZZZZZZZZZZZZZZZC"
	httpDown      = "07ZZZZZZZZZZZZZZZZZZZZZZZD"
)

const httpRevision = `{"revision_id":"07ZZZZZZZZZZZZZZZZZZZZZZZE","item_id":"` + httpItem + `","domain":"knowledge","namespace":"project/example/knowledge/designs","memory_key":"cite","status":"active","created_at":"1999-01-01T10:00:00Z","author":{"agent_id":"example-agent"},"payload":{"summary":"How cite works.","body":"# Cite design\n\nDetails."}}`

// services fakes Torque's and Tesseract's HTTP APIs, as they answer.
type services struct {
	mu    sync.Mutex
	paths []string
	auth  []string
}

func (s *services) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	s.mu.Lock()
	s.paths = append(s.paths, r.URL.Path)
	s.auth = append(s.auth, r.Header.Get("Authorization"))
	s.mu.Unlock()
	q := r.URL.Query()
	w.Header().Set("Content-Type", "application/json")
	write := func(code int, body string) {
		w.WriteHeader(code)
		_, _ = w.Write([]byte(body))
	}
	switch r.URL.Path {
	case "/api/v1/tasks/" + httpTask:
		write(200, `{"id":"`+httpTask+`","title":"Port Cite","status":"doing","priority":2,"description":"Chips everywhere.","project_id":"`+httpProject+`","epic_id":null,"sprint_id":null,"kind":"agent","updated_at":"1999-01-01T10:00:00Z","tags":[{"name":"cite"}]}`)
	case "/api/v1/tasks/" + httpTask + "/comments":
		if q.Get("sort_dir") != "desc" {
			write(400, `{"error":"want newest first"}`)
			return
		}
		write(200, `{"items":[{"author":"b","content":"second","created_at":"1999-01-01T12:00:00Z"},{"author":"a","content":"first","created_at":"1999-01-01T11:00:00Z"}],"meta":{}}`)
	case "/api/v1/epics/" + httpEpic:
		write(200, `{"id":"`+httpEpic+`","name":"Cite epic","status":"active","description":"An epic.","project_id":"`+httpProject+`"}`)
	case "/api/v1/projects/" + httpProject:
		write(200, `{"id":"`+httpProject+`","name":"Example","description":"A project."}`)
	case "/api/v1/sprints/" + httpSprint:
		write(200, `{"id":"`+httpSprint+`","name":"Sprint one","goal":"Ship it.","status":"active"}`)
	case "/api/v1/plans/" + httpPlan:
		write(200, `{"plan":{"phases":[]},"progress":{},"task":{"id":"`+httpPlan+`","title":"Roll out","status":"todo","description":"The plan."}}`)
	case "/v1/items/" + httpItem + "/history":
		write(200, `{"results":[`+httpRevision+`],"manifest":{}}`)
	case "/v1/items/" + httpWorkspace + "/history":
		write(400, `{"code":"history_unavailable","message":"workspace items do not retain revision history"}`)
	case "/v1/items/" + httpWorkspace:
		write(200, `{"item_id":"`+httpWorkspace+`","domain":"workspace","namespace":"project/example/workspace/handoffs","key":"pipeline","version_token":"v1","updated_at":"1999-01-01T10:00:00Z","payload":{"summary":"Pipeline handoff.","body":"# Pipeline\n\nFull handoff."}}`)
	case "/v1/items/" + httpDown + "/history":
		write(503, `{"code":"unavailable","message":"down"}`)
	case "/v1/knowledge/history":
		if q.Get("namespace") == "project/example/knowledge/designs" && q.Get("key") == "cite" {
			write(200, `{"results":[`+httpRevision+`],"manifest":{}}`)
			return
		}
		write(404, `{"code":"not_found","message":"no such key"}`)
	case "/v1/memory/history":
		write(400, `{"code":"validation_error","message":"namespace is not a memory namespace"}`)
	default:
		if strings.HasPrefix(r.URL.Path, "/api/") {
			write(404, `{"error":"task not found"}`)
			return
		}
		write(404, `{"code":"not_found","message":"item_id not found"}`)
	}
}

func httpHost(t *testing.T, settings map[string]any) (*moduletest.Host, *services) {
	t.Helper()
	s := &services{}
	srv := httptest.NewServer(s)
	t.Cleanup(srv.Close)
	h := moduletest.Start(t, &mod{})
	for k, v := range map[string]any{settingTorqueURL: srv.URL, settingTesseractURL: srv.URL + "/"} {
		if _, set := settings[k]; !set {
			settings[k] = v
		}
	}
	for k, v := range settings {
		if err := h.Settings.Set(context.Background(), k, v); err != nil {
			t.Fatal(err)
		}
	}
	return h, s
}

func TestCiteReadsTorqueAndTesseractOverHTTP(t *testing.T) {
	h, _ := httpHost(t, map[string]any{})
	ctx := context.Background()
	for _, tc := range []struct{ kind, id, title, chip string }{
		{"torque.task", httpTask, "Port Cite", "Task: Port Cite"},
		{"torque.task", "#" + httpTask, "Port Cite", "Task: Port Cite"},
		{"torque.epic", httpEpic, "Cite epic", "Epic: Cite epic"},
		{"torque.project", httpProject, "Example", "Project: Example"},
		{"torque.sprint", httpSprint, "Sprint one", "Sprint: Sprint one"},
		{"torque.plan", httpPlan, "Roll out", "Plan: Roll out"},
		{"tesseract.item", httpItem, "Cite design", "Design: Cite design"},
		{"tesseract.item", httpWorkspace, "Pipeline", "Handoff: Pipeline"},
		{"tesseract.key", "project/example/knowledge/designs#cite", "Cite design", "Design: Cite design"},
		{"tesseract.key", "knowledge@project/example/knowledge/designs#cite", "Cite design", "Design: Cite design"},
	} {
		t.Run(tc.kind+" "+tc.id, func(t *testing.T) {
			r := refKind(t, h, tc.kind)
			if !r.Ready(ctx, h) {
				t.Fatal("not ready with its URL set")
			}
			id := strings.TrimPrefix(tc.id, "#")
			got, err := r.Resolve(ctx, h, []string{id})
			if err != nil || got[id].Title != tc.title || got[id].ChipLabel != tc.chip {
				t.Fatalf("resolve: %+v, %v", got[id], err)
			}
		})
	}

	full, err := refKind(t, h, "torque.task").Record(ctx, h, httpTask)
	if err != nil || !strings.Contains(full.Body, "Chips everywhere.") || strings.Index(full.Body, "first") > strings.Index(full.Body, "second") {
		t.Fatalf("task record, comments oldest first: %q %v", full.Body, err)
	}
	var fields []string
	for _, f := range full.Fields {
		fields = append(fields, f.Label+"="+f.Value)
	}
	if got := strings.Join(fields, ","); got != "Priority=P2,Project="+httpProject+",Kind=agent,Tags=cite" {
		t.Fatalf("task fields %s", got)
	}

	item, err := refKind(t, h, "tesseract.item").Record(ctx, h, httpItem)
	if err != nil || item.Body != "# Cite design\n\nDetails." {
		t.Fatalf("item record: %+v %v", item, err)
	}
	var revs int
	for _, f := range item.Fields {
		if f.Label == "Revision" && f.Value == "1999-01-01T10:00:00Z · example-agent" {
			revs++
		}
	}
	if revs != 1 {
		t.Fatalf("history: %+v", item.Fields)
	}
}

func TestCiteOverHTTPMissingAndDown(t *testing.T) {
	h, _ := httpHost(t, map[string]any{})
	ctx := context.Background()
	item := refKind(t, h, "tesseract.item")
	// Not found is left out of the answer: the page keeps it as text.
	got, err := item.Resolve(ctx, h, []string{httpMissing, httpItem})
	if err != nil || len(got) != 1 || got[httpItem].Title == "" {
		t.Fatalf("missing: %+v %v", got, err)
	}
	if _, err := item.Record(ctx, h, httpMissing); !errors.Is(err, module.ErrRefNotFound) {
		t.Fatalf("missing record: %v", err)
	}
	if _, err := refKind(t, h, "torque.task").Record(ctx, h, "CW-19990101-0009"); !errors.Is(err, module.ErrRefNotFound) {
		t.Fatalf("missing task: %v", err)
	}
	if _, err := refKind(t, h, "tesseract.key").Record(ctx, h, "project/example/knowledge/designs#nothing"); !errors.Is(err, module.ErrRefNotFound) {
		t.Fatalf("missing key: %v", err)
	}
	// A service that is down fails the batch: an error the page may retry, never "not found".
	if _, err := item.Resolve(ctx, h, []string{httpDown}); err == nil {
		t.Fatal("down service answered as not found")
	}
}

func TestCiteHTTPReadinessIsPerService(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	ctx := context.Background()
	if err := h.Settings.Set(ctx, settingTorqueURL, "https://torque.example.com"); err != nil {
		t.Fatal(err)
	}
	for kind, want := range map[string]bool{"torque.task": true, "torque.plan": true, "tesseract.item": false, "tether.agent": false, "caster.doc": false} {
		if got := refKind(t, h, kind).Ready(ctx, h); got != want {
			t.Errorf("%s ready=%v, want %v", kind, got, want)
		}
	}
	if err := h.Settings.Set(ctx, "tether_url", "https://gateway.example.com/mcp"); err != nil {
		t.Fatal(err)
	}
	if !refKind(t, h, "tether.agent").Ready(ctx, h) || !refKind(t, h, "tesseract.item").Ready(ctx, h) {
		t.Fatal("the gateway makes every kind ready")
	}
}

func TestCiteHTTPSendsTheTokenFile(t *testing.T) {
	file := filepath.Join(t.TempDir(), "token")
	if err := os.WriteFile(file, []byte("example-token\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	h, s := httpHost(t, map[string]any{settingTorqueKeyFile: file})
	if _, err := refKind(t, h, "torque.task").Resolve(context.Background(), h, []string{httpTask}); err != nil {
		t.Fatal(err)
	}
	if _, err := refKind(t, h, "tesseract.item").Resolve(context.Background(), h, []string{httpItem}); err != nil {
		t.Fatal(err)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.auth[0] != "Bearer example-token" || s.auth[len(s.auth)-1] != "" {
		t.Fatalf("authorization %q", s.auth)
	}
}

func TestCiteHTTPFallsBackToTheGateway(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	ctx := context.Background()
	_ = h.Settings.Set(ctx, settingTesseractURL, "https://tesseract.example.com")
	g := &gateway{answers: map[string]string{
		"torque_task_get " + httpTask:      `{"data":{"id":"` + httpTask + `","title":"From the gateway"}}`,
		"tether_registry_lookup msg://a/b": `{"display_name":"Builder"}`,
	}}
	r := newRecords(h.Config(), g)
	if r.torque != nil || r.tesseract == nil {
		t.Fatalf("services: %+v", r)
	}
	if out, err := r.Call(ctx, "torque_task_get", map[string]any{"id": httpTask}); err != nil || !strings.Contains(out, "From the gateway") {
		t.Fatalf("torque by gateway: %s %v", out, err)
	}
	if _, err := r.Call(ctx, "tether_registry_lookup", map[string]any{"urn": "msg://a/b"}); err != nil {
		t.Fatalf("agent by gateway: %v", err)
	}
	if _, err := newRecords(h.Config(), nil).Call(ctx, "caster_get", nil); !errors.Is(err, errNotConfigured) {
		t.Fatalf("no gateway: %v", err)
	}
}

func TestRecordURLValidation(t *testing.T) {
	for _, ok := range []string{"", "https://torque.example.com", "https://example.com/prefix", "http://127.0.0.1:8080", "http://localhost:1"} {
		if err := validRecordURL(ok); err != nil {
			t.Errorf("%q: %v", ok, err)
		}
	}
	for _, bad := range []string{"http://torque.example.com", "https://u:p@example.com", "https://example.com?x=1", "ftp://example.com", "example.com"} {
		if validRecordURL(bad) == nil {
			t.Errorf("%q accepted", bad)
		}
	}
}
