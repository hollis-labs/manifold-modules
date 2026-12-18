package management

import (
	"context"
	"io"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

// Pair exchanges a single-use provider pairing code for a key and stages it on
// the connection, as StageKey does. The draft's target must be a local-key
// profile. Test and Activate then verify the key at the provider and only then
// store it. The code and key are never returned or persisted.
//
// If the provider issued a key but it could not be staged (for example the
// revision changed during the exchange), the error wraps
// profiles.ErrKeyStorage and the returned credential names the issued key so
// the owner can revoke it at the provider.
func (s *Service) Pair(ctx context.Context, name, revision, code string) (State, profiles.Credential, error) {
	state, err := s.current(name, revision)
	if err != nil {
		return State{}, profiles.Credential{}, err
	}
	c, err := s.resolve(state.Draft)
	if err != nil {
		return State{}, profiles.Credential{}, err
	}
	if c.LocalKeyRef == "" || c.KeySource != nil && c.KeyWriter == nil {
		return State{}, profiles.Credential{}, connect.ErrInvalid
	}
	var staged State
	cred, err := c.Pair(ctx, code, func(_ context.Context, _, _ string, key io.Reader) error {
		var err error
		staged, err = s.StageKey(name, revision, key)
		return err
	})
	if err != nil {
		return State{}, cred, err
	}
	return staged, cred, nil
}
