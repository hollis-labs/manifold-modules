package connect

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

const (
	recTask = "CW-19990101-0001"
	recItem = "07ZZZZZZZZZZZZZZZZZZZZZZZA"
)

func recordServer(t *testing.T) (*httptest.Server, *[]string) {
	t.Helper()
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != http.MethodGet {
			t.Errorf("method %s", r.Method)
		}
		seen = append(seen, r.URL.RequestURI())
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/tasks/" + recTask:
			_, _ = w.Write([]byte(`{"id":"` + recTask + `","title":"Fixture task","tags":[{"name":"x"}]}`))
		case "/api/v1/tasks/" + recTask + "/comments":
			_, _ = w.Write([]byte(`{"items":[{"id":3,"content":"newest"},{"id":2,"content":"older"}],"meta":{}}`))
		case "/api/v1/tasks/CW-19990101-0002":
			_, _ = w.Write([]byte(`{"id":"CW-19990101-0009","title":"someone else"}`))
		case "/api/v1/plans/" + recTask:
			_, _ = w.Write([]byte(`{"plan":{},"progress":{},"task":{"id":"` + recTask + `","title":"Plan"}}`))
		case "/api/v1/epics/EP-19990101-0001":
			_, _ = w.Write([]byte(`{"id":"EP-19990101-0001","name":"Epic"}`))
		case "/v1/items/" + recItem + "/history":
			_, _ = w.Write([]byte(`{"results":[{"item_id":"` + recItem + `"}],"manifest":{}}`))
		case "/v1/items/" + recItem:
			_, _ = w.Write([]byte(`{"item_id":"` + recItem + `","domain":"workspace"}`))
		case "/v1/knowledge/history":
			_, _ = w.Write([]byte(`{"results":[],"manifest":{}}`))
		case "/v1/workspace/current":
			_, _ = w.Write([]byte(`{"item_id":"` + recItem + `"}`))
		case "/v1/items/07ZZZZZZZZZZZZZZZZZZZZZZZB/history":
			w.WriteHeader(http.StatusBadRequest)
			_, _ = w.Write([]byte(`{"code":"history_unavailable","message":"workspace items do not retain revision history"}`))
		case "/v1/items/07ZZZZZZZZZZZZZZZZZZZZZZZC/history":
			w.WriteHeader(http.StatusServiceUnavailable)
		default:
			w.WriteHeader(http.StatusNotFound)
			_, _ = w.Write([]byte(`{"error":"task not found"}`))
		}
	}))
	t.Cleanup(srv.Close)
	return srv, &seen
}

func TestTorqueRecords(t *testing.T) {
	srv, seen := recordServer(t)
	tq := TorqueRecords{HTTP: HTTP{Base: srv.URL, Client: srv.Client()}}
	ctx := context.Background()

	raw, err := tq.Task(ctx, recTask)
	if err != nil || !strings.Contains(string(raw), "Fixture task") {
		t.Fatalf("task: %s %v", raw, err)
	}
	comments, err := tq.TaskComments(ctx, recTask, 500)
	if err != nil || len(comments) != 2 || !strings.Contains(string(comments[0]), "older") {
		t.Fatalf("comments oldest first: %s %v", comments, err)
	}
	if got := (*seen)[len(*seen)-1]; got != "/api/v1/tasks/"+recTask+"/comments?sort_dir=desc&limit=100" {
		t.Fatalf("comments query %q", got)
	}
	if _, err := tq.Plan(ctx, recTask); err != nil {
		t.Fatalf("plan: %v", err)
	}
	if _, err := tq.Epic(ctx, "EP-19990101-0001"); err != nil {
		t.Fatalf("epic: %v", err)
	}
	if _, err := tq.Task(ctx, "CW-19990101-0002"); !errors.Is(err, ErrSchema) {
		t.Fatalf("another record's identity must be refused, got %v", err)
	}
	_, err = tq.Project(ctx, "PRJ-19990101-0001")
	var re *RecordError
	if !errors.Is(err, ErrNotFound) || !errors.As(err, &re) || re.Message != "task not found" {
		t.Fatalf("missing: %v", err)
	}
	for _, bad := range []string{"", "..", "a/b", `a\b`, "a?b"} {
		if _, err := tq.Task(ctx, bad); !errors.Is(err, ErrInvalid) {
			t.Fatalf("%q: %v", bad, err)
		}
	}
}

func TestTesseractRecords(t *testing.T) {
	srv, seen := recordServer(t)
	ts := TesseractRecords{HTTP: HTTP{Base: srv.URL, Client: srv.Client()}}
	ctx := context.Background()

	raw, err := ts.ItemHistory(ctx, recItem, 0)
	if err != nil || !json.Valid(raw) {
		t.Fatalf("history: %v", err)
	}
	if got := (*seen)[0]; got != "/v1/items/"+recItem+"/history?limit=1" {
		t.Fatalf("history query %q", got)
	}
	if _, err := ts.Item(ctx, recItem); err != nil {
		t.Fatalf("item: %v", err)
	}
	if _, err := ts.KeyHistory(ctx, "knowledge", "project/example/knowledge/designs", "a-key", 10); err != nil {
		t.Fatalf("key history: %v", err)
	}
	if got := (*seen)[2]; got != "/v1/knowledge/history?key=a-key&limit=10&namespace=project%2Fexample%2Fknowledge%2Fdesigns" {
		t.Fatalf("key history query %q", got)
	}
	if _, err := ts.WorkspaceCurrent(ctx, "project/example/workspace/design", "draft"); err != nil {
		t.Fatalf("workspace: %v", err)
	}
	_, err = ts.ItemHistory(ctx, "07ZZZZZZZZZZZZZZZZZZZZZZZB", 1)
	var re *RecordError
	if !errors.As(err, &re) || re.Code != "history_unavailable" || re.Status != 400 || errors.Is(err, ErrNotFound) {
		t.Fatalf("history_unavailable: %v", err)
	}
	if _, err := ts.ItemHistory(ctx, "07ZZZZZZZZZZZZZZZZZZZZZZZC", 1); !errors.Is(err, ErrUnavailable) {
		t.Fatalf("5xx: %v", err)
	}
	if _, err := ts.ItemHistory(ctx, "07ZZZZZZZZZZZZZZZZZZZZZZZD", 1); !errors.Is(err, ErrNotFound) {
		t.Fatalf("404: %v", err)
	}
	if _, err := ts.Item(ctx, "not-a-ulid"); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad id: %v", err)
	}
	if _, err := ts.KeyHistory(ctx, "workspace", "ns", "k", 1); !errors.Is(err, ErrInvalid) {
		t.Fatalf("workspace has no history: %v", err)
	}
	if _, err := ts.KeyHistory(ctx, "memory", "ns", "a key", 1); !errors.Is(err, ErrInvalid) {
		t.Fatalf("bad key: %v", err)
	}
}
