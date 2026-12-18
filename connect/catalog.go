package connect

import (
	"encoding/json"
	"fmt"
	"maps"
	"slices"
)

const CatalogVersion = "manifold.connect/v1"

// Catalog is a portable snapshot. It never contains endpoints or credentials.
type Catalog struct {
	Version string       `json:"version"`
	Sources []Descriptor `json:"sources"`
}

func (d Descriptor) Validate() error {
	if d.ID == "" || len(d.Columns) == 0 {
		return fmt.Errorf("%w: source needs ID and columns", ErrSchema)
	}
	cols := map[string]bool{}
	for _, c := range d.Columns {
		if c.Name == "" || c.Type == "" || cols[c.Name] {
			return fmt.Errorf("%w: invalid or duplicate column %q on %s", ErrSchema, c.Name, d.ID)
		}
		cols[c.Name] = true
	}
	actions := map[string]bool{}
	for _, a := range d.Actions {
		if a.ID == "" || actions[a.ID] || !cols[a.Field] {
			return fmt.Errorf("%w: invalid action %q on %s", ErrSchema, a.ID, d.ID)
		}
		actions[a.ID] = true
	}
	return d.validateOperations(actions)
}

func (c Catalog) Validate() error {
	if c.Version != CatalogVersion || len(c.Sources) == 0 {
		return fmt.Errorf("%w: expected %s with sources", ErrSchema, CatalogVersion)
	}
	seen := map[string]bool{}
	for _, d := range c.Sources {
		if err := d.Validate(); err != nil {
			return err
		}
		if seen[d.ID] {
			return fmt.Errorf("%w: duplicate source %q", ErrSchema, d.ID)
		}
		seen[d.ID] = true
	}
	return nil
}

type Change struct {
	Source   string `json:"source"`
	Detail   string `json:"detail"`
	Breaking bool   `json:"breaking"`
}

// Diff describes the effect of moving consumers from one catalog to another.
// Labels and column ordering are presentation details.
func (c Catalog) Diff(next Catalog) ([]Change, error) {
	if err := c.Validate(); err != nil {
		return nil, err
	}
	if err := next.Validate(); err != nil {
		return nil, err
	}
	after := map[string]Descriptor{}
	for _, d := range next.Sources {
		after[d.ID] = d
	}
	changes := []Change{}
	for _, before := range c.Sources {
		id := before.ID
		add := func(detail string, breaking bool) { changes = append(changes, Change{id, detail, breaking}) }
		now, ok := after[id]
		if !ok {
			add("source removed", true)
			continue
		}
		delete(after, id)
		cols := map[string]Column{}
		for _, col := range now.Columns {
			cols[col.Name] = col
		}
		for _, col := range before.Columns {
			v, ok := cols[col.Name]
			delete(cols, col.Name)
			if !ok {
				add("column removed: "+col.Name, true)
				continue
			}
			if col.Type != v.Type {
				add(fmt.Sprintf("%s type changed from %s to %s", col.Name, col.Type, v.Type), true)
			}
			if col.Nullable != v.Nullable {
				add("nullability changed: "+col.Name, v.Nullable)
			}
			if col.Optional != v.Optional {
				add("presence changed: "+col.Name, v.Optional)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(cols)) {
			add("column added: "+name, false)
		}
		if !slices.Equal(before.Key, now.Key) {
			add("key changed", true)
		}
		if before.Cursor != now.Cursor {
			add("pagination changed", before.Cursor)
		}
		for _, k := range before.Filters {
			if !slices.Contains(now.Filters, k) {
				add("filter removed: "+k, true)
			}
		}
		for _, k := range now.Filters {
			if !slices.Contains(before.Filters, k) {
				add("filter added: "+k, false)
			}
		}
		acts := map[string]Action{}
		for _, a := range now.Actions {
			acts[a.ID] = a
		}
		for _, a := range before.Actions {
			v, ok := acts[a.ID]
			delete(acts, a.ID)
			if !ok {
				add("action removed: "+a.ID, true)
				continue
			}
			if v.Field != a.Field {
				add("action target changed: "+a.ID, true)
			}
			if len(v.Options) > 0 && (len(a.Options) == 0 || slices.ContainsFunc(a.Options, func(s string) bool { return !slices.Contains(v.Options, s) })) {
				add("action options restricted: "+a.ID, true)
			}
		}
		for _, name := range slices.Sorted(maps.Keys(acts)) {
			add("action added: "+name, false)
		}
		for _, detail := range diffOperations(before, now) {
			add(detail.text, detail.breaking)
		}
	}
	for _, id := range slices.Sorted(maps.Keys(after)) {
		changes = append(changes, Change{id, "source added", false})
	}
	return changes, nil
}

// Require applies the generated projection's requirements before any reads or writes.
func (s *Source) Require(contract string) error {
	var want Catalog
	if err := json.Unmarshal([]byte(contract), &want); err != nil {
		return ErrSchema
	}
	changes, err := want.Diff(Catalog{CatalogVersion, []Descriptor{s.Describe()}})
	if err != nil {
		return err
	}
	for _, c := range changes {
		if c.Breaking {
			return fmt.Errorf("%w: %s: %s", ErrSchema, c.Source, c.Detail)
		}
	}
	return nil
}

// Registry is an immutable collection of bound sources for one connection.
// Apps may keep one registry per connection alias, even with identical source IDs.
type Registry struct{ byID map[string]*Source }

func NewRegistry(sources ...*Source) (*Registry, error) {
	r := &Registry{byID: map[string]*Source{}}
	for _, s := range sources {
		if s == nil {
			return nil, ErrInvalid
		}
		id := s.desc.ID
		if _, ok := r.byID[id]; ok {
			return nil, fmt.Errorf("%w: duplicate source %s", ErrInvalid, id)
		}
		r.byID[id] = s
	}
	// A write that cannot retire a related view would leave it stale.
	for _, s := range r.byID {
		for _, op := range s.Describe().Operations {
			for _, rel := range op.Invalidates.Related {
				if r.byID[rel] == nil {
					return nil, fmt.Errorf("%w: operation %s.%s invalidates unregistered source %q", ErrInvalid, s.desc.ID, op.ID, rel)
				}
			}
		}
	}
	return r, r.Catalog().Validate()
}
func (r *Registry) Catalog() Catalog {
	c := Catalog{Version: CatalogVersion}
	for _, k := range slices.Sorted(maps.Keys(r.byID)) {
		c.Sources = append(c.Sources, r.byID[k].Describe())
	}
	return c
}
func (r *Registry) Lookup(id string) (*Source, error) {
	s := r.byID[id]
	if s == nil {
		return nil, fmt.Errorf("%w: unknown source %q", ErrInvalid, id)
	}
	return s, nil
}
