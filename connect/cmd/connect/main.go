package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"strconv"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/cerberus"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

//go:embed index.html
var index []byte

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
func run() error {
	setup := setupOptions()
	config := flag.String("config", "", "connector JSON profile")
	builtins := flag.Bool("builtins", false, "use offline service contracts for inspect, operations, catalog, generate or diff")
	offline := flag.String("catalog", "", "offline catalog snapshot")
	record := flag.String("id", "", "fetch a single record from a source supporting ID lookup")
	workstream := flag.String("workstream-id", "", "exact published workstream scope for an activity feed")
	cursor := flag.String("cursor", "", "provider continuation")
	pages := flag.Int("pages", 10, "maximum pages for walk")
	retries := flag.Int("retries", 0, "transient read retries, 0–5")
	swr := flag.Duration("swr", 0, "background refresh window after TTL")
	ttl := flag.Duration("ttl", 30*time.Second, "fresh lifetime, 0 disables caching")
	stale := flag.Duration("stale", 2*time.Minute, "extra lifetime on provider outage")
	pg := flag.String("pg", "", "read one schema.table via CONNECT_DATABASE_URL")
	reporting := flag.String("reporting", "", "read a Reporting base URL instead of fixtures")
	port := flag.Int("port", 8742, "loopback browser port")
	limit := flag.Int("limit", 50, "maximum rows")
	from := flag.String("from", "", "inclusive start day")
	to := flag.String("to", "", "inclusive end day")
	flag.Usage = func() {
		fmt.Fprintln(os.Stderr, "connect [flags] discover | provision OUTPUT | inspect | operations cerberus | catalog | diff FILE | read ID | walk ID | generate ID | test ID | serve")
		flag.PrintDefaults()
	}
	flag.Parse()
	if flag.NArg() == 0 {
		flag.Usage()
		return nil
	}
	selected := 0
	if *builtins {
		selected++
	}
	for _, v := range []string{*config, *offline, *pg, *reporting} {
		if v != "" {
			selected++
		}
	}
	if selected > 1 || *ttl < 0 || *stale < 0 || *swr < 0 || *retries < 0 || *retries > 5 {
		return connect.ErrInvalid
	}
	p := connect.Policy{TTL: *ttl, StaleIfError: *stale, StaleWhileRevalidate: *swr, Retries: *retries, MaxEntries: 32}
	ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
	defer cancel()
	preview := flag.Arg(0) == "inspect" && *setup != (setupFlags{})
	if flag.Arg(0) == "discover" || flag.Arg(0) == "provision" || preview {
		if *builtins || *pg != "" || *reporting != "" || *offline != "" {
			return connect.ErrInvalid
		}
		return setup.run(ctx, *config, p)
	}
	if *setup != (setupFlags{}) {
		return errors.New("setup flags require discover, inspect or provision")
	}
	if flag.Arg(0) == "operations" {
		if flag.NArg() != 2 || flag.Arg(1) != "cerberus" || !*builtins && *config == "" {
			return connect.ErrInvalid
		}
		ops := cerberus.Operations()
		if *config != "" {
			cfg, err := profiles.Load(*config)
			if err != nil {
				return err
			}
			if cfg.Provider != "cerberus" {
				return connect.ErrInvalid
			}
			if err := cfg.Validate(p); err != nil {
				return err
			}
			ops = cfg.CerberusOperations
		}
		type entry struct {
			Operation cerberus.Operation `json:"operation"`
			Scope     string             `json:"scope"`
		}
		list := make([]entry, 0, len(ops))
		for _, op := range ops {
			list = append(list, entry{op, op.Scope()})
		}
		enc := json.NewEncoder(os.Stdout)
		enc.SetIndent("", "  ")
		return enc.Encode(list)
	}
	var contract connect.Catalog
	var registry *connect.Registry
	var err error
	mode := "Local fixtures"
	if *builtins || *offline != "" {
		if *builtins {
			contract, err = profiles.BuiltinCatalog()
		} else {
			contract, err = profiles.ReadCatalog(*offline)
		}
		if err != nil {
			return err
		}
		switch flag.Arg(0) {
		case "catalog", "inspect", "generate", "diff":
		default:
			return errors.New("operation needs a bound provider")
		}
	} else if selected == 0 {
		srv := demo.New()
		defer srv.Close()
		h := connect.HTTP{Base: srv.URL, Client: srv.Client()}
		sources, e := connect.Reporting(ctx, h, p)
		if e != nil {
			return e
		}
		registry, err = connect.NewRegistry(append(sources, connect.Torque(h, p, true), connect.Cerberus(h, p))...)
		if err != nil {
			return err
		}
	} else {
		var conn *profiles.Connection
		switch {
		case *pg != "":
			conn, err = profiles.Postgres(ctx, *pg, p)
		case *config != "":
			conn, err = profiles.Open(ctx, *config, p)
		default:
			conn, err = profiles.Reporting(ctx, *reporting, p)
		}
		if err != nil {
			return err
		}
		defer conn.Close()
		registry = conn.Registry
		p = conn.Policy
		mode = conn.Provider + " · read only"
		for _, src := range registry.Catalog().Sources {
			if len(src.Actions) > 0 {
				mode = conn.Provider + " · live edits"
				break
			}
		}
	}
	if registry != nil {
		contract = registry.Catalog()
	}
	catalog := contract.Sources
	enc := json.NewEncoder(os.Stdout)
	enc.SetIndent("", "  ")

	q := connect.Query{WorkstreamID: *workstream, ID: *record, Limit: *limit, Cursor: *cursor, From: *from, To: *to}
	switch flag.Arg(0) {
	case "catalog":
		return enc.Encode(contract)
	case "inspect":
		return enc.Encode(catalog)
	case "diff":
		previous, err := profiles.ReadCatalog(flag.Arg(1))
		if err != nil {
			return err
		}
		changes, err := previous.Diff(contract)
		if err != nil {
			return err
		}
		if err = enc.Encode(changes); err != nil {
			return err
		}
		for _, v := range changes {
			if v.Breaking {
				return errors.New("incompatible connector changes")
			}
		}
		return nil
	case "read", "test", "walk":
		s, e := registry.Lookup(flag.Arg(1))
		if e != nil {
			return errors.New("select an ID from inspect")
		}
		if flag.Arg(0) == "walk" {
			return s.Walk(ctx, q, *pages, func(r connect.Result) error { return json.NewEncoder(os.Stdout).Encode(r) })
		}
		if flag.Arg(0) == "test" {
			q.Limit = 1
		}
		result, e := s.Read(ctx, q, false)
		if e != nil {
			return e
		}
		if flag.Arg(0) == "test" {
			return enc.Encode(map[string]any{"id": s.Describe().ID, "state": result.State, "as_of": result.AsOf})
		}
		return enc.Encode(result)
	case "generate":
		for _, d := range catalog {
			if d.ID == flag.Arg(1) {
				b, e := connect.Generate(d)
				if e != nil {
					return e
				}
				_, e = os.Stdout.Write(b)
				return e
			}
		}
		return errors.New("select an ID from inspect")
	case "serve":
		listener, e := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(*port))
		if e != nil {
			return e
		}
		addr := listener.Addr().String()
		fmt.Fprintf(os.Stderr, "Manifold Connect · %s · http://%s\n", mode, addr)
		server := &http.Server{Handler: browser(addr, mode, catalog, registry, p), ReadHeaderTimeout: 5 * time.Second, IdleTimeout: 30 * time.Second}
		return server.Serve(listener)
	}
	flag.Usage()
	return connect.ErrInvalid
}

func browser(addr, mode string, catalog []connect.Descriptor, sources *connect.Registry, p connect.Policy) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Host != addr {
			http.Error(w, "unexpected host", 403)
			return
		}
		if r.URL.Path == "/" && r.Method == "GET" {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Write(index)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		enc := json.NewEncoder(w)
		if r.URL.Path == "/catalog" && r.Method == "GET" {
			enc.Encode(map[string]any{"mode": mode, "sources": catalog, "ttl": p.TTL.String(), "stale": p.StaleIfError.String()})
			return
		}
		s, _ := sources.Lookup(r.URL.Query().Get("id"))
		if s == nil {
			http.NotFound(w, r)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 12*time.Second)
		defer cancel()
		var result any
		var err error
		switch r.Method + " " + r.URL.Path {
		case "GET /client":
			b, e := connect.Generate(s.Describe())
			if e != nil {
				http.Error(w, "unsupported schema", 422)
				return
			}
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			w.Write(b)
			return
		case "GET /read":
			q := r.URL.Query()
			limit := 50
			if q.Has("limit") {
				limit, err = strconv.Atoi(q.Get("limit"))
				if err != nil {
					http.Error(w, "invalid limit", 400)
					return
				}
			}
			result, err = s.Read(ctx, connect.Query{WorkstreamID: q.Get("workstream_id"), Limit: limit, Cursor: q.Get("cursor"), From: q.Get("from"), To: q.Get("to")}, q.Get("refresh") == "1")
		case "POST /run":
			if r.Header.Get("Origin") != "http://"+addr || r.Header.Get("Content-Type") != "application/json" {
				http.Error(w, "expected local JSON request", 403)
				return
			}
			var m connect.Mutation
			if json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096)).Decode(&m) != nil {
				http.Error(w, "invalid action", 400)
				return
			}
			result, err = s.Run(ctx, m)
		default:
			http.NotFound(w, r)
			return
		}
		if err != nil {
			if errors.Is(err, connect.ErrInvalid) {
				http.Error(w, err.Error(), 400)
			} else {
				http.Error(w, "Provider request failed", 502)
			}
			return
		}
		enc.Encode(result)
	})
}
