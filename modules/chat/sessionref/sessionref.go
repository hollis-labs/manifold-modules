// Package sessionref reads a Tether session reference: a session id as Tether writes it,
// "<seat>.<14 lower-case letters and digits>" ("worker.mz0aaaa1bbbb2c"). It is pure, with no
// state and no imports beyond the standard library, so an app can read the reference without the
// chat module's connections; the chat module resolves it (tether.session).
package sessionref

import (
	"regexp"
	"strings"
)

// Kind is the reference kind: dotted lower case, as Cite names kinds.
const Kind = "tether.session"

// ID is a canonical session id.
var ID = regexp.MustCompile(`^[a-z][a-z0-9-]{0,62}\.[0-9a-z]{14}$`)

// Prefixes a written reference may carry before the id.
var prefixes = []string{Kind + ":", "tether:session/", "session:"}

// Normalize maps a written session reference to its canonical id: prefixes dropped, surrounding
// space trimmed. It returns "" for anything that is not a session id.
func Normalize(ref string) string {
	ref = strings.TrimSpace(ref)
	for _, p := range prefixes {
		if rest, ok := strings.CutPrefix(ref, p); ok {
			ref = strings.TrimSpace(rest)
			break
		}
	}
	if !Valid(ref) {
		return ""
	}
	return ref
}

// Valid reports whether id is a canonical session id. The part after the seat holds both a
// letter and a digit, as a Tether id does, so a file name or a dotted word is not read as one.
func Valid(id string) bool {
	if !ID.MatchString(id) {
		return false
	}
	tail := id[strings.LastIndexByte(id, '.')+1:]
	return strings.ContainsAny(tail, "0123456789") && strings.ContainsAny(tail, "abcdefghijklmnopqrstuvwxyz")
}

// Seat is the seat a session id names: what precedes its last dot.
func Seat(id string) string {
	if i := strings.LastIndexByte(id, '.'); i > 0 {
		return id[:i]
	}
	return ""
}

// Parse recognizes a written session reference for an entity card (module.RefKind.Parse): a
// canonical id, or one with a prefix. hint is the caller's entity kind; with it, a bare id is
// accepted the same way.
func Parse(ref, _ string) (string, bool) {
	id := Normalize(ref)
	return id, id != ""
}
