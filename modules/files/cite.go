package files

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

// Cite: a path in some text ("~/dev/app/main.go", "/srv/notes/plan.md", "remote:box/src/a.go",
// "box-2:/data/notes/plan.md") as a reference (kind "path"). A path that names its machine is
// read on this machine only when the machine settings say it is this one, through a remote place
// on that machine otherwise, and never when the machine is unknown. It is looked up through the same checks as every other access:
// a path outside every place is not read (the card says so), a file that looks like a
// credential is refused, and nothing is written. Opening one shows it in Files.

const pathKind = "path"

// citePath is what a path reference may look like: absolute, from home, on a remote place, or
// absolute on a named machine (whose path does not start "//", so a URL is not a machine path).
var citePath = regexp.MustCompile(`^(/|~/|remote:[a-z0-9][a-z0-9-]{0,39}/|[A-Za-z0-9][A-Za-z0-9._-]{0,62}:/([^/\x00\n]|$))[^\x00\n]*$`)

// citeLines is a path written with its cited lines after a colon, as agents write them
// ("main.go:12", "main.go:12-20", "main.go:12:4"), which the reference id carries as "#L12-20".
var citeLines = regexp.MustCompile(`^(.+?):(\d{1,6})(?:-(\d{1,6})|:\d{1,4})?$`)

// parseCitePath reads a written path reference, its cited lines as the id carries them.
func parseCitePath(ref, _ string) (string, bool) {
	if !(strings.HasPrefix(ref, "/") || strings.HasPrefix(ref, "~/") || strings.HasPrefix(ref, "remote:") ||
		(!strings.Contains(ref, "://") && citePath.MatchString(ref))) {
		return ref, false
	}
	m := citeLines.FindStringSubmatch(ref)
	if m == nil || !strings.Contains(m[1], "/") {
		return ref, true
	}
	if m[3] != "" && m[3] != m[2] {
		return m[1] + "#L" + m[2] + "-" + m[3], true
	}
	return m[1] + "#L" + m[2], true
}

// citeText bounds the text a path's record shows.
const citeText = 64 << 10

func (m *mod) refs() []module.RefKind {
	return []module.RefKind{{
		Parse: parseCitePath,
		Kind:  pathKind, Label: "File path", ID: citePath,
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
	ps, err := m.places(ctx)
	if err != nil {
		return Place{}, "", false
	}
	var best Place
	var rel string
	found := false
	for _, p := range ps {
		if p.Remote {
			continue
		}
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
	id, from, to := module.LineRange(id)
	ask := citeAsk{full: full, from: from, to: to}
	if strings.HasPrefix(id, remotePrefix) && !strings.HasPrefix(id, remotePrefix+"/") {
		return m.citeRemote(ctx, id, ask)
	}
	if machine, abs, ok := splitMachine(id); ok {
		return m.citeOnMachine(ctx, id, machine, abs, ask)
	}
	ms := module.MachinesOf(m.h)
	e, err := m.citeLocal(ctx, id, id, ask)
	// A path on this machine that no place holds, when this is the storage machine: the
	// artifacts service may serve it.
	if err == nil && e.Unavailable != nil && e.Unavailable.Reason == module.RefOutside && strings.HasPrefix(id, "/") {
		if a := module.ArtifactsOf(m.h); a != nil && a.Machine() != "" && a.Machine() == ms.This() {
			if se, ok, serr := citeStored(ctx, a, "", id, ask); ok {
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
func citeStored(ctx context.Context, a module.Artifacts, machine, abs string, ask citeAsk) (e module.RefEntity, ok bool, err error) {
	r, rerr := a.Resolve(ctx, abs, ask.lines())
	switch {
	case rerr == nil:
		e = r.Entity(a.Machine(), ask.full)
		if p := e.Preview; p != nil && p.Kind == "text" {
			if ask.from > 0 {
				p.MarkStart, p.MarkEnd = ask.from, ask.to
			}
			switch {
			case ask.full && ask.from > 0:
				// The service sent the cited window only: show it, and where the rest is.
				e.Body = citedBlock(p) + "\n\n[Open the whole file](" + r.URL + ")"
			case !ask.full:
				ask.clip(p)
			}
		}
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
func (m *mod) citeOnMachine(ctx context.Context, id, machine, abs string, ask citeAsk) (module.RefEntity, error) {
	ms := module.MachinesOf(m.h)
	abs = path.Clean(abs)
	name := path.Base(abs)
	where := module.RefField{Label: "Path", Value: id, Mono: true}
	canon, known := ms.Lookup(machine)
	if !known {
		return module.Unavailable(machine+":"+name, module.RefUnsupported,
			"Cite does not know the machine "+machine+", so it is not looked for here or anywhere else. The Cite config file lists the machines.", where), nil
	}
	stored := func() (module.RefEntity, bool, error) {
		if a := module.ArtifactsOf(m.h); a != nil && a.Machine() != "" && canon == a.Machine() {
			return citeStored(ctx, a, canon, abs, ask)
		}
		return module.RefEntity{}, false, nil
	}
	var e module.RefEntity
	var err error
	if canon == ms.This() {
		// This machine's path is read as a bare one is: Files' places first, and the artifacts
		// service only for a path no place holds. Asking the service first lost a file in a
		// place when the service answered "not found" for it.
		e, err = m.citeLocal(ctx, id, abs, ask)
		if err == nil && e.Unavailable != nil && e.Unavailable.Reason == module.RefOutside {
			if se, ok, serr := stored(); ok {
				return se, serr
			}
		}
	} else {
		if se, ok, serr := stored(); ok {
			return se, serr
		}
		rid, rel, ok := m.remoteOn(ctx, ms, canon, abs)
		if !ok {
			return module.Unavailable(canon+":"+name, module.RefOutside,
				"No Files place on "+canon+" holds this path. Add a remote folder there (Settings -> Places or files.remotes) to preview and open it.",
				module.RefField{Label: "Machine", Value: canon}, module.RefField{Label: "Path", Value: abs, Mono: true}), nil
		}
		e, err = m.citeRemote(ctx, remotePrefix+strings.TrimPrefix(rid, remotePrefix)+"/"+rel, ask)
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
func (m *mod) remoteOn(ctx context.Context, ms module.Machines, machine, abs string) (id, rel string, ok bool) {
	ps, err := m.places(ctx)
	if err != nil {
		return "", "", false
	}
	best := -1
	for _, p := range ps {
		if !p.Remote {
			continue
		}
		host := p.Host
		if i := strings.LastIndex(host, "@"); i >= 0 {
			host = host[i+1:]
		}
		if c, known := ms.Lookup(host); !known || c != machine || !strings.HasPrefix(p.Path, "/") {
			continue
		}
		root := path.Clean(p.Path)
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
			best, id, rel, ok = len(root), p.ID, within, true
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
func (m *mod) citeLocal(ctx context.Context, id, abs string, ask citeAsk) (module.RefEntity, error) {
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
	if fi.IsDir() {
		return e, nil
	}
	if isImage(l.Rel) {
		e.Preview = imagePreview(p.ID, l.Rel)
	} else if off, n := ask.window(); n > 0 || ask.full {
		if t, err := readText(l, off, n, min(previewLimit(m.h), citeText)); err == nil {
			e.Preview = ask.text(t)
		}
	}
	if ask.full {
		e.Body = m.citeBody(e.Preview, l.Rel, func() (Text, error) {
			return readText(l, 0, 0, min(previewLimit(m.h), citeText))
		})
	}
	return e, nil
}

func (m *mod) citeRemote(ctx context.Context, id string, ask citeAsk) (module.RefEntity, error) {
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
	if st.Kind != 'f' {
		return e, nil
	}
	if isImage(st.Rel) {
		e.Preview = imagePreview(r.cfg.place().ID, st.Rel)
	} else if ask.full {
		// Text over ssh only when the record is opened: a preview of every chip would be a
		// connection each.
		off, n := ask.window()
		if t, err := r.readText(ctx, st.Rel, off, n, min(previewLimit(m.h), citeText)); err == nil {
			e.Preview = ask.text(t)
		}
	}
	if ask.full {
		e.Body = m.citeBody(e.Preview, st.Rel, func() (Text, error) {
			return r.readText(ctx, st.Rel, 0, 0, min(previewLimit(m.h), citeText))
		})
	}
	return e, nil
}

// citeAsk is what a lookup wants: the record (full) or the preview, and the cited lines.
type citeAsk struct {
	full     bool
	from, to int
}

const (
	// previewLines is how many lines a card shows when no lines were cited.
	previewLines = 8
	// citedLines bounds the cited lines a card shows; citedContext is the lines shown before
	// them on the card (after them too in the record).
	citedLines   = 12
	citedContext = 2
	// recordCited bounds the cited lines the record shows.
	recordCited = 400
)

// window is the lines to read: the cited ones with a little before (and in the record after),
// or the first few. n == 0 reads nothing.
func (a citeAsk) window() (offset, n int) {
	if a.from == 0 {
		if a.full {
			return 0, 0
		}
		return 1, previewLines
	}
	off := max(1, a.from-citedContext)
	cited := min(a.to-a.from+1, citedLines)
	if a.full {
		cited = min(a.to-a.from+1, recordCited) + citedContext
	}
	return off, a.from - off + cited
}

// lines is the range for the artifacts service: what window reads, as "a-b".
func (a citeAsk) lines() string {
	if a.from == 0 {
		return ""
	}
	off, n := a.window()
	return fmt.Sprintf("%d-%d", off, off+n-1)
}

// text is the preview of what was read.
func (a citeAsk) text(t Text) *module.RefPreview {
	lines := strings.Split(strings.TrimSuffix(t.Text, "\n"), "\n")
	if t.Text == "" {
		lines = nil
	}
	p := &module.RefPreview{Kind: "text", Lines: lines, Start: max(1, t.StartLine), Truncated: t.Truncated || t.StartLine > 1,
		ReadAt: time.Now().UTC().Format(time.RFC3339)}
	if a.from > 0 {
		p.MarkStart, p.MarkEnd = a.from, a.to
		if a.to-a.from+1 > len(lines) {
			p.Truncated = true
		}
	}
	return p
}

// clip bounds a preview the service gave to what a card shows.
func (a citeAsk) clip(p *module.RefPreview) {
	_, n := a.window()
	if len(p.Lines) > n {
		p.Lines, p.Truncated = p.Lines[:n], true
	}
}

func isImage(rel string) bool {
	switch strings.ToLower(path.Ext(rel)) {
	case ".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg":
		return true
	}
	return false
}

// imagePreview loads an image in a place through Files' own raw route.
func imagePreview(place, rel string) *module.RefPreview {
	u := "/api/m/files/raw?" + url.Values{"place": {place}, "path": {rel}}.Encode()
	return &module.RefPreview{Kind: "image", Image: u, Full: u, ReadAt: time.Now().UTC().Format(time.RFC3339)}
}

// citedBlock is the cited lines, numbered, the cited ones marked: for the record.
func citedBlock(p *module.RefPreview) string {
	var b strings.Builder
	width := len(strconv.Itoa(p.Start + len(p.Lines)))
	fmt.Fprintf(&b, "**Cited: line %d", p.MarkStart)
	if p.MarkEnd > p.MarkStart {
		fmt.Fprintf(&b, " to %d", p.MarkEnd)
	}
	b.WriteString("**\n\n")
	ticks := "```"
	for _, l := range p.Lines {
		for strings.Contains(l, ticks) {
			ticks += "`"
		}
	}
	b.WriteString(ticks + "\n")
	for i, l := range p.Lines {
		n := p.Start + i
		mark := " "
		if n >= p.MarkStart && n <= p.MarkEnd {
			mark = "▌"
		}
		fmt.Fprintf(&b, "%s %*d  %s\n", mark, width, n, l)
	}
	b.WriteString(ticks)
	return b.String()
}

// citeBody is a file's record: the cited lines first when there are any, then the file's text
// (or its image).
func (m *mod) citeBody(p *module.RefPreview, rel string, whole func() (Text, error)) string {
	if p != nil && p.Kind == "image" {
		return fmt.Sprintf("![%s](%s)\n\n[Full size](%s)", path.Base(rel), p.Image, p.Full)
	}
	var b strings.Builder
	if p != nil && p.MarkStart > 0 {
		b.WriteString(citedBlock(p) + "\n\n**The file**\n\n")
	}
	if t, err := whole(); err == nil {
		b.WriteString(fence(rel, t.Text, t.Truncated))
	} else {
		b.WriteString("This file cannot be shown as text here. Open it in Files.")
	}
	return b.String()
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
		e.Download = "/api/m/files/raw?" + url.Values{"place": {p.ID}, "path": {rel}, "download": {"1"}}.Encode()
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
