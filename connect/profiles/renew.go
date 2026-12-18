package profiles

import (
	"context"
	"errors"
	"net/http"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

// AccessToken is a short-lived credential returned to a single binding.
// ExpiresAt must be an absolute time. Connect never persists it.
type AccessToken struct {
	Value     string `json:"-"`
	ExpiresAt time.Time
}

// TokenSource is a server-only hook for another issuer or credential store.
// The app must bind the identity, scopes and audience to the trusted mount.
// Return connect.ErrUnavailable only for transient failures. All other errors
// are treated as a refusal. Credentials and issuer diagnostics stay private.
type TokenSource func(ctx context.Context, mount string) (AccessToken, error)

// One instance per open binding. A source cache and a bearer cache never
// cross an activation, even if two installations have the same audience.
type renewingTransport struct {
	base    string
	mint    TokenSource
	now     func() time.Time
	mu      sync.Mutex
	current *AccessToken
	renewAt time.Time
	pending *renewal
}

type renewal struct {
	done  chan struct{}
	token *AccessToken
	err   error
}

func (t *renewingTransport) token(ctx context.Context) (*AccessToken, error) {
	t.mu.Lock()
	if t.current != nil && t.now().Before(t.renewAt) {
		token := t.current
		t.mu.Unlock()
		return token, nil
	}
	if f := t.pending; f != nil {
		t.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-f.done:
			return f.token, f.err
		}
	}
	f := &renewal{done: make(chan struct{})}
	t.pending = f
	t.mu.Unlock()

	token, err := t.mint(ctx, t.base)
	t.mu.Lock()
	defer t.mu.Unlock()
	defer close(f.done)
	t.pending = nil
	t.current = nil
	now := t.now()
	switch {
	case err != nil && errors.Is(err, connect.ErrUnavailable):
		f.err = connect.ErrUnavailable
	case err != nil || !visibleASCII(token.Value) || !token.ExpiresAt.After(now):
		f.err = connect.ErrDenied
	default:
		f.token = &token
		t.current = f.token
		margin := min(30*time.Second, token.ExpiresAt.Sub(now)/5)
		t.renewAt = token.ExpiresAt.Add(-margin)
	}
	return f.token, f.err
}

func validateTokenRequest(audience string, scopes []string, ttl string) error {
	if !visibleASCII(audience) || strings.Contains(audience, "*") || len(scopes) == 0 {
		return connect.ErrInvalid
	}
	for i, s := range scopes {
		if !visibleASCII(s) || strings.Contains(s, "*") || slices.Contains(scopes[:i], s) {
			return connect.ErrInvalid
		}
	}
	if ttl != "" {
		d, err := time.ParseDuration(ttl)
		if err != nil || d < time.Second || d%time.Second != 0 {
			return connect.ErrInvalid
		}
	}
	return nil
}

func visibleASCII(s string) bool {
	return s != "" && len(s) <= 16<<10 && strings.IndexFunc(s, func(r rune) bool {
		return r < 0x21 || r > 0x7e
	}) == -1
}

func (t *renewingTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	// Only a bodyless read may be repeated after an explicit 401. A 403
	// reflects provider authority and cannot be fixed by repeating the call.
	rejected := false
	canRetry := req.Method == http.MethodGet && (req.Body == nil || req.Body == http.NoBody)
	for {
		token, err := t.token(req.Context())
		if err != nil {
			if req.Body != nil {
				req.Body.Close()
			}
			if rejected {
				return nil, connect.ErrDenied
			}
			return nil, err
		}
		resp, err := (bearerTransport{token.Value}).RoundTrip(req)
		// A failed recovery must never turn an observed denial into a
		// transient error that permits serving cached data.
		if rejected && (err != nil || resp.StatusCode >= 300 && resp.StatusCode != http.StatusUnauthorized && resp.StatusCode != http.StatusForbidden) {
			if resp != nil {
				resp.Body.Close()
			}
			return nil, connect.ErrDenied
		}
		if err != nil || resp.StatusCode != http.StatusUnauthorized {
			return resp, err
		}
		t.mu.Lock()
		if t.current == token {
			t.current = nil
		}
		t.mu.Unlock()
		if rejected || !canRetry || req.Context().Err() != nil {
			return resp, nil
		}
		resp.Body.Close()
		rejected = true
	}
}
