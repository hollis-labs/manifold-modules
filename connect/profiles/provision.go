package profiles

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"

	"github.com/hollis-labs/manifold-modules/connect"
)

// Verification is safe to display in setup tooling. It contains no rows,
// credential values or resolved endpoints.
type Verification struct {
	Policy   connect.Policy `json:"-"` // effective runtime settings for the host
	Provider string         `json:"provider"`
	Sources  []string       `json:"sources"`
}

// checked opens a new identity, then exercises each selected read operation.
// Reporting can expose many different tables, so require explicit selection.
func (c Config) checked(ctx context.Context, defaults connect.Policy) (*Connection, Verification, error) {
	if c.Provider == "reporting" && len(c.Sources) == 0 {
		return nil, Verification{}, errors.New("select reporting sources before setup")
	}
	if err := ctx.Err(); err != nil {
		return nil, Verification{}, err
	}
	conn, err := c.Open(ctx, defaults)
	if err != nil {
		return nil, Verification{}, err
	}
	v := Verification{Provider: c.Provider}
	for _, d := range conn.Catalog().Sources {
		source, err := conn.Lookup(d.ID)
		if err == nil {
			_, err = source.Read(ctx, connect.Query{Limit: 1}, true)
		}
		if err != nil {
			conn.Close()
			return nil, Verification{}, fmt.Errorf("probe %s: %w", d.ID, err)
		}
		v.Policy = source.CachePolicy()
		v.Sources = append(v.Sources, d.ID)
	}
	if len(v.Sources) == 0 {
		conn.Close()
		return nil, Verification{}, errors.New("no sources to verify")
	}
	if err := ctx.Err(); err != nil {
		conn.Close()
		return nil, Verification{}, err
	}
	return conn, v, nil
}

// Verify probes selected reads using a temporary binding with an empty cache.
func (c Config) Verify(ctx context.Context, defaults connect.Policy) (Verification, error) {
	conn, v, err := c.checked(ctx, defaults)
	if err == nil {
		conn.Close()
	}
	return v, err
}

// Provision verifies the binding before publishing a private JSON file.
// Choose replace explicitly to change an existing profile. The destination
// directory must already exist. Relative Config.Spec paths use the caller's cwd.
func (c Config) Provision(ctx context.Context, path string, defaults connect.Policy, replace bool) (Verification, error) {
	if c.TokenSource != nil {
		return Verification{}, errors.New("a runtime token source cannot be saved as a profile")
	}
	dir := filepath.Dir(path)
	if info, err := os.Lstat(path); err == nil {
		if !replace {
			return Verification{}, os.ErrExist
		}
		if !info.Mode().IsRegular() {
			return Verification{}, errors.New("expected regular profile file")
		}
		existing, err := Load(path)
		if err != nil || existing.Version != connect.CatalogVersion {
			return Verification{}, errors.New("refusing to replace a file that is not a Connect profile")
		}
	} else if !errors.Is(err, os.ErrNotExist) {
		return Verification{}, err
	}
	v, err := c.Verify(ctx, defaults)
	if err != nil {
		return Verification{}, err
	}
	c.Sources = v.Sources
	if c.Spec != "" {
		abs, err := filepath.Abs(c.Spec)
		if err != nil {
			return Verification{}, err
		}
		parent, err := filepath.Abs(dir)
		if err != nil {
			return Verification{}, err
		}
		c.Spec, err = filepath.Rel(parent, abs)
		if err != nil {
			return Verification{}, err
		}
	}
	f, err := os.CreateTemp(dir, ".connect-*")
	if err != nil {
		return Verification{}, err
	}
	defer os.Remove(f.Name())
	enc := json.NewEncoder(f)
	enc.SetIndent("", "  ")
	err = enc.Encode(c)
	if closeErr := f.Close(); err == nil {
		err = closeErr
	}
	if err != nil {
		return Verification{}, err
	}
	if err = ctx.Err(); err != nil {
		return Verification{}, err
	}
	if replace {
		err = os.Rename(f.Name(), path)
	} else {
		// Create only, even when another process wins the race after Lstat.
		err = os.Link(f.Name(), path)
	}
	if err != nil {
		return Verification{}, err
	}
	return v, nil
}
