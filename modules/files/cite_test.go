package files

import (
	"context"
	"errors"
	"path/filepath"
	"strconv"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func pathRef(t *testing.T, h *moduletest.Host) module.RefKind {
	t.Helper()
	for _, r := range h.Manifest().Refs {
		if r.Kind == pathKind {
			return r
		}
	}
	t.Fatal("no path kind")
	return module.RefKind{}
}

func TestAPathResolvesInsideAPlaceOnly(t *testing.T) {
	h, home := start(t, map[string]string{"notes/a.md": "# Alpha\n\nbody", "src/main.go": "package main", ".ssh/id_rsa": "key", "dir/": ""})
	r := pathRef(t, h)
	ctx := context.Background()
	abs := filepath.Join(home.Path, "src", "main.go")
	ids := []string{abs, "~/notes/a.md", "~/dir", "~/.ssh/id_rsa", "~/nope.txt", "/elsewhere/x.go"}
	for _, id := range ids {
		if !r.ID.MatchString(id) {
			t.Fatalf("%s does not match the kind", id)
		}
	}
	got, err := r.Resolve(ctx, h, ids)
	if err != nil {
		t.Fatal(err)
	}
	if e := got[abs]; e.Title != "main.go" || e.Open == nil || e.Open.Command != "files.open" || e.Open.Args["path"] != "src/main.go" || e.Open.Args["place"] != home.ID {
		t.Fatalf("absolute: %+v", e)
	}
	if e := got["~/notes/a.md"]; e.Title != "a.md" || !strings.HasPrefix(e.Subtitle, "File in") {
		t.Fatalf("home: %+v", e)
	}
	if e := got["~/dir"]; !strings.HasPrefix(e.Subtitle, "Folder in") {
		t.Fatalf("folder: %+v", e)
	}
	if e := got["~/.ssh/id_rsa"]; e.Unavailable == nil || e.Unavailable.Reason != module.RefRefused || e.Open != nil {
		t.Fatalf("a key file is refused, not shown and not missing: %+v", e)
	}
	if _, ok := got["~/nope.txt"]; ok {
		t.Fatal("a missing file resolved")
	}
	if e := got["/elsewhere/x.go"]; e.Unavailable == nil || e.Unavailable.Reason != module.RefOutside || e.Open != nil {
		t.Fatalf("outside every place: %+v", e)
	}

	rec, err := r.Record(ctx, h, abs)
	if err != nil || !strings.Contains(rec.Body, "```go\npackage main\n```") {
		t.Fatalf("record: %v %q", err, rec.Body)
	}
	if rec, _ := r.Record(ctx, h, "~/notes/a.md"); !strings.HasPrefix(rec.Body, "# Alpha") {
		t.Fatalf("markdown record: %q", rec.Body)
	}
	if rec, err := r.Record(ctx, h, "~/.ssh/id_rsa"); err != nil || rec.Body != "" || rec.Unavailable == nil {
		t.Fatalf("key record: %v %+v", err, rec)
	}
	if _, err := r.Record(ctx, h, "~/nope.txt"); !errors.Is(err, module.ErrRefNotFound) {
		t.Fatalf("missing record: %v", err)
	}
}

func TestARemotePathResolvesOverTheHost(t *testing.T) {
	f := &fakeRunner{reply: func(op string, args []string, _ []byte) runResult {
		switch {
		case op == "stat" && args[0] == "gone.txt":
			return runResult{out: []byte("m\t0\t0\t/srv/box/gone.txt")}
		case op == "stat" && args[0] == "down.txt":
			return runResult{code: 255, stderr: "ssh: connect to host box: Connection refused"}
		case op == "stat":
			return runResult{out: []byte("f\t3\t0\t/srv/box/" + args[0])}
		}
		return runResult{code: 2}
	}}
	home := tree(t, nil)
	t.Setenv("HOME", home.Path)
	h := moduletest.Start(t, &mod{runner: f})
	ctx := context.Background()
	if err := h.Settings.Set(ctx, "remotes", `[{"id":"box","label":"box","host":"box","path":"/srv/box"}]`); err != nil {
		t.Fatal(err)
	}
	r := pathRef(t, h)
	got, err := r.Resolve(ctx, h, []string{"remote:box/src/a.go", "remote:box/gone.txt", "remote:other/x", "remote:box/down.txt"})
	if err != nil {
		t.Fatal(err)
	}
	if e := got["remote:box/src/a.go"]; e.Title != "a.go" || e.Open.Args["place"] != "remote:box" {
		t.Fatalf("remote: %+v", e)
	}
	if _, ok := got["remote:box/gone.txt"]; ok {
		t.Fatalf("a missing remote file resolved: %+v", got)
	}
	if e := got["remote:other/x"]; e.Unavailable == nil || e.Unavailable.Reason != module.RefOutside {
		t.Fatalf("an unknown remote place: %+v", e)
	}
	if e := got["remote:box/down.txt"]; e.Unavailable == nil || e.Unavailable.Reason != module.RefUnreachable {
		t.Fatalf("an unreachable host is not missing: %+v", e)
	}
	for _, op := range f.ops() {
		if op != "stat" {
			t.Fatalf("resolving ran %s on the host", op)
		}
	}
}

// A path that names its machine is read here only when the machine settings say it is this
// machine; on another machine through a remote place there; never when the machine is unknown.
func TestAMachinePathIsReadOnItsMachineOnly(t *testing.T) {
	f := &fakeRunner{reply: func(op string, args []string, _ []byte) runResult {
		if op == "stat" {
			return runResult{out: []byte("f\t5\t0\t/data/shared/" + args[0])}
		}
		return runResult{code: 2}
	}}
	home := tree(t, map[string]string{"work/plan.md": "# Plan", "work/My Plan ü.md": "# Ü"})
	t.Setenv("HOME", home.Path)
	h := moduletest.Start(t, &mod{runner: f})
	h.MachineList = "store=st, worker-2, laptop=lt"
	h.ThisMachine = "lt"
	ctx := context.Background()
	if err := h.Settings.Set(ctx, "remotes", `[{"id":"shared","label":"shared","host":"me@st","path":"/data/shared"},{"id":"deep","label":"deep","host":"st","path":"/data/shared/deep"}]`); err != nil {
		t.Fatal(err)
	}
	r := pathRef(t, h)
	local := "LT:" + filepath.Join(home.Path, "work", "plan.md")
	spaced := "laptop:" + filepath.Join(home.Path, "work", "My Plan ü.md")
	onStore, deeper := "st:/data/shared/a/report.md", "store:/data/shared/deep/x.md"
	noPlace, unknown := "worker-2:/data/shared/a/report.md", "worker-9:/data/x.md"
	samePathHere := filepath.Join(home.Path, "work", "plan.md")
	ids := []string{local, spaced, onStore, deeper, noPlace, unknown, samePathHere}
	for _, id := range ids {
		if !r.ID.MatchString(id) {
			t.Fatalf("%s does not match the kind", id)
		}
	}
	got, err := r.Resolve(ctx, h, ids)
	if err != nil {
		t.Fatal(err)
	}
	field := func(e module.RefEntity, label string) string {
		for _, f := range e.Fields {
			if f.Label == label {
				return f.Value
			}
		}
		return ""
	}
	if e := got[local]; e.Unavailable != nil || e.Open == nil || field(e, "Machine") != "laptop" || e.ChipLabel != "laptop:plan.md" {
		t.Fatalf("this machine, by alias: %+v", e)
	}
	if e := got[spaced]; e.Unavailable != nil || e.Title != "My Plan ü.md" {
		t.Fatalf("spaces and Unicode: %+v", e)
	}
	if e := got[onStore]; e.Unavailable != nil || e.Open.Args["place"] != "remote:shared" || e.Open.Args["path"] != "a/report.md" || field(e, "Machine") != "store" || field(e, "Path") != "/data/shared/a/report.md" {
		t.Fatalf("another machine, through its remote place: %+v", e)
	}
	if e := got[deeper]; e.Open == nil || e.Open.Args["place"] != "remote:deep" {
		t.Fatalf("the deepest place wins: %+v", e)
	}
	if e := got[noPlace]; e.Unavailable == nil || e.Unavailable.Reason != module.RefOutside || field(e, "Machine") != "worker-2" {
		t.Fatalf("a known machine with no place, never read here: %+v", e)
	}
	if e := got[unknown]; e.Unavailable == nil || e.Unavailable.Reason != module.RefUnsupported {
		t.Fatalf("an unknown machine is never taken for this one: %+v", e)
	}
	if e := got[samePathHere]; e.Unavailable != nil || field(e, "Machine") != "laptop" {
		t.Fatalf("a bare path is this machine's, and says so: %+v", e)
	}
	// The same path on two machines is two answers.
	if got[noPlace].Title == got[onStore].Title && got[noPlace].Unavailable == got[onStore].Unavailable {
		t.Fatal("two machines, one answer")
	}
}

// fakeArtifacts answers like the artifacts service for paths under /data/shared.
type fakeArtifacts struct {
	machine string
	down    bool
	// notFoundOutside answers "not found" rather than "not served" for paths it does not
	// serve, as a service that reads its whole machine does for a file it cannot see.
	notFoundOutside bool
	asked           []string
	seat            string
	published       []module.Publish
}

func (f *fakeArtifacts) Seat() string { return f.seat }
func (f *fakeArtifacts) Publish(_ context.Context, p module.Publish) (module.Published, error) {
	f.published = append(f.published, p)
	id := "seat/" + f.seat + "/2026-11-30-" + p.Slug
	return module.Published{ID: id, Version: 1, URL: "https://artifacts.example/a/" + id + "/v1/", Size: int64(len(p.Body))}, nil
}

func (f *fakeArtifacts) URL() string     { return "https://artifacts.example" }
func (f *fakeArtifacts) Machine() string { return f.machine }
func (f *fakeArtifacts) Resolve(_ context.Context, ref, _ string) (module.Resolved, error) {
	f.asked = append(f.asked, ref)
	switch {
	case f.down:
		return module.Resolved{}, errors.New("the artifacts service did not answer")
	case !strings.HasPrefix(ref, "/data/shared/") && f.notFoundOutside:
		return module.Resolved{}, module.ErrRefNotFound
	case !strings.HasPrefix(ref, "/data/shared/"):
		return module.Resolved{}, module.ErrNotServed
	case strings.HasSuffix(ref, "gone.md"):
		return module.Resolved{}, module.ErrRefNotFound
	}
	return module.Resolved{Kind: "file", Name: filepath.Base(ref), Title: filepath.Base(ref), Path: ref, Size: 12,
		URL: "https://artifacts.example/fs" + ref, Preview: module.ResolvedPreview{Kind: "text", Lines: []string{"# Report", "", "line"}}}, nil
}

// Paths on the storage machine are resolved through the artifacts service; what it does not
// serve falls back to Files' own places.
func TestStorageMachinePathsResolveThroughArtifacts(t *testing.T) {
	home := tree(t, map[string]string{"work/plan.md": "# Plan"})
	t.Setenv("HOME", home.Path)
	h := moduletest.Start(t, &mod{runner: &fakeRunner{reply: func(string, []string, []byte) runResult { return runResult{code: 2} }}})
	h.MachineList = "store=st, laptop"
	h.ThisMachine = "laptop"
	art := &fakeArtifacts{machine: "store"}
	h.ArtifactService = art
	r := pathRef(t, h)
	ctx := context.Background()
	ids := []string{"st:/data/shared/work/report.md", "store:/data/shared/gone.md", "store:/etc/hosts"}
	got, err := r.Resolve(ctx, h, ids)
	if err != nil {
		t.Fatal(err)
	}
	if e := got[ids[0]]; e.Unavailable != nil || e.URL == "" || e.ChipLabel != "store:report.md" || e.Description == "" {
		t.Fatalf("a stored file: %+v", e)
	}
	if _, ok := got[ids[1]]; ok {
		t.Fatal("a missing stored file resolved")
	}
	if e := got[ids[2]]; e.Unavailable == nil || e.Unavailable.Reason != module.RefOutside {
		t.Fatalf("not served, no place: outside: %+v", e)
	}
	rec, err := r.Record(ctx, h, ids[0])
	if err != nil || !strings.HasPrefix(rec.Body, "# Report") {
		t.Fatalf("record: %v %q", err, rec.Body)
	}
	art.down = true
	got, _ = r.Resolve(ctx, h, []string{"store:/data/shared/work/other.md"})
	if e := got["store:/data/shared/work/other.md"]; e.Unavailable == nil || e.Unavailable.Reason != module.RefUnreachable {
		t.Fatalf("service down: %+v", e)
	}

	// On the storage machine itself, a bare path no place holds goes to the service.
	h.ThisMachine = "store"
	art.down = false
	got, _ = r.Resolve(ctx, h, []string{"/data/shared/work/report.md"})
	if e := got["/data/shared/work/report.md"]; e.Unavailable != nil || e.URL == "" {
		t.Fatalf("bare path on the storage machine: %+v", e)
	}
	// Elsewhere it is never sent: a bare path is this machine's.
	h.ThisMachine = "laptop"
	art.asked = nil
	got, _ = r.Resolve(ctx, h, []string{"/data/shared/work/x.md"})
	if len(art.asked) != 0 || got["/data/shared/work/x.md"].Unavailable == nil {
		t.Fatalf("a bare path on another machine went to the service: %v %+v", art.asked, got)
	}
}

// A cited range comes back as a bounded preview with those lines marked, and the record shows
// them numbered before the file; an image's preview is Files' raw route.
func TestACitedRangeIsPreviewedAndMarked(t *testing.T) {
	var lines []string
	for i := 1; i <= 60; i++ {
		lines = append(lines, "line "+strconv.Itoa(i))
	}
	home := tree(t, map[string]string{"src/a.go": strings.Join(lines, "\n") + "\n", "img/shot.png": "\x89PNG", "short.md": "# Hi\n\nthere\n"})
	t.Setenv("HOME", home.Path)
	h := moduletest.Start(t, &mod{})
	r := pathRef(t, h)
	ctx := context.Background()
	got, err := r.Resolve(ctx, h, []string{"~/src/a.go#L20-40", "~/src/a.go", "~/img/shot.png", "~/short.md#L3"})
	if err != nil {
		t.Fatal(err)
	}
	p := got["~/src/a.go#L20-40"].Preview
	if p == nil || p.Start != 18 || p.Lines[0] != "line 18" || p.MarkStart != 20 || p.MarkEnd != 40 || len(p.Lines) != 2+12 || !p.Truncated {
		t.Fatalf("cited range: %+v", p)
	}
	if p := got["~/src/a.go"].Preview; p == nil || p.Start != 1 || len(p.Lines) != 8 || p.MarkStart != 0 || !p.Truncated {
		t.Fatalf("no range: %+v", p)
	}
	if p := got["~/img/shot.png"].Preview; p == nil || p.Kind != "image" || !strings.HasPrefix(p.Image, "/api/m/files/raw?") {
		t.Fatalf("image: %+v", p)
	}
	if p := got["~/short.md#L3"].Preview; p == nil || p.Start != 1 || p.MarkStart != 3 || p.Truncated {
		t.Fatalf("short file: %+v", p)
	}
	rec, err := r.Record(ctx, h, "~/src/a.go#L20-22")
	if err != nil || !strings.Contains(rec.Body, "▌ 20  line 20") || !strings.Contains(rec.Body, "  23  line 23") || !strings.Contains(rec.Body, "**The file**") {
		t.Fatalf("record: %v\n%s", err, rec.Body)
	}
	// The range is not part of the file: an out-of-range id is the same file.
	if _, _, end := module.LineRange("~/a.md#L5-3"); end != 0 {
		t.Fatal("a backwards range was read")
	}
}

// On the storage machine, a path written with this machine's name and held by a Files place is
// read from the place, as the bare path is, even when the service says it has no such file
// (Studio Lead, 1 Dec: the machine-qualified path came back null while the bare one resolved).
func TestThisMachinePathInAPlaceIsReadFromThePlace(t *testing.T) {
	home := tree(t, map[string]string{"work/plan.md": "# Plan\nline two", "work/sub/": ""})
	t.Setenv("HOME", home.Path)
	h := moduletest.Start(t, &mod{runner: &fakeRunner{reply: func(string, []string, []byte) runResult { return runResult{code: 2} }}})
	h.MachineList = "store=st, laptop"
	h.ThisMachine = "store"
	art := &fakeArtifacts{machine: "store", notFoundOutside: true}
	h.ArtifactService = art
	r := pathRef(t, h)
	ctx := context.Background()
	file := "store:" + home.Path + "/work/plan.md"
	ranged := file + "#L1-1"
	folder := "store:" + home.Path + "/work/sub"
	stored := "st:/data/shared/work/report.md"
	got, err := r.Resolve(ctx, h, []string{file, ranged, folder, stored})
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range []string{file, ranged, folder} {
		e, ok := got[id]
		if !ok || e.Unavailable != nil {
			t.Fatalf("%s: a this-machine path in a place: %+v (resolved %v)", id, e, ok)
		}
		if !strings.HasPrefix(e.ChipLabel, "store:") {
			t.Errorf("%s: chip %q lacks the machine", id, e.ChipLabel)
		}
	}
	if len(art.asked) != 1 || art.asked[0] != "/data/shared/work/report.md" {
		t.Errorf("only the path no place holds goes to the service; asked %v", art.asked)
	}
	if e := got[stored]; e.Unavailable != nil || e.URL == "" {
		t.Fatalf("a stored file on this machine: %+v", e)
	}
}
