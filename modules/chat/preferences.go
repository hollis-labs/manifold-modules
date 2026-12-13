package chat

import (
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"unicode/utf8"

	"github.com/hollis-labs/surface/module"
)

//go:embed migrations/*.sql
var migrations embed.FS

// References are local:<id> or <connection fingerprint>:<id>. They confer
// no access. The client only decorates agents returned by an authorized source.
type preferences struct {
	Membership map[string]bool         `json:"membership,omitempty"`
	Groups     []personalGroup         `json:"groups,omitempty"`
	Filters    map[string]rosterFilter `json:"filters,omitempty"`
	Aliases    map[string]string       `json:"aliases"`
	Pinned     []string                `json:"pinned"`
	Hidden     []string                `json:"hidden"`
}

type personalGroup struct {
	ID      string   `json:"id"`
	Name    string   `json:"name"`
	Members []string `json:"members"`
}

type rosterFilter struct {
	Scope       string `json:"scope"`
	HiddenKinds string `json:"hiddenKinds"`
}

type rosterView struct {
	Source      string       `json:"source"`
	Tag         string       `json:"tag"`
	Inherit     bool         `json:"inherit,omitempty"`
	Preferences *preferences `json:"preferences,omitempty"`
}

func (p *preferences) valid() bool {
	if p == nil || p.Aliases == nil || p.Pinned == nil || p.Hidden == nil {
		return false
	}
	validRef := func(s string) bool {
		source, id, ok := strings.Cut(s, ":")
		return ok && source != "" && id != "" && len(s) <= 512
	}
	for ref := range p.Membership {
		if !validRef(ref) {
			return false
		}
	}
	for source, filter := range p.Filters {
		if source == "" || len(source) > 128 || len(filter.Scope) > 512 || len(filter.HiddenKinds) > 256 {
			return false
		}
	}
	for ref, name := range p.Aliases {
		if !validRef(ref) || strings.TrimSpace(name) == "" || utf8.RuneCountInString(name) > 256 {
			return false
		}
	}
	lists := [][]string{p.Pinned, p.Hidden}
	ids, names := make(map[string]bool), make(map[string]bool)
	for _, g := range p.Groups {
		name := strings.ToLower(strings.TrimSpace(g.Name))
		if g.ID == "" || len(g.ID) > 128 || ids[g.ID] || name == "" || utf8.RuneCountInString(g.Name) > 64 || names[name] || g.Members == nil {
			return false
		}
		ids[g.ID], names[name] = true, true
		lists = append(lists, g.Members)
	}
	for _, refs := range lists {
		seen := make(map[string]bool)
		for _, ref := range refs {
			if !validRef(ref) || seen[ref] {
				return false
			}
			seen[ref] = true
		}
	}
	return true
}

// Auth-off apps have one local operator. A service key (even one issued for a
// person) must never read or change that person's private presentation choices.
func (m *mod) rosterPreferences(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	viewer, inherit := "local", true
	if u, ok := module.UserOf(r.Context()); ok {
		if !u.Person() || u.ID == "" {
			writeJSON(w, 403, map[string]string{"message": "A personal roster requires a signed-in user."})
			return
		}
		viewer, inherit = "user:"+u.ID, u.Role == "owner"
	}
	// The legacy primary has no installation ID. Bind its defaults to its URL.
	source := m.primaryID()
	tag := func(rev int64) string {
		return fmt.Sprintf("%x", sha256.Sum256([]byte(fmt.Sprintf("%q:%s:%d", viewer, source, rev))))
	}
	db := m.h.Store()
	unavailable := func() { writeJSON(w, 500, map[string]string{"message": "Could not access your roster preferences."}) }
	var rev int64
	var raw string
	err := db.QueryRowContext(r.Context(), "SELECT revision, preferences FROM roster_preferences WHERE viewer=?", viewer).Scan(&rev, &raw)
	view := rosterView{Source: source, Tag: tag(rev)}
	switch {
	case errors.Is(err, sql.ErrNoRows):
		view.Inherit = inherit
	case err != nil || json.Unmarshal([]byte(raw), &view.Preferences) != nil || !view.Preferences.valid():
		unavailable()
		return
	}
	if r.Method != http.MethodPut {
		writeJSON(w, 200, view)
		return
	}
	var update struct {
		Tag         string       `json:"tag"`
		Preferences *preferences `json:"preferences"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 256<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&update) != nil || dec.Decode(new(any)) != io.EOF || !update.Preferences.valid() {
		writeJSON(w, 400, map[string]string{"message": "Invalid roster preferences."})
		return
	}
	conflict := func() { writeJSON(w, 409, map[string]string{"message": "Your roster changed. Refresh and try again."}) }
	if update.Tag != view.Tag {
		conflict()
		return
	}
	body, err := json.Marshal(update.Preferences)
	if err != nil || len(body) > 256<<10 {
		writeJSON(w, 400, map[string]string{"message": "Roster preferences are too large."})
		return
	}
	result, err := db.ExecContext(r.Context(), `INSERT INTO roster_preferences (viewer,revision,preferences)
        VALUES (?,?,?) ON CONFLICT(viewer) DO UPDATE SET
        revision=excluded.revision, preferences=excluded.preferences
        WHERE roster_preferences.revision=?`, viewer, rev+1, string(body), rev)
	if err != nil {
		unavailable()
		return
	}
	if count, err := result.RowsAffected(); err != nil {
		unavailable()
		return
	} else if count != 1 {
		conflict()
		return
	}
	// Events reach other viewers too. Send only an invalidation.
	m.h.Events().Publish("chat.roster.changed", struct{}{})
	writeJSON(w, 200, rosterView{Source: source, Tag: tag(rev + 1), Preferences: update.Preferences})
}
