package profiles

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
)

// Service mirrors Manifold connections.Descriptor on the wire so the standalone
// SDK does not import the application framework. Advertised links are hints.
type Service struct {
	Pairing   *Pairing `json:"pairing,omitempty"`
	Name      string   `json:"name"`
	Audience  string   `json:"audience"`
	BaseURL   string   `json:"base_url"`
	PublicURL string   `json:"public_url"`
	OpenAPI   *string  `json:"openapi"`
	Scopes    []Scope  `json:"scopes"`
}

// Pairing describes the fixed POST /api/pair exchange on the configured mount.
type Pairing struct {
	ExpectedScopes bool `json:"expected_scopes"`
}

type Scope struct {
	ID          string `json:"id"`
	Description string `json:"description"`
	Default     *bool  `json:"default"`
}

type Discovery struct {
	Status  string   `json:"status"`
	Service *Service `json:"service,omitempty"`
}

func parseBase(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.User != nil || u.Hostname() == "" || u.RawQuery != "" || u.ForceQuery || strings.Contains(raw, "#") || u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("expected HTTP(S) service base without credentials, query or fragment")
	}
	return u, nil
}

func httpClient() *http.Client {
	return &http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
}

// Discover performs one anonymous GET under the caller's service mount.
// Missing endpoints and HTML fallbacks leave explicit adapter setup available.
func Discover(ctx context.Context, base string) (Discovery, error) {
	u, err := parseBase(base)
	if err != nil {
		return Discovery{}, err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, u.JoinPath(".well-known/service.json").String(), nil)
	if err != nil {
		return Discovery{}, connect.ErrInvalid
	}
	req.Header.Set("Accept", "application/json")
	resp, err := httpClient().Do(req)
	if err != nil {
		if ctx.Err() != nil {
			return Discovery{}, ctx.Err()
		}
		return Discovery{}, connect.ErrUnavailable
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case http.StatusNotFound:
		return Discovery{Status: "not_found"}, nil
	case http.StatusOK:
	default:
		return Discovery{}, &connect.HTTPError{Status: resp.StatusCode}
	}
	const max = 1 << 20
	body, err := io.ReadAll(io.LimitReader(resp.Body, max+1))
	if err != nil {
		return Discovery{}, connect.ErrUnavailable
	}
	if len(body) > max {
		return Discovery{}, errors.New("service descriptor exceeds 1 MiB")
	}
	if strings.HasPrefix(http.DetectContentType(bytes.TrimSpace(body)), "text/html") {
		return Discovery{Status: "html"}, nil
	}
	var svc Service
	if json.Unmarshal(body, &svc) != nil || !svc.valid() {
		return Discovery{}, errors.New("invalid Manifold service descriptor")
	}
	return Discovery{Status: "advertised", Service: &svc}, nil
}

func (s Service) valid() bool {
	if strings.TrimSpace(s.Name) == "" || strings.TrimSpace(s.Audience) == "" || s.OpenAPI == nil || s.Scopes == nil {
		return false
	}
	for _, base := range []string{s.BaseURL, s.PublicURL} {
		if _, err := parseBase(base); err != nil {
			return false
		}
	}
	seen := map[string]bool{}
	for _, scope := range s.Scopes {
		if strings.TrimSpace(scope.ID) == "" || strings.TrimSpace(scope.Description) == "" || scope.Default == nil || seen[scope.ID] {
			return false
		}
		seen[scope.ID] = true
	}
	return true
}
