package files

import (
	"context"
	"errors"
	"fmt"
	"os"
	"strings"

	"github.com/hollis-labs/surface/module"
)

func (m *mod) corePlaces() (module.Places, bool) {
	if m.h == nil {
		return nil, false
	}
	return module.PlacesOf(m.h)
}

// syncCorePlaces migrates legacy module-local places and files.remotes entries into the
// core Places registry on start, and seeds Home if no places exist yet.
func (m *mod) syncCorePlaces(ctx context.Context, cp module.Places) error {
	existing, err := cp.List(ctx)
	if err != nil {
		return err
	}
	byID := map[string]bool{}
	byKey := map[string]bool{}
	record := func(p module.Place) {
		byID[p.ID] = true
		byKey[p.Host+"\x00"+p.Path] = true
	}
	for _, p := range existing {
		record(p)
	}

	// Migrate legacy local places stored in files.db.
	if legacyLocal, lerr := m.st.list(ctx); lerr == nil {
		for _, lp := range legacyLocal {
			if byID[lp.ID] || byKey["\x00"+lp.Path] {
				continue
			}
			added, aerr := cp.Add(ctx, module.PlaceAdd{ID: lp.ID, Name: lp.Name, Path: lp.Path})
			if aerr != nil {
				m.h.Log().Warn("files: could not migrate local place to core Places", "id", lp.ID, "error", aerr)
				continue
			}
			record(added)
		}
	}

	// Migrate legacy SSH remotes from files.remotes setting.
	if rs, rerr := parseRemotes(m.h.Config().String("remotes")); rerr == nil {
		for _, r := range rs {
			if byID[r.ID] || byKey[r.Host+"\x00"+r.Path] {
				continue
			}
			added, aerr := cp.Add(ctx, module.PlaceAdd{ID: r.ID, Name: r.Label, Host: r.Host, Path: r.Path})
			if aerr != nil {
				m.h.Log().Warn("files: could not migrate remote place to core Places", "id", r.ID, "error", aerr)
				continue
			}
			record(added)
		}
	}

	// First start with no places anywhere: seed Home.
	if len(byID) == 0 {
		if home, herr := os.UserHomeDir(); herr != nil {
			m.h.Log().Warn("files: no home directory to make the first place from", "error", herr)
		} else if _, aerr := cp.Add(ctx, module.PlaceAdd{ID: "home", Name: "Home", Path: home}); aerr != nil {
			m.h.Log().Warn("files: could not seed Home place", "error", aerr)
		}
	}
	return nil
}

func fromCorePlace(p module.Place) Place {
	return Place{
		ID:     p.ID,
		Name:   p.Name,
		Path:   p.Path,
		Host:   p.Host,
		Remote: p.Remote,
	}
}

func (m *mod) coreLookup(ctx context.Context, id string) (module.Place, bool) {
	cp, ok := m.corePlaces()
	if !ok {
		return module.Place{}, false
	}
	if p, err := cp.Get(ctx, id); err == nil {
		return p, true
	}
	if strings.HasPrefix(id, remotePrefix) {
		trimmed := strings.TrimPrefix(id, remotePrefix)
		if p, err := cp.Get(ctx, trimmed); err == nil && p.Remote {
			return p, true
		}
	}
	return module.Place{}, false
}

func (m *mod) isRemotePlace(ctx context.Context, place string) bool {
	if isRemote(place) {
		return true
	}
	if p, ok := m.coreLookup(ctx, place); ok && p.Remote {
		return true
	}
	return false
}

func mapCorePlaceErr(err error) error {
	switch {
	case errors.Is(err, module.ErrPlaceNotFound):
		return fmt.Errorf("%w: %v", errNotFound, err)
	case errors.Is(err, module.ErrPlaceExists):
		return fmt.Errorf("%w: %v", errExists, err)
	case errors.Is(err, module.ErrPlaceOutside):
		return fmt.Errorf("%w: %v", errOutside, err)
	case errors.Is(err, module.ErrPlaceSensitive):
		return fmt.Errorf("%w: %v", errSensitive, err)
	case errors.Is(err, module.ErrPlaceRemote):
		return fmt.Errorf("%w: %v", errRemote, err)
	default:
		return err
	}
}
