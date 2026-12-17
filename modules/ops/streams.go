package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// Activity by Registry workstream: every agent's status channel, Torque and the Registry's
// correlation records joined on the workstream id. It is a read-time join with no store of its
// own and knows nothing of the board's items (those are the ops/v1 and v2 documents). It is
// interim: the shared event bus and the ops service's own roll-up replace the reads here.

const (
	streamsFresh     = 20 * time.Second
	streamPages      = 3   // pages of the status log read for the combined feed and for one workstream
	streamPage       = 100 // Tesseract's most entries a page with their bodies
	streamAtOnce     = 6   // lookups in flight
	streamTasks      = 25  // tasks read for one workstream
	streamComments   = 40  // newest comments read for each of its tasks
	streamBody       = 6000
	streamRows       = 400
	streamNameMisses = 5 * time.Minute
)

var (
	ulidRe   = regexp.MustCompile(`^[0-9A-HJKMNP-TV-Z]{26}$`)
	streamRe = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$`)
	taskIDRe = regexp.MustCompile(`^CW-\d{8}-\d{4,}$`)
)

// StreamRow is one thing that happened.
type StreamRow struct {
	At          string `json:"at"`
	Source      string `json:"source"` // status, comment, torque, session
	State       string `json:"state,omitempty"`
	Summary     string `json:"summary"`
	Body        string `json:"body,omitempty"`
	Actor       string `json:"actor,omitempty"`
	Task        string `json:"task,omitempty"`
	Stream      string `json:"stream,omitempty"`
	Session     string `json:"session,omitempty"`
	Correlation string `json:"correlation,omitempty"`
	Channel     string `json:"channel,omitempty"` // the status namespace it was posted in
	Shared      bool   `json:"shared,omitempty"`  // posted in a configured shared channel
}

// Stream is one workstream as its activity shows it.
type Stream struct {
	// ID is the Registry ULID, or the writer's own label when no workstream could be matched to it.
	ID         string     `json:"id"`
	Registered bool       `json:"registered"`
	Name       string     `json:"name"`
	Title      string     `json:"title,omitempty"` // the task's, when the workstream is named for a task
	Status     string     `json:"status,omitempty"`
	Projects   []string   `json:"projects,omitempty"`
	Aliases    []string   `json:"aliases,omitempty"` // labels writers used instead of the id
	Rows       int        `json:"rows"`
	Actors     []string   `json:"actors,omitempty"`
	Last       *StreamRow `json:"last,omitempty"`
}

// StreamFeed is the combined view.
type StreamFeed struct {
	Streams   []Stream    `json:"streams"`
	Rows      []StreamRow `json:"rows"`
	Errors    []string    `json:"errors,omitempty"`
	Truncated bool        `json:"truncated,omitempty"`
	FetchedAt string      `json:"fetched_at"`
}

// StreamSession is a Registry correlation: one session's work on the workstream.
type StreamSession struct {
	ID      string `json:"id"`
	Session string `json:"session,omitempty"`
	Run     string `json:"run,omitempty"`
	Task    string `json:"task,omitempty"`
	Actor   string `json:"actor,omitempty"`
	Status  string `json:"status,omitempty"`
	At      string `json:"at"`
}

// StreamDetail is one workstream, drilled into.
type StreamDetail struct {
	Stream    Stream          `json:"stream"`
	Tasks     []Task          `json:"tasks"`
	Sessions  []StreamSession `json:"sessions"`
	Rows      []StreamRow     `json:"rows"`
	Errors    []string        `json:"errors,omitempty"`
	Truncated bool            `json:"truncated,omitempty"`
	FetchedAt string          `json:"fetched_at"`
}

// streamName is what the Registry says of a workstream, kept between reads.
type streamName struct {
	id, name, status string
	projects         []string
	found            bool
	at               time.Time
}

type streamCache struct {
	mu   sync.Mutex
	at   time.Time
	feed StreamFeed

	detailMu sync.Mutex
	details  map[string]StreamDetail

	nameMu sync.Mutex
	names  map[string]streamName // by ULID, and by label as "name:<label>"
	titles map[string]string     // task id to title
}

var errNoShared = &InputError{Msg: "Activity by workstream reads the shared services: set ops.warden_url and ops.warden_credential_file in Settings"}

// bareStream is a workstream id without its kind prefix.
func bareStream(id string) string { return strings.TrimPrefix(strings.TrimSpace(id), "workstream:") }

type registryRecord struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	Name      string `json:"name"`
	Lifecycle string `json:"lifecycle"`
	CreatedAt string `json:"created_at"`
	Payload   struct {
		Status      string            `json:"status"`
		ProjectURNs []string          `json:"project_urns"`
		Metadata    map[string]string `json:"metadata"`
	} `json:"payload"`
}

// records searches the Registry. A record is read as it stands now, published or not.
func (s *services) records(ctx context.Context, kind, search string) (out []registryRecord, more bool, err error) {
	args, _ := json.Marshal(map[string]any{"query": map[string]any{"kind": kind, "search": search, "full": true, "publication": "draft", "limit": 100}})
	raw, err := s.send(ctx, "registry", http.MethodGet, s.cfg.RegistryURL, "/v1/records?"+url.Values{"args": {string(args)}}.Encode(), nil)
	if err != nil {
		return nil, false, err
	}
	var page struct {
		Records []json.RawMessage `json:"records"`
		HasMore bool              `json:"has_more"`
	}
	if json.Unmarshal(raw, &page) != nil {
		return nil, false, errors.New("registry answered, but not with records")
	}
	for _, r := range page.Records {
		var rec registryRecord
		if json.Unmarshal(r, &rec) == nil && rec.Kind == kind {
			out = append(out, rec)
		}
	}
	return out, page.HasMore, nil
}

// statusLog reads the status channels of every project, newest first; with ids, only entries
// that name one of them.
func (s *services) statusLog(ctx context.Context, ids []string, shared []string) (rows []StreamRow, more bool, err error) {
	q := url.Values{"namespace": {"project/"}, "stream": {"status"}, "payload_mode": {"full"}, "limit": {fmt.Sprint(streamPage)}}
	if len(ids) > 0 {
		q["workstream_id"] = ids
	}
	for range streamPages {
		raw, err := s.send(ctx, "tesseract", http.MethodGet, s.cfg.TesseractURL, "/v1/event/log?"+q.Encode(), nil)
		if err != nil {
			return rows, true, err // what was read so far still shows
		}
		var page struct {
			Entries []struct {
				CreatedAt    string         `json:"created_at"`
				Namespace    string         `json:"namespace"`
				WorkstreamID string         `json:"workstream_id"`
				SessionID    string         `json:"session_id"`
				State        map[string]any `json:"consumer_state"`
				Author       struct {
					AgentID string `json:"agent_id"`
				} `json:"author"`
				Payload struct {
					Summary string         `json:"summary"`
					Body    string         `json:"body"`
					Data    map[string]any `json:"data"`
				} `json:"payload"`
			} `json:"entries"`
			Manifest struct {
				HasMore    bool   `json:"has_more"`
				NextCursor string `json:"next_cursor"`
			} `json:"manifest"`
		}
		if json.Unmarshal(raw, &page) != nil {
			return rows, true, errors.New("tesseract answered, but not with entries")
		}
		for _, e := range page.Entries {
			str := func(m map[string]any, k string) string { v, _ := m[k].(string); return v }
			r := StreamRow{At: e.CreatedAt, Source: "status", State: str(e.State, "state"), Session: e.SessionID,
				Task:   firstNonEmpty(str(e.State, "task"), str(e.State, "task_id"), str(e.Payload.Data, "task_id")),
				Actor:  firstNonEmpty(str(e.State, "subject_urn"), e.Author.AgentID),
				Stream: bareStream(e.WorkstreamID), Correlation: str(e.Payload.Data, "correlation_id"),
				Channel: e.Namespace, Shared: slices.Contains(shared, e.Namespace)}
			if strings.HasPrefix(r.Actor, "msg://task/") {
				r.Actor = e.Author.AgentID // the subject is the task, not who acted
			}
			r.setText(e.Payload.Summary, e.Payload.Body)
			rows = append(rows, r)
		}
		if more = page.Manifest.HasMore && page.Manifest.NextCursor != ""; !more {
			return rows, false, nil
		}
		q.Set("cursor", page.Manifest.NextCursor)
	}
	return rows, true, nil
}

// setText keeps a one-line summary, and the body only when it says more.
func (r *StreamRow) setText(summary, body string) {
	body = strings.TrimSpace(body)
	r.Summary = oneLine(firstNonEmpty(summary, body), 280)
	if body != "" && oneLine(body, 280) != r.Summary || len([]rune(body)) > 280 {
		if cut := []rune(body); len(cut) > streamBody {
			body = string(cut[:streamBody]) + "…"
		}
		r.Body = body
	}
}

// each runs fn over the items, a few at a time.
func each[T any](items []T, fn func(T)) {
	var wg sync.WaitGroup
	slot := make(chan struct{}, streamAtOnce)
	for _, it := range items {
		wg.Add(1)
		slot <- struct{}{}
		go func() {
			defer func() { <-slot; wg.Done() }()
			fn(it)
		}()
	}
	wg.Wait()
}

// streamNames asks the Registry about ids it was not asked about lately. An id is a ULID or a
// label; a label is matched to a workstream only when exactly one active one has that name.
func (m *mod) streamNames(ctx context.Context, s *services, ids []string) (map[string]streamName, error) {
	c := &m.streams
	key := func(id string) string {
		if ulidRe.MatchString(id) {
			return id
		}
		return "name:" + id
	}
	out := map[string]streamName{}
	var ask []string
	c.nameMu.Lock()
	for _, id := range ids {
		if n, ok := c.names[key(id)]; ok && (n.found || time.Since(n.at) < streamNameMisses) {
			out[id] = n
		} else if _, dup := out[id]; !dup && !slices.Contains(ask, id) {
			ask = append(ask, id)
		}
	}
	c.nameMu.Unlock()
	var mu sync.Mutex
	var failed error
	each(ask, func(id string) {
		recs, _, err := s.records(ctx, "workstream", id)
		mu.Lock()
		defer mu.Unlock()
		if err != nil {
			failed = err
			return
		}
		n := streamName{at: time.Now()}
		var match []registryRecord
		for _, r := range recs {
			if ulidRe.MatchString(id) && bareStream(r.ID) == id || r.Name == id && r.Lifecycle == "active" && (r.Payload.Status == "" || r.Payload.Status == "active") {
				match = append(match, r)
			}
		}
		if len(match) == 1 {
			r := match[0]
			n.id, n.name, n.status, n.projects, n.found = bareStream(r.ID), r.Name, firstNonEmpty(r.Payload.Status, r.Lifecycle), r.Payload.ProjectURNs, true
		}
		out[id] = n
		c.nameMu.Lock()
		if c.names == nil {
			c.names = map[string]streamName{}
		}
		c.names[key(id)] = n
		c.nameMu.Unlock()
	})
	return out, failed
}

// taskTitles names the tasks that workstreams are called after.
func (m *mod) taskTitles(ctx context.Context, ids []string) map[string]string {
	c := &m.streams
	out := map[string]string{}
	var ask []string
	c.nameMu.Lock()
	for _, id := range ids {
		if t, ok := c.titles[id]; ok {
			out[id] = t
		} else {
			ask = append(ask, id)
		}
	}
	c.nameMu.Unlock()
	r := reader{link: m.tether}
	var mu sync.Mutex
	each(ask, func(id string) {
		t, err := r.task(ctx, id)
		if err != nil {
			return
		}
		mu.Lock()
		defer mu.Unlock()
		out[id] = t.Title
		c.nameMu.Lock()
		if c.titles == nil {
			c.titles = map[string]string{}
		}
		c.titles[id] = t.Title
		c.nameMu.Unlock()
	})
	return out
}

func (m *mod) sharedChannels() []string {
	return strings.Fields(strings.ReplaceAll(m.h.Config().String("status_namespaces"), ",", " "))
}

// streamFeed is every workstream's activity together, at most streamsFresh old.
func (m *mod) streamFeed(ctx context.Context, force bool) (StreamFeed, error) {
	s := m.shared()
	if s == nil {
		return StreamFeed{}, errNoShared
	}
	c := &m.streams
	c.mu.Lock()
	defer c.mu.Unlock()
	if !force && time.Since(c.at) < streamsFresh {
		return c.feed, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	feed := StreamFeed{Streams: []Stream{}, FetchedAt: now()}
	fail := func(what string, err error) { feed.Errors = append(feed.Errors, what+": "+err.Error()) }

	rows, more, err := s.statusLog(ctx, nil, m.sharedChannels())
	feed.Truncated = more
	if err != nil {
		fail("Status channels", err)
	}
	tasks, err := reader{link: m.tether}.recentTasks(ctx)
	if err != nil {
		fail("Torque", err)
	}
	var ids []string
	for _, r := range rows {
		if r.Stream != "" {
			ids = append(ids, r.Stream)
		}
	}
	names, err := m.streamNames(ctx, s, ids)
	if err != nil {
		fail("Registry", err)
	}
	byTask := map[string]string{}
	for i := range rows {
		if n := names[rows[i].Stream]; n.found {
			rows[i].Stream = n.id
		}
		if r := rows[i]; r.Task != "" && r.Stream != "" && byTask[r.Task] == "" {
			byTask[r.Task] = r.Stream // the newest entry that names both
		}
	}
	for _, n := range names {
		if n.found && taskIDRe.MatchString(n.name) {
			byTask[n.name] = n.id
		}
	}
	for _, e := range tasks {
		rows = append(rows, StreamRow{At: e.At, Source: e.Source, State: e.State, Summary: e.Summary, Task: e.Task, Stream: byTask[e.Task]})
	}
	sortRows(rows)
	if len(rows) > streamRows {
		rows, feed.Truncated = rows[:streamRows], true
	}
	for i := range rows {
		rows[i].Body = "" // the drill-in has it
	}
	feed.Rows = rows
	feed.Streams = m.summarize(ctx, rows, names)
	if len(rows) == 0 && len(feed.Errors) > 0 && len(c.feed.Rows) > 0 {
		// Nothing could be read: keep showing the last good read, and say so.
		old := c.feed
		old.Errors = feed.Errors
		return old, nil
	}
	c.feed, c.at = feed, time.Now()
	return feed, nil
}

func sortRows(rows []StreamRow) {
	sort.SliceStable(rows, func(i, j int) bool { return When(rows[i].At).After(When(rows[j].At)) })
}

// summarize lists the workstreams the rows name, the most recently active first.
func (m *mod) summarize(ctx context.Context, rows []StreamRow, names map[string]streamName) []Stream {
	info := map[string]streamName{}
	alias := map[string][]string{}
	for asked, n := range names {
		if n.found {
			info[n.id] = n
			if asked != n.id {
				alias[n.id] = append(alias[n.id], asked)
			}
		}
	}
	at := map[string]int{}
	out := []Stream{}
	for _, r := range rows { // newest first, so out is too
		if r.Stream == "" {
			continue
		}
		i, ok := at[r.Stream]
		if !ok {
			i = len(out)
			at[r.Stream] = i
			n := info[r.Stream]
			last := r
			slices.Sort(alias[r.Stream])
			out = append(out, Stream{ID: r.Stream, Registered: n.found, Name: firstNonEmpty(n.name, r.Stream), Status: n.status,
				Projects: n.projects, Aliases: alias[r.Stream], Last: &last})
		}
		out[i].Rows++
		if r.Actor != "" && !slices.Contains(out[i].Actors, r.Actor) {
			out[i].Actors = append(out[i].Actors, r.Actor)
		}
	}
	var named []string
	for _, s := range out {
		if taskIDRe.MatchString(s.Name) {
			named = append(named, s.Name)
		}
	}
	titles := m.taskTitles(ctx, named)
	for i := range out {
		out[i].Title = titles[out[i].Name]
	}
	return out
}

// streamDetail is one workstream: what was said on it, its tasks with their comments, and the
// sessions registered against it.
func (m *mod) streamDetail(ctx context.Context, id string, force bool) (StreamDetail, error) {
	id = bareStream(id)
	if !streamRe.MatchString(id) {
		return StreamDetail{}, &InputError{Msg: "invalid workstream"}
	}
	s := m.shared()
	if s == nil {
		return StreamDetail{}, errNoShared
	}
	c := &m.streams
	c.detailMu.Lock()
	d, ok := c.details[id]
	c.detailMu.Unlock()
	if ok && !force && time.Since(When(d.FetchedAt)) < streamsFresh {
		return d, nil
	}
	ctx, cancel := context.WithTimeout(ctx, 45*time.Second)
	defer cancel()
	d = StreamDetail{Tasks: []Task{}, Sessions: []StreamSession{}, FetchedAt: now()}
	var mu sync.Mutex
	fail := func(what string, err error) {
		mu.Lock()
		defer mu.Unlock()
		if e := what + ": " + err.Error(); len(d.Errors) < 8 && !slices.Contains(d.Errors, e) {
			d.Errors = append(d.Errors, e)
		}
	}
	asked := id
	names, err := m.streamNames(ctx, s, []string{id})
	if err != nil {
		fail("Registry", err)
	}
	n := names[id]
	ids := []string{id}
	if n.found {
		id = n.id
		ids = []string{id, "workstream:" + id}
		// Writers also use the name. It counts as this workstream only when no other has it.
		byName, err := m.streamNames(ctx, s, []string{n.name})
		if err != nil {
			fail("Registry", err)
		}
		if got := byName[n.name]; got.found && got.id == id {
			ids = append(ids, n.name)
			names[n.name] = got
		}
	}
	rows, more, err := s.statusLog(ctx, ids, m.sharedChannels())
	d.Truncated = more
	if err != nil {
		fail("Status channels", err)
	}
	for i := range rows {
		rows[i].Stream = id
	}

	var taskIDs []string
	addTask := func(t string) {
		if taskIDRe.MatchString(t) && !slices.Contains(taskIDs, t) { // writers also put their own labels here
			taskIDs = append(taskIDs, t)
		}
	}
	if taskIDRe.MatchString(n.name) {
		addTask(n.name)
	}
	if n.found {
		recs, more, err := s.records(ctx, "correlation", id)
		if err != nil {
			fail("Registry sessions", err)
		}
		d.Truncated = d.Truncated || more
		for _, r := range recs {
			md := r.Payload.Metadata
			if bareStream(md["workstream_id"]) != id {
				continue
			}
			d.Sessions = append(d.Sessions, StreamSession{ID: r.ID, Session: md["session"], Run: md["run_id"], Task: md["task_id"], Actor: md["urn"],
				Status: firstNonEmpty(r.Payload.Status, r.Lifecycle), At: r.CreatedAt})
			addTask(md["task_id"])
			rows = append(rows, StreamRow{At: r.CreatedAt, Source: "session", Summary: "Session registered on this workstream", Actor: md["urn"],
				Task: md["task_id"], Session: md["session"], Correlation: r.ID, Stream: id})
		}
		sort.SliceStable(d.Sessions, func(i, j int) bool { return When(d.Sessions[i].At).After(When(d.Sessions[j].At)) })
	}
	for _, r := range rows {
		addTask(r.Task)
	}
	if len(taskIDs) > streamTasks {
		taskIDs, d.Truncated = taskIDs[:streamTasks], true
	}
	link := reader{link: m.tether}
	each(taskIDs, func(t string) {
		task, err := link.task(ctx, t)
		if err != nil {
			fail(t, err)
			return
		}
		task.Workstream = id
		said, more, err := link.allComments(ctx, t)
		if err != nil {
			fail(t+" comments", err)
		}
		mu.Lock()
		defer mu.Unlock()
		d.Tasks = append(d.Tasks, task)
		d.Truncated = d.Truncated || more
		if task.Updated != "" {
			rows = append(rows, StreamRow{At: task.Updated, Source: "torque", State: task.Status, Summary: fmt.Sprintf("%s is %s: %s", t, task.Status, task.Title), Task: t, Stream: id})
		}
		for _, r := range said {
			r.Stream = id
			rows = append(rows, r)
		}
	})
	sort.Slice(d.Tasks, func(i, j int) bool {
		if a, b := openRank(d.Tasks[i].Status), openRank(d.Tasks[j].Status); a != b {
			return a < b
		}
		return d.Tasks[i].ID < d.Tasks[j].ID
	})
	sortRows(rows)
	if len(rows) == 0 && !n.found && len(d.Errors) == 0 {
		return StreamDetail{}, ErrNotFound
	}
	if sum := m.summarize(ctx, rows, names); len(sum) > 0 {
		d.Stream = sum[0]
	} else {
		d.Stream = Stream{ID: id, Registered: n.found, Name: firstNonEmpty(n.name, id), Status: n.status, Projects: n.projects}
	}
	if len(rows) > streamRows {
		rows, d.Truncated = rows[:streamRows], true
	}
	d.Rows = append([]StreamRow{}, rows...)
	c.detailMu.Lock()
	if c.details == nil || len(c.details) > 64 {
		c.details = map[string]StreamDetail{}
	}
	c.details[asked], c.details[id] = d, d
	c.detailMu.Unlock()
	return d, nil
}

// allComments is a task's newest comments, whatever they say.
func (r reader) allComments(ctx context.Context, task string) (rows []StreamRow, more bool, err error) {
	raw, err := r.call(ctx, "torque_comment_list", map[string]any{"entity_type": "task", "entity_id": task, "limit": streamComments, "sort_dir": "desc"})
	if err != nil {
		return nil, false, err
	}
	var out struct {
		Data struct {
			Items []struct {
				CreatedAt string `json:"created_at"`
				Content   string `json:"content"`
				Author    string `json:"author"`
			} `json:"items"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return nil, false, errors.New("torque answered, but not with comments")
	}
	for _, c := range out.Data.Items {
		row := StreamRow{At: c.CreatedAt, Source: "comment", Actor: c.Author, Task: task}
		if w := statusWord.FindStringSubmatch(c.Content); w != nil && statusLine.MatchString(c.Content) {
			row.State = strings.ToLower(w[1])
		}
		row.setText("", c.Content)
		rows = append(rows, row)
	}
	return rows, len(out.Data.Items) >= streamComments, nil
}

func (m *mod) apiStreams(w http.ResponseWriter, r *http.Request) {
	got, err := m.streamFeed(r.Context(), r.URL.Query().Get("refresh") == "1")
	if err != nil {
		failErr(w, err)
		return
	}
	reply(w, http.StatusOK, got)
}

func (m *mod) apiStream(w http.ResponseWriter, r *http.Request) {
	got, err := m.streamDetail(r.Context(), r.PathValue("id"), r.URL.Query().Get("refresh") == "1")
	if err != nil {
		failErr(w, err)
		return
	}
	reply(w, http.StatusOK, got)
}
