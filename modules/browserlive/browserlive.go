// Package browserlive gives a signed-in Surface owner a live view of an agent-browser session.
package browserlive

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/hollis-labs/surface/module"
)

func init() { module.Register(&mod{}) }

const id = "browserlive"

type mod struct{ module.Base }

func (*mod) Manifest() module.Manifest {
	return module.Manifest{
		ID: id, Title: "Live Browser", Version: "0.1.0",
		About: "Watch an agent browser and explicitly take or release control.",
		Views: []module.View{{
			ID: id, Title: "Live Browser", Icon: "monitor", Width: 1100, Height: 760,
			Menu: true, Bare: true, Render: module.Component(id + "/main"),
		}},
	}
}

func (*mod) Start(ctx context.Context, h module.Host) error {
	p := &proxy{lifetime: ctx, viewers: make(map[string]*viewer)}
	h.Handle("GET /sessions/{agent}/{task}/{session}/stream", http.HandlerFunc(p.serve))
	h.Handle("POST /sessions/{agent}/{task}/{session}/takeover", http.HandlerFunc(p.serve))
	h.Handle("POST /sessions/{agent}/{task}/{session}/input", http.HandlerFunc(p.serve))
	return nil
}

type proxy struct {
	lifetime context.Context
	mu       sync.Mutex
	viewers  map[string]*viewer
}

type viewer struct {
	mu                   sync.Mutex
	lease, owner, origin string
	takeover             bool
}

var (
	scopeID      = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
	sessionID    = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
	tokenPattern = regexp.MustCompile(`^[!-~]{32,512}$`)
	transport    = &http.Transport{
		DialContext:         (&net.Dialer{Timeout: 5 * time.Second}).DialContext,
		TLSHandshakeTimeout: 5 * time.Second, ResponseHeaderTimeout: 10 * time.Second,
		IdleConnTimeout: 30 * time.Second,
	}
)

func serviceOrigin(value string) (string, error) {
	u, err := url.Parse(value)
	if err == nil && u.Hostname() != "" && u.User == nil && u.RawQuery == "" && !u.ForceQuery &&
		!strings.Contains(value, "#") && (u.Path == "" || u.EscapedPath() == "/") {
		ip := net.ParseIP(u.Hostname())
		if u.Scheme == "https" || (u.Scheme == "http" &&
			(strings.EqualFold(u.Hostname(), "localhost") || (ip != nil && ip.IsLoopback()))) {
			return u.Scheme + "://" + u.Host, nil
		}
	}
	return "", errors.New("use an HTTPS origin or an HTTP loopback origin")
}

func fail(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// allowUnauthenticatedOwner is the per-app opt-in for an app with auth off: its one implicit
// owner may use Live Browser. Off by default ("loopback is not trusted").
const allowUnauthenticatedOwner = "SURFACE_BROWSERLIVE_ALLOW_UNAUTHENTICATED_OWNER"

// implicitOwner is the viewer id of an auth-off app's implicit owner.
const implicitOwner = "implicit-owner"

// ownerOf returns the viewer a request may act as: the signed-in owner, or, when the app has
// auth off and its deployer opted in, the app's implicit owner. An app with sign-in puts a user
// on every request to this route (it is not Public), so a request without one comes from an app
// with auth off, where whoever reaches the app already holds the terminal and Files, and so the
// operator credential on disk; the opt-in only stops Live Browser being the one thing refused.
// A signed-in caller who is not the owner is refused either way.
func ownerOf(r *http.Request) (string, bool) {
	user, signedIn := module.UserOf(r.Context())
	if signedIn {
		return user.ID, user.Person() && user.Role == "owner" && user.ID != ""
	}
	return implicitOwner, os.Getenv(allowUnauthenticatedOwner) == "1"
}

func (p *proxy) serve(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("X-Content-Type-Options", "nosniff")
	viewer, ok := ownerOf(r)
	if !ok || r.Header.Get("Sec-Fetch-Site") != "same-origin" || r.Header.Get("X-Requested-With") != "XMLHttpRequest" {
		fail(w, http.StatusForbidden, "Open Live Browser from the signed-in owner desk.")
		return
	}

	agent, task, session := r.PathValue("agent"), r.PathValue("task"), r.PathValue("session")
	if !scopeID.MatchString(agent) || !scopeID.MatchString(task) || !sessionID.MatchString(session) ||
		r.URL.RawQuery != "" {
		fail(w, http.StatusBadRequest, "Invalid browser session address.")
		return
	}
	operation := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
	path := "/v1/browser/" + agent + "/" + task + "/" + session
	origin, err := serviceOrigin(os.Getenv("SURFACE_BROWSERLIVE_SERVICE_URL"))
	if err != nil {
		fail(w, http.StatusServiceUnavailable, "The browser service origin is unavailable.")
		return
	}
	if operation == "stream" {
		if r.Method != http.MethodGet {
			w.Header().Set("Allow", http.MethodGet)
			fail(w, http.StatusMethodNotAllowed, "Use GET to connect the live viewer.")
			return
		}
		p.stream(w, r, origin, path, viewer)
		return
	}
	p.control(w, r, origin, path, operation, viewer)
}

func upstream(ctx context.Context, method, target string, body io.Reader) (*http.Response, error) {
	name := os.Getenv("SURFACE_BROWSERLIVE_OPERATOR_TOKEN_FILE")
	// #nosec G703 -- This path is supplied by the Surface server operator via its environment.
	info, err := os.Stat(name)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("browser operator credential is unavailable")
	}
	// #nosec G304 G703 -- Read the credential from the operator-configured file.
	file, err := os.Open(name)
	if err != nil {
		return nil, errors.New("browser operator credential is unavailable")
	}
	defer func() { _ = file.Close() }()
	info, err = file.Stat()
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0o077 != 0 {
		return nil, errors.New("browser operator credential is unavailable")
	}
	data, err := io.ReadAll(io.LimitReader(file, 4097))
	token := strings.TrimSpace(string(data))
	if err != nil || len(data) > 4096 || !tokenPattern.MatchString(token) {
		return nil, errors.New("browser operator credential is unavailable")
	}
	// #nosec G704 -- The origin is server configuration and path segments are validated before assembly.
	req, err := http.NewRequestWithContext(ctx, method, target, body)
	if err != nil {
		return nil, errors.New("invalid browser service request")
	}
	req.Header.Set("Authorization", "Bearer "+token)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	// RoundTrip uses only the configured origin and never follows a redirect.
	response, err := transport.RoundTrip(req)
	if err != nil {
		return nil, errors.New("browser service is unavailable")
	}
	return response, nil
}

func upstreamError(w http.ResponseWriter, status int) {
	switch status {
	case 400, 413, 415:
		fail(w, status, "The browser service rejected the request.")
	case 404:
		fail(w, status, "Browser session not found.")
	case 409:
		fail(w, status, "Browser session is busy or control has ended.")
	default:
		fail(w, http.StatusBadGateway, "The browser service could not complete the request.")
	}
}

func (p *proxy) stream(w http.ResponseWriter, r *http.Request, origin, path, owner string) {
	v := &viewer{lease: rand.Text(), owner: owner, origin: origin}
	p.mu.Lock()
	if p.viewers[path] != nil {
		p.mu.Unlock()
		fail(w, http.StatusConflict, "A viewer is already connected.")
		return
	}
	p.viewers[path] = v
	p.mu.Unlock()

	// Keep the slot until the stream closes and any in-flight control has finished.
	defer func() {
		v.mu.Lock()
		defer v.mu.Unlock()
		v.lease = ""
		p.mu.Lock()
		delete(p.viewers, path)
		p.mu.Unlock()
	}()

	ctx, cancel := context.WithCancel(r.Context())
	defer cancel()
	stop := context.AfterFunc(p.lifetime, cancel)
	defer stop()
	res, err := upstream(ctx, http.MethodGet, origin+path+"/stream", nil)
	if err != nil {
		fail(w, http.StatusBadGateway, err.Error())
		return
	}
	defer func() { _ = res.Body.Close() }()
	if res.StatusCode != http.StatusOK || !strings.HasPrefix(res.Header.Get("Content-Type"), "text/event-stream") {
		upstreamError(w, res.StatusCode)
		return
	}

	w.Header().Set("Content-Type", "text/event-stream")
	w.Header().Set("Cache-Control", "no-store, no-transform")
	w.Header().Set("X-Accel-Buffering", "no")
	w.Header().Set("X-Browser-Viewer", v.lease)
	controller := http.NewResponseController(w)
	if err := controller.Flush(); err != nil {
		return
	}
	buf := make([]byte, 32*1024)
	for {
		n, err := res.Body.Read(buf)
		if n > 0 {
			if _, writeErr := w.Write(buf[:n]); writeErr != nil || controller.Flush() != nil {
				return
			}
		}
		if err != nil {
			return
		}
	}
}

func (p *proxy) control(w http.ResponseWriter, r *http.Request, origin, path, operation, owner string) {
	p.mu.Lock()
	v := p.viewers[path]
	p.mu.Unlock()
	if v == nil {
		fail(w, http.StatusConflict, "Connect the live viewer first.")
		return
	}
	mediaType, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	if !strings.EqualFold(strings.TrimSpace(mediaType), "application/json") {
		fail(w, http.StatusUnsupportedMediaType, "Expected JSON input.")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, 64*1024))
	if err != nil {
		fail(w, http.StatusRequestEntityTooLarge, "Browser input is too large.")
		return
	}
	var enabled bool
	if operation == "takeover" {
		var command struct{ Enabled *bool }
		decoder := json.NewDecoder(bytes.NewReader(body))
		decoder.DisallowUnknownFields()
		if decoder.Decode(&command) != nil || command.Enabled == nil || decoder.Decode(new(any)) != io.EOF {
			fail(w, http.StatusBadRequest, "Expected a takeover decision.")
			return
		}
		enabled = *command.Enabled
	}

	v.mu.Lock()
	defer v.mu.Unlock()
	if v.lease == "" || r.Header.Get("X-Browser-Viewer") != v.lease || origin != v.origin || owner != v.owner {
		fail(w, http.StatusConflict, "Reconnect the live viewer.")
		return
	}
	if operation == "input" && !v.takeover {
		fail(w, http.StatusConflict, "Take control before sending input.")
		return
	}

	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	res, err := upstream(ctx, http.MethodPost, origin+path+"/"+operation, bytes.NewReader(body))
	if err != nil {
		fail(w, http.StatusBadGateway, err.Error())
		return
	}
	defer func() { _ = res.Body.Close() }()
	// The service owns input validation and reports errors by status. Do not relay its
	// headers or bodies to the Surface origin.
	if res.StatusCode != http.StatusOK {
		upstreamError(w, res.StatusCode)
		return
	}
	if operation == "takeover" {
		v.takeover = enabled
	}
	w.WriteHeader(http.StatusNoContent)
}
