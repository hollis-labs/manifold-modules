package profiles

import (
	"context"
	"errors"
	"log/slog"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	warden "github.com/hollis-labs/warden/client"
)

// WardenConfig declares the app's existing authority. Connect does not
// request grants or use the parent credential as a provider bearer.
type WardenConfig struct {
	URLVar        string   `json:"url_env"`
	ParentFileVar string   `json:"parent_file_env"`
	Audience      string   `json:"audience"`
	Scopes        []string `json:"scopes"`
	TTL           string   `json:"ttl,omitempty"`
}

func (w WardenConfig) validate() error {
	if !variable.MatchString(w.URLVar) || !variable.MatchString(w.ParentFileVar) || w.URLVar == w.ParentFileVar {
		return connect.ErrInvalid
	}
	return validateTokenRequest(w.Audience, w.Scopes, w.TTL)
}

func (w WardenConfig) source() (TokenSource, error) {
	base := os.Getenv(w.URLVar)
	u, err := parseBase(base)
	if err != nil || !protected(u) {
		return nil, errors.New("Warden requires an HTTPS or loopback service mount")
	}
	file := os.Getenv(w.ParentFileVar)
	if file == "" {
		return nil, errors.New("missing Warden parent file reference")
	}
	ttl, _ := time.ParseDuration(w.TTL)
	scopes := slices.Clone(w.Scopes)
	slices.Sort(scopes)
	m := &warden.Minter{
		Client:     &warden.Client{BaseURL: base, HTTP: httpClient()},
		ParentFile: file, Audience: w.Audience, Scopes: scopes, TTL: ttl,
		Log: slog.New(slog.DiscardHandler),
	}
	return func(ctx context.Context, _ string) (AccessToken, error) {
		token, err := m.MintToken(ctx)
		if err != nil {
			if errors.Is(err, warden.ErrRotationUncertain) {
				return AccessToken{}, connect.ErrUnavailable
			}
			return AccessToken{}, connect.ErrDenied
		}
		got := strings.Fields(token.Scope)
		slices.Sort(got)
		if token.Audience != w.Audience || !slices.Equal(got, scopes) {
			return AccessToken{}, connect.ErrDenied
		}
		return AccessToken{Value: token.AccessToken, ExpiresAt: token.ExpiresAt}, nil
	}, nil
}
