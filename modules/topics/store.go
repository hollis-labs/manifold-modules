package topics

import (
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"
	"unicode/utf8"
)

var (
	errNotFound = errors.New("not found")
	errBadInput = errors.New("bad input")
	errConflict = errors.New("conflict")
)

const (
	maxTitle = 300
	maxNote  = 4000
	maxText  = 64 << 10
	maxList  = 200
)

// Topic is one subject a seat is working through with the owner. Session is the chat that
// manages it now, or empty.
type Topic struct {
	ID        string   `json:"id"`
	Seat      string   `json:"seat"`
	Title     string   `json:"title"`
	Summary   string   `json:"summary,omitempty"`
	Focus     string   `json:"focus,omitempty"`
	Session   string   `json:"session,omitempty"`
	ClaimedAt string   `json:"claimed_at,omitempty"`
	SettledAt string   `json:"settled_at,omitempty"`
	CreatedAt string   `json:"created_at"`
	UpdatedAt string   `json:"updated_at"`
	Items     []Item   `json:"items"`
	Context   *Context `json:"context,omitempty"`
}

// Item is one thing to do or settle within a topic.
type Item struct {
	ID     string `json:"id"`
	Title  string `json:"title"`
	Note   string `json:"note,omitempty"`
	Done   bool   `json:"done"`
	DoneAt string `json:"done_at,omitempty"`
	DoneBy string `json:"done_by,omitempty"`
}

// Context is what the agent keeps so a later session can pick the topic up.
type Context struct {
	Revision  int       `json:"revision"`
	Narrative string    `json:"narrative,omitempty"`
	LeftOff   string    `json:"left_off,omitempty"`
	Practices string    `json:"practices,omitempty"`
	Related   []Related `json:"related,omitempty"`
	Session   string    `json:"session,omitempty"`
	SavedAt   string    `json:"saved_at"`
}

// Related points at something outside the topic: a task, a workstream, a note, a file, a chat.
type Related struct {
	Kind  string `json:"kind"`
	Ref   string `json:"ref"`
	Title string `json:"title,omitempty"`
}

type itemInput struct {
	ID    string  `json:"id"`
	Title *string `json:"title"`
	Note  *string `json:"note"`
	Done  *bool   `json:"done"`
}

type contextPatch struct {
	Narrative *string    `json:"narrative"`
	LeftOff   *string    `json:"left_off"`
	Practices *string    `json:"practices"`
	Related   *[]Related `json:"related"`
}

// itemsChange is applied as one: items added, changed and ordered, and the focus moved.
type itemsChange struct {
	Add    []itemInput `json:"add"`
	Update []itemInput `json:"update"`
	Order  []string    `json:"order"`
	Focus  *string     `json:"focus"`
}

type store struct{ db *sql.DB }

type querier interface {
	QueryContext(ctx context.Context, q string, args ...any) (*sql.Rows, error)
	QueryRowContext(ctx context.Context, q string, args ...any) *sql.Row
	ExecContext(ctx context.Context, q string, args ...any) (sql.Result, error)
}

func stamp() string { return time.Now().UTC().Format(time.RFC3339Nano) }

func newID(prefix string) string {
	b := make([]byte, 6)
	_, _ = rand.Read(b)
	return prefix + "_" + hex.EncodeToString(b)
}

func clean(field, v string, limit int) (string, error) {
	v = strings.TrimSpace(v)
	if len(v) > limit {
		return "", fmt.Errorf("%w: %s is longer than %d bytes", errBadInput, field, limit)
	}
	if !utf8.ValidString(v) {
		return "", fmt.Errorf("%w: %s is not valid text", errBadInput, field)
	}
	return v, nil
}

func cleanTitle(v string) (string, error) {
	v, err := clean("title", strings.Join(strings.Fields(v), " "), maxTitle)
	if err == nil && v == "" {
		err = fmt.Errorf("%w: a title is needed", errBadInput)
	}
	return v, err
}

func (s *store) tx(ctx context.Context, fn func(q querier) error) error {
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer func() { _ = tx.Rollback() }()
	if err := fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

const topicCols = `id, seat, title, summary, focus, session, claimed_at, settled_at, created_at, updated_at`

func scanTopic(row interface{ Scan(...any) error }) (Topic, error) {
	t := Topic{Items: []Item{}}
	err := row.Scan(&t.ID, &t.Seat, &t.Title, &t.Summary, &t.Focus, &t.Session, &t.ClaimedAt, &t.SettledAt, &t.CreatedAt, &t.UpdatedAt)
	if errors.Is(err, sql.ErrNoRows) {
		err = fmt.Errorf("topic %w", errNotFound)
	}
	return t, err
}

func getTopic(ctx context.Context, q querier, id string) (Topic, error) {
	t, err := scanTopic(q.QueryRowContext(ctx, `SELECT `+topicCols+` FROM topics WHERE id = ?`, id))
	if err != nil {
		return t, err
	}
	if t.Items, err = listItems(ctx, q, id); err != nil {
		return t, err
	}
	past, err := contexts(ctx, q, id, 1)
	if len(past) > 0 {
		t.Context = &past[0]
	}
	return t, err
}

func (s *store) get(ctx context.Context, id string) (Topic, error) { return getTopic(ctx, s.db, id) }

// list returns a seat's topics in priority order, or its settled ones, newest first.
func (s *store) list(ctx context.Context, seat string, settled bool) ([]Topic, error) {
	query := `SELECT id FROM topics WHERE seat = ? AND settled_at = '' ORDER BY position, created_at`
	if settled {
		query = `SELECT id FROM topics WHERE seat = ? AND settled_at != '' ORDER BY settled_at DESC LIMIT 200`
	}
	ids, err := strs(ctx, s.db, query, seat)
	if err != nil {
		return nil, err
	}
	out := make([]Topic, 0, len(ids))
	for _, id := range ids {
		t, err := s.get(ctx, id)
		if err != nil {
			return nil, err
		}
		out = append(out, t)
	}
	return out, nil
}

func strs(ctx context.Context, q querier, query string, args ...any) ([]string, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	var out []string
	for rows.Next() {
		var v string
		if err := rows.Scan(&v); err != nil {
			return nil, err
		}
		out = append(out, v)
	}
	return out, rows.Err()
}

func listItems(ctx context.Context, q querier, topic string) ([]Item, error) {
	rows, err := q.QueryContext(ctx, `SELECT id, title, note, done_at, done_by FROM topic_items WHERE topic_id = ? ORDER BY position, created_at`, topic)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []Item{}
	for rows.Next() {
		var it Item
		if err := rows.Scan(&it.ID, &it.Title, &it.Note, &it.DoneAt, &it.DoneBy); err != nil {
			return nil, err
		}
		it.Done = it.DoneAt != ""
		out = append(out, it)
	}
	return out, rows.Err()
}

func contexts(ctx context.Context, q querier, topic string, limit int) ([]Context, error) {
	rows, err := q.QueryContext(ctx, `SELECT revision, narrative, left_off, practices, related, session, created_at
		FROM topic_context WHERE topic_id = ? ORDER BY revision DESC LIMIT ?`, topic, limit)
	if err != nil {
		return nil, err
	}
	defer func() { _ = rows.Close() }()
	out := []Context{}
	for rows.Next() {
		var c Context
		var related string
		if err := rows.Scan(&c.Revision, &c.Narrative, &c.LeftOff, &c.Practices, &related, &c.Session, &c.SavedAt); err != nil {
			return nil, err
		}
		if err := json.Unmarshal([]byte(related), &c.Related); err != nil {
			return nil, err
		}
		out = append(out, c)
	}
	return out, rows.Err()
}

func (s *store) history(ctx context.Context, id string) ([]Context, error) {
	return contexts(ctx, s.db, id, 50)
}

// create adds a topic at the end of the seat's list. session, when set, claims it at once.
func (s *store) create(ctx context.Context, seat, session, title, summary string, items []itemInput) (Topic, error) {
	title, err := cleanTitle(title)
	if err != nil {
		return Topic{}, err
	}
	if summary, err = clean("summary", summary, maxNote); err != nil {
		return Topic{}, err
	}
	if strings.TrimSpace(seat) == "" || len(seat) > maxTitle {
		return Topic{}, fmt.Errorf("%w: a topic belongs to an agent", errBadInput)
	}
	id, now := newID("top"), stamp()
	claimed := ""
	if session != "" {
		claimed = now
	}
	var t Topic
	err = s.tx(ctx, func(q querier) error {
		if _, err := q.ExecContext(ctx, `INSERT INTO topics (id, seat, title, summary, position, session, claimed_at, created_at, updated_at)
			VALUES (?, ?, ?, ?, (SELECT COALESCE(MAX(position), 0) + 1 FROM topics WHERE seat = ?), ?, ?, ?, ?)`,
			id, seat, title, summary, seat, session, claimed, now, now); err != nil {
			return err
		}
		if err := addItems(ctx, q, id, items, "agent"); err != nil {
			return err
		}
		t, err = getTopic(ctx, q, id)
		return err
	})
	return t, err
}

// change runs fn on an active topic. A session that does not hold the topic is refused;
// an empty session is the owner, who may always change it.
func (s *store) change(ctx context.Context, id, seat, session string, fn func(q querier, t Topic) error) (Topic, error) {
	var t Topic
	err := s.tx(ctx, func(q querier) error {
		var err error
		if t, err = getTopic(ctx, q, id); err != nil {
			return err
		}
		if session != "" {
			switch {
			case t.Seat != seat:
				return fmt.Errorf("topic %w", errNotFound)
			case t.SettledAt != "":
				return fmt.Errorf("%w: this topic is settled; the owner can reopen it in the Topics panel", errConflict)
			case t.Session == "":
				return fmt.Errorf("%w: claim this topic first with topic_claim", errConflict)
			case t.Session != session:
				return heldElsewhere(t)
			}
		}
		if err := fn(q, t); err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `UPDATE topics SET updated_at = ? WHERE id = ?`, stamp(), id); err != nil {
			return err
		}
		t, err = getTopic(ctx, q, id)
		return err
	})
	return t, err
}

func heldElsewhere(t Topic) error {
	return fmt.Errorf("%w: chat %s manages this topic; ask the owner whether to move it here, which they do in the Topics panel", errConflict, t.Session)
}

// claim gives an unclaimed topic to a session. Only the owner (force) takes one from another.
func (s *store) claim(ctx context.Context, id, seat, session string, force bool) (Topic, error) {
	var t Topic
	err := s.tx(ctx, func(q querier) error {
		var err error
		if t, err = getTopic(ctx, q, id); err != nil {
			return err
		}
		switch {
		case t.Seat != seat:
			return fmt.Errorf("topic %w", errNotFound)
		case t.SettledAt != "":
			return fmt.Errorf("%w: this topic is settled; reopen it first", errConflict)
		case t.Session == session:
			return nil
		case t.Session != "" && !force:
			return heldElsewhere(t)
		}
		now := stamp()
		if _, err := q.ExecContext(ctx, `UPDATE topics SET session = ?, claimed_at = ?, updated_at = ? WHERE id = ?`, session, now, now, id); err != nil {
			return err
		}
		t, err = getTopic(ctx, q, id)
		return err
	})
	return t, err
}

func release(ctx context.Context, q querier, id string) error {
	_, err := q.ExecContext(ctx, `UPDATE topics SET session = '', claimed_at = '' WHERE id = ?`, id)
	return err
}

// releaseSession lets go of everything a session held, when it is archived or deleted.
func (s *store) releaseSession(ctx context.Context, session string) (int64, error) {
	if session == "" {
		return 0, nil
	}
	r, err := s.db.ExecContext(ctx, `UPDATE topics SET session = '', claimed_at = '', updated_at = ? WHERE session = ?`, stamp(), session)
	if err != nil {
		return 0, err
	}
	return r.RowsAffected()
}

// settle takes a topic off the active list and frees it. Its items stay as they are.
func settle(ctx context.Context, q querier, id string) error {
	_, err := q.ExecContext(ctx, `UPDATE topics SET settled_at = ?, session = '', claimed_at = '' WHERE id = ? AND settled_at = ''`, stamp(), id)
	return err
}

// reopen puts a settled topic back at the end of the active list.
func reopen(ctx context.Context, q querier, t Topic) error {
	_, err := q.ExecContext(ctx, `UPDATE topics SET settled_at = '', position = (SELECT COALESCE(MAX(position), 0) + 1 FROM topics WHERE seat = ?)
		WHERE id = ? AND settled_at != ''`, t.Seat, t.ID)
	return err
}

func rename(ctx context.Context, q querier, id string, title, summary *string) error {
	if title != nil {
		v, err := cleanTitle(*title)
		if err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `UPDATE topics SET title = ? WHERE id = ?`, v, id); err != nil {
			return err
		}
	}
	if summary != nil {
		v, err := clean("summary", *summary, maxNote)
		if err != nil {
			return err
		}
		if _, err := q.ExecContext(ctx, `UPDATE topics SET summary = ? WHERE id = ?`, v, id); err != nil {
			return err
		}
	}
	return nil
}

// ordered puts the named ids first, in that order, and leaves the rest as they were. An id
// that is not in have is refused, so a stale list cannot pass silently.
func ordered(have, want []string) ([]string, error) {
	out := make([]string, 0, len(have))
	for _, id := range want {
		if !slices.Contains(have, id) {
			return nil, fmt.Errorf("%s is %w in this list", id, errNotFound)
		}
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	for _, id := range have {
		if !slices.Contains(out, id) {
			out = append(out, id)
		}
	}
	return out, nil
}

func (s *store) order(ctx context.Context, seat string, ids []string) error {
	return s.tx(ctx, func(q querier) error {
		have, err := strs(ctx, q, `SELECT id FROM topics WHERE seat = ? AND settled_at = '' ORDER BY position, created_at`, seat)
		if err != nil {
			return err
		}
		return setOrder(ctx, q, `UPDATE topics SET position = ? WHERE id = ?`, have, ids)
	})
}

func setOrder(ctx context.Context, q querier, update string, have, want []string) error {
	all, err := ordered(have, want)
	if err != nil {
		return err
	}
	for i, id := range all {
		if _, err := q.ExecContext(ctx, update, i+1, id); err != nil {
			return err
		}
	}
	return nil
}

func addItems(ctx context.Context, q querier, topic string, items []itemInput, by string) error {
	var have int
	if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM topic_items WHERE topic_id = ?`, topic).Scan(&have); err != nil {
		return err
	}
	if have+len(items) > maxList {
		return fmt.Errorf("%w: a topic holds at most %d items", errBadInput, maxList)
	}
	for _, in := range items {
		if in.Title == nil {
			return fmt.Errorf("%w: an item needs a title", errBadInput)
		}
		id, now := newID("itm"), stamp()
		if _, err := q.ExecContext(ctx, `INSERT INTO topic_items (id, topic_id, title, position, created_at, updated_at)
			VALUES (?, ?, '', (SELECT COALESCE(MAX(position), 0) + 1 FROM topic_items WHERE topic_id = ?), ?, ?)`, id, topic, topic, now, now); err != nil {
			return err
		}
		in.ID = id
		if err := updateItem(ctx, q, topic, in, by); err != nil {
			return err
		}
	}
	return nil
}

func updateItem(ctx context.Context, q querier, topic string, in itemInput, by string) error {
	var doneAt string
	err := q.QueryRowContext(ctx, `SELECT done_at FROM topic_items WHERE id = ? AND topic_id = ?`, in.ID, topic).Scan(&doneAt)
	if errors.Is(err, sql.ErrNoRows) {
		return fmt.Errorf("item %s is %w in this topic", in.ID, errNotFound)
	}
	if err != nil {
		return err
	}
	set := func(col, v string) error {
		_, err := q.ExecContext(ctx, `UPDATE topic_items SET `+col+` = ?, updated_at = ? WHERE id = ?`, v, stamp(), in.ID) //nolint:gosec // col is one of the literals below
		return err
	}
	if in.Title != nil {
		v, err := cleanTitle(*in.Title)
		if err != nil {
			return err
		}
		if err := set("title", v); err != nil {
			return err
		}
	}
	if in.Note != nil {
		v, err := clean("note", *in.Note, maxNote)
		if err != nil {
			return err
		}
		if err := set("note", v); err != nil {
			return err
		}
	}
	if in.Done == nil || *in.Done == (doneAt != "") {
		return nil
	}
	if !*in.Done {
		by = ""
	}
	at := ""
	if *in.Done {
		at = stamp()
		if _, err := q.ExecContext(ctx, `UPDATE topics SET focus = '' WHERE id = ? AND focus = ?`, topic, in.ID); err != nil {
			return err
		}
	}
	if err := set("done_at", at); err != nil {
		return err
	}
	return set("done_by", by)
}

func applyItems(ctx context.Context, q querier, topic string, c itemsChange, by string) error {
	if err := addItems(ctx, q, topic, c.Add, by); err != nil {
		return err
	}
	for _, in := range c.Update {
		if err := updateItem(ctx, q, topic, in, by); err != nil {
			return err
		}
	}
	if len(c.Order) > 0 {
		have, err := strs(ctx, q, `SELECT id FROM topic_items WHERE topic_id = ? ORDER BY position, created_at`, topic)
		if err != nil {
			return err
		}
		if err := setOrder(ctx, q, `UPDATE topic_items SET position = ? WHERE id = ?`, have, c.Order); err != nil {
			return err
		}
	}
	if c.Focus == nil {
		return nil
	}
	if *c.Focus != "" {
		var open int
		if err := q.QueryRowContext(ctx, `SELECT COUNT(*) FROM topic_items WHERE id = ? AND topic_id = ? AND done_at = ''`, *c.Focus, topic).Scan(&open); err != nil {
			return err
		}
		if open == 0 {
			return fmt.Errorf("%w: the focus must be an open item of this topic", errBadInput)
		}
	}
	_, err := q.ExecContext(ctx, `UPDATE topics SET focus = ? WHERE id = ?`, *c.Focus, topic)
	return err
}

func removeItem(ctx context.Context, q querier, topic, item string) error {
	r, err := q.ExecContext(ctx, `DELETE FROM topic_items WHERE id = ? AND topic_id = ?`, item, topic)
	if err != nil {
		return err
	}
	if n, _ := r.RowsAffected(); n == 0 {
		return fmt.Errorf("item %w", errNotFound)
	}
	_, err = q.ExecContext(ctx, `UPDATE topics SET focus = '' WHERE id = ? AND focus = ?`, topic, item)
	return err
}

// saveContext writes the next revision. Fields left out keep what the last one said.
func saveContext(ctx context.Context, q querier, t Topic, session string, p contextPatch) error {
	c := Context{}
	if t.Context != nil {
		c = *t.Context
	}
	for _, f := range []struct {
		name string
		in   *string
		out  *string
	}{{"narrative", p.Narrative, &c.Narrative}, {"left_off", p.LeftOff, &c.LeftOff}, {"practices", p.Practices, &c.Practices}} {
		if f.in == nil {
			continue
		}
		v, err := clean(f.name, *f.in, maxText)
		if err != nil {
			return err
		}
		*f.out = v
	}
	if p.Related != nil {
		if len(*p.Related) > maxList {
			return fmt.Errorf("%w: at most %d related objects", errBadInput, maxList)
		}
		c.Related = make([]Related, 0, len(*p.Related))
		for _, r := range *p.Related {
			var err error
			if r.Ref, err = clean("ref", r.Ref, maxNote); err != nil {
				return err
			}
			if r.Title, err = clean("title", r.Title, maxTitle); err != nil {
				return err
			}
			if r.Kind, err = clean("kind", r.Kind, 60); err != nil {
				return err
			}
			if r.Ref == "" || r.Kind == "" {
				return fmt.Errorf("%w: a related object needs a kind and a ref", errBadInput)
			}
			c.Related = append(c.Related, r)
		}
	}
	if c.Related == nil {
		c.Related = []Related{}
	}
	related, err := json.Marshal(c.Related)
	if err != nil {
		return err
	}
	_, err = q.ExecContext(ctx, `INSERT INTO topic_context (topic_id, revision, narrative, left_off, practices, related, session, created_at)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, t.ID, c.Revision+1, c.Narrative, c.LeftOff, c.Practices, string(related), session, stamp())
	return err
}
