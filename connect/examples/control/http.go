package main

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	costs "github.com/hollis-labs/manifold-modules/connect/examples/costs"
	resources "github.com/hollis-labs/manifold-modules/connect/examples/resources"
	tasks "github.com/hollis-labs/manifold-modules/connect/examples/tasks"
	"github.com/hollis-labs/manifold-modules/connect/management"
)

type panel struct {
	open         func(context.Context) (*management.Service, error)
	svc          *management.Service
	name, source string
	change       sync.Mutex
}

// A failed activation leaves a draft that the next explicit retry can probe.
func (p *panel) ready(ctx context.Context) (management.State, error) {
	p.change.Lock()
	defer p.change.Unlock()
	opening := p.svc == nil
	if opening {
		svc, err := p.open(ctx)
		if err != nil {
			return management.State{}, err
		}
		p.svc = svc
	}
	state, err := p.svc.Get(p.name)
	if errors.Is(err, management.ErrMissing) {
		state, err = p.svc.Configure(p.name, "", management.Plan{Target: p.name, Sources: []string{p.source}})
	}
	if err != nil || state.Active != nil {
		return state, err
	}
	if state.Pending != nil {
		if opening {
			// Open already attempted the restore.
			if state.RestoreIssue == "provider_denied" {
				return state, connect.ErrDenied
			}
			return state, connect.ErrUnavailable
		}
		return p.svc.Restore(ctx, p.name, state.Revision)
	}
	return p.svc.Activate(ctx, p.name, state.Revision)
}

type page struct {
	Data     any    `json:"data"`
	Editable bool   `json:"editable"`
	TTL      string `json:"ttl"`
	Revision string `json:"revision"`
}

func (p *panel) read(ctx context.Context, q connect.Query, refresh bool) (page, error) {
	state, err := p.ready(ctx)
	if err != nil {
		return page{}, err
	}
	out := page{Revision: state.Revision}
	err = p.svc.Use(p.name, func(reg *connect.Registry) error {
		src, err := reg.Lookup(p.source)
		if err != nil {
			return err
		}
		out.TTL = src.CachePolicy().TTL.String()
		out.Editable = len(src.Describe().Actions) > 0
		switch p.name {
		case "cerberus":
			client, e := resources.New(src)
			if e != nil {
				return e
			}
			out.Data, err = client.List(ctx, q, refresh)
		case "reporting":
			client, e := costs.New(src)
			if e != nil {
				return e
			}
			out.Data, err = client.List(ctx, q, refresh)
		default:
			out.Data, err = src.Read(ctx, q, refresh)
		}
		return err
	})
	return out, err
}

type edit struct {
	Revision string `json:"revision"`
	Action   string `json:"action"`
	ID       string `json:"id"`
	Before   string `json:"before"`
	Value    string `json:"value"`
}

// Re-read the selected field before submitting a single provider verb.
// This catches a stale drawer but cannot provide provider-side compare and swap.
func (p *panel) edit(ctx context.Context, in edit) error {
	if in.ID == "" || strings.TrimSpace(in.Value) == "" || (in.Action != "rename" && in.Action != "transition") {
		return connect.ErrInvalid
	}
	p.change.Lock()
	defer p.change.Unlock()
	if p.svc == nil {
		return management.ErrConflict
	}
	state, err := p.svc.Get(p.name)
	if err != nil || state.Revision != in.Revision {
		return management.ErrConflict
	}
	return p.svc.Use(p.name, func(reg *connect.Registry) error {
		src, err := reg.Lookup(tasks.SourceID)
		if err != nil {
			return err
		}
		if len(src.Describe().Actions) == 0 {
			return connect.ErrDenied
		}
		client, err := tasks.New(src)
		if err != nil {
			return err
		}
		latest, err := client.List(ctx, connect.Query{ID: in.ID}, true)
		if err != nil {
			return err
		}
		if latest.State != "fresh" {
			return connect.ErrUnavailable
		}
		if len(latest.Rows) == 0 {
			return connect.ErrSchema
		}
		row := latest.Rows[0]
		if in.Action == "rename" {
			if row.Title != in.Before {
				return management.ErrConflict
			}
			_, err = client.Rename(ctx, in.ID, in.Value)
		} else {
			if row.Status != in.Before {
				return management.ErrConflict
			}
			_, err = client.Transition(ctx, in.ID, in.Value)
		}
		return err
	})
}

type settings struct {
	Revision string `json:"revision"`
	TTL      string `json:"ttl"`
}

func (p *panel) configure(ctx context.Context, in settings) error {
	p.change.Lock()
	defer p.change.Unlock()
	if in.TTL == "" || in.Revision == "" {
		return connect.ErrInvalid
	}
	if p.svc == nil {
		return management.ErrConflict
	}
	plan := management.Plan{Target: p.name, Sources: []string{p.source}, TTL: in.TTL}
	staged, err := p.svc.Configure(p.name, in.Revision, plan)
	if err != nil {
		return err
	}
	_, err = p.svc.Activate(ctx, p.name, staged.Revision)
	return err
}

func decode(w http.ResponseWriter, r *http.Request, dst any) error {
	d := json.NewDecoder(http.MaxBytesReader(w, r.Body, 8192))
	d.DisallowUnknownFields()
	if d.Decode(dst) != nil || d.Decode(new(any)) != io.EOF {
		return connect.ErrInvalid
	}
	return nil
}

func send(w http.ResponseWriter, value any, err error) {
	w.Header().Set("Content-Type", "application/json")
	if err != nil {
		status, code := 502, "provider"
		switch {
		case errors.Is(err, connect.ErrDenied):
			status, code = 403, "denied"
		case errors.Is(err, management.ErrConflict):
			status, code = 409, "changed"
		case errors.Is(err, management.ErrStore):
			status, code = 503, "settings"
		case errors.Is(err, connect.ErrInvalid):
			status, code = 400, "invalid"
		case errors.Is(err, connect.ErrSchema):
			code = "schema"
		case errors.Is(err, context.DeadlineExceeded):
			status, code = 504, "timeout"
		}
		w.WriteHeader(status)
		value = map[string]string{"error": code}
	}
	json.NewEncoder(w).Encode(value)
}

func (a *app) handler(addr string, static http.Handler) http.Handler {
	mux := http.NewServeMux()
	mux.Handle("GET /", static)
	mux.HandleFunc("GET /api/config", func(w http.ResponseWriter, r *http.Request) {
		enabled := map[string]bool{}
		for name := range a.panels {
			enabled[name] = true
		}
		send(w, map[string]any{"fixture": a.fixture, "persistent": a.persistent, "enabled": enabled}, nil)
	})
	mux.HandleFunc("GET /api/data/{provider}", func(w http.ResponseWriter, r *http.Request) {
		p := a.panels[r.PathValue("provider")]
		if p == nil {
			http.NotFound(w, r)
			return
		}
		v := r.URL.Query()
		q := connect.Query{ID: v.Get("id"), Cursor: v.Get("cursor"), Limit: 500}
		if p.name == "torque" {
			q.Limit = 25
		}
		data, err := p.read(r.Context(), q, v.Get("refresh") == "1")
		send(w, data, err)
	})
	mux.HandleFunc("POST /api/tasks", func(w http.ResponseWriter, r *http.Request) {
		p := a.panels["torque"]
		if p == nil {
			http.NotFound(w, r)
			return
		}
		var in edit
		err := decode(w, r, &in)
		if err == nil {
			err = p.edit(r.Context(), in)
		}
		send(w, struct{}{}, err)
	})
	mux.HandleFunc("POST /api/settings/{provider}", func(w http.ResponseWriter, r *http.Request) {
		p := a.panels[r.PathValue("provider")]
		if p == nil {
			http.NotFound(w, r)
			return
		}
		var in settings
		err := decode(w, r, &in)
		if err == nil {
			err = p.configure(r.Context(), in)
		}
		send(w, struct{}{}, err)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("Content-Security-Policy", "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		if r.Host != addr || (r.Method == "POST" && (r.Header.Get("Origin") != "http://"+addr || r.Header.Get("Content-Type") != "application/json")) {
			http.Error(w, "unexpected request", 403)
			return
		}
		ctx, cancel := context.WithTimeout(r.Context(), 25*time.Second)
		defer cancel()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}
