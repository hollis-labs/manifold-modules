package notes

import (
	"context"
	"errors"
	"fmt"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

// placeTarget names an active core Place and optional relative subpath inside it.
type placeTarget struct {
	places  module.Places
	id      string
	subpath string
}

func (pt placeTarget) join(rel string) string {
	rel = strings.Trim(rel, "/")
	if pt.subpath == "" {
		return rel
	}
	if rel == "" {
		return pt.subpath
	}
	return pt.subpath + "/" + rel
}

func (pt placeTarget) strip(p string) (string, bool) {
	p = strings.Trim(path.Clean(strings.ReplaceAll(p, "\\", "/")), "/")
	if p == "." {
		p = ""
	}
	if pt.subpath == "" {
		return p, true
	}
	if p == pt.subpath {
		return "", true
	}
	prefix := pt.subpath + "/"
	if strings.HasPrefix(p, prefix) {
		return strings.TrimPrefix(p, prefix), true
	}
	return "", false
}

func (m *mod) placeTarget() (placeTarget, bool) {
	if m.h == nil {
		return placeTarget{}, false
	}
	pl, ok := module.PlacesOf(m.h)
	if !ok {
		return placeTarget{}, false
	}
	cfg := m.h.Config()
	if id := strings.TrimSpace(cfg.String("place")); id != "" {
		sub := strings.TrimSpace(cfg.String("folder"))
		if strings.HasPrefix(sub, "/") || strings.HasPrefix(sub, "~/") || strings.HasPrefix(sub, "place:") {
			sub = ""
		}
		sub = cleanSubpath(sub)
		return placeTarget{places: pl, id: id, subpath: sub}, true
	}
	folder := strings.TrimSpace(cfg.String("folder"))
	if strings.HasPrefix(folder, "place:") {
		rest := strings.TrimPrefix(folder, "place:")
		id, sub, _ := strings.Cut(rest, "/")
		id = strings.TrimSpace(id)
		if id != "" {
			return placeTarget{places: pl, id: id, subpath: cleanSubpath(sub)}, true
		}
	}
	return placeTarget{}, false
}

func cleanSubpath(sub string) string {
	sub = strings.Trim(strings.ReplaceAll(strings.TrimSpace(sub), "\\", "/"), "/")
	if sub == "" || sub == "." {
		return ""
	}
	c := path.Clean(sub)
	if c == "." || c == ".." || strings.HasPrefix(c, "../") {
		return ""
	}
	return c
}

func (m *mod) folderLabel(ctx context.Context) string {
	if pt, ok := m.placeTarget(); ok {
		label := "place:" + pt.id
		if p, err := pt.places.Get(ctx, pt.id); err == nil {
			if p.Remote && p.Host != "" {
				label = p.Host + ":" + p.Path
			} else {
				label = p.Path
			}
		}
		if pt.subpath != "" {
			label = strings.TrimSuffix(label, "/") + "/" + pt.subpath
		}
		return label
	}
	root, _ := m.root()
	return root
}

const remoteListCacheTTL = 15 * time.Second

func (s *store) invalidateCache() {
	if s == nil {
		return
	}
	s.cacheMu.Lock()
	s.cacheKey = ""
	s.cacheAt = time.Time{}
	s.cacheList = nil
	s.cacheMu.Unlock()
}

func (s *store) cachedRemoteList(key string) ([]Note, bool) {
	s.cacheMu.Lock()
	defer s.cacheMu.Unlock()
	if s.cacheKey != key || s.cacheList == nil || time.Since(s.cacheAt) > remoteListCacheTTL {
		return nil, false
	}
	cp := make([]Note, len(s.cacheList))
	copy(cp, s.cacheList)
	return cp, true
}

func (s *store) storeRemoteList(key string, notes []Note) {
	cp := make([]Note, len(notes))
	copy(cp, notes)
	s.cacheMu.Lock()
	s.cacheKey = key
	s.cacheAt = time.Now()
	s.cacheList = cp
	s.cacheMu.Unlock()
}

func (s *store) listPlace(ctx context.Context, pt placeTarget, maxEntries int) ([]Note, error) {
	remote := false
	if pl, err := pt.places.Get(ctx, pt.id); err == nil {
		remote = pl.Remote
	}
	cacheKey := pt.id + "\x00" + pt.subpath
	if remote && maxEntries == 0 {
		if cached, ok := s.cachedRemoteList(cacheKey); ok {
			return cached, nil
		}
	}

	out := []Note{}
	visited := 0
	var walk func(relDir string, depth int) error
	walk = func(relDir string, depth int) error {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if depth > 12 {
			return nil
		}
		entries, err := pt.places.ReadDir(ctx, pt.id, pt.join(relDir), false)
		if err != nil {
			if depth == 0 && errors.Is(err, module.ErrPlaceNotFound) {
				return nil
			}
			return err
		}
		for _, e := range entries {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			visited++
			if maxEntries > 0 && visited > maxEntries {
				return nil
			}
			if e.Symlink || strings.HasPrefix(e.Name, ".") {
				continue
			}
			noteRel, ok := pt.strip(e.Path)
			if !ok || noteRel == "" {
				continue
			}
			if e.Dir {
				if werr := walk(noteRel, depth+1); werr != nil {
					return werr
				}
				continue
			}
			if !strings.EqualFold(filepath.Ext(e.Name), ".md") || e.Size > maxNote {
				continue
			}
			title := strings.TrimSuffix(e.Name, filepath.Ext(e.Name))
			if !remote {
				if head, _, rerr := pt.places.ReadFile(ctx, pt.id, e.Path, module.PlaceReadOptions{MaxBytes: 4096}); rerr == nil {
					title = titleOf(noteRel, head)
				}
			}
			out = append(out, Note{
				Path:     noteRel,
				Title:    title,
				Modified: e.Modified,
				Size:     e.Size,
			})
		}
		return nil
	}
	if err := walk("", 0); err != nil {
		return nil, err
	}
	// For remote places, hydrate "# Heading" titles in one Grep call instead of N ReadFile calls.
	if remote && len(out) > 0 {
		if gres, gerr := pt.places.Grep(ctx, pt.id, pt.subpath, module.PlaceGrepOptions{
			Query: "^# ",
			Regex: true,
			Glob:  "*.md",
			Limit: 1000,
		}); gerr == nil {
			titles := map[string]string{}
			for _, m := range gres.Matches {
				noteRel, ok := pt.strip(m.Path)
				if !ok || noteRel == "" {
					continue
				}
				if _, exists := titles[noteRel]; exists {
					continue
				}
				if h := strings.TrimSpace(strings.TrimPrefix(m.Text, "#")); h != "" {
					titles[noteRel] = h
				}
			}
			for i := range out {
				if h, ok := titles[out[i].Path]; ok {
					out[i].Title = h
				}
			}
		}
	}
	sort.Slice(out, func(i, j int) bool {
		if out[i].Modified != out[j].Modified {
			return out[i].Modified > out[j].Modified
		}
		return out[i].Path < out[j].Path
	})
	if remote && maxEntries == 0 {
		s.storeRemoteList(cacheKey, out)
	}
	return out, nil
}

func (s *store) readPlace(ctx context.Context, pt placeTarget, p string) (Note, error) {
	rel, err := clean(p)
	if err != nil {
		return Note{}, err
	}
	target := pt.join(rel)
	info, err := pt.places.Stat(ctx, pt.id, target)
	if err != nil {
		if errors.Is(err, module.ErrPlaceNotFound) {
			return Note{}, fmt.Errorf("%w: %s", errNotFound, rel)
		}
		return Note{}, err
	}
	if info.Dir || info.Size > maxNote {
		return Note{}, fmt.Errorf("%s is not a note", rel)
	}
	b, trunc, err := pt.places.ReadFile(ctx, pt.id, target, module.PlaceReadOptions{MaxBytes: maxNote})
	if err != nil {
		if errors.Is(err, module.ErrPlaceNotFound) {
			return Note{}, fmt.Errorf("%w: %s", errNotFound, rel)
		}
		return Note{}, err
	}
	if trunc {
		return Note{}, fmt.Errorf("%s is not a note", rel)
	}
	return Note{
		Path:     rel,
		Title:    titleOf(rel, b),
		Text:     string(b),
		Rev:      rev(b),
		Modified: info.Modified,
		Size:     int64(len(b)),
	}, nil
}

func (s *store) writePlace(ctx context.Context, pt placeTarget, p, text, expect string, createOnly bool) (Note, error) {
	rel, err := clean(p)
	if err != nil {
		return Note{}, err
	}
	if len(text) > maxNote {
		return Note{}, errors.New("the text is too long for a note")
	}
	target := pt.join(rel)
	old, _, rerr := pt.places.ReadFile(ctx, pt.id, target, module.PlaceReadOptions{MaxBytes: maxNote})
	switch {
	case rerr == nil && createOnly:
		return Note{}, fmt.Errorf("%w: %s", errExists, rel)
	case rerr == nil && expect != "" && rev(old) != expect:
		return Note{}, errConflict
	case rerr != nil && !errors.Is(rerr, module.ErrPlaceNotFound):
		return Note{}, rerr
	case rerr != nil && expect != "":
		return Note{}, fmt.Errorf("%w: %s", errNotFound, rel)
	}
	if _, err := pt.places.WriteFile(ctx, pt.id, target, []byte(text), module.PlaceWriteOptions{CreateOnly: createOnly}); err != nil {
		if errors.Is(err, module.ErrPlaceExists) {
			return Note{}, fmt.Errorf("%w: %s", errExists, rel)
		}
		return Note{}, err
	}
	s.invalidateCache()
	return s.readPlace(ctx, pt, rel)
}

func (s *store) renamePlace(ctx context.Context, pt placeTarget, from, to string) (Note, error) {
	relFrom, err := clean(from)
	if err != nil {
		return Note{}, err
	}
	relTo, err := clean(to)
	if err != nil {
		return Note{}, err
	}
	src := pt.join(relFrom)
	dst := pt.join(relTo)
	if _, err := pt.places.Stat(ctx, pt.id, src); err != nil {
		if errors.Is(err, module.ErrPlaceNotFound) {
			return Note{}, fmt.Errorf("%w: %s", errNotFound, relFrom)
		}
		return Note{}, err
	}
	if _, err := pt.places.Stat(ctx, pt.id, dst); err == nil {
		return Note{}, fmt.Errorf("%w: %s", errExists, relTo)
	}
	if parentDir := path.Dir(dst); parentDir != "." && parentDir != "" {
		_ = pt.places.Mkdir(ctx, pt.id, parentDir)
	}
	if err := pt.places.Rename(ctx, pt.id, src, dst); err != nil {
		if errors.Is(err, module.ErrPlaceExists) {
			return Note{}, fmt.Errorf("%w: %s", errExists, relTo)
		}
		return Note{}, err
	}
	s.invalidateCache()
	return s.readPlace(ctx, pt, relTo)
}

func (s *store) removePlace(ctx context.Context, pt placeTarget, p string) (string, error) {
	rel, err := clean(p)
	if err != nil {
		return "", err
	}
	src := pt.join(rel)
	if _, err := pt.places.Stat(ctx, pt.id, src); err != nil {
		if errors.Is(err, module.ErrPlaceNotFound) {
			return "", fmt.Errorf("%w: %s", errNotFound, rel)
		}
		return "", err
	}
	trashRoot := pt.join(trashDir)
	_ = pt.places.Mkdir(ctx, pt.id, trashRoot)
	kept := time.Now().UTC().Format("20060102-150405") + "-" + strings.ReplaceAll(rel, "/", "__")
	if err := pt.places.Rename(ctx, pt.id, src, pt.join(trashDir+"/"+kept)); err != nil {
		return "", err
	}
	s.invalidateCache()
	return trashDir + "/" + kept, nil
}

func (s *store) searchPlace(ctx context.Context, pt placeTarget, q string, limit int) ([]Hit, error) {
	gres, err := pt.places.Grep(ctx, pt.id, pt.subpath, module.PlaceGrepOptions{
		Query:           q,
		CaseInsensitive: true,
		Glob:            "*.md",
		Limit:           limit,
	})
	if err != nil {
		return nil, err
	}
	notes, _ := s.listPlace(ctx, pt, 0)
	titles := map[string]string{}
	for _, n := range notes {
		titles[n.Path] = n.Title
	}
	hits := []Hit{}
	for _, m := range gres.Matches {
		noteRel, ok := pt.strip(m.Path)
		if !ok || noteRel == "" || strings.HasPrefix(noteRel, ".") {
			continue
		}
		if _, err := clean(noteRel); err != nil {
			continue
		}
		title := titles[noteRel]
		if title == "" {
			title = strings.TrimSuffix(filepath.Base(noteRel), filepath.Ext(noteRel))
		}
		hits = append(hits, Hit{
			Path:  noteRel,
			Title: title,
			Line:  m.Line,
			Text:  clip(strings.TrimSpace(m.Text), 240),
		})
	}
	return hits, nil
}

func (s *store) backlinksPlace(ctx context.Context, pt placeTarget, p string) ([]Note, error) {
	rel, err := clean(p)
	if err != nil {
		return nil, err
	}
	notes, err := s.listPlace(ctx, pt, 0)
	if err != nil {
		return nil, err
	}
	gres, err := pt.places.Grep(ctx, pt.id, pt.subpath, module.PlaceGrepOptions{
		Query: "[[",
		Glob:  "*.md",
		Limit: 1000,
	})
	if err != nil {
		return nil, err
	}
	byPath := map[string]Note{}
	for _, n := range notes {
		byPath[n.Path] = n
	}
	seen := map[string]bool{}
	out := []Note{}
	for _, m := range gres.Matches {
		noteRel, ok := pt.strip(m.Path)
		if !ok || noteRel == "" || noteRel == rel || seen[noteRel] {
			continue
		}
		n, exists := byPath[noteRel]
		if !exists {
			continue
		}
		for _, name := range links(m.Text) {
			if target, ok := resolve(notes, name); ok && target.Path == rel {
				seen[noteRel] = true
				out = append(out, n)
				break
			}
		}
	}
	return out, nil
}
