package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strings"
	"time"
)

// Exo owns tasks, runs and worker inboxes. This connection has no generic
// proxy. All operations resolve the task on its original hub.
func exoKind(kind string) bool { return kind == "exo" || kind == "exo-queue" }

type exoBridge struct{ base, token string }
type exoTask struct {
	ID      string `json:"id"`
	Title   string `json:"title"`
	Status  string `json:"status"`
	Active  string `json:"active_run,omitempty"`
	Machine string `json:"machine,omitempty"`
	Runtime string `json:"runtime,omitempty"`
	Summary string `json:"summary,omitempty"`
}
type exoRun struct {
	ID      string     `json:"id"`
	Task    string     `json:"task_id"`
	SID     string     `json:"sid"`
	Attempt int        `json:"attempt"`
	Ended   *time.Time `json:"ended,omitempty"`
	Outcome string     `json:"outcome,omitempty"`
	Summary string     `json:"summary,omitempty"`
}
type exoDetail struct {
	Task exoTask  `json:"task"`
	Runs []exoRun `json:"runs"`
}
type exoLine struct {
	At     time.Time `json:"at"`
	Who    string    `json:"who"`
	Text   string    `json:"text"`
	Status string    `json:"status,omitempty"`
}
type exoNote struct {
	ID      string    `json:"id"`
	SID     string    `json:"sid"`
	From    string    `json:"from"`
	Text    string    `json:"text"`
	Status  string    `json:"status"`
	Created time.Time `json:"created"`
}

var errExoDenied = errors.New("Exo access denied")

func (b exoBridge) call(ctx context.Context, path string, body any, result any) error {
	method := http.MethodGet
	var in io.Reader
	if body != nil {
		p, err := json.Marshal(body)
		if err != nil {
			return err
		}
		in = bytes.NewReader(p)
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, b.base+"/api/m/exo/"+path, in)
	if err != nil {
		return err
	}
	req.Header.Set(proxyHeaderAuth, "Bearer "+b.token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	if resp.StatusCode == 401 || resp.StatusCode == 403 {
		return errExoDenied
	}
	if resp.StatusCode != 200 {
		return errSourceUnavailable
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 12<<20)).Decode(result)
}
func (b exoBridge) tasks(ctx context.Context) ([]exoTask, error) {
	var tasks []exoTask
	if err := b.call(ctx, "tasks", nil, &tasks); err != nil || tasks == nil {
		return nil, errSourceUnavailable
	}
	seen := map[string]bool{}
	for i, t := range tasks {
		if !appName.MatchString(t.ID) || t.Title == "" || t.Status == "" || seen[t.ID] {
			return nil, errSourceUnavailable
		}
		seen[t.ID] = true
		tasks[i].Summary = ""
	}
	return tasks, nil
}

// Only the two conversation surfaces are projected. Raw events (tools,
// commands, approvals, terminal output) never enter the browser response.
func (b exoBridge) lines(ctx context.Context, sid string) ([]exoLine, bool, error) {
	var notes []exoNote
	if err := b.call(ctx, "inbox?sid="+url.QueryEscape(sid), nil, &notes); err != nil {
		return nil, false, err
	}
	lines := []exoLine{}
	for _, n := range notes {
		if n.SID != sid || n.Text == "" {
			continue
		}
		who := "Owner"
		if n.From != "" {
			who = "Another worker"
		}
		lines = append(lines, exoLine{n.Created, who, n.Text, n.Status})
	}
	var events []struct {
		Kind string          `json:"kind"`
		At   time.Time       `json:"at"`
		SID  string          `json:"sid"`
		Data json.RawMessage `json:"data"`
	}
	if err := b.call(ctx, "sessions/"+sid+"/events", nil, &events); err != nil {
		return nil, false, err
	}
	for _, e := range events {
		if e.Kind != "assistant.text" || e.SID != sid {
			continue
		}
		var p struct {
			Text string `json:"text"`
		}
		if json.Unmarshal(e.Data, &p) == nil && p.Text != "" {
			lines = append(lines, exoLine{e.At, "Worker", p.Text, ""})
		}
	}
	sort.SliceStable(lines, func(i, j int) bool { return lines[i].At.Before(lines[j].At) })
	return lines, len(events) >= 2000 || len(notes) >= 200, nil
}

func (m *mod) exoTasks(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	fail := func(status int, msg string) { writeJSON(w, status, map[string]string{"message": msg}) }
	unavailable := func() { fail(503, "Could not load the Exo task. Check the hub and key.") }
	sourceID := r.PathValue("source")
	r, done := m.track(r, sourceID)
	defer done()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	u, token, kind, err := m.sourceTarget(ctx, sourceID)
	if err != nil || token == "" || !exoKind(kind) {
		fail(404, "Connection unavailable.")
		return
	}
	b := exoBridge{u.String(), token}
	task := r.PathValue("task")
	if task == "" {
		tasks, err := b.tasks(ctx)
		if err != nil {
			unavailable()
			return
		}
		writeJSON(w, 200, map[string]any{"tasks": tasks})
		return
	}
	if !appName.MatchString(task) || !m.selectedRef(ctx, sourceID+":"+task) {
		fail(403, "Add this task to chat first.")
		return
	}
	if r.Method == http.MethodPost && kind != "exo-queue" {
		fail(403, "This Exo connection is read-only.")
		return
	}
	var d exoDetail
	if b.call(ctx, "tasks/"+task, nil, &d) != nil || d.Task.ID != task {
		unavailable()
		return
	}
	sort.SliceStable(d.Runs, func(i, j int) bool { return d.Runs[i].Attempt > d.Runs[j].Attempt })
	if d.Runs == nil {
		d.Runs = []exoRun{}
	}
	var selected exoRun
	for _, run := range d.Runs {
		if run.Task != task || !appName.MatchString(run.ID) || run.SID != "" && !appName.MatchString(run.SID) {
			unavailable()
			return
		}
		if run.ID == d.Task.Active || selected.ID == "" {
			selected = run
		}
	}
	active := selected.ID != "" && selected.ID == d.Task.Active && selected.Ended == nil && selected.SID != ""
	if r.Method == http.MethodPost {
		var in struct {
			Run  string `json:"run"`
			Text string `json:"text"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
		dec.DisallowUnknownFields()
		if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF || strings.TrimSpace(in.Text) == "" || len(in.Text) > 8192 {
			fail(400, "Enter a message of up to 8,192 bytes.")
			return
		}
		if !active || in.Run != selected.ID {
			fail(409, "The worker changed or stopped. Review the current attempt before sending.")
			return
		}
		var session struct {
			ID      string `json:"id"`
			Running bool   `json:"running"`
		}
		if b.call(ctx, "sessions/"+selected.SID, nil, &session) != nil || session.ID != selected.SID || !session.Running {
			fail(409, "The worker is no longer running.")
			return
		}
		var msg exoNote
		// Exo has no client idempotency key. Do not retry a POST on an uncertain result.
		err := b.call(ctx, "inbox", map[string]string{"sid": selected.SID, "text": in.Text, "mode": "queue"}, &msg)
		if errors.Is(err, errExoDenied) {
			fail(403, "The Exo key does not allow sending.")
			return
		}
		if err != nil || msg.ID == "" || msg.SID != selected.SID || msg.Status == "" {
			fail(502, "Delivery unconfirmed. Check the Exo inbox before retrying.")
			return
		}
		writeJSON(w, 200, map[string]string{"status": msg.Status})
		return
	}
	if want := r.URL.Query().Get("run"); want != "" && want != selected.ID {
		selected = exoRun{}
		active = false
		for _, run := range d.Runs {
			if run.ID == want {
				selected = run
				break
			}
		}
		if selected.ID == "" {
			fail(404, "No such task attempt.")
			return
		}
	}
	var truncated bool
	lines := []exoLine{}
	if selected.SID != "" {
		lines, truncated, err = b.lines(ctx, selected.SID)
		if err != nil {
			unavailable()
			return
		}
	}
	writeJSON(w, 200, map[string]any{"task": d.Task, "runs": d.Runs, "run": selected, "messages": lines, "truncated": truncated, "canSend": active && kind == "exo-queue"})
}
