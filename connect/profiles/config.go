// Package profiles discovers, verifies and manages app-owned connections.
package profiles

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/cerberus"
	"github.com/hollis-labs/manifold-modules/connect/wire"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Config describes an app-owned binding. Endpoint and bearer fields name
// environment variables. Spec is a local path to a trusted OpenAPI document.
type Config struct {
	SubstrateToken *SubstrateTokenConfig `json:"substrate_token,omitempty"`
	Warden         *WardenConfig         `json:"warden,omitempty"`
	TokenSource    TokenSource           `json:"-"`
	// LocalKeyRef is a named credential for this installation. With no KeySource,
	// it names the environment variable holding the protected key file path.
	LocalKeyRef string    `json:"local_key_ref,omitempty"`
	KeySource   KeySource `json:"-"`
	// KeyWriter replaces the credential at LocalKeyRef after a staged key passes
	// activation. Required with KeySource. Without both, WriteKeyFile is used.
	KeyWriter KeyWriter `json:"-"`
	// CerberusOperations selects uncached server-side operations separately
	// from the read projections. Setup never executes these operations.
	CerberusOperations []cerberus.Operation `json:"cerberus_operations,omitempty"`
	Sources            []string             `json:"sources,omitempty"`
	Version            string               `json:"version"`
	Provider           string               `json:"provider"`
	URLVar             string               `json:"url_env"`
	TokenVar           string               `json:"bearer_env,omitempty"`
	TokenFileVar       string               `json:"bearer_file_env,omitempty"`
	// PairCodeFileVar is used only by management.Bootstrap for initial pairing.
	PairCodeFileVar string `json:"pair_code_file_env,omitempty"`
	// PairScopes requires an exact match when exchanging a code.
	PairScopes  []string    `json:"pair_scopes,omitempty"`
	Audience    string      `json:"audience,omitempty"`
	Relation    string      `json:"relation,omitempty"`
	Spec        string      `json:"spec,omitempty"`
	REST        *wire.REST  `json:"rest,omitempty"`
	Graph       *wire.Graph `json:"graphql,omitempty"`
	TTL         string      `json:"ttl,omitempty"`
	Stale       string      `json:"stale_if_error,omitempty"`
	Refresh     string      `json:"stale_while_revalidate,omitempty"`
	Retries     *int        `json:"retries,omitempty"`
	Concurrency int         `json:"max_concurrent,omitempty"`
}

func readFile(path string, dst any) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	dec := json.NewDecoder(f)
	dec.DisallowUnknownFields()
	if err = dec.Decode(dst); err != nil {
		return err
	}
	if dec.Decode(new(any)) != io.EOF {
		return errors.New("expected a single JSON document")
	}
	return nil
}

// Load resolves relative specification paths against the profile's directory.
// It does not resolve credentials or contact the provider.
func Load(path string) (Config, error) {
	var c Config
	if err := readFile(path, &c); err != nil {
		return c, err
	}
	if c.Spec != "" && !filepath.IsAbs(c.Spec) {
		abs, err := filepath.Abs(filepath.Join(filepath.Dir(path), c.Spec))
		if err != nil {
			return c, err
		}
		c.Spec = abs
	}
	return c, nil
}

var variable = regexp.MustCompile("^[A-Za-z_][A-Za-z0-9_]*$")

// Validate checks settings without resolving credentials or contacting a provider.
func (c Config) Validate(defaults connect.Policy) error { return c.validate(&defaults) }

func (c Config) validate(p *connect.Policy) error {
	if c.Version != connect.CatalogVersion || !variable.MatchString(c.URLVar) {
		return fmt.Errorf("expected version %q and url_env", connect.CatalogVersion)
	}
	for dst, val := range map[*time.Duration]string{&p.TTL: c.TTL, &p.StaleIfError: c.Stale, &p.StaleWhileRevalidate: c.Refresh} {
		if val != "" {
			d, err := time.ParseDuration(val)
			if err != nil || d < 0 {
				return connect.ErrInvalid
			}
			*dst = d
		}
	}
	if c.Retries != nil {
		p.Retries = *c.Retries
	}
	if c.Concurrency < 0 || c.Concurrency > 256 || p.Retries < 0 || p.Retries > 5 {
		return connect.ErrInvalid
	}
	if c.Concurrency > 0 {
		p.MaxConcurrent = c.Concurrency
	}
	if c.Sources != nil && len(c.Sources) == 0 {
		return errors.New("empty source selection")
	}
	if sub := c.SubstrateToken; sub != nil {
		if c.LocalKeyRef == "" || validateTokenRequest(c.Audience, sub.Scopes, sub.TTL) != nil {
			return connect.ErrInvalid
		}
		for _, scope := range sub.Scopes {
			if c.PairScopes != nil && !slices.Contains(c.PairScopes, scope) {
				return connect.ErrInvalid
			}
		}
	}
	if c.Warden != nil || c.TokenSource != nil {
		if c.Provider == "postgres" || c.LocalKeyRef != "" || c.TokenVar != "" || c.TokenFileVar != "" || c.KeySource != nil || c.KeyWriter != nil || c.PairCodeFileVar != "" || c.PairScopes != nil {
			return errors.New("select a single HTTP credential source")
		}
		if w := c.Warden; w != nil {
			if c.TokenSource != nil || w.validate() != nil || w.ParentFileVar == c.URLVar || c.Audience != "" && c.Audience != w.Audience {
				return connect.ErrInvalid
			}
		}
	}
	if c.LocalKeyRef != "" && (c.TokenVar != "" || c.TokenFileVar != "" || c.Provider == "postgres" || c.KeySource == nil && !variable.MatchString(c.LocalKeyRef)) {
		return errors.New("select a single local key reference for an HTTP provider")
	}
	if c.PairCodeFileVar != "" && (!variable.MatchString(c.PairCodeFileVar) || len(c.PairScopes) == 0 || c.KeySource != nil || c.KeyWriter != nil) {
		return connect.ErrInvalid
	}
	if c.PairScopes != nil {
		if c.LocalKeyRef == "" || c.Audience == "" || len(c.PairScopes) == 0 {
			return connect.ErrInvalid
		}
		seen := map[string]bool{}
		for _, scope := range c.PairScopes {
			if scope == "" || seen[scope] || strings.ContainsAny(scope, " \t\r\n*") {
				return connect.ErrInvalid
			}
			seen[scope] = true
		}
	}
	if c.TokenVar != "" && c.TokenFileVar != "" {
		return errors.New("select either bearer_env or bearer_file_env")
	}
	for _, name := range []string{c.TokenVar, c.TokenFileVar} {
		if name != "" && !variable.MatchString(name) {
			return errors.New("expected a bearer environment variable name")
		}
	}
	if c.CerberusOperations != nil {
		if c.Provider != "cerberus" || len(c.CerberusOperations) == 0 || cerberus.Validate(c.CerberusOperations, c.grantedScopes()) != nil {
			return errors.New("expected explicit Cerberus operations within the configured scopes")
		}
	}
	switch c.Provider {
	case "postgres":
		if c.Audience != "" || c.TokenVar != "" || c.TokenFileVar != "" {
			return errors.New("PostgreSQL uses credentials from the DSN")
		}
		if c.Relation == "" {
			return errors.New("select a PostgreSQL schema.table")
		}
	case "graphql":
		if c.Graph == nil || len(c.Graph.Mutations) > 0 {
			return errors.New("select a read-only GraphQL operation in the profile")
		}
	case "openapi":
		if c.REST == nil || c.Spec == "" {
			return errors.New("select a REST operation and a local OpenAPI spec in the profile")
		}
	case "torque", "reporting":
	default:
		if _, ok := services[c.Provider]; !ok {
			return fmt.Errorf("unknown provider %q", c.Provider)
		}
	}
	if c.Provider != "postgres" && c.Relation != "" ||
		c.Provider != "graphql" && c.Graph != nil ||
		c.Provider != "openapi" && (c.REST != nil || c.Spec != "") {
		return errors.New("profile contains settings for a different provider")
	}
	return nil
}

// grantedScopes describes the token on data requests, which may be
// narrower than the original pairing.
func (c Config) grantedScopes() []string {
	if c.SubstrateToken != nil {
		return c.SubstrateToken.Scopes
	}
	if c.Warden != nil {
		return c.Warden.Scopes
	}
	return c.PairScopes
}

func (c Config) bearer(ctx context.Context, base string) (string, error) {
	token := os.Getenv(c.TokenVar)
	if c.LocalKeyRef != "" {
		if c.KeySource != nil {
			var err error
			token, err = c.KeySource(ctx, base, c.LocalKeyRef)
			if err != nil {
				return "", errors.New("cannot resolve local provider key")
			}
		} else {
			c.TokenFileVar = c.LocalKeyRef
		}
	}
	if c.TokenFileVar != "" {
		const maxToken = 16 << 10
		path := os.Getenv(c.TokenFileVar)
		if info, err := os.Stat(path); err != nil || !info.Mode().IsRegular() {
			return "", errors.New("expected regular bearer file")
		}
		f, err := os.Open(path)
		if err != nil {
			return "", errors.New("cannot open bearer file")
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() || c.LocalKeyRef != "" && info.Mode().Perm()&0077 != 0 {
			return "", errors.New("expected regular bearer file with private permissions for local keys")
		}
		b, err := io.ReadAll(io.LimitReader(f, maxToken+1))
		if err != nil || len(b) > maxToken {
			return "", errors.New("cannot read bounded bearer file")
		}
		token = strings.TrimSpace(string(b))
	}
	if !validKey(token) {
		return "", errors.New("missing or invalid bearer credential")
	}
	return token, nil
}

type bearerTransport struct{ token string }

func (t bearerTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	token := t.token
	if token == "" {
		return nil, connect.ErrDenied
	}
	r := req.Clone(req.Context())
	r.Header.Set("Authorization", "Bearer "+token)
	return http.DefaultTransport.RoundTrip(r)
}

func (c Config) open(ctx context.Context, base string, p connect.Policy, conn *Connection) ([]*connect.Source, func(), error) {
	if c.URLVar != "" {
		base = os.Getenv(c.URLVar)
	}
	noop := func() {}
	if base == "" {
		return nil, noop, errors.New("missing connection URL")
	}
	if c.Provider == "postgres" {
		schema, table, ok := strings.Cut(c.Relation, ".")
		if !ok || c.TokenVar != "" {
			return nil, noop, connect.ErrInvalid
		}
		pool, err := pgxpool.New(ctx, base)
		if err != nil {
			return nil, noop, errors.New("invalid PostgreSQL connection configuration")
		}
		s, err := connect.Postgres(ctx, pool, schema, table, p)
		if err != nil {
			pool.Close()
			return nil, noop, errors.New("cannot inspect selected PostgreSQL relation")
		}
		return []*connect.Source{s}, pool.Close, nil
	}
	u, err := parseBase(base)
	if err != nil {
		return nil, noop, err
	}
	if c.Audience != "" {
		d, err := Discover(ctx, base)
		if err != nil {
			return nil, noop, err
		}
		if d.Service == nil || d.Service.Audience != c.Audience {
			return nil, noop, errors.New("expected service audience was not advertised")
		}
	}
	client := httpClient()
	if c.Warden != nil || c.TokenSource != nil {
		if !protected(u) {
			return nil, noop, errors.New("renewable credentials require HTTPS or loopback")
		}
		mint := c.TokenSource
		if c.Warden != nil {
			mint, err = c.Warden.source()
			if err != nil {
				return nil, noop, err
			}
		}
		client.Transport = &renewingTransport{base: base, mint: mint, now: time.Now}
	} else if c.TokenVar != "" || c.TokenFileVar != "" || c.LocalKeyRef != "" {
		if !protected(u) {
			return nil, noop, errors.New("bearer token requires HTTPS or loopback")
		}
		token, err := c.bearer(ctx, base)
		if err != nil {
			return nil, noop, err
		}
		if c.SubstrateToken != nil {
			client.Transport = &renewingTransport{base: base, mint: c.SubstrateToken.source(token, c.Audience), now: time.Now}
		} else {
			client.Transport = bearerTransport{token}
		}
	}
	h := connect.HTTP{Base: base, Client: client}
	var s *connect.Source
	switch c.Provider {
	case "reporting":
		sources, e := connect.Reporting(ctx, h, p)
		return sources, noop, e
	case "torque":
		scopes := c.grantedScopes()
		s = connect.Torque(h, p, c.LocalKeyRef != "" && len(scopes) == 0 || slices.Contains(scopes, "torque.write"))
	case "openapi":
		spec, e := os.ReadFile(c.Spec)
		if e != nil {
			return nil, noop, e
		}
		s, err = wire.OpenAPI(h, spec, *c.REST, p)
	case "graphql":
		s, err = wire.GraphQL(ctx, h, *c.Graph, p)
	default:
		adapters, ok := services[c.Provider]
		if !ok {
			return nil, noop, fmt.Errorf("unknown provider %q", c.Provider)
		}
		sources := make([]*connect.Source, 0, len(adapters))
		for _, makeSource := range adapters {
			sources = append(sources, makeSource(h, p))
		}
		if len(c.CerberusOperations) > 0 {
			conn.Cerberus, err = cerberus.New(h, c.CerberusOperations, func() {
				for _, s := range sources {
					s.Invalidate()
				}
			})
			if err != nil {
				return nil, noop, err
			}
		}
		return sources, noop, nil
	}
	if err != nil {
		return nil, noop, err
	}
	return []*connect.Source{s}, noop, nil
}

// Connection owns a group of operations sharing a provider binding.
// Close it after serving the last user of the registry.
type Connection struct {
	*connect.Registry
	Cerberus *cerberus.Client `json:"-"`
	Provider string
	Policy   connect.Policy
	Close    func()
}

// Open applies profile overrides to defaults. Credentials are resolved once,
// so a change of identity always starts with a separate cache.
func Open(ctx context.Context, path string, defaults connect.Policy) (*Connection, error) {
	c, err := Load(path)
	if err != nil {
		return nil, err
	}
	return c.Open(ctx, defaults)
}

// Open resolves one immutable binding with its own cache.
func (c Config) Open(ctx context.Context, defaults connect.Policy) (*Connection, error) {
	if err := c.validate(&defaults); err != nil {
		return nil, err
	}
	return c.bind(ctx, "", defaults)
}
func Reporting(ctx context.Context, base string, p connect.Policy) (*Connection, error) {
	return (Config{Provider: "reporting"}).bind(ctx, base, p)
}
func Postgres(ctx context.Context, relation string, p connect.Policy) (*Connection, error) {
	return (Config{Provider: "postgres", Relation: relation, URLVar: "CONNECT_DATABASE_URL"}).bind(ctx, "", p)
}
func (c Config) bind(ctx context.Context, base string, p connect.Policy) (*Connection, error) {
	conn := &Connection{Provider: c.Provider, Policy: p}
	sources, closeFn, err := c.open(ctx, base, p, conn)
	if err != nil {
		return nil, err
	}
	r, err := connect.NewRegistry(sources...)
	if err != nil {
		closeFn()
		return nil, err
	}
	if c.Sources != nil {
		selected := []*connect.Source{}
		for _, id := range c.Sources {
			s, e := r.Lookup(id)
			if e != nil {
				closeFn()
				return nil, e
			}
			selected = append(selected, s)
		}
		r, err = connect.NewRegistry(selected...)
		if err != nil {
			closeFn()
			return nil, err
		}
	}
	conn.Registry, conn.Close = r, closeFn
	return conn, nil
}

// ReadCatalog loads a saved snapshot without touching the provider.
func ReadCatalog(path string) (connect.Catalog, error) {
	var c connect.Catalog
	if err := readFile(path, &c); err != nil {
		return c, err
	}
	return c, c.Validate()
}
