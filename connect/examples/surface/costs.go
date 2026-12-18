// Package costs demonstrates an app-owned Surface module backed by Connect.
// The app supplies a source already bound to a Reporting connection.
package costs

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/hollis-labs/manifold-modules/connect"
	costs "github.com/hollis-labs/manifold-modules/connect/examples/costs"
	"github.com/hollis-labs/surface/module"
)

type Module struct {
	module.Base
	Source *connect.Source
}

// New selects a source from an app-supplied registry. The app owns its lifetime.
func New(reg *connect.Registry) (*Module, error) {
	if reg == nil {
		return nil, errors.New("missing reporting connection")
	}
	s, err := reg.Lookup(costs.SourceID)
	if err != nil {
		return nil, err
	}
	return &Module{Source: s}, nil
}

var _ module.Module = (*Module)(nil)

func (*Module) Manifest() module.Manifest {
	return module.Manifest{ID: "costs", Title: "Model costs", Version: "0.0.1", About: "Browse daily model costs from Reporting."}
}

func (m *Module) Start(_ context.Context, h module.Host) error {
	if m.Source == nil {
		return errors.New("missing costs source")
	}
	client, err := costs.New(m.Source)
	if err != nil {
		return err
	}
	h.Handle("GET /source", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(m.Source.Describe())
	}))
	h.Handle("GET /daily", http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		q := r.URL.Query()
		data, err := client.List(r.Context(), connect.Query{From: q.Get("from"), To: q.Get("to")}, q.Get("refresh") == "1")
		if errors.Is(err, connect.ErrInvalid) {
			http.Error(w, "Invalid date range", 400)
			return
		}
		if err != nil {
			http.Error(w, "Could not load model costs", 502)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		json.NewEncoder(w).Encode(data)
	}))
	return nil
}
