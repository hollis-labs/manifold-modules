package management

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"strconv"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/manifold-modules/connect/profiles"
)

// Handler serves the management API relative to its mount. The app must
// restrict this handler to its administrative context. No data rows are served.
func (s *Service) Handler() http.Handler {
	mux := http.NewServeMux()
	mux.HandleFunc("GET /targets", func(w http.ResponseWriter, r *http.Request) { respond(w, s.Targets(), nil) })
	mux.HandleFunc("GET /targets/{name}/discovery", func(w http.ResponseWriter, r *http.Request) {
		d, err := s.Discover(r.Context(), r.PathValue("name"))
		// Keep internal links out of the admin response.
		out := map[string]any{"status": d.Status}
		if d.Service != nil {
			out["name"] = d.Service.Name
			out["audience"] = d.Service.Audience
			out["scopes"] = d.Service.Scopes
			if d.Service.Pairing != nil {
				out["pairing"] = d.Service.Pairing
			}
		}
		respond(w, out, err)
	})
	mux.HandleFunc("GET /targets/{name}/catalog", func(w http.ResponseWriter, r *http.Request) {
		cat, err := s.Inspect(r.Context(), r.PathValue("name"))
		respond(w, cat, err)
	})
	mux.HandleFunc("GET /connections", func(w http.ResponseWriter, r *http.Request) { respond(w, s.List(), nil) })
	mux.HandleFunc("GET /connections/{name}", func(w http.ResponseWriter, r *http.Request) {
		state, err := s.Get(r.PathValue("name"))
		respond(w, state, err)
	})
	mux.HandleFunc("GET /connections/{name}/catalog", func(w http.ResponseWriter, r *http.Request) {
		var cat connect.Catalog
		err := s.Use(r.PathValue("name"), func(reg *connect.Registry) error { cat = reg.Catalog(); return nil })
		respond(w, cat, err)
	})
	mux.HandleFunc("PUT /connections/{name}", func(w http.ResponseWriter, r *http.Request) {
		typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || typ != "application/json" {
			failure(w, 415, "expected_json")
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 64<<10))
		dec.DisallowUnknownFields()
		var p Plan
		if dec.Decode(&p) != nil || dec.Decode(new(any)) != io.EOF {
			failure(w, 400, "invalid_plan")
			return
		}
		revision, ok := match(w, r, true)
		if !ok {
			return
		}
		state, err := s.Configure(r.PathValue("name"), revision, p)
		respond(w, state, err)
	})
	mux.HandleFunc("POST /connections/{name}/key", func(w http.ResponseWriter, r *http.Request) {
		typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || typ != "application/json" {
			failure(w, 415, "expected_json")
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
		dec.DisallowUnknownFields()
		var body struct {
			Key string `json:"key"`
		}
		if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF {
			failure(w, 400, "invalid_key")
			return
		}
		rev, ok := match(w, r, false)
		if !ok {
			return
		}
		state, err := s.StageKey(r.PathValue("name"), rev, strings.NewReader(body.Key))
		respond(w, state, err)
	})
	mux.HandleFunc("POST /connections/{name}/pair", func(w http.ResponseWriter, r *http.Request) {
		typ, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
		if err != nil || typ != "application/json" {
			failure(w, 415, "expected_json")
			return
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4<<10))
		dec.DisallowUnknownFields()
		var body struct {
			Code string `json:"code"`
		}
		if dec.Decode(&body) != nil || dec.Decode(new(any)) != io.EOF {
			failure(w, 400, "invalid_code")
			return
		}
		rev, ok := match(w, r, false)
		if !ok {
			return
		}
		state, cred, err := s.Pair(r.Context(), r.PathValue("name"), rev, body.Code)
		var refused *connect.HTTPError
		switch {
		case errors.Is(err, profiles.ErrKeyStorage), errors.Is(err, profiles.ErrPairing) && cred.ID != "":
			// The provider issued a key that was not kept: name it for revocation.
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(409)
			json.NewEncoder(w).Encode(map[string]any{"error": "pairing_unsaved", "credential": cred})
		case errors.Is(err, profiles.ErrPairing):
			failure(w, 422, "pairing_requirements")
		case errors.As(err, &refused) && refused.Status >= 400 && refused.Status < 500:
			failure(w, 422, "pairing_refused")
		default:
			respond(w, state, err)
		}
	})
	for _, action := range []string{"test", "activate", "restore", "deactivate"} {
		mux.HandleFunc("POST /connections/{name}/"+action, func(w http.ResponseWriter, r *http.Request) {
			rev, ok := match(w, r, false)
			if !ok {
				return
			}
			name := r.PathValue("name")
			var result any
			var err error
			switch action {
			case "test":
				result, err = s.Test(r.Context(), name, rev)
			case "activate":
				result, err = s.Activate(r.Context(), name, rev)
			case "restore":
				result, err = s.Restore(r.Context(), name, rev)
			case "deactivate":
				result, err = s.Deactivate(name, rev)
			}
			respond(w, result, err)
		})
	}
	mux.HandleFunc("DELETE /connections/{name}", func(w http.ResponseWriter, r *http.Request) {
		rev, ok := match(w, r, false)
		if !ok {
			return
		}
		if err := s.Delete(r.PathValue("name"), rev); err != nil {
			respond(w, nil, err)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	})
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Cache-Control", "no-store")
		w.Header().Set("X-Content-Type-Options", "nosniff")
		ctx, cancel := context.WithTimeout(r.Context(), 30*time.Second)
		defer cancel()
		mux.ServeHTTP(w, r.WithContext(ctx))
	})
}

func match(w http.ResponseWriter, r *http.Request, create bool) (string, bool) {
	raw := r.Header.Get("If-Match")
	if raw == "" && create {
		return "", true
	}
	if raw == "" {
		failure(w, 428, "revision_required")
		return "", false
	}
	if len(r.Header.Values("If-Match")) != 1 || len(raw) < 3 || raw[0] != '"' || raw[len(raw)-1] != '"' {
		failure(w, 400, "invalid_revision")
		return "", false
	}
	return raw[1 : len(raw)-1], true
}

func failure(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	json.NewEncoder(w).Encode(map[string]string{"error": code})
}

// Provider errors can include data, DSNs or local paths. Publish stable codes only.
func respond(w http.ResponseWriter, v any, err error) {
	if err != nil {
		switch {
		case errors.Is(err, ErrStore):
			failure(w, 503, "settings_unavailable")
		case errors.Is(err, ErrMissing):
			failure(w, 404, "not_found")
		case errors.Is(err, ErrConflict):
			failure(w, 412, "revision_changed")
		case errors.Is(err, ErrActive):
			failure(w, 409, "deactivate_first")
		case errors.Is(err, profiles.ErrInactive):
			failure(w, 409, "inactive")
		case errors.Is(err, connect.ErrInvalid):
			failure(w, 422, "invalid_configuration")
		case errors.Is(err, connect.ErrDenied):
			failure(w, 502, "provider_denied")
		case errors.Is(err, connect.ErrSchema):
			failure(w, 502, "provider_schema")
		case errors.Is(err, context.DeadlineExceeded):
			failure(w, 504, "timeout")
		default:
			failure(w, 502, "provider_failed")
		}
		return
	}
	if state, ok := v.(State); ok {
		w.Header().Set("ETag", strconv.Quote(state.Revision))
	}
	w.Header().Set("Content-Type", "application/json")
	json.NewEncoder(w).Encode(v)
}
