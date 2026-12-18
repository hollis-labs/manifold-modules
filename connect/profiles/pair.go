package profiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

// KeySource resolves a credential for the trusted destination and installation.
// The host must bind each ref to its destination, including any path prefix.
type KeySource func(ctx context.Context, base, ref string) (string, error)

// KeyWriter stores the new secret at a fresh, destination-bound reference.
// It must not overwrite the last working credential during rotation.
type KeyWriter func(ctx context.Context, base, ref string, secret io.Reader) error

// Credential is provider-issued metadata, safe to retain for later revocation.
type Credential struct {
	ID        string    `json:"id"`
	Name      string    `json:"name"`
	ExpiresAt time.Time `json:"expires_at,omitzero"`
}

var ErrPairing = errors.New("provider does not match pairing requirements")

var ErrKeyStorage = errors.New("key issued but storage failed; revoke the issued credential at the provider")

// Pair exchanges a single-use Substrate code on the configured mount. The
// owning app binds the setup session to this destination. There is no retry.
// On a storage error the returned provider ID is available for cleanup.
func (c Config) Pair(ctx context.Context, code string, save KeyWriter) (Credential, error) {
	if c.LocalKeyRef == "" || save == nil || strings.TrimSpace(code) == "" {
		return Credential{}, connect.ErrInvalid
	}
	if err := c.Validate(connect.Policy{}); err != nil {
		return Credential{}, err
	}
	base := os.Getenv(c.URLVar)
	u, err := parseBase(base)
	if err != nil || !protected(u) {
		return Credential{}, connect.ErrInvalid
	}
	if c.Audience != "" {
		d, err := Discover(ctx, base)
		if err != nil {
			return Credential{}, err
		}
		if d.Service == nil || d.Service.Audience != c.Audience {
			return Credential{}, ErrPairing
		}
		if len(c.PairScopes) > 0 && (d.Service.Pairing == nil || !d.Service.Pairing.ExpectedScopes) {
			return Credential{}, ErrPairing
		}
	}
	data, err := json.Marshal(struct {
		Code     string   `json:"code"`
		Expected []string `json:"expected_scopes,omitempty"`
	}{strings.TrimSpace(code), c.PairScopes})
	if err != nil {
		return Credential{}, connect.ErrInvalid
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(base, "/")+"/api/pair", bytes.NewReader(data))
	if err != nil {
		return Credential{}, connect.ErrInvalid
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Accept", "application/json")
	resp, err := httpClient().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return Credential{}, ctx.Err()
		}
		return Credential{}, connect.ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusCreated {
		return Credential{}, &connect.HTTPError{Status: resp.StatusCode}
	}
	const max = 64 << 10
	b, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if err != nil {
		return Credential{}, connect.ErrUnavailable
	}
	type issued struct {
		Credential
		Scopes []string `json:"scopes"`
	}
	var out struct {
		Key    string `json:"key"`
		Issued issued `json:"credential"`
	}
	if len(b) > max || json.Unmarshal(b, &out) != nil || out.Issued.ID == "" || out.Issued.Name == "" || !validKey(out.Key) {
		return Credential{}, connect.ErrSchema
	}
	if len(c.PairScopes) > 0 {
		want := slices.Clone(c.PairScopes)
		slices.Sort(want)
		slices.Sort(out.Issued.Scopes)
		if !slices.Equal(out.Issued.Scopes, want) {
			return out.Issued.Credential, ErrPairing
		}
	}
	if err = save(ctx, base, c.LocalKeyRef, strings.NewReader(out.Key)); err != nil {
		return out.Issued.Credential, ErrKeyStorage
	}
	return out.Issued.Credential, nil
}

func validKey(key string) bool {
	return key != "" && len(key) <= 16<<10 && !strings.ContainsAny(key, " \t\r\n")
}
func protected(u *url.URL) bool { return u.Scheme == "https" || net.ParseIP(u.Hostname()).IsLoopback() }
