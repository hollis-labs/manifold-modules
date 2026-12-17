package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"
)

// The workstreams in flight: each one's tracker, status entries, task comments and sessions,
// joined on the Registry workstream id. It is a read-time join with no store of its own and knows
// nothing of the board's items (those are the ops/v1 and v2 documents). It is interim: the shared
// event bus and the ops service's own roll-up replace the reads here.
//
// The Registry holds a workstream for every Torque task, named by its id, and nothing closes
// finished ones, so "active" there does not mean in flight. Here it means: a name of its own, and
// something happened on it within streamLive.

const (
	streamsFresh     = 20 * time.Second
	streamLive       = 7 * 24 * time.Hour
	streamListFresh  = time.Minute // the Registry's list of workstreams
	streamListPages  = 20
	streamBatch      = 20  // workstreams asked about in one status read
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
	// postTagRe is the tag agents open a post on a coordination task with.
	postTagRe = regexp.MustCompile(`^[\s*#_]*(STARTED|STOPPED|MILESTONE|BLOCKED|DECISION NEEDED|DECISION|STAFFING REQUEST)(?:[^\w-]|$)`)
)

// StreamRow is one thing that happened.
type StreamRow struct {
	At          string `json:"at"`
	Source      string `json:"source"` // status, comment, session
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
	// ID is the Registry ULID, or what was asked for when no workstream could be matched to it.
	ID         string     `json:"id"`
	Registered bool       `json:"registered"`
	Name       string     `json:"name"`
	Status     string     `json:"status,omitempty"`
	Projects   []string   `json:"projects,omitempty"`
	ActiveAt   string     `json:"active_at,omitempty"` // the newest of its creation, its activity and its tracker
	Progress   *Progress  `json:"progress,omitempty"`  // from its tracker
	Rows       int        `json:"rows"`
	Actors     []string   `json:"actors,omitempty"`
	Last       *StreamRow `json:"last,omitempty"`
}

// Progress counts a tracker's items.
type Progress struct {
	Total   int `json:"total"`
	Done    int `json:"done"`
	Blocked int `json:"blocked"`
}

// StreamTracker is a workstream's tracker/1 document, as far as it is shown.
type StreamTracker struct {
	URL          string `json:"url"`
	WorkstreamID string `json:"workstream_id"`
	Title        string `json:"title"`
	Goal         string `json:"goal,omitempty"`
	Coordination string `json:"coordination,omitempty"`
	UpdatedAt    string `json:"updated_at,omitempty"`
	Lead         struct {
		Handle string `json:"handle,omitempty"`
	} `json:"lead"`
	Items []struct {
		ID        string `json:"id"`
		Title     string `json:"title"`
		Status    string `json:"status"`
		Summary   string `json:"summary,omitempty"`
		Next      string `json:"next,omitempty"`
		UpdatedAt string `json:"updated_at,omitempty"`
	} `json:"items"`
	Blockers []struct {
		ID         string `json:"id"`
		Item       string `json:"item,omitempty"`
		Text       string `json:"text"`
		Needs      string `json:"needs,omitempty"`
		Since      string `json:"since,omitempty"`
		ResolvedAt string `json:"resolved_at,omitempty"`
	} `json:"blockers"`
}

func (t *StreamTracker) progress() *Progress {
	if t == nil {
		return nil
	}
	p := &Progress{Total: len(t.Items)}
	for _, it := range t.Items {
		switch it.Status {
		case "done":
			p.Done++
		case "blocked":
			p.Blocked++
		}
	}
	return p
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
	Tracker   *StreamTracker  `json:"tracker,omitempty"`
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

	listMu sync.Mutex
	listAt time.Time
	list   []registryRecord

	trackMu  sync.Mutex
	trackAt  time.Time
	trackers []StreamTracker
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
	out, next, err := s.recordPage(ctx, kind, search, "")
	return out, next != "", err
}

// recordPage is one page of a search, and the cursor of the next one if there is one.
func (s *services) recordPage(ctx context.Context, kind, search, cursor string) (out []registryRecord, next string, err error) {
	query := map[string]any{"kind": kind, "full": true, "publication": "draft", "limit": 100}
	if search != "" {
		query["search"] = search
	}
	if cursor != "" {
		query["cursor"] = cursor
	}
	args, _ := json.Marshal(map[string]any{"query": query})
	raw, err := s.send(ctx, "registry", http.MethodGet, s.cfg.RegistryURL, "/v1/records?"+url.Values{"args": {string(args)}}.Encode(), nil)
	if err != nil {
		return nil, "", err
	}
	var page struct {
		Records []json.RawMessage `json:"records"`
		HasMore bool              `json:"has_more"`
		Cursor  string            `json:"cursor"`
	}
	if json.Unmarshal(raw, &page) != nil {
		return nil, "", errors.New("registry answered, but not with records")
	}
	for _, r := range page.Records {
		var rec registryRecord
		if json.Unmarshal(r, &rec) == nil && rec.Kind == kind {
			out = append(out, rec)
		}
	}
	if page.HasMore {
		next = page.Cursor
	}
	return out, next, nil
}

func (r registryRecord) active() bool {
	return r.Lifecycle == "active" && (r.Payload.Status == "" || r.Payload.Status == "active")
}

// ownStreams lists the active workstreams with a name of their own: not the ones minted for a
// Torque task, nor the "unfiled" catch-alls. On a failure the last list still answers.
func (m *mod) ownStreams(ctx context.Context, s *services) ([]registryRecord, error) {
	c := &m.streams
	c.listMu.Lock()
	defer c.listMu.Unlock()
	if time.Since(c.listAt) < streamListFresh {
		return c.list, nil
	}
	var list []registryRecord
	cursor := ""
	for range streamListPages {
		recs, next, err := s.recordPage(ctx, "workstream", "", cursor)
		if err != nil {
			return c.list, err
		}
		for _, r := range recs {
			if r.active() && !taskIDRe.MatchString(r.Name) && !strings.HasPrefix(r.Name, "unfiled-") {
				list = append(list, r)
			}
		}
		if cursor = next; cursor == "" {
			break
		}
	}
	c.list, c.listAt = list, time.Now()
	return list, nil
}

// readTrackers reads the tracker documents named in Settings. They are plain files, read without
// a token. One that cannot be read keeps its last good copy.
func (m *mod) readTrackers(ctx context.Context, s *services) (out []StreamTracker, failed []string) {
	c := &m.streams
	c.trackMu.Lock()
	defer c.trackMu.Unlock()
	urls := strings.Fields(strings.ReplaceAll(m.h.Config().String("tracker_urls"), ",", " "))
	if time.Since(c.trackAt) < streamsFresh && len(c.trackers) == len(urls) {
		return c.trackers, nil
	}
	for _, u := range urls {
		t, err := s.tracker(ctx, u)
		if err != nil {
			failed = append(failed, "Tracker: "+err.Error())
			i := slices.IndexFunc(c.trackers, func(t StreamTracker) bool { return t.URL == u })
			if i < 0 {
				continue
			}
			t = c.trackers[i]
		}
		out = append(out, t)
	}
	c.trackers, c.trackAt = out, time.Now()
	return out, failed
}

func (s *services) tracker(ctx context.Context, u string) (t StreamTracker, err error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u, nil)
	if err != nil {
		return t, errors.New("a tracker URL in Settings is not valid")
	}
	resp, err := s.client.Do(req) //nolint:gosec // G704: a URL from the owner's settings
	if err != nil {
		return t, errors.New("could not be reached")
	}
	defer func() { _ = resp.Body.Close() }()
	if resp.StatusCode != http.StatusOK {
		return t, fmt.Errorf("answered %d", resp.StatusCode)
	}
	if json.NewDecoder(io.LimitReader(resp.Body, maxAnswer)).Decode(&t) != nil || t.WorkstreamID == "" {
		return StreamTracker{}, errors.New("is not a tracker/1 document")
	}
	t.URL = u
	t.Coordination = strings.TrimPrefix(t.Coordination, "torque:")
	return t, nil
}

// trackerOf is the tracker of a workstream, named in it by id or by name.
func trackerOf(all []StreamTracker, id, name string) *StreamTracker {
	for i := range all {
		if w := bareStream(all[i].WorkstreamID); w == id || w == name {
			return &all[i]
		}
	}
	return nil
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
			if ulidRe.MatchString(id) && bareStream(r.ID) == id || r.Name == id && r.active() {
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

// linkedTasks are the tasks Settings ties to a workstream, by its id, for work whose agents post
// on a task and not yet under the workstream.
func (m *mod) linkedTasks() map[string][]string {
	out := map[string][]string{}
	for _, pair := range strings.Fields(strings.ReplaceAll(m.h.Config().String("stream_tasks"), ",", " ")) {
		id, task, _ := strings.Cut(pair, "=")
		if id = bareStream(id); id != "" && taskIDRe.MatchString(task) {
			out[id] = append(out[id], task)
		}
	}
	return out
}

func (m *mod) sharedChannels() []string {
	return strings.Fields(strings.ReplaceAll(m.h.Config().String("status_namespaces"), ",", " "))
}

// streamFeed is the workstreams in flight and their status entries together, at most streamsFresh old.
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
	feed := StreamFeed{Streams: []Stream{}, Rows: []StreamRow{}, FetchedAt: now()}
	var mu sync.Mutex
	fail := func(e string) {
		mu.Lock()
		defer mu.Unlock()
		if !slices.Contains(feed.Errors, e) {
			feed.Errors = append(feed.Errors, e)
		}
	}
	list, err := m.ownStreams(ctx, s)
	if err != nil {
		fail("Registry: " + err.Error())
	}
	trackers, failed := m.readTrackers(ctx, s)
	for _, e := range failed {
		fail(e)
	}

	// Writers give the id with or without its kind, the name, or the task the work is
	// coordinated on. A name two workstreams share is not guessed at.
	named := map[string]int{}
	for _, r := range list {
		named[r.Name]++
	}
	label := map[string]string{}
	linked := m.linkedTasks()
	var threads []string // the tasks workstreams are coordinated on
	ask := make([][]string, 0, len(list)/streamBatch+1)
	for i, r := range list {
		id := bareStream(r.ID)
		says := []string{id, r.ID}
		if named[r.Name] == 1 {
			says = append(says, r.Name)
		}
		on := slices.Clone(linked[id])
		if t := trackerOf(trackers, id, r.Name); t != nil && taskIDRe.MatchString(t.Coordination) && !slices.Contains(on, t.Coordination) {
			on = append(on, t.Coordination)
		}
		says, threads = append(says, on...), append(threads, on...)
		for _, l := range says {
			label[bareStream(l)] = id
		}
		if i%streamBatch == 0 {
			ask = append(ask, nil)
		}
		ask[len(ask)-1] = append(ask[len(ask)-1], says...)
	}
	var rows []StreamRow
	each(ask, func(ids []string) {
		got, more, err := s.statusLog(ctx, ids, m.sharedChannels())
		if err != nil {
			fail("Status channels: " + err.Error())
		}
		mu.Lock()
		defer mu.Unlock()
		feed.Truncated = feed.Truncated || more
		rows = append(rows, got...)
	})
	link := reader{link: m.tether}
	each(threads, func(task string) {
		got, more, err := link.allComments(ctx, task)
		if err != nil {
			fail(task + " comments: " + err.Error())
		}
		mu.Lock()
		defer mu.Unlock()
		feed.Truncated = feed.Truncated || more
		for _, r := range got {
			r.Stream = task
			rows = append(rows, r)
		}
	})
	sortRows(rows)
	of := map[string][]StreamRow{}
	for _, r := range rows {
		if r.Stream = label[r.Stream]; r.Stream != "" {
			r.Body = "" // the drill-in has it
			of[r.Stream] = append(of[r.Stream], r)
		}
	}
	for _, r := range list {
		id := bareStream(r.ID)
		st := newStream(id, r.Name, firstNonEmpty(r.Payload.Status, r.Lifecycle), r.Payload.ProjectURNs, r.CreatedAt, of[id], trackerOf(trackers, id, r.Name))
		if time.Since(When(st.ActiveAt)) < streamLive {
			feed.Streams = append(feed.Streams, st)
			feed.Rows = append(feed.Rows, of[id]...)
		}
	}
	sort.SliceStable(feed.Streams, func(i, j int) bool {
		return When(feed.Streams[i].ActiveAt).After(When(feed.Streams[j].ActiveAt))
	})
	sortRows(feed.Rows)
	if len(feed.Rows) > streamRows {
		feed.Rows, feed.Truncated = feed.Rows[:streamRows], true
	}
	if len(feed.Streams) == 0 && len(feed.Errors) > 0 && len(c.feed.Streams) > 0 {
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

// newStream sums up a workstream; rows are its own, newest first.
func newStream(id, name, status string, projects []string, created string, rows []StreamRow, t *StreamTracker) Stream {
	st := Stream{ID: id, Registered: true, Name: name, Status: status, Projects: projects, ActiveAt: created, Progress: t.progress(), Rows: len(rows)}
	if len(rows) > 0 {
		last := rows[0]
		last.Body = ""
		st.Last = &last
		if When(last.At).After(When(st.ActiveAt)) {
			st.ActiveAt = last.At
		}
	}
	if t != nil && When(t.UpdatedAt).After(When(st.ActiveAt)) {
		st.ActiveAt = t.UpdatedAt
	}
	for _, r := range rows {
		if r.Actor != "" && !slices.Contains(st.Actors, r.Actor) {
			st.Actors = append(st.Actors, r.Actor)
		}
	}
	return st
}

// streamDetail is one workstream: its tracker, what was said on it and on its tasks, and the
// sessions registered against it. Any workstream can be asked for, in flight or not.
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
	d = StreamDetail{Sessions: []StreamSession{}, FetchedAt: now()}
	var mu sync.Mutex
	fail := func(what string, err error) {
		mu.Lock()
		defer mu.Unlock()
		if e := what + ": " + err.Error(); len(d.Errors) < 8 && !slices.Contains(d.Errors, e) {
			d.Errors = append(d.Errors, e)
		}
	}
	asked := id
	linked := m.linkedTasks()
	for stream, tasks := range linked {
		if slices.Contains(tasks, id) {
			id = stream // asked for by its task
		}
	}
	names, err := m.streamNames(ctx, s, []string{id})
	if err != nil {
		fail("Registry", err)
	}
	n := names[id]
	trackers, failed := m.readTrackers(ctx, s)
	d.Errors = append(d.Errors, failed...)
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
		}
		d.Tracker = trackerOf(trackers, id, n.name)
	}
	if d.Tracker != nil && d.Tracker.Coordination != "" {
		ids = append(ids, d.Tracker.Coordination)
	}
	ids = append(ids, linked[id]...)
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
	addTask(n.name)
	for _, t := range linked[id] {
		addTask(t)
	}
	if d.Tracker != nil {
		addTask(d.Tracker.Coordination)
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
		said, more, err := link.allComments(ctx, t)
		if err != nil {
			fail(t+" comments", err)
		}
		mu.Lock()
		defer mu.Unlock()
		d.Truncated = d.Truncated || more
		for _, r := range said {
			r.Stream = id
			rows = append(rows, r)
		}
	})
	sortRows(rows)
	if len(rows) == 0 && !n.found && len(d.Errors) == 0 {
		return StreamDetail{}, ErrNotFound
	}
	d.Stream = newStream(id, firstNonEmpty(n.name, id), n.status, n.projects, "", rows, d.Tracker)
	d.Stream.Registered = n.found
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
		if tag := postTagRe.FindStringSubmatch(c.Content); tag != nil {
			row.State = strings.ToLower(tag[1])
		} else if w := statusWord.FindStringSubmatch(c.Content); w != nil && statusLine.MatchString(c.Content) {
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
