package files

import (
	"context"
	"path/filepath"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module/moduletest"
)

// A dry run says what would be sent and where, and sends nothing; the publish sends the bytes
// with where they came from and answers where they went. Remote files come over the host.
func TestPublishSaysWhatAndWhereThenSends(t *testing.T) {
	home := tree(t, map[string]string{"work/My Report ü.md": "# Report\n"})
	t.Setenv("HOME", home.Path)
	f := &fakeRunner{reply: func(op string, args []string, _ []byte) runResult {
		switch op {
		case "stat":
			return runResult{out: []byte("f\t5\t0\t/srv/box/" + args[0])}
		case "raw":
			return runResult{out: []byte("hello")}
		}
		return runResult{code: 2}
	}}
	m := &mod{runner: f}
	h := moduletest.Start(t, m)
	ctx := context.Background()
	if err := h.Settings.Set(ctx, "remotes", `[{"id":"box","label":"box","host":"me@w2","path":"/srv/box"}]`); err != nil {
		t.Fatal(err)
	}
	h.MachineList, h.ThisMachine = "laptop, worker-2=w2", "laptop"

	if _, err := m.publish(ctx, "home", "work/My Report ü.md", true, "2026-11-30"); err == nil || !strings.Contains(err.Error(), "artifacts_url") {
		t.Fatalf("no service: %v", err)
	}
	art := &fakeArtifacts{}
	h.ArtifactService = art
	if _, err := m.publish(ctx, "home", "work/My Report ü.md", true, "2026-11-30"); err == nil || !strings.Contains(err.Error(), "token") {
		t.Fatalf("no seat: %v", err)
	}
	art.seat = "desk"
	got, err := m.publish(ctx, "home", "work/My Report ü.md", true, "2026-11-30")
	if err != nil {
		t.Fatal(err)
	}
	plan := got.(PublishPlan)
	abs := filepath.Join(home.Path, "work", "My Report ü.md")
	if plan.Source != "laptop:"+abs || plan.Artifact != "seat/desk/2026-11-30-my-report" || plan.Filename != "My Report -.md" || plan.Size != 9 {
		t.Fatalf("plan: %+v", plan)
	}
	if len(art.published) != 0 {
		t.Fatal("a dry run sent the file")
	}
	got, err = m.publish(ctx, "home", "work/My Report ü.md", false, "2026-11-30")
	if err != nil {
		t.Fatal(err)
	}
	res := got.(PublishResult)
	if len(art.published) != 1 || string(art.published[0].Body) != "# Report\n" || art.published[0].SourceHost != "laptop" || art.published[0].SourcePath != abs || !strings.HasPrefix(res.Published.URL, "https://") {
		t.Fatalf("published: %+v %+v", art.published, res)
	}

	got, err = m.publish(ctx, "remote:box", "out/report.md", false, "2026-11-30")
	if err != nil {
		t.Fatal(err)
	}
	res = got.(PublishResult)
	if res.Source != "worker-2:/srv/box/out/report.md" || string(art.published[1].Body) != "hello" {
		t.Fatalf("remote: %+v %q", res, art.published[1].Body)
	}
	if _, err := m.publish(ctx, "home", "work", true, "2026-11-30"); err == nil {
		t.Fatal("a folder was planned")
	}
}
