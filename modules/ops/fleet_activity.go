package ops

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
)

// Recent activity that belongs to no workstream on the board: the tasks Torque changed last and
// the newest entries of the configured status namespaces. Read only over the shared services.

const (
	recentFresh = 30 * time.Second
	recentTasks = 50
)

type recentCache struct {
	mu   sync.Mutex
	at   time.Time
	key  string
	rows []Entry
	errs []string
}

// recent is the fleet-wide rows, at most recentFresh old. changed says this read found
// something new. A source that fails keeps the others and is named in errs.
func (m *mod) recent(ctx context.Context, force bool) (rows []Entry, errs []string, changed bool) {
	svc := m.shared()
	if svc == nil {
		return nil, nil, false
	}
	c := &m.recentRows
	c.mu.Lock()
	defer c.mu.Unlock()
	if !force && time.Since(c.at) < recentFresh {
		return c.rows, c.errs, false
	}
	r := reader{link: m.tether}
	fail := func(what string, err error) { errs = append(errs, what+": "+err.Error()) }
	if got, err := r.recentTasks(ctx); err != nil {
		fail("Torque", err)
	} else {
		rows = append(rows, got...)
	}
	for _, ns := range strings.Fields(strings.ReplaceAll(m.h.Config().String("status_namespaces"), ",", " ")) {
		if got, err := r.status(ctx, ns, nil, ""); err != nil {
			fail("status "+ns, err)
		} else {
			rows = append(rows, got...)
		}
	}
	rows = sortEntries(rows)
	b, _ := json.Marshal(rows)
	changed = string(b) != c.key
	c.rows, c.errs, c.key, c.at = rows, errs, string(b), time.Now()
	return rows, errs, changed
}

func (r reader) recentTasks(ctx context.Context) ([]Entry, error) {
	raw, err := r.call(ctx, "torque_task_list", map[string]any{"limit": recentTasks, "sort_by": "updated_at", "sort_dir": "desc"})
	if err != nil {
		return nil, err
	}
	var out struct {
		Data struct {
			Items []struct {
				ID        string `json:"id"`
				Title     string `json:"title"`
				Status    string `json:"status"`
				UpdatedAt string `json:"updated_at"`
			} `json:"items"`
		} `json:"data"`
	}
	if json.Unmarshal(raw, &out) != nil {
		return nil, errors.New("torque answered, but not with a task list")
	}
	var es []Entry
	for _, t := range out.Data.Items {
		if t.ID != "" && t.UpdatedAt != "" {
			es = append(es, Entry{At: t.UpdatedAt, Source: "torque", State: t.Status, Task: t.ID,
				Summary: fmt.Sprintf("%s is %s: %s", t.ID, t.Status, t.Title)})
		}
	}
	return es, nil
}

// withRecent adds the fleet-wide rows a workstream does not already show.
func withRecent(es, recent []Entry, f activityFilter) ([]Entry, bool) {
	if f.Workstream != "" || f.Stage != "" {
		return es, false // these filters ask for rows of a workstream
	}
	key := func(e Entry) string {
		return strings.Join([]string{e.Source, e.Task, When(e.At).UTC().Format(time.RFC3339Nano), e.Summary}, "\x00")
	}
	seen := map[string]bool{}
	for _, e := range es {
		seen[key(e)] = true
	}
	for _, e := range recent {
		if seen[key(e)] || f.Source != "" && e.Source != f.Source || f.Task != "" && e.Task != f.Task ||
			f.Since != "" && When(e.At).Before(When(f.Since)) {
			continue
		}
		es = append(es, e)
	}
	limit := f.Limit
	if limit <= 0 || limit > maxEntries {
		limit = maxEntries
	}
	truncated := len(es) > limit
	es = sortEntries(es)
	if truncated {
		es = es[:limit]
	}
	return es, truncated
}
