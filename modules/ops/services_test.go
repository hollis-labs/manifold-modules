package ops

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/hollis-labs/surface/module/moduletest"
)

// fakeServices is Torque, Tesseract and the ops service on one address, in their real shapes.
type fakeServices struct {
	*httptest.Server
	denyItems, torqueDown atomic.Bool
}

func newFakeServices(t *testing.T) *fakeServices {
	t.Helper()
	f := &fakeServices{}
	mux := http.NewServeMux()
	need := func(audience string, body func(r *http.Request) string) http.HandlerFunc {
		return func(w http.ResponseWriter, r *http.Request) {
			if r.Header.Get("Authorization") != "Bearer token-for-"+audience {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(body(r)))
		}
	}
	mux.HandleFunc("GET /api/v1/tasks", func(w http.ResponseWriter, r *http.Request) {
		if f.torqueDown.Load() {
			w.WriteHeader(http.StatusBadGateway)
			return
		}
		need("torque", func(*http.Request) string {
			return `{"items":[{"id":"CW-20990101-0001","title":"Linked","status":"doing","updated_at":"2099-01-01T12:00:00Z"},
				{"id":"CW-20990101-0002","title":"Loose","status":"done","updated_at":"2099-01-01T13:00:00Z"}]}`
		})(w, r)
	})
	mux.HandleFunc("GET /api/v1/tasks/CW-20990101-0001", need("torque", func(*http.Request) string {
		return `{"id":"CW-20990101-0001","title":"Linked","status":"doing","updated_at":"2099-01-01T12:00:00Z"}`
	}))
	mux.HandleFunc("GET /api/v1/comments", need("torque", func(*http.Request) string {
		return `{"items":[{"content":"STATUS milestone: halfway","created_at":"2099-01-01T12:30:00Z"}]}`
	}))
	mux.HandleFunc("GET /v1/event/log", need("tesseract", func(r *http.Request) string {
		if r.URL.Query().Get("namespace") != "project/example/event/status" {
			t.Errorf("namespace %q", r.URL.RawQuery)
		}
		return `{"entries":[{"created_at":"2099-01-01T14:00:00Z","payload":{"summary":"example deployed"},"consumer_state":{"state":"done"}}]}`
	}))
	mux.HandleFunc("POST /mcp", need("ops", func(r *http.Request) string {
		var in struct {
			Params struct{ Name string } `json:"params"`
		}
		_ = json.NewDecoder(r.Body).Decode(&in)
		if f.denyItems.Load() {
			return `{"jsonrpc":"2.0","id":1,"result":{"isError":true,"structuredContent":{"error":{"code":"forbidden","message":"operation outside configured authority"}}}}`
		}
		if in.Params.Name == "item_list" {
			return "event: message\ndata: " + `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"result":{"items":[{"id":"alpha","rev":3,"title":"Alpha"}]}}}}` + "\n\n"
		}
		return `{"jsonrpc":"2.0","id":1,"result":{"structuredContent":{"result":{"ops":"v2","id":"alpha","rev":3,"title":"Alpha","stage":"in_flight","purpose":"Why it exists","priority":"p1",
			"links":[{"kind":"torque.task","id":"CW-20990101-0001"}],"derived":{"tasks":{"doing":1}}}}}}`
	}))
	f.Server = httptest.NewServer(mux)
	t.Cleanup(f.Close)
	return f
}

func (f *fakeServices) link() *services {
	s := newServices(servicesConfig{WardenURL: "set", CredentialFile: "set", TorqueURL: f.URL, TesseractURL: f.URL, ItemURL: f.URL + "/mcp"})
	s.mint = func(_ context.Context, audience string) (string, time.Time, error) {
		return "token-for-" + audience, time.Now().Add(15 * time.Minute), nil
	}
	return s
}

// startShared starts the module on the shared services, as the settings would.
func startShared(t *testing.T, f *fakeServices) *mod {
	t.Helper()
	m := &mod{}
	h := moduletest.Start(t, m)
	for k, v := range map[string]string{
		"warden_url": "set", "warden_credential_file": "set", "torque_url": f.URL, "tesseract_url": f.URL,
		"ops_service_url": f.URL + "/mcp", "status_namespaces": "project/example/event/status",
	} {
		if err := h.Settings.Set(t.Context(), k, v); err != nil {
			t.Fatal(err)
		}
	}
	m.svc = f.link()
	return m
}

func TestSharedServicesActivity(t *testing.T) {
	f := newFakeServices(t)
	m := startShared(t, f)
	ctx := context.Background()
	if err := m.sync(ctx, true); err != nil {
		t.Fatal(err)
	}
	w, ok, err := m.st.Get(ctx, "alpha")
	if err != nil || !ok || w.Stage != StageInFlight || w.Purpose != "Why it exists" || w.Problem != "" || len(w.Links) != 1 {
		t.Fatalf("item = %+v %v %v", w, ok, err)
	}
	got, err := m.globalActivity(ctx, activityFilter{}, true)
	if err != nil || len(got.Errors) != 0 {
		t.Fatalf("%+v %v", got.Errors, err)
	}
	var rows []string
	for _, e := range got.Entries {
		rows = append(rows, strings.Join([]string{e.Source, e.Task, e.Workstream}, "/"))
	}
	// Newest first; the linked task shows once, under its workstream.
	if want := "status// torque/CW-20990101-0002/ comment/CW-20990101-0001/alpha torque/CW-20990101-0001/alpha"; strings.Join(rows, " ") != want {
		t.Fatalf("rows = %v", rows)
	}
	got, _ = m.globalActivity(ctx, activityFilter{Stage: StageInFlight}, false)
	for _, e := range got.Entries {
		if e.Workstream == "" {
			t.Fatalf("a stage filter kept %+v", e)
		}
	}
}

// Activity works before the ops service lets the app read items, and one source failing does
// not hide another.
func TestSharedServicesPartial(t *testing.T) {
	f := newFakeServices(t)
	f.denyItems.Store(true)
	m := startShared(t, f)
	if err := m.sync(context.Background(), true); err == nil || !strings.Contains(err.Error(), "outside configured authority") {
		t.Fatalf("items refused = %v", err)
	}
	got, err := m.globalActivity(context.Background(), activityFilter{}, true)
	if err != nil || len(got.Entries) != 3 {
		t.Fatalf("%+v %v", got, err)
	}
	f.torqueDown.Store(true)
	got, err = m.globalActivity(context.Background(), activityFilter{}, true)
	if err != nil || len(got.Entries) != 1 || got.Entries[0].Source != "status" || len(got.Errors) != 1 {
		t.Fatalf("%+v %v", got, err)
	}
}

func TestSharedServicesReadOnlyAndTokens(t *testing.T) {
	f := newFakeServices(t)
	s := f.link()
	ctx := context.Background()
	mints := 0
	mint := s.mint
	s.mint = func(ctx context.Context, a string) (string, time.Time, error) { mints++; return mint(ctx, a) }
	for range 3 {
		if _, err := s.Call(ctx, "torque_task_list", map[string]any{"limit": 1}); err != nil {
			t.Fatal(err)
		}
	}
	if mints != 1 {
		t.Fatalf("%d mints for one live token", mints)
	}
	for _, tool := range []string{"caster_put", "tether_message_send", "tether_session_launch", "torque_task_create"} {
		if _, err := s.Call(ctx, tool, map[string]any{}); err == nil {
			t.Fatalf("%s was accepted", tool)
		}
	}
	s.mint = func(context.Context, string) (string, time.Time, error) {
		return "", time.Time{}, errors.New("refused")
	}
	s.forget("torque")
	if _, err := s.Call(ctx, "torque_task_list", nil); err == nil {
		t.Fatal("read without a token")
	}
}
