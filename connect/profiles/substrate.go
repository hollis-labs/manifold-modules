package profiles

import (
	"context"
	"net/http"
	"slices"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

// SubstrateTokenConfig requests a short-lived bearer on the same mount
// where the app paired. The named key goes only to the token endpoint.
type SubstrateTokenConfig struct {
	Scopes []string `json:"scopes"`
	TTL    string   `json:"ttl,omitempty"`
}

func (s SubstrateTokenConfig) source(key, audience string) TokenSource {
	client := httpClient()
	client.Transport = bearerTransport{key}
	ttl, _ := time.ParseDuration(s.TTL)
	scopes := slices.Clone(s.Scopes)
	slices.Sort(scopes)
	input := struct {
		Audience   string   `json:"audience"`
		Scopes     []string `json:"scopes"`
		TTLSeconds int64    `json:"ttl_seconds,omitempty"`
	}{audience, scopes, int64(ttl / time.Second)}
	return func(ctx context.Context, mount string) (AccessToken, error) {
		var out struct {
			Token    string    `json:"token"`
			Type     string    `json:"token_type"`
			Audience string    `json:"audience"`
			Scopes   []string  `json:"scopes"`
			Expires  time.Time `json:"expires_at"`
		}
		h := connect.HTTP{Base: mount, Client: client}
		if err := h.DoJSON(ctx, http.MethodPost, "/api/token", input, &out); err != nil {
			return AccessToken{}, err
		}
		slices.Sort(out.Scopes)
		if out.Type != "Bearer" || out.Token == key || out.Audience != audience || !slices.Equal(out.Scopes, scopes) {
			return AccessToken{}, connect.ErrDenied
		}
		return AccessToken{Value: out.Token, ExpiresAt: out.Expires}, nil
	}
}
