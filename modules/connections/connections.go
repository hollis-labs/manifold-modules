// Package connections is the Connections module: a browser screen for an app's provider
// connections, over the app's Connect management handler (connect/management).
//
// The owner lists the connections and their state, pairs a provider with a one-time code,
// replaces a key (stage, test, then activate), deactivates a connection and restores a pending
// activation. The module keeps nothing of its own. Every action goes to the app's management
// service, which owns the targets, the settings, the staged key and the provider checks.
//
// The app hands the module its handler before it serves:
//
//	svc, err := management.Open(ctx, targets, policy, management.FileStore(path))
//	…
//	connections.Mount(connections.Backend{Manage: svc.Handler()})
//
// The module depends on no Connect package. Until Mount is called the view says connections
// are not set up in this app.
//
// A key or a pairing code arrives once in a request body and is passed straight to the
// management handler. It is never logged, stored, returned or put in a URL. With sign-in, only
// an owner or admin may use the routes unless Backend.Allow says otherwise.
package connections

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
	"regexp"
	"sync"

	"github.com/hollis-labs/surface/module"
)

func init() { module.Register(&mod{}) }

// Backend is what the app gives the module.
type Backend struct {
	// Manage is the Connect management handler, management.Service.Handler().
	Manage http.Handler
	// Allow decides who may use the screen and its routes. Nil: with sign-in, a person whose
	// role is owner or admin; with sign-in off, the app's one local owner.
	Allow func(*http.Request) bool
}

var (
	mountMu sync.RWMutex
	mounted Backend
)

// Mount gives the module the app's management handler. Call it before the app serves. A later
// call replaces the backend for the next request.
func Mount(b Backend) {
	mountMu.Lock()
	defer mountMu.Unlock()
	mounted = b
}

func backend() Backend {
	mountMu.RLock()
	defer mountMu.RUnlock()
	return mounted
}

type mod struct{ module.Base }

func (m *mod) Manifest() module.Manifest {
	return module.Manifest{
		ID: "connections", Title: "Connections", Version: "0.1.0",
		About: "The app's provider connections: pair a provider with a one-time code, replace a key (stage, test, activate), deactivate or restore. Backed by the app's Connect management service.",
		Views: []module.View{{
			ID: "connections", Title: "Connections", Icon: "plug", Width: 720, Height: 640, Menu: true, Bare: true,
			Render: module.Component("connections/main"),
		}},
	}
}

// Start serves the module's routes. Each forwards to the management handler.
func (m *mod) Start(_ context.Context, h module.Host) error {
	h.Handle("GET /targets", guard(func(w http.ResponseWriter, r *http.Request, b Backend) {
		forward(w, r, b, "GET", "/targets", "", nil)
	}))
	h.Handle("GET /connections", guard(func(w http.ResponseWriter, r *http.Request, b Backend) {
		forward(w, r, b, "GET", "/connections", "", nil)
	}))
	h.Handle("POST /connections/{name}/{action}", guard(action))
	return nil
}

var validName = regexp.MustCompile("^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$")

// request is the body of every action. Only the fields an action names are accepted.
type request struct {
	Revision string `json:"revision"`
	Target   string `json:"target"`
	Key      string `json:"key"`
	Code     string `json:"code"`
}

func action(w http.ResponseWriter, r *http.Request, b Backend) {
	name, act := r.PathValue("name"), r.PathValue("action")
	if !validName.MatchString(name) {
		fail(w, http.StatusUnprocessableEntity, "invalid_name")
		return
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	dec.DisallowUnknownFields()
	var in request
	if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	path := "/connections/" + name
	// Each action names the body fields it takes; anything else is refused.
	var (
		method = "POST"
		body   any
		ok     bool
	)
	switch act {
	case "create":
		method, ok = "PUT", in.Target != "" && in.Revision == "" && in.Key == "" && in.Code == ""
		body = map[string]string{"target": in.Target}
	case "key":
		path, ok = path+"/key", in.Key != "" && in.Target == "" && in.Code == ""
		body = map[string]string{"key": in.Key}
	case "pair":
		path, ok = path+"/pair", in.Code != "" && in.Target == "" && in.Key == ""
		body = map[string]string{"code": in.Code}
	case "test", "activate", "restore", "deactivate":
		path, ok = path+"/"+act, in.Target == "" && in.Key == "" && in.Code == ""
	case "delete":
		method, ok = "DELETE", in.Target == "" && in.Key == "" && in.Code == ""
	default:
		fail(w, http.StatusNotFound, "unknown_action")
		return
	}
	if !ok || (act != "create" && in.Revision == "") {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	forward(w, r, b, method, path, in.Revision, body)
}

// forward calls the management handler in process with the revision as If-Match. Its
// response, a JSON state or a stable error code, goes back unchanged.
func forward(w http.ResponseWriter, r *http.Request, b Backend, method, path, revision string, body any) {
	var data []byte
	if body != nil {
		var err error
		if data, err = json.Marshal(body); err != nil {
			fail(w, http.StatusBadRequest, "invalid_request")
			return
		}
	}
	req, err := http.NewRequestWithContext(r.Context(), method, path, bytes.NewReader(data))
	if err != nil {
		fail(w, http.StatusBadRequest, "invalid_request")
		return
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if revision != "" {
		req.Header.Set("If-Match", `"`+revision+`"`)
	}
	w.Header().Set("Cache-Control", "no-store")
	b.Manage.ServeHTTP(w, req)
}

func guard(next func(http.ResponseWriter, *http.Request, Backend)) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// A page on another site must not drive this screen: refuse what a browser marks as
		// cross-site, and a POST that is not JSON (a "simple" request needs no CORS preflight).
		if r.Header.Get("Sec-Fetch-Site") == "cross-site" {
			fail(w, http.StatusForbidden, "cross_site")
			return
		}
		if r.Method == http.MethodPost {
			if typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type")); err != nil || typ != "application/json" {
				fail(w, http.StatusUnsupportedMediaType, "expected_json")
				return
			}
		}
		b := backend()
		if !allowed(r, b) {
			fail(w, http.StatusForbidden, "forbidden")
			return
		}
		if b.Manage == nil {
			fail(w, http.StatusServiceUnavailable, "not_mounted")
			return
		}
		next(w, r, b)
	})
}

func allowed(r *http.Request, b Backend) bool {
	if b.Allow != nil {
		return b.Allow(r)
	}
	u, ok := module.UserOf(r.Context())
	if !ok {
		return true // sign-in off: the app's one local owner
	}
	return u.Person() && (u.Role == "owner" || u.Role == "admin")
}

func fail(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": code})
}
