package management

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

// StartupIssue is safe for administrative diagnostics. If a pairing response
// was received but activation failed, check the credential ID at the provider.
type StartupIssue struct {
	Name         string `json:"name"`
	Reason       string `json:"reason"`
	CredentialID string `json:"credential_id,omitempty"`
}

// TargetsFromConfig decodes the app's trusted configuration block, for
// example the connect block under app.Config[app.Name] in a Substrate host. Only named
// references belong in this block. Inline secrets and unknown fields fail.
func TargetsFromConfig(block any) (map[string]profiles.Config, error) {
	raw, err := json.Marshal(block)
	if err != nil {
		return nil, connect.ErrInvalid
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.DisallowUnknownFields()
	var targets map[string]profiles.Config
	if dec.Decode(&targets) != nil || len(targets) == 0 {
		return nil, connect.ErrInvalid
	}
	return targets, nil
}

// Bootstrap restores working bindings and initializes one connection per
// declared target alias. It preserves existing drafts and deactivations.
// Failed providers are isolated. The caller owns the returned service even
// when issues are reported. Run once at startup, before serving requests.
func Bootstrap(ctx context.Context, targets map[string]profiles.Config, defaults connect.Policy, store Store) (*Service, []StartupIssue, error) {
	if len(targets) == 0 {
		return nil, nil, connect.ErrInvalid
	}
	// Never let a pairing code or writable key path serve two installations.
	paths := map[string]bool{}
	if file, ok := store.(FileStore); ok {
		path, err := filepath.Abs(string(file))
		if err != nil || file == "" {
			return nil, nil, connect.ErrInvalid
		}
		paths[path] = true
		paths[path+".lock"] = true
	}
	// A single rotating parent can serve several audiences at one issuer.
	// Reserve its rotation files before considering any other key paths.
	parents := map[string]string{}
	for _, c := range targets {
		if c.Warden == nil {
			continue
		}
		parent := os.Getenv(c.Warden.ParentFileVar)
		if parent == "" {
			continue
		}
		path, err := filepath.Abs(parent)
		if err != nil {
			return nil, nil, connect.ErrInvalid
		}
		issuer := os.Getenv(c.Warden.URLVar)
		if prior, ok := parents[path]; ok {
			if prior != issuer {
				return nil, nil, connect.ErrInvalid
			}
			continue
		}
		for _, file := range []string{path, path + ".lock", path + ".inflight"} {
			if paths[file] {
				return nil, nil, connect.ErrInvalid
			}
			paths[file] = true
		}
		parents[path] = issuer
	}
	for _, c := range targets {
		if c.Provider == "reporting" && len(c.Sources) == 0 {
			return nil, nil, connect.ErrInvalid
		}
		if c.KeySource != nil {
			continue
		}
		for _, ref := range []string{c.LocalKeyRef, c.PairCodeFileVar, c.TokenFileVar} {
			if ref == "" || os.Getenv(ref) == "" {
				continue
			}
			path, err := filepath.Abs(os.Getenv(ref))
			if err != nil || paths[path] {
				return nil, nil, connect.ErrInvalid
			}
			paths[path] = true
		}
	}
	s, err := Open(ctx, targets, defaults, store)
	if err != nil {
		return nil, nil, err
	}
	var issues []StartupIssue
	for _, st := range s.List() {
		if st.Pending != nil {
			issues = append(issues, StartupIssue{Name: st.Name, Reason: st.RestoreIssue})
		}
	}
	for _, target := range s.Targets() {
		if ctx.Err() != nil {
			s.Close()
			return nil, issues, ctx.Err()
		}
		probe, cancel := context.WithTimeout(ctx, 30*time.Second)
		issue, err := s.initialize(probe, target.Name)
		cancel()
		if issue.Reason != "" {
			issues = append(issues, issue)
		}
		if err != nil || ctx.Err() != nil {
			s.Close()
			if err == nil {
				err = ctx.Err()
			}
			return nil, issues, err
		}
	}
	return s, issues, nil
}

func (s *Service) initialize(ctx context.Context, name string) (StartupIssue, error) {
	issue := StartupIssue{Name: name}
	st, err := s.Get(name)
	if err == nil && !st.Initializing {
		return issue, nil
	}
	var issued profiles.Credential
	if errors.Is(err, ErrMissing) {
		cfg := s.targets[name]
		code, err := initialCode(cfg)
		if err != nil {
			issue.Reason = "pairing_input"
			return issue, nil
		}
		// Claim the alias durably before spending a one-time code. After a crash,
		// only a read probe may be retried automatically, never the exchange.
		st, err = s.configure(name, "", Plan{Target: name}, code == "")
		if err != nil {
			return issue, err
		}
		if code != "" {
			st, issued, err = s.Pair(ctx, name, st.Revision, code)
			if err != nil {
				issue.Reason = "pairing_failed"
				issue.CredentialID = issued.ID
				return issue, nil
			}
		}
	}
	if _, err = s.activate(ctx, name, st.Revision, issued.ID != ""); err != nil {
		issue.Reason = "activation_failed"
		issue.CredentialID = issued.ID
		if errors.Is(err, connect.ErrDenied) {
			issue.Reason = "provider_denied"
		}
		if errors.Is(err, ErrStore) || errors.Is(err, ErrConflict) {
			return issue, err
		}
	}
	return issue, nil
}

// An existing key always wins. A refused, unreadable or expired key must
// never trigger implicit rotation or fall back to a bootstrap code.
func initialCode(c profiles.Config) (string, error) {
	if c.PairCodeFileVar == "" {
		return "", nil
	}
	dest := os.Getenv(c.LocalKeyRef)
	if dest == "" {
		return "", connect.ErrInvalid
	}
	if info, err := os.Lstat(dest); err == nil {
		if !info.Mode().IsRegular() {
			return "", connect.ErrInvalid
		}
		return "", nil
	} else if !errors.Is(err, os.ErrNotExist) {
		return "", connect.ErrInvalid
	}
	if dir, err := os.Stat(filepath.Dir(dest)); err != nil || !dir.IsDir() {
		return "", connect.ErrInvalid
	}
	path := os.Getenv(c.PairCodeFileVar)
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 {
		return "", connect.ErrInvalid
	}
	f, err := os.Open(path)
	if err != nil {
		return "", connect.ErrInvalid
	}
	defer f.Close()
	opened, err := f.Stat()
	if err != nil || !os.SameFile(info, opened) || opened.Mode().Perm()&0077 != 0 {
		return "", connect.ErrInvalid
	}
	return profiles.ReadKey(f)
}
