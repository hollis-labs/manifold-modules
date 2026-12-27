package tether

import (
	"context"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module/moduletest"
)

// Fabricated references: a generated ULID that names no item, and example namespaces.
const sampleItem = "07ZZZZZZZZZZZZZZZZZZZZZZZ1"

func TestTesseractWrittenForms(t *testing.T) {
	h := moduletest.Start(t, &mod{})
	item, key := refKind(t, h, "tesseract.item"), refKind(t, h, "tesseract.key")
	for _, tc := range []struct {
		ref, kind, want string
	}{
		{"tesseract:" + sampleItem, "tesseract.item", sampleItem},
		{"tesseract.item:" + sampleItem, "tesseract.item", sampleItem},
		{"tesseract.item:" + strings.ToLower(sampleItem), "tesseract.item", sampleItem},
		{sampleItem, "tesseract.item", sampleItem},
		{"tesseract:project/example/notes/ops#sample-key", "tesseract.key", "project/example/notes/ops#sample-key"},
		{"project/example/notes/ops#sample-key", "tesseract.key", "project/example/notes/ops#sample-key"},
		{"knowledge@project/example/notes/designs#sample-design", "tesseract.key", "knowledge@project/example/notes/designs#sample-design"},
		{"system/memory/notes#sample", "tesseract.key", "system/memory/notes#sample"},
		// The handoff form agents write for a workspace item.
		{"workspace project/example/handoffs, key sample-handoff-2099-01-02", "tesseract.key", "workspace@project/example/handoffs#sample-handoff-2099-01-02"},
		{"Workspace project/example/handoffs key sample-handoff", "tesseract.key", "workspace@project/example/handoffs#sample-handoff"},
		{"workspace project/example/handoffs, key sample-handoff.", "tesseract.key", "workspace@project/example/handoffs#sample-handoff"},
	} {
		k := item
		if tc.kind == "tesseract.key" {
			k = key
		}
		id, ok := k.Parse(tc.ref, "")
		if ok {
			id = k.Normalize(context.Background(), h, id)
		}
		if !ok || id != tc.want || !k.ID.MatchString(id) {
			t.Errorf("%s.Parse(%q) = %q %v, want %q", tc.kind, tc.ref, id, ok, tc.want)
		}
		other := key
		if k.Kind == "tesseract.key" {
			other = item
		}
		if _, ok := other.Parse(tc.ref, ""); ok {
			t.Errorf("%q is also read as %s", tc.ref, other.Kind)
		}
	}
	// Not keys: a pull request, a shortcut, a root without its scope id, an unknown root.
	for _, ref := range []string{"example-org/app#12", "app#41", "project#12", "notes/x#y", "workspace notes, key k"} {
		if id, ok := key.Parse(ref, ""); ok {
			t.Errorf("tesseract.key claims %q as %q", ref, id)
		}
		if key.ID.MatchString(ref) {
			t.Errorf("tesseract.key's ID matches %q (the core's bare fallback would claim it)", ref)
		}
	}
}

func TestTesseractPreviewIsBoundedMarkdown(t *testing.T) {
	var b strings.Builder
	b.WriteString("# Sample handoff\n\n")
	for i := 0; i < 20; i++ {
		b.WriteString("- point\n")
	}
	e := tesseractEntity(tesseractRevision{
		ItemID: sampleItem, Domain: "workspace", Namespace: "project/example/handoffs", Key: "sample-handoff",
		UpdatedAt: "2099-01-02T03:04:05Z", Payload: struct {
			Summary string `json:"summary"`
			Body    string `json:"body"`
		}{Body: b.String()},
	}, false)
	if e.Title != "Sample handoff" || e.UpdatedAt != "2099-01-02T03:04:05Z" || e.Body != "" {
		t.Fatalf("entity: %+v", e)
	}
	p := e.Preview
	if p == nil || p.Kind != "text" || len(p.Lines) != previewLines || !p.Truncated || p.Lines[0] != "# Sample handoff" {
		t.Fatalf("preview: %+v", p)
	}
	fields := map[string]string{}
	for _, f := range e.Fields {
		fields[f.Label] = f.Value
	}
	if fields["Kind"] != "Handoff" || fields["Namespace"] != "project/example/handoffs" || fields["Key"] != "sample-handoff" {
		t.Fatalf("fields: %+v", e.Fields)
	}
	if markdownPreview("  \n ") != nil {
		t.Fatal("a blank body has a preview")
	}
}
