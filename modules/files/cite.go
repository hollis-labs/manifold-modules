package files

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

// Cite: a path in some text ("~/dev/app/main.go", "/srv/notes/plan.md", "remote:box/src/a.go",
// "worker-2:/srv/notes/plan.md") as a reference (kind "path"). A path that names its machine is
// read on this machine only when the machine settings say it is this one, through a remote place
// on that machine otherwise, and never when the machine is unknown. It is looked up through the same checks as every other access:
// a path outside every place is not read (the card says so), a file that looks like a
// credential is refused, and nothing is written. Opening one shows it in Files.

const pathKind = "path"

// citePath is what a path reference may look like: absolute, from home, on a remote place, or
// absolute on a named machine.
var citePath = regexp.MustCompile(`^(/|~/|remote:[a-z0-9][a-z0-9-]{0,39}/|[A-Za-z0-9][A-Za-z0-9._-]{0,62}:/)[^\x00\n]*$`)

// citeText bounds the text a path's record shows.
const citeText = 64 << 10

func (m *mod) refs() []module.RefKind {
	return []module.RefKind{{
		Kind: pathKind, Label: "File path", ID: citePath,
		Resolve: func(ctx context.Context, _ module.Host, ids []string) (map[string]module.RefEntity, error) {
			out := map[string]module.RefEntity{}
			for _, id := range ids {
				e, err := m.citePath(ctx, id, false)
				if err == nil {
					out[id] = e
				}
			}
			return out, nil
		},
		Record: func(ctx context.Context, _ module.Host, id string) (module.RefEntity, error) {
			return m.citePath(ctx, id, true)
		},
	}}
}

// placeOf finds the place a path on this machine lies in (the deepest one) and the path
// within it.
func (m *mod) placeOf(ctx context.Context, abs string) (Place, string, bool) {
	ps, err := m.st.list(ctx)
	if err != nil {
		return Place{}, "", false
	}
	var best Place
	var rel string
	found := false
	for _, p := range ps {
		root := filepath.Clean(p.Path)
		r, err := filepath.Rel(root, abs)
		if err != nil || !filepath.IsLocal(r) && r != "." {
			continue
		}
		if !found || len(root) > len(filepath.Clean(best.Path)) {
			best, rel, found = p, filepath.ToSlash(r), true
		}
	}
	if rel == "." {
		rel = ""
	}
	return best, rel, found
}

func (m *mod) citePath(ctx context.Context, id string, full bool) (module.RefEntity, error) {
	if strings.HasPrefix(id, remotePrefix) && !strings.HasPrefix(id, remotePrefix+"/") {
		return m.citeRemote(ctx, id, full)
	}
	if machine, abs, ok := splitMachine(id); ok {
		return m.citeOnMachine(ctx, id, machine, abs, full)
	}
	ms := module.MachinesOf(m.h)
	e, err := m.citeLocal(ctx, id, id, full)
	// A path on this machine that no place holds, when this is the storage machine: the
	// artifacts service may serve it.
	if err == nil && e.Unavailable != nil && e.Unavailable.Reason == module.RefOutside && strings.HasPrefix(id, "/") {
		if a := module.ArtifactsOf(m.h); a != nil && a.Machine() != "" && a.Machine() == ms.This() {
			if se, ok, serr := citeStored(ctx, a, "", id, full); ok {
				return se, serr
			}
		}
	}
	if err == nil {
		citeFields(&e, ms.This(), id)
	}
	return e, err
}

// citeStored asks the artifacts service about a path on its storage machine. ok is false when
// the service does not serve the path, so Files' own places are asked instead.
func citeStored(ctx context.Context, a module.Artifacts, machine, abs string, full bool) (e module.RefEntity, ok bool, err error) {
	r, rerr := a.Resolve(ctx, abs, "")
	switch {
	case rerr == nil:
		e = r.Entity(a.Machine(), full)
		if machine != "" {
			e.ChipLabel = machine + ":" + e.ChipLabel
		}
		return e, true, nil
	case errors.Is(rerr, module.ErrRefNotFound):
		return module.RefEntity{}, true, module.ErrRefNotFound
	case errors.Is(rerr, module.ErrNotServed):
		return module.RefEntity{}, false, nil
	}
	return module.Unavailable(path.Base(abs), module.RefUnreachable, rerr.Error()+". Try again in a moment.",
		module.RefField{Label: "Machine", Value: a.Machine()}, module.RefField{Label: "Path", Value: abs, Mono: true}), true, nil
}

// splitMachine reads "<machine>:/absolute/path".
func splitMachine(id string) (machine, abs string, ok bool) {
	i := strings.Index(id, ":/")
	if i <= 0 || !module.MachineName.MatchString(id[:i]) {
		return "", "", false
	}
	return id[:i], id[i+1:], true
}

// citeOnMachine reads a path on a named machine: here when it is this machine, through the
// deepest remote place on that machine that holds it otherwise.
func (m *mod) citeOnMachine(ctx context.Context, id, machine, abs string, full bool) (module.RefEntity, error) {
	ms := module.MachinesOf(m.h)
	abs = path.Clean(abs)
	name := path.Base(abs)
	where := module.RefField{Label: "Path", Value: id, Mono: true}
	canon, known := ms.Lookup(machine)
	if !known {
		return module.Unavailable(machine+":"+name, module.RefUnsupported,
			"Cite does not know the machine "+machine+", so it is not looked for here or anywhere else. The surface.machines setting lists the machines.", where), nil
	}
	if a := module.ArtifactsOf(m.h); a != nil && a.Machine() != "" && canon == a.Machine() {
		if e, ok, err := citeStored(ctx, a, canon, abs, full); ok {
			return e, err
		}
	}
	var e module.RefEntity
	var err error
	if canon == ms.This() {
		e, err = m.citeLocal(ctx, id, abs, full)
	} else {
		rid, rel, ok := m.remoteOn(ms, canon, abs)
		if !ok {
			return module.Unavailable(canon+":"+name, module.RefOutside,
				"No Files place on "+canon+" holds this path. Add a remote folder there (the files.remotes setting) to preview and open it.",
				module.RefField{Label: "Machine", Value: canon}, module.RefField{Label: "Path", Value: abs, Mono: true}), nil
		}
		e, err = m.citeRemote(ctx, remotePrefix+rid+"/"+rel, full)
	}
	if err != nil {
		return e, err
	}
	citeFields(&e, canon, abs)
	e.ChipLabel = canon + ":" + e.ChipLabel
	return e, nil
}

// remoteOn finds the deepest remote place on a machine whose folder holds abs. A remote's host
// is its machine when the machine settings know the host (or its user@host's host) by that name.
func (m *mod) remoteOn(ms module.Machines, machine, abs string) (id, rel string, ok bool) {
	rs, err := parseRemotes(m.h.Config().String("remotes"))
	if err != nil {
		return "", "", false
	}
	best := -1
	for _, r := range rs {
		host := r.Host
		if i := strings.LastIndex(host, "@"); i >= 0 {
			host = host[i+1:]
		}
		if c, known := ms.Lookup(host); !known || c != machine || !strings.HasPrefix(r.Path, "/") {
			continue
		}
		root := path.Clean(r.Path)
		var within string
		switch {
		case abs == root:
			within = ""
		case strings.HasPrefix(abs, strings.TrimSuffix(root, "/")+"/"):
			within = strings.TrimPrefix(abs, strings.TrimSuffix(root, "/")+"/")
		default:
			continue
		}
		if len(root) > best {
			best, id, rel, ok = len(root), r.ID, within, true
		}
	}
	return id, rel, ok
}

// citeFields says which machine and full path a reference is, ahead of the rest of what is
// known: the chip's label is short, the card keeps the whole identity.
func citeFields(e *module.RefEntity, machine, shown string) {
	if e.Unavailable != nil {
		return
	}
	var out []module.RefField
	if machine != "" {
		out = append(out, module.RefField{Label: "Machine", Value: machine})
	}
	out = append(out, module.RefField{Label: "Path", Value: shown, Mono: true})
	for _, f := range e.Fields {
		if f.Label != "Path" && f.Label != "Place" {
			out = append(out, f)
		}
	}
	e.Fields = out
}

// citeLocal reads a path on this machine (id is the reference as cited, for the card).
func (m *mod) citeLocal(ctx context.Context, id, abs string, full bool) (module.RefEntity, error) {
	if strings.HasPrefix(abs, "~/") {
		home, err := os.UserHomeDir()
		if err != nil {
			return module.RefEntity{}, module.ErrRefNotFound
		}
		abs = filepath.Join(home, abs[2:])
	}
	abs = filepath.Clean(abs)
	name := filepath.Base(abs)
	where := module.RefField{Label: "Path", Value: id, Mono: true}
	p, rel, ok := m.placeOf(ctx, abs)
	if !ok {
		return module.Unavailable(name, module.RefOutside,
			"Files reaches only its places. Add a place that holds this path to preview and open it.", where), nil
	}
	l, err := m.at(ctx, p.ID, rel, true)
	if err != nil {
		return citeFailure(name, err, where)
	}
	fi, err := os.Stat(l.Abs)
	if err != nil {
		return citeFailure(name, err, where)
	}
	e := fileEntity(name, p, l.Rel, fi.IsDir(), fi.Size(), fi.ModTime())
	if full && !fi.IsDir() {
		if t, err := readText(l, 0, 0, min(previewLimit(m.h), citeText)); err == nil {
			e.Body = fence(l.Rel, t.Text, t.Truncated)
		} else {
			e.Body = "This file cannot be shown as text here. Open it in Files."
		}
	}
	return e, nil
}

func (m *mod) citeRemote(ctx context.Context, id string, full bool) (module.RefEntity, error) {
	place, rel, _ := strings.Cut(id, "/")
	name := path.Base(rel)
	where := module.RefField{Label: "Path", Value: id, Mono: true}
	r, err := m.remote(place)
	if err != nil {
		return unknownRemote(name, place, where)
	}
	st, err := r.stat(ctx, rel, true)
	if err == nil && st.Kind == 'm' {
		return module.RefEntity{}, module.ErrRefNotFound
	}
	if err != nil {
		return citeFailure(name, err, where)
	}
	e := fileEntity(path.Base(st.Rel), r.cfg.place(), st.Rel, st.Kind == 'd', st.Size, time.Time{})
	if full && st.Kind == 'f' {
		if t, err := r.readText(ctx, st.Rel, 0, 0, min(previewLimit(m.h), citeText)); err == nil {
			e.Body = fence(st.Rel, t.Text, t.Truncated)
		} else {
			e.Body = "This file cannot be shown as text here. Open it in Files."
		}
	}
	return e, nil
}

// unknownRemote answers a path on a remote place Files does not have: an answer about the
// reference, not a failed lookup.
func unknownRemote(name, place string, where module.RefField) (module.RefEntity, error) {
	return module.Unavailable(name, module.RefOutside,
		"There is no remote place "+strings.TrimPrefix(place, remotePrefix)+" in Files. The files.remotes setting lists them.", where), nil
}

// citeFailure says why a path in a place could not be read: missing is "not found"; the rest
// are each their own answer, so the card never says "not found" for a file that is there.
func citeFailure(name string, err error, where module.RefField) (module.RefEntity, error) {
	switch {
	case errors.Is(err, errNotFound), errors.Is(err, fs.ErrNotExist):
		return module.RefEntity{}, module.ErrRefNotFound
	case errors.Is(err, errSensitive):
		return module.Unavailable(name, module.RefRefused,
			"Files does not read this file: it looks like a credential.", where), nil
	case errors.Is(err, errOutside):
		return module.Unavailable(name, module.RefOutside,
			"It leads out of its Files place through a link, so Files does not read it.", where), nil
	case errors.Is(err, fs.ErrPermission):
		return module.Unavailable(name, module.RefUnreadable,
			"It is there, but this app is not allowed to read it.", where), nil
	case errors.Is(err, errRemote):
		return module.Unavailable(name, module.RefUnreachable,
			"The machine that holds it did not answer ("+err.Error()+"). Try again in a moment.", where), nil
	}
	return module.Unavailable(name, module.RefUnreadable, "It could not be read: "+err.Error(), where), nil
}

func fileEntity(name string, p Place, rel string, dir bool, size int64, mod time.Time) module.RefEntity {
	what := "File"
	if dir {
		what = "Folder"
	}
	e := module.RefEntity{
		Title: name, Subtitle: what + " in " + p.Name, ChipLabel: name,
		Open: &module.RefOpen{Command: "files.open", Args: map[string]any{"place": p.ID, "path": rel}},
	}
	e.Fields = append(e.Fields, module.RefField{Label: "Place", Value: p.Name}, module.RefField{Label: "Path", Value: rel, Mono: true})
	if !dir {
		e.Fields = append(e.Fields, module.RefField{Label: "Size", Value: humanSize(size)})
	}
	if !mod.IsZero() {
		e.UpdatedAt = mod.UTC().Format(time.RFC3339)
	}
	return e
}

// fence shows a file's text: Markdown as it is, anything else in a code block.
func fence(rel, text string, cut bool) string {
	ext := strings.TrimPrefix(strings.ToLower(path.Ext(rel)), ".")
	out := text
	if ext != "md" && ext != "markdown" {
		ticks := "```"
		for strings.Contains(text, ticks) {
			ticks += "`"
		}
		out = ticks + ext + "\n" + strings.TrimRight(text, "\n") + "\n" + ticks
	}
	if cut {
		out += "\n\n…(the rest is in Files)"
	}
	return out
}

func humanSize(n int64) string {
	switch {
	case n < 1<<10:
		return fmt.Sprintf("%d B", n)
	case n < 1<<20:
		return fmt.Sprintf("%.1f KB", float64(n)/(1<<10))
	case n < 1<<30:
		return fmt.Sprintf("%.1f MB", float64(n)/(1<<20))
	}
	return fmt.Sprintf("%.1f GB", float64(n)/(1<<30))
}
