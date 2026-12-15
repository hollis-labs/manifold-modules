package files

import (
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"path"
	"regexp"
	"strings"

	"github.com/hollis-labs/surface/module"
)

// Publishing a file to the artifacts service (module.ArtifactsOf): the owner's "Publish to
// artifacts" on a file in a place, here or on a remote place. A dry run says exactly what would
// be sent and where, and nothing is sent until the owner confirms it; the answer is where the
// file now is. One regular file, at most remoteRawLimit bytes.

// PublishPlan is what a publish sends and where: the dry run's answer, shown before it runs.
type PublishPlan struct {
	// Source is the file as a reference: "<machine>:<absolute path>", or the path alone when
	// the machine settings do not name this machine.
	Source   string `json:"source"`
	Machine  string `json:"machine,omitempty"`
	Path     string `json:"path"`
	Filename string `json:"filename"`
	Size     int64  `json:"size"`
	// Target says where it goes: the service, the seat, and the artifact it becomes.
	Service string `json:"service"`
	Seat    string `json:"seat"`
	Slug    string `json:"slug"`
	// Artifact is the id it will have, today's version of the seat's artifact with that slug.
	Artifact string `json:"artifact"`
}

// PublishResult is the plan and where the file went.
type PublishResult struct {
	PublishPlan
	Published module.Published `json:"published"`
}

var (
	slugBad     = regexp.MustCompile(`[^a-z0-9]+`)
	fileNameBad = regexp.MustCompile(`[^A-Za-z0-9._ +()@,-]+`)
)

func publishSlug(name string) string {
	s := strings.TrimSuffix(name, path.Ext(name))
	s = strings.Trim(slugBad.ReplaceAllString(strings.ToLower(s), "-"), "-")
	if len(s) > 60 {
		s = strings.TrimRight(s[:60], "-")
	}
	if s == "" {
		s = "file"
	}
	return s
}

// publishName is the file name the service takes: its own characters, the rest as "-".
func publishName(name string) string {
	n := strings.Trim(fileNameBad.ReplaceAllString(name, "-"), "-. ")
	if n == "" {
		return "file"
	}
	return n
}

// publish plans (dryRun) or runs the publish of place/rel.
func (m *mod) publish(ctx context.Context, place, rel string, dryRun bool, today string) (any, error) {
	a := module.ArtifactsOf(m.h)
	if a == nil {
		return nil, errors.New("no artifacts service is configured (artifacts_url in the Cite config file)")
	}
	seat := a.Seat()
	if seat == "" {
		return nil, errors.New("this app has no seat token for the artifacts service (the surface.artifacts_token_file setting)")
	}
	ms := module.MachinesOf(m.h)
	plan := PublishPlan{Service: a.URL(), Seat: seat}
	var read func() ([]byte, error)
	if m.isRemotePlace(ctx, place) {
		r, err := m.remote(place)
		if err != nil {
			return nil, err
		}
		st, err := r.stat(ctx, rel, true)
		if err != nil {
			return nil, err
		}
		if st.Kind != 'f' {
			return nil, fmt.Errorf("%s is not a file; only one file is published at a time", st.name())
		}
		host := r.cfg.Host
		if i := strings.LastIndex(host, "@"); i >= 0 {
			host = host[i+1:]
		}
		if c, ok := ms.Lookup(host); ok {
			host = c
		}
		plan.Machine, plan.Path, plan.Size = host, st.Abs, st.Size
		read = func() ([]byte, error) {
			_, b, err := r.raw(ctx, st.Rel)
			return b, err
		}
	} else {
		l, err := m.at(ctx, place, rel, true)
		if err != nil {
			return nil, err
		}
		fi, err := os.Stat(l.Abs)
		if err != nil {
			return nil, describe(err, l)
		}
		if !fi.Mode().IsRegular() {
			return nil, fmt.Errorf("%s is not a file; only one file is published at a time", l.name())
		}
		plan.Machine, plan.Path, plan.Size = ms.This(), l.Abs, fi.Size()
		read = func() ([]byte, error) {
			f, err := os.Open(l.Abs)
			if err != nil {
				return nil, describe(err, l)
			}
			defer func() { _ = f.Close() }()
			return io.ReadAll(io.LimitReader(f, remoteRawLimit+1))
		}
	}
	if plan.Size > remoteRawLimit {
		return nil, fmt.Errorf("%s is larger than %d MB, too large to publish from here", path.Base(plan.Path), remoteRawLimit>>20)
	}
	plan.Source = plan.Path
	if plan.Machine != "" {
		plan.Source = plan.Machine + ":" + plan.Path
	}
	plan.Filename = publishName(path.Base(plan.Path))
	plan.Slug = publishSlug(path.Base(plan.Path))
	plan.Artifact = "seat/" + seat + "/" + today + "-" + plan.Slug
	if dryRun {
		return plan, nil
	}
	body, err := read()
	if err != nil {
		return nil, err
	}
	if int64(len(body)) > remoteRawLimit {
		return nil, fmt.Errorf("%s grew past %d MB, too large to publish from here", path.Base(plan.Path), remoteRawLimit>>20)
	}
	pub, err := a.Publish(ctx, module.Publish{Filename: plan.Filename, Slug: plan.Slug, Title: path.Base(plan.Path),
		Note: "Published from " + plan.Source, SourceHost: plan.Machine, SourcePath: plan.Path, Body: body})
	if err != nil {
		return nil, err
	}
	return PublishResult{PublishPlan: plan, Published: pub}, nil
}
