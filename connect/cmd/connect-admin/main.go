// Command connect-admin runs an isolated local instance of the management API.
// The owning app normally mounts management.Service.Handler on its admin mux.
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
	"strings"
	"syscall"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

func main() {
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}

func run() error {
	bootstrap := flag.Bool("bootstrap", false, "initialize declared aliases on startup (requires -state)")
	settings := flag.String("state", "", "app-private connection settings file")
	configs := map[string]profiles.Config{}
	flag.Func("target", "trusted alias=profile.json (repeatable)", func(pair string) error {
		name, path, ok := strings.Cut(pair, "=")
		if !ok || name == "" || path == "" {
			return errors.New("expected alias=profile.json")
		}
		if _, exists := configs[name]; exists {
			return errors.New("duplicate target")
		}
		cfg, err := profiles.Load(path)
		if err != nil {
			return err
		}
		configs[name] = cfg
		return nil
	})
	flag.Parse()
	if len(configs) == 0 || flag.NArg() != 0 {
		return errors.New("use -target alias=profile.json")
	}
	defaults := connect.Policy{TTL: 30 * time.Second, StaleIfError: 2 * time.Minute, MaxEntries: 32}
	var svc *management.Service
	var err error
	if *bootstrap {
		if *settings == "" {
			return errors.New("-bootstrap requires -state")
		}
		var issues []management.StartupIssue
		svc, issues, err = management.Bootstrap(context.Background(), configs, defaults, management.FileStore(*settings))
		for _, issue := range issues {
			fmt.Fprintf(os.Stderr, "connection %q: %s (credential ID %q)\n", issue.Name, issue.Reason, issue.CredentialID)
		}
	} else if *settings == "" {
		svc, err = management.New(configs, defaults)
	} else {
		svc, err = management.Open(context.Background(), configs, defaults, management.FileStore(*settings))
	}
	if err != nil {
		return err
	}
	defer svc.Close()
	// A short private directory avoids platform-specific Unix socket path limits.
	dir, err := os.MkdirTemp("/tmp", "connect-admin-")
	if err != nil {
		return err
	}
	defer os.Remove(dir)
	path := filepath.Join(dir, "admin.sock")
	listener, err := net.Listen("unix", path)
	if err != nil {
		return err
	}
	defer listener.Close()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	server := &http.Server{Handler: svc.Handler(), ReadHeaderTimeout: 5 * time.Second, ReadTimeout: 10 * time.Second, IdleTimeout: 30 * time.Second, WriteTimeout: 40 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Println(path)
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		drain, cancel := context.WithTimeout(context.Background(), 35*time.Second)
		defer cancel()
		return server.Shutdown(drain)
	}
}
