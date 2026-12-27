// Package citecorpus checks the Cite detection corpus (corpus.json) against the collection's
// reference kinds: the page scanners (corpus.test.ts) and, here, the server parsers the modules
// declare (module.RefKind.Parse), as an app such as Tachyon selects them.
package citecorpus

import (
	"encoding/json"
	"os"
	"sort"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module"

	// The modules with reference kinds that Tachyon selects.
	_ "github.com/hollis-labs/manifold-modules/modules/chat"
	_ "github.com/hollis-labs/manifold-modules/modules/files"
	_ "github.com/hollis-labs/manifold-modules/modules/ops"
	_ "github.com/hollis-labs/manifold-modules/modules/registry"
	_ "github.com/hollis-labs/manifold-modules/modules/tether"
	_ "github.com/hollis-labs/manifold-modules/modules/usage"
)

type serverCase struct {
	Ref    string `json:"ref"`
	Kind   string `json:"kind"`
	ID     string `json:"id"`
	Status string `json:"status"`
	Reason string `json:"reason"`
}

// Kinds the Surface core declares (core/internal/kernel); their cases run in Surface.
var coreKinds = map[string]bool{"forge.pr": true, "forge.commit": true, "artifact": true, "artifact.preview": true}

func kinds(t *testing.T) map[string]module.RefKind {
	t.Helper()
	out := map[string]module.RefKind{}
	for _, id := range []string{"chat", "files", "ops", "registry", "tether", "usage"} {
		m, ok := module.Lookup(id)
		if !ok {
			t.Fatalf("module %s is not registered", id)
		}
		for _, k := range m.Manifest().Refs {
			out[k.Kind] = k
		}
	}
	return out
}

// parse reads a written reference as the Surface core does for an entity card without a hint
// (parseEntityRef in core/internal/kernel/builtin.go, Surface v0.38.0): an explicit
// "<kind>:<id>" first, then the kinds' parsers (two claims are ambiguous, so nothing), then a
// unique match of a kind's ID.
func parse(refs map[string]module.RefKind, raw string) (string, string) {
	raw = strings.TrimSpace(raw)
	if prefix, id, ok := strings.Cut(raw, ":"); ok && id != "" {
		if _, exists := refs[prefix]; exists || coreKinds[prefix] {
			return prefix, id
		}
	}
	names := make([]string, 0, len(refs))
	for k := range refs {
		names = append(names, k)
	}
	sort.Strings(names)
	kind, id := "", ""
	for _, k := range names {
		r := refs[k]
		if r.Parse == nil {
			continue
		}
		if parsed, ok := r.Parse(raw, ""); ok && parsed != "" {
			if kind != "" {
				return "", raw
			}
			kind, id = k, parsed
		}
	}
	if kind != "" {
		return kind, id
	}
	for _, k := range names {
		if r := refs[k]; r.ID != nil && r.ID.MatchString(raw) {
			if kind != "" {
				return "", raw
			}
			kind = k
		}
	}
	return kind, raw
}

// claims are the kinds whose parsers recognize a written reference.
func claims(refs map[string]module.RefKind, raw string) []string {
	var out []string
	for k, r := range refs {
		if r.Parse == nil {
			continue
		}
		if id, ok := r.Parse(strings.TrimSpace(raw), ""); ok && id != "" {
			out = append(out, k)
		}
	}
	sort.Strings(out)
	return out
}

func TestCorpusServerParse(t *testing.T) {
	raw, err := os.ReadFile("corpus.json")
	if err != nil {
		t.Fatal(err)
	}
	var corpus struct {
		Server []serverCase `json:"server"`
	}
	if err := json.Unmarshal(raw, &corpus); err != nil {
		t.Fatal(err)
	}
	refs := kinds(t)
	ran, todo, core, misses := 0, 0, 0, 0
	for _, tc := range corpus.Server {
		if tc.Status == "after-cite-4" {
			todo++
			continue
		}
		if coreKinds[tc.Kind] {
			// The core's kind, which its own parser reads (before any kind's bare ID is tried):
			// no module's parser may claim it too, or the reference is ambiguous.
			core++
			for _, k := range claims(refs, tc.Ref) {
				misses++
				t.Errorf("%q: module kind %q claims a reference of the core's %s", tc.Ref, k, tc.Kind)
			}
			continue
		}
		kind, id := parse(refs, tc.Ref)
		ran++
		if kind != tc.Kind || (tc.Kind != "" && id != tc.ID) {
			misses++
			t.Errorf("%q: parsed as (%q, %q), want (%q, %q)", tc.Ref, kind, id, tc.Kind, tc.ID)
		}
	}
	t.Logf("module kinds: %d cases run, %d core cases checked unclaimed, %d after Cite 4, %d misses", ran, core, todo, misses)
}
