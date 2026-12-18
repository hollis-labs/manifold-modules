package main

import (
	"context"
	"encoding/json"
	"errors"
	"flag"
	"os"
	"strings"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

type setupFlags struct {
	provider, endpoint, token, tokenFile, localKey, audience, sources, relation string
	replace                                                                     bool
}

func setupOptions() *setupFlags {
	var f setupFlags
	flag.StringVar(&f.provider, "provider", "", "inspect or provision a service (see -builtins inspect), torque, reporting or postgres")
	flag.StringVar(&f.endpoint, "url-env", "", "environment variable naming the service URL or DSN")
	flag.StringVar(&f.token, "bearer-env", "", "environment variable holding the bearer token")
	flag.StringVar(&f.tokenFile, "bearer-file-env", "", "environment variable holding the token file path")
	flag.StringVar(&f.localKey, "local-key-ref", "", "environment variable holding a dedicated provider key file path")
	flag.StringVar(&f.audience, "audience", "", "require an advertised audience on every open")
	flag.StringVar(&f.sources, "sources", "", "comma-separated source IDs to verify and include")
	flag.StringVar(&f.relation, "relation", "", "PostgreSQL schema.table for provisioning")
	flag.BoolVar(&f.replace, "replace", false, "replace an existing profile after successful verification")
	return &f
}

func (f setupFlags) run(ctx context.Context, template string, p connect.Policy) error {
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")
	if flag.Arg(0) == "discover" {
		if flag.NArg() != 1 || flag.NFlag() != 1 || f.endpoint == "" {
			return errors.New("use -url-env NAME discover")
		}
		d, err := profiles.Discover(ctx, os.Getenv(f.endpoint))
		if err != nil {
			return err
		}
		return enc.Encode(d)
	}
	if flag.Arg(0) == "inspect" {
		if flag.NArg() != 1 || f.replace {
			return connect.ErrInvalid
		}
	} else if flag.NArg() != 2 || flag.Arg(1) == "" {
		return errors.New("expected provision OUTPUT")
	}
	if (template == "") == (f.provider == "") {
		return errors.New("use -provider NAME or -config TEMPLATE")
	}
	c := profiles.Config{Version: connect.CatalogVersion, Provider: f.provider}
	if template != "" {
		var err error
		c, err = profiles.Load(template)
		if err != nil {
			return err
		}
	}
	if f.endpoint != "" {
		c.URLVar = f.endpoint
	}
	if f.token != "" || f.tokenFile != "" || f.localKey != "" {
		c.TokenVar, c.TokenFileVar, c.LocalKeyRef = f.token, f.tokenFile, f.localKey
	}
	if f.audience != "" {
		c.Audience = f.audience
	}
	if f.sources != "" {
		c.Sources = strings.Split(f.sources, ",")
	}
	if f.relation != "" {
		c.Relation = f.relation
	}
	if flag.Arg(0) == "inspect" {
		conn, err := c.Open(ctx, p)
		if err != nil {
			return err
		}
		defer conn.Close()
		return enc.Encode(conn.Catalog().Sources)
	}
	// Match the regular CLI's precedence: explicit profile values win.
	if c.TTL == "" {
		c.TTL = p.TTL.String()
	}
	if c.Stale == "" {
		c.Stale = p.StaleIfError.String()
	}
	if c.Refresh == "" {
		c.Refresh = p.StaleWhileRevalidate.String()
	}
	if c.Retries == nil {
		c.Retries = &p.Retries
	}
	v, err := c.Provision(ctx, flag.Arg(1), p, f.replace)
	if err != nil {
		return err
	}
	return enc.Encode(v)
}
