package ops

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module/moduletest"
)

const (
	streamA = "01AAAAAAAAAAAAAAAAAAAAAAAA" // "alignment", with a tracker coordinated on CW-20990101-0001
	streamB = "01BBBBBBBBBBBBBBBBBBBBBBBB" // minted for a task
	streamC = "01CCCCCCCCCCCCCCCCCCCCCCCC" // new, nothing said on it yet
	streamD = "01DDDDDDDDDDDDDDDDDDDDDDDD" // named but long quiet
	streamE = "01EEEEEEEEEEEEEEEEEEEEEEEE" // shares a name with another
	streamF = "01FFFFFFFFFFFFFFFFFFFFFFFF"
)

type streamFakes struct{ registryDown, trackerDown atomic.Bool }

func startStreams(t *testing.T) (*mod, *streamFakes) {
	t.Helper()
	f := &streamFakes{}
	ago := func(d time.Duration) string { return time.Now().Add(-d).UTC().Format(time.RFC3339) }
	old := ago(60 * 24 * time.Hour)
	mux := http.NewServeMux()
	type said struct{ at, ws, ns, task, summary string }
	log := []said{
		{ago(time.Hour), "workstream:" + streamA, "project/example/event/status", "S05-live-check", "by id"},
		{ago(2 * time.Hour), "alignment", "project/writer/event/status", "", "by name"},
		{ago(3 * time.Hour), "CW-20990101-0001", "project/writer/event/status", "", "by coordination task"},
		{ago(4 * time.Hour), "workstream:" + streamB, "project/writer/event/status", "", "on a task's own workstream"},
		{ago(5 * time.Hour), "twins", "project/writer/event/status", "", "a name two share"},
		{old, streamD, "project/writer/event/status", "", "long ago"},
	}
	mux.HandleFunc("GET /v1/event/log", func(w http.ResponseWriter, r *http.Request) {
		q := r.URL.Query()
		if q.Get("namespace") != "project/" || q.Get("stream") != "status" || len(q["workstream_id"]) == 0 {
			t.Errorf("status read %q", r.URL.RawQuery)
		}
		es := []map[string]any{}
		for _, e := range log {
			if slices.Contains(q["workstream_id"], e.ws) {
				es = append(es, map[string]any{"created_at": e.at, "namespace": e.ns, "workstream_id": e.ws, "author": map[string]any{"agent_id": "writer"},
					"consumer_state": map[string]any{"state": "active", "task": e.task, "subject_urn": "agent:example/writer"},
					"payload":        map[string]any{"summary": e.summary, "body": e.summary + "\n\nand the rest of it"}})
			}
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"entries": es, "manifest": map[string]any{"has_more": false}})
	})
	ws := func(id, name, created string) map[string]any {
		return map[string]any{"id": "workstream:" + id, "kind": "workstream", "name": name, "lifecycle": "active", "created_at": created,
			"payload": map[string]any{"status": "active", "project_urns": []string{"project:example"}}}
	}
	pages := map[string][]map[string]any{
		"":     {ws(streamA, "alignment", old), ws(streamB, "CW-20990101-0002", ago(time.Hour)), ws(streamD, "quiet", old)},
		"next": {ws(streamC, "Brand new", ago(time.Minute)), ws(streamE, "twins", old), ws(streamF, "twins", old), ws("01GGGGGGGGGGGGGGGGGGGGGGGG", "unfiled-example", ago(time.Hour))},
	}
	mux.HandleFunc("GET /v1/records", func(w http.ResponseWriter, r *http.Request) {
		if f.registryDown.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		var in struct {
			Query struct{ Kind, Search, Cursor string }
		}
		_ = json.Unmarshal([]byte(r.URL.Query().Get("args")), &in)
		out := map[string]any{"has_more": false, "cursor": "ignored"}
		corr := func(id, ws string) map[string]any {
			return map[string]any{"id": id, "kind": "correlation", "lifecycle": "active", "created_at": old,
				"payload": map[string]any{"metadata": map[string]string{"workstream_id": "workstream:" + ws, "session": "s1", "urn": "agent:example/writer", "task_id": "CW-20990101-0001"}}}
		}
		switch {
		case in.Query.Kind == "correlation":
			out["records"] = []any{corr("correlation:1", streamA), corr("correlation:2", streamB)}
		case in.Query.Search != "":
			var hit []map[string]any
			for _, rec := range slices.Concat(pages[""], pages["next"]) {
				if strings.Contains(rec["id"].(string)+" "+rec["name"].(string), in.Query.Search) {
					hit = append(hit, rec)
				}
			}
			out["records"] = hit
		default:
			out["records"], out["has_more"], out["cursor"] = pages[in.Query.Cursor], in.Query.Cursor == "", "next"
		}
		_ = json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("GET /tracker.json", func(w http.ResponseWriter, r *http.Request) {
		if f.trackerDown.Load() {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		if r.Header.Get("Authorization") != "" {
			t.Error("a token was sent to a tracker URL")
		}
		_, _ = w.Write([]byte(`{"schema":"tracker/1","workstream_id":"alignment","title":"Alignment","coordination":"torque:CW-20990101-0001","updated_at":"` + old + `",
			"items":[{"id":"S1","title":"One","status":"done"},{"id":"S2","title":"Two","status":"blocked"},{"id":"S3","title":"Three","status":"in_progress"}],"blockers":[{"id":"B1","item":"S2","text":"Waiting"}]}`))
	})
	mux.HandleFunc("GET /api/v1/comments", func(w http.ResponseWriter, r *http.Request) {
		switch id := r.URL.Query().Get("entity_id"); id {
		case "CW-20990101-0001":
		case "CW-20990101-0009":
			_, _ = w.Write([]byte(`{"items":[{"content":"**DECISION NEEDED**: which one?","author":"lead","created_at":"` + ago(time.Second) + `"},{"content":"BLOCKED-AVOIDANCE note","author":"lead","created_at":"` + ago(2*time.Second) + `"}]}`))
			return
		default:
			t.Errorf("asked Torque for %q", id)
		}
		_, _ = w.Write([]byte(`{"items":[{"content":"Just talking","author":"reviewer","created_at":"` + ago(90*time.Minute) + `"}]}`))
	})
	srv := httptest.NewServer(mux)
	t.Cleanup(srv.Close)
	m := &mod{}
	h := moduletest.Start(t, m)
	for k, v := range map[string]string{"warden_url": "set", "warden_credential_file": "set", "torque_url": srv.URL, "tesseract_url": srv.URL,
		"registry_url": srv.URL, "status_namespaces": "project/example/event/status", "tracker_urls": srv.URL + "/tracker.json"} {
		if err := h.Settings.Set(t.Context(), k, v); err != nil {
			t.Fatal(err)
		}
	}
	m.svc = newServices(servicesSettings(m.h.Config()))
	m.svc.mint = func(context.Context, string) (string, time.Time, error) {
		return "token", time.Now().Add(time.Hour), nil
	}
	return m, f
}

// Only workstreams with a name of their own and something recent: not the one minted for a
// task, the catch-all, the quiet one, or a shared name that could be either of two.
func TestStreamsInFlight(t *testing.T) {
	m, _ := startStreams(t)
	f, err := m.streamFeed(t.Context(), true)
	if err != nil || len(f.Errors) != 0 {
		t.Fatalf("%+v %v", f.Errors, err)
	}
	if len(f.Streams) != 2 || f.Streams[0].ID != streamC || f.Streams[1].ID != streamA {
		t.Fatalf("streams = %+v", f.Streams)
	}
	if c := f.Streams[0]; c.Last != nil || c.Progress != nil || c.ActiveAt == "" {
		t.Fatalf("new = %+v", c)
	}
	if a := f.Streams[1]; a.Rows != 4 || a.Progress == nil || *a.Progress != (Progress{Total: 3, Done: 1, Blocked: 1}) {
		t.Fatalf("a = %+v", a)
	}
	var got []string
	for _, r := range f.Rows {
		if r.Stream != streamA || r.Body != "" {
			t.Fatalf("row = %+v", r)
		}
		got = append(got, r.Summary)
	}
	if strings.Join(got, ", ") != "by id, Just talking, by name, by coordination task" {
		t.Fatalf("rows = %v", got)
	}
	if !f.Rows[0].Shared || f.Rows[1].Shared {
		t.Fatalf("shared channel marks: %+v", f.Rows[:2])
	}
}

// A workstream whose agents still post on a task shows that task's posts, and opens by its id.
func TestStreamsLinkedTask(t *testing.T) {
	m, _ := startStreams(t)
	if err := m.h.Config().Set(t.Context(), "stream_tasks", "workstream:"+streamC+"=CW-20990101-0009"); err != nil {
		t.Fatal(err)
	}
	f, err := m.streamFeed(t.Context(), true)
	if err != nil || len(f.Errors) != 0 || f.Streams[0].ID != streamC || f.Streams[0].Rows != 2 || f.Rows[0].Stream != streamC {
		t.Fatalf("%+v %v", f, err)
	}
	d, err := m.streamDetail(t.Context(), "CW-20990101-0009", true)
	if err != nil || d.Stream.ID != streamC || len(d.Rows) != 2 || d.Rows[0].State != "decision needed" || d.Rows[1].State != "" {
		t.Fatalf("%+v %v", d, err)
	}
}

func TestStreamsDetail(t *testing.T) {
	m, _ := startStreams(t)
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
		if strings.Join(got, " ") != "status comment status status session" {
			t.Fatalf("%s: rows = %v", id, got)
		}
		if d.Stream.ID != streamA || d.Tracker == nil || len(d.Tracker.Items) != 3 || len(d.Sessions) != 1 || d.Rows[0].Body == "" {
			t.Fatalf("%s: %+v", id, d)
		}
	}
	// One that is not in flight can still be opened.
	if d, err := m.streamDetail(t.Context(), streamD, true); err != nil || d.Stream.Name != "quiet" || len(d.Rows) != 1 {
		t.Fatalf("%+v %v", d, err)
	}
	if _, err := m.streamDetail(t.Context(), "nothing-here", true); !errors.Is(err, ErrNotFound) {
		t.Fatal(err)
	}
}

// A source that fails is named, and the last good read stays.
func TestStreamsSourceDown(t *testing.T) {
	m, down := startStreams(t)
	if _, err := m.streamFeed(t.Context(), true); err != nil {
		t.Fatal(err)
	}
	down.registryDown.Store(true)
	down.trackerDown.Store(true)
	m.streams.listAt, m.streams.trackAt = time.Time{}, time.Time{}
	f, err := m.streamFeed(t.Context(), true)
	if err != nil || len(f.Streams) != 2 || f.Streams[1].Progress == nil || len(f.Errors) != 2 {
		t.Fatalf("%+v %v", f, err)
	}
}

func TestStreamsNeedSharedServices(t *testing.T) {
	m := &mod{}
	moduletest.Start(t, m)
	if _, err := m.streamFeed(t.Context(), true); !isInput(err) {
		t.Fatal(err)
	}
}
