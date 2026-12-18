// Command control serves the local Connect control surface example.
package main

import (
	"context"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strconv"
	"syscall"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/internal/demo"
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

var sources = map[string]string{
	"torque":    "torque.tasks",
	"cerberus":  "cerberus.resources",
	"reporting": "reporting.queries.q_llm_cost_daily",
}

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	port := flag.Int("port", 8743, "loopback port (0 selects a free port)")
	dir := flag.String("settings", "", "existing private directory for this instance's cache settings")
	static := flag.String("assets", "examples/control/dist", "compiled review UI")
	var targets = map[string]profiles.Config{}
	flag.Func("profile", "trusted JSON profile, repeat for each provider (disables all fixtures)", func(path string) error {
		cfg, err := profiles.Load(path)
		if err != nil {
			return err
		}
		if _, ok := sources[cfg.Provider]; !ok {
			return errors.New("expected torque, cerberus or reporting profile")
		}
		if _, exists := targets[cfg.Provider]; exists {
			return errors.New("duplicate provider")
		}
		targets[cfg.Provider] = cfg
		return nil
	})
	flag.Parse()
	if _, err := os.Stat(filepath.Join(*static, "index.html")); err != nil {
		return errors.New("build the interface with node examples/control/build.mjs first")
	}
	if *dir != "" {
		if info, err := os.Stat(*dir); err != nil || !info.IsDir() {
			return errors.New("expected existing settings directory")
		}
	}
	fixture := len(targets) == 0
	if fixture {
		srv := demo.New()
		defer srv.Close()
		if err := os.Setenv("CONTROL_FIXTURE_URL", srv.URL); err != nil {
			return err
		}
		for name := range sources {
			c := profiles.Config{Version: connect.CatalogVersion, Provider: name, URLVar: "CONTROL_FIXTURE_URL"}
			if name == "torque" {
				c.LocalKeyRef = "fixture"
				c.KeySource = func(context.Context, string, string) (string, error) { return "disposable", nil }
			}
			targets[name] = c
		}
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	app, err := newApp(targets, *dir, fixture)
	if err != nil {
		return err
	}
	defer app.close()
	ln, err := net.Listen("tcp4", "127.0.0.1:"+strconv.Itoa(*port))
	if err != nil {
		return err
	}
	defer ln.Close()
	addr := ln.Addr().String()
	server := &http.Server{Handler: app.handler(addr, http.FileServer(http.Dir(*static))), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, WriteTimeout: 35 * time.Second, IdleTimeout: time.Minute}
	done := make(chan error, 1)
	go func() { done <- server.Serve(ln) }()
	fmt.Println("Manifold Connect · http://" + addr)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		return server.Shutdown(drain)
	}
}

type app struct {
	panels     map[string]*panel
	fixture    bool
	persistent bool
}

// Each pane has its own manager so a slow activation cannot serialize the
// first reads or settings changes for other destinations.
func newApp(targets map[string]profiles.Config, dir string, fixture bool) (*app, error) {
	a := &app{panels: map[string]*panel{}, fixture: fixture, persistent: dir != ""}
	mode := "provider"
	if fixture {
		mode = "demo"
	}
	for name, cfg := range targets {
		id := sources[name]
		if id == "" || name != cfg.Provider {
			a.close()
			return nil, connect.ErrInvalid
		}
		defaults := connect.Policy{TTL: 30 * time.Second, MaxEntries: 32}
		if name == "reporting" {
			defaults.TTL = 5 * time.Minute
		}
		profilesByName := map[string]profiles.Config{name: cfg}
		if err := cfg.Validate(defaults); err != nil {
			a.close()
			return nil, fmt.Errorf("%s profile: %w", name, err)
		}
		// Persisted connections are re-probed on first use, so the listener
		// and other panels can start even when a provider is offline.
		a.panels[name] = &panel{name: name, source: id, open: func(ctx context.Context) (*management.Service, error) {
			if dir == "" {
				return management.New(profilesByName, defaults)
			}
			return management.Open(ctx, profilesByName, defaults, management.FileStore(filepath.Join(dir, mode+"-"+name+".json")))
		}}
	}
	return a, nil
}
func (a *app) close() {
	for _, p := range a.panels {
		p.change.Lock()
		if p.svc != nil {
			p.svc.Close()
		}
		p.change.Unlock()
	}
}
