package ops

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module/moduletest"
)

const (
	streamA = "01AAAAAAAAAAAAAAAAAAAAAAAA" // named "alignment", also posted to by its name
	streamB = "01BBBBBBBBBBBBBBBBBBBBBBBB" // named for a task
)

func startStreams(t *testing.T) (*mod, *atomic.Bool, *atomic.Bool) {
	t.Helper()
	var registryDown, twoNamed atomic.Bool
	mux := http.NewServeMux()
	entry := func(at, ws, ns, task, summary string) string {
		b, _ := json.Marshal(map[string]any{"created_at": at, "namespace": ns, "workstream_id": ws, "session_id": "s1",
			"author": map[string]any{"agent_id": "writer"}, "consumer_state": map[string]any{"state": "active", "task": task, "subject_urn": "agent:example/writer"},
			"payload": map[string]any{"summary": summary, "body": summary + "\n\nand the rest of it"}})
		return string(b)
	}
	log := map[string]string{
		"workstream:" + streamA: entry("2099-01-01T12:00:00Z", "workstream:"+streamA, "project/example/event/status", "S05-live-check", "by id"),
		"alignment":             entry("2099-01-01T11:00:00Z", "alignment", "project/writer/event/status", "CW-20990101-0001", "by name"),
		"workstream:" + streamB: entry("2099-01-01T10:00:00Z", "workstream:"+streamB, "project/writer/event/status", "", "on the task"),
		"mystery":               entry("2099-01-01T09:00:00Z", "mystery", "project/writer/event/status", "", "unknown label"),
	}
	mux.HandleFunc("GET /v1/event/log", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("namespace") != "project/" || q.Get("stream") != "status" {
			t.Errorf("status read %q", r.URL.RawQuery)
		}
		var es []string
		for _, k := range []string{"workstream:" + streamA, "alignment", "workstream:" + streamB, "mystery"} {
			if want := q["workstream_id"]; len(want) == 0 || strings.Contains(" "+strings.Join(want, " ")+" ", " "+k+" ") {
				es = append(es, log[k])
			}
		}
		_, _ = w.Write([]byte(`{"entries":[` + strings.Join(es, ",") + `],"manifest":{"has_more":false}}`))
	})
	ws := func(id, name string) string {
		return `{"id":"workstream:` + id + `","kind":"workstream","name":"` + name + `","lifecycle":"active","payload":{"status":"active","project_urns":["project:example"]}}`
	}
	mux.HandleFunc("GET /v1/records", func(w http.ResponseWriter, r *http.Request) {
		if registryDown.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		var in struct {
			Query struct{ Kind, Search string }
		}
		_ = json.Unmarshal([]byte(r.URL.Query().Get("args")), &in)
		var recs []string
		switch {
		case in.Query.Kind == "correlation":
			recs = []string{`{"id":"correlation:1","kind":"correlation","lifecycle":"active","created_at":"2099-01-01T08:00:00Z","payload":{"metadata":{"workstream_id":"workstream:` + streamA + `","session":"s1","urn":"agent:example/writer","task_id":"CW-20990101-0001"}}}`,
				`{"id":"correlation:2","kind":"correlation","lifecycle":"active","created_at":"2099-01-01T08:00:00Z","payload":{"metadata":{"workstream_id":"workstream:` + streamB + `","session":"other"}}}`}
		case in.Query.Search == streamA || in.Query.Search == "alignment":
			recs = []string{ws(streamA, "alignment"), ws("01CCCCCCCCCCCCCCCCCCCCCCCC", "alignment-two")}
			if twoNamed.Load() {
				recs = append(recs, ws("01DDDDDDDDDDDDDDDDDDDDDDDD", "alignment"))
			}
		case in.Query.Search == streamB:
			recs = []string{ws(streamB, "CW-20990101-0002")}
		}
		_, _ = w.Write([]byte(`{"records":[` + strings.Join(recs, ",") + `],"has_more":false}`))
	})
	mux.HandleFunc("GET /api/v1/tasks", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"items":[{"id":"CW-20990101-0002","title":"Two","status":"doing","updated_at":"2099-01-01T07:00:00Z"},{"id":"CW-20990101-0003","title":"Loose","status":"todo","updated_at":"2099-01-01T06:00:00Z"}]}`))
	})
	mux.HandleFunc("GET /api/v1/tasks/{id}", func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.PathValue("id"), "CW-") {
			t.Errorf("asked Torque for %q", r.PathValue("id"))
		}
		_, _ = w.Write([]byte(`{"id":"` + r.PathValue("id") + `","title":"Task title","status":"doing","updated_at":"2099-01-01T07:00:00Z"}`))
	})
	mux.HandleFunc("GET /api/v1/comments", func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"items":[{"content":"Just talking","author":"reviewer","created_at":"2099-01-01T12:30:00Z"}]}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	m := &mod{}
	h := moduletest.Start(t, m)
	for k, v := range map[string]string{"warden_url": "set", "warden_credential_file": "set", "torque_url": srv.URL, "tesseract_url": srv.URL,
		"registry_url": srv.URL, "status_namespaces": "project/example/event/status"} {
		if err := h.Settings.Set(t.Context(), k, v); err != nil {
			t.Fatal(err)
		}
	}
	m.svc = newServices(servicesSettings(m.h.Config()))
	m.svc.mint = func(context.Context, string) (string, time.Time, error) {
		return "token", time.Now().Add(time.Hour), nil
	}
	return m, &registryDown, &twoNamed
}

func TestStreamsCombined(t *testing.T) {
	m, _, _ := startStreams(t)
	f, err := m.streamFeed(t.Context(), true)
	if err != nil || len(f.Errors) != 0 {
		t.Fatalf("%+v %v", f.Errors, err)
	}
	var got []string
	for _, r := range f.Rows {
		got = append(got, r.Source+"/"+r.Stream+"/"+r.Task)
	}
	want := []string{"status/" + streamA + "/S05-live-check", "status/" + streamA + "/CW-20990101-0001", "status/" + streamB + "/", "status/mystery/",
		"torque/" + streamB + "/CW-20990101-0002", "torque//CW-20990101-0003"}
	if strings.Join(got, " ") != strings.Join(want, " ") {
		t.Fatalf("rows = %v", got)
	}
	if !f.Rows[0].Shared || f.Rows[1].Shared {
		t.Fatalf("shared channel marks: %+v", f.Rows[:2])
	}
	if len(f.Streams) != 3 {
		t.Fatalf("streams = %+v", f.Streams)
	}
	a, b, c := f.Streams[0], f.Streams[1], f.Streams[2]
	if a.ID != streamA || a.Name != "alignment" || a.Rows != 2 || strings.Join(a.Aliases, ",") != "alignment" {
		t.Fatalf("a = %+v", a)
	}
	if b.Title != "Task title" || b.Rows != 2 || c.Registered || c.Name != "mystery" {
		t.Fatalf("b = %+v c = %+v", b, c)
	}
}

func TestStreamsDetail(t *testing.T) {
	m, _, _ := startStreams(t)
	for _, id := range []string{streamA, "workstream:" + streamA, "alignment"} {
		d, err := m.streamDetail(t.Context(), id, true)
		if err != nil || len(d.Errors) != 0 {
			t.Fatalf("%s: %+v %v", id, d.Errors, err)
		}
		var got []string
		for _, r := range d.Rows {
			got = append(got, r.Source)
		}
		// Every comment shows, not only STATUS lines; another workstream's session does not.
		if strings.Join(got, " ") != "comment status status session torque" {
			t.Fatalf("%s: rows = %v", id, got)
		}
		if d.Stream.ID != streamA || len(d.Tasks) != 1 || len(d.Sessions) != 1 || d.Rows[1].Body == "" {
			t.Fatalf("%s: %+v", id, d)
		}
	}
	if d, err := m.streamDetail(t.Context(), "mystery", true); err != nil || d.Stream.Registered || len(d.Rows) != 1 {
		t.Fatalf("%+v %v", d, err)
	}
	if _, err := m.streamDetail(t.Context(), "nothing-here", true); err != ErrNotFound {
		t.Fatal(err)
	}
}

// A name two active workstreams share is not guessed at, and the Registry failing leaves the
// activity readable.
func TestStreamsUnsure(t *testing.T) {
	m, down, two := startStreams(t)
	two.Store(true)
	f, err := m.streamFeed(t.Context(), true)
	if err != nil || len(f.Streams) != 4 {
		t.Fatalf("%+v %v", f.Streams, err)
	}
	m, down, _ = startStreams(t)
	down.Store(true)
	f, err = m.streamFeed(t.Context(), true)
	if err != nil || len(f.Rows) != 6 || len(f.Errors) != 1 || !strings.HasPrefix(f.Errors[0], "Registry") {
		t.Fatalf("%d %+v %v", len(f.Rows), f.Errors, err)
	}
}

func TestStreamsNeedSharedServices(t *testing.T) {
	m := &mod{}
	moduletest.Start(t, m)
	if _, err := m.streamFeed(t.Context(), true); !isInput(err) {
		t.Fatal(err)
	}
}
