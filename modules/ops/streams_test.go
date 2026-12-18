package ops

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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

type streamFakes struct {
	registryDown, trackerDown, activityDown, commentsDown atomic.Bool
	asked                                                 atomic.Int32
	// recorded, when set, is the verb's answer for streamA (a captured response).
	recorded atomic.Pointer[[]byte]
}

func startStreams(t *testing.T) (*mod, *streamFakes) {
	t.Helper()
	f := &streamFakes{}
	ago := func(d time.Duration) string { return time.Now().Add(-d).UTC().Format(time.RFC3339) }
	old := ago(60 * 24 * time.Hour)
	mux := http.NewServeMux()
	// The Ops service's activity verb, by Registry id. Every workstream is asked about by its
	// canonical id ("workstream:<ULID>"); nothing else is read from Tesseract or Torque.
	item := func(at time.Time, source, kind, summary, task string) map[string]any {
		return map[string]any{"at": at.UTC().Format(time.RFC3339), "source": source, "kind": kind, "summary": summary, "actor": "agent:example/writer",
			"task": task, "state": map[bool]string{true: "active", false: ""}[source == "tesseract.event"], "workstream_id": "workstream:" + streamA}
	}
	activity := map[string][]map[string]any{
		streamA: {
			item(time.Now().Add(-3*time.Hour), "torque.comment", "comment", "a linked task comment", "CW-20990101-0001"),
			item(time.Now().Add(-2*time.Hour), "registry.correlation", "correlation_registered", "correlation registered: S05", ""),
			item(time.Now().Add(-time.Hour), "tesseract.event", "status", "by id", "S05-live-check"),
		},
		streamB: {item(time.Now().Add(-4*time.Hour), "tesseract.event", "status", "on a task's own workstream", "")},
		streamD: {item(time.Now().Add(-60*24*time.Hour), "tesseract.event", "status", "long ago", "")},
	}
	mux.HandleFunc("POST /mcp", func(w http.ResponseWriter, r *http.Request) {
		var in struct {
			Params struct {
				Name      string
				Arguments map[string]any
			}
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if in.Params.Name != "activity" {
			t.Errorf("the view asked the Ops service for %q", in.Params.Name)
		}
		id, _ := in.Params.Arguments["workstream_id"].(string)
		ulid, ok := strings.CutPrefix(id, "workstream:")
		if !ok || !ulidRe.MatchString(ulid) {
			t.Errorf("activity asked by %q, not by a canonical workstream id", id)
		}
		f.asked.Add(1)
		if f.activityDown.Load() {
			_, _ = w.Write([]byte(`{"jsonrpc":"2.0","id":1,"result":{"isError":true,"structuredContent":{"error":{"code":"backend_unavailable","message":"backend unavailable"}}}}`))
			return
		}
		if rec := f.recorded.Load(); rec != nil && ulid == streamA {
			res, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"structuredContent": map[string]any{"result": json.RawMessage(*rec)}}})
			_, _ = w.Write(res)
			return
		}
		since, _ := time.Parse(time.RFC3339, text(in.Params.Arguments, "since"))
		items := []map[string]any{}
		for _, it := range activity[ulid] {
			if at, _ := time.Parse(time.RFC3339, it["at"].(string)); !at.Before(since) {
				items = append(items, it)
			}
		}
		sources := map[string]any{"registry.correlation": map[string]any{"ok": true, "count": 1}, "tesseract.event": map[string]any{"ok": true, "count": 1},
			"torque.comment": map[string]any{"ok": !f.commentsDown.Load(), "count": 1, "error": "torque unavailable"}}
		res, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "result": map[string]any{"structuredContent": map[string]any{"result": map[string]any{
			"items": items, "total": len(items), "returned": len(items), "truncated": false, "sources": sources}}}})
		_, _ = w.Write(res)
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
	// The stopgap read of a task tied to a workstream by hand (stream_tasks, or its tracker).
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
		"registry_url": srv.URL, "ops_service_url": srv.URL + "/mcp", "status_namespaces": "project/example/event/status", "tracker_urls": srv.URL + "/tracker.json"} {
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
// task, the catch-all, the quiet one, or a shared name that could be either of two. Their rows are
// the Ops service's activity, asked for by Registry id: comments, status posts and launch records
// together, one channel by workstream.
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
		got = append(got, r.Source+":"+r.Summary)
	}
	// Newest first. A Torque comment on a linked task shows beside the status post and the launch;
	// "Just talking" is the tracker's coordination task read by hand (the stopgap).
	if strings.Join(got, " | ") != "status:by id | comment:Just talking | session:correlation registered: S05 | comment:a linked task comment" {
		t.Fatalf("rows = %v", got)
	}
	if !f.Rows[0].Shared || f.Rows[1].Shared || f.Rows[2].Shared || f.Rows[3].Shared {
		t.Fatalf("only status posts are the shared channel: %+v", f.Rows)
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
		// Every kind shows once, from the one verb: the launch record comes from the activity
		// answer, not from a second read of the Registry.
		if strings.Join(got, " ") != "status comment session comment" {
			t.Fatalf("%s: rows = %v", id, got)
		}
		if d.Stream.ID != streamA || d.Tracker == nil || len(d.Tracker.Items) != 3 || len(d.Sessions) != 1 {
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

// A workstream whose agents still post on a task shows that task's posts, and opens by its id,
// until Torque links the task (the activity verb then carries them).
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

// A comment the activity answer already holds is not shown twice when its task is also tied by hand.
func TestStreamsLinkedTaskCommentIsNotDoubled(t *testing.T) {
	m, f := startStreams(t)
	raw := []byte(`{"items":[{"at":"` + time.Now().Add(-90*time.Minute).UTC().Format(time.RFC3339) + `","source":"torque.comment","kind":"comment","summary":"Just talking","actor":"reviewer","task":"CW-20990101-0001"}],
		"total":1,"returned":1,"sources":{"torque.comment":{"ok":true,"count":1}}}`)
	f.recorded.Store(&raw)
	d, err := m.streamDetail(t.Context(), streamA, true)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	for _, r := range d.Rows {
		if r.Summary == "Just talking" {
			n++
		}
	}
	if n != 1 {
		t.Fatalf("the same comment shows %d times: %+v", n, d.Rows)
	}
}

// A source that fails is named, and the last good read stays. An activity source the verb could
// not read whole is named too: a workstream with nothing to show is not one that was not read.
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
	down.registryDown.Store(false)
	down.trackerDown.Store(false)
	down.commentsDown.Store(true)
	m.streams.listAt, m.streams.trackAt = time.Time{}, time.Time{}
	f, err = m.streamFeed(t.Context(), true)
	if err != nil || len(f.Streams) != 2 {
		t.Fatalf("%+v %v", f, err)
	}
	if !slices.ContainsFunc(f.Errors, func(e string) bool { return strings.Contains(e, "torque.comment: torque unavailable") }) {
		t.Fatalf("a Torque source the verb could not read is not named: %v", f.Errors)
	}
	down.commentsDown.Store(false)
	down.activityDown.Store(true)
	m.streams.listAt, m.streams.trackAt = time.Time{}, time.Time{}
	f, err = m.streamFeed(t.Context(), true)
	if err != nil || len(f.Errors) == 0 || len(f.Streams) == 0 {
		t.Fatalf("an unreachable activity verb must be named, and the streams still listed: %+v %v", f, err)
	}
	if !strings.Contains(strings.Join(f.Errors, " "), "Activity (alignment)") {
		t.Fatalf("errors = %v", f.Errors)
	}
}

func TestStreamsNeedSharedServices(t *testing.T) {
	m := &mod{}
	moduletest.Start(t, m)
	if _, err := m.streamFeed(t.Context(), true); !isInput(err) {
		t.Fatal(err)
	}
}

// A recorded answer of the activity verb (testdata/activity-homebrew.json, the verb's real shape
// for a run whose thread comments, status posts and launch record all belong to one workstream)
// shows as one channel: nothing the verb returned is dropped, and each kind keeps its source.
// With S23C_DUMP=<dir> the feed and the detail the view receives are written there for the
// browser check.
func TestStreamsFromARecordedActivityAnswer(t *testing.T) {
	m, f := startStreams(t)
	raw, err := os.ReadFile("testdata/activity-homebrew.json")
	if err != nil {
		t.Fatal(err)
	}
	f.recorded.Store(&raw)
	// No tracker, so no coordination task is read by hand: the rows are the verb's alone.
	if err := m.h.Config().Set(t.Context(), "tracker_urls", ""); err != nil {
		t.Fatal(err)
	}
	m.streams.trackAt = time.Time{}
	feed, err := m.streamFeed(t.Context(), true)
	if err != nil || len(feed.Errors) != 0 {
		t.Fatalf("%+v %v", feed.Errors, err)
	}
	d, err := m.streamDetail(t.Context(), streamA, true)
	if err != nil || len(d.Errors) != 0 {
		t.Fatalf("%+v %v", d.Errors, err)
	}
	by := map[string]int{}
	for _, r := range d.Rows {
		by[r.Source]++
	}
	if len(d.Rows) != 7 || by["comment"] != 4 || by["status"] != 2 || by["session"] != 1 {
		t.Fatalf("rows = %v (%d)", by, len(d.Rows))
	}
	if d.Rows[0].Summary != "Merged #12. Slice 3 next." || d.Rows[0].Task != "CW-20261217-0008" {
		t.Fatalf("newest = %+v", d.Rows[0])
	}
	if dir := os.Getenv("S23C_DUMP"); dir != "" {
		for name, v := range map[string]any{"streams.json": feed, "stream.json": d} {
			b, _ := json.MarshalIndent(v, "", " ")
			if err := os.WriteFile(filepath.Join(dir, name), b, 0o644); err != nil {
				t.Fatal(err)
			}
		}
	}
}

// The verb's sources are an open set: one the view does not know shows under its own name.
func TestActivityRowKeepsAnUnknownSource(t *testing.T) {
	r := activityItem{At: "2026-12-17T06:00:00Z", Source: "torque.task", Kind: "task_doing", Summary: "task CW-1 is doing", Task: "CW-1"}.row(streamA)
	if r.Source != "torque.task" || r.Shared || r.Task != "CW-1" || r.Stream != streamA {
		t.Fatalf("row = %+v", r)
	}
	if k := (activityItem{Source: "tesseract.event"}).row(streamA); k.Source != "status" || !k.Shared {
		t.Fatalf("known source = %+v", k)
	}
}

// A tracker with a slug of its own is found by its title, and one that calls its items tasks is read.
func TestTrackerByTitleAndTasks(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		_, _ = w.Write([]byte(`{"workstream_id":"fleet-cleanup","title":"Fleet cleanup","coordination":"CW-20990101-0002",
			"tasks":[{"id":"CW-20990101-0003","title":"One","status":"done"},{"id":"CW-20990101-0004","title":"Two","status":"blocked"}]}`))
	}))
	defer srv.Close()
	got, err := (&services{client: srv.Client()}).tracker(t.Context(), srv.URL)
	if err != nil {
		t.Fatal(err)
	}
	if len(got.Items) != 2 || got.Tasks != nil {
		t.Fatalf("tasks not read as items: %+v", got)
	}
	if p := got.progress(); p.Total != 2 || p.Done != 1 || p.Blocked != 1 {
		t.Fatalf("progress = %+v", p)
	}
	all := []StreamTracker{got}
	if trackerOf(all, streamA, "Fleet cleanup") == nil {
		t.Fatal("not found by its title")
	}
	if trackerOf(all, streamA, "Other") != nil || trackerOf(all, streamA, "") != nil {
		t.Fatal("found for another workstream")
	}
}
