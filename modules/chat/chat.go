// Package chat connects an app's local agents and connected agent services.
// The service speaks the agent/chat conversation protocol and a small
// lifecycle API. The proxy adds its bearer token server-side.
//
// Routes (under /api/m/chat):
//
//	GET, PUT /roster/preferences    private display choices in this app
//	GET  /status        whether the host is configured and answers
//	*    /h/...         only the explicit browser routes in proxy_routes.go
//	GET  /usage/...     usage priced at API rates, and subscription windows (usage.go)
package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/hollis-labs/surface/module"
)

func init() { module.Register(&mod{}) }

const (
	viewID          = "chat"
	settingURL      = "url"
	settingConsumer = "consumer"
	settingKeyFile  = "key_file"
	maxSeatsBody    = 4 << 20
	statusTimeout   = 3 * time.Second
	proxyHeaderAuth = "Authorization"
)

type mod struct {
	module.Base
	h        module.Host
	uc       *usageCache
	streams  sourceStreams
	local    *localInstaller
	changing sync.Map // session operations in progress
}

func (m *mod) Manifest() module.Manifest {
	return module.Manifest{
		ID:      "chat",
		Title:   "Agent chat",
		Store:   &module.Store{Migrations: migrations, Dir: "migrations"},
		Version: "0.1.0",
		About:   "Chat with local and connected agents. Manage sessions where supported.",
		Refs:    m.refs(),
		Views: []module.View{{
			ID: viewID, Title: "Agent chat", Icon: "messages-square", Width: 1100, Height: 760,
			Menu: true, Bare: true,
			Render:   module.Component("chat/main"),
			Describe: m.describeWindow,
		}},
		Commands: []module.Command{{
			ID: "chat.open", Title: "Agent chat: open", Section: "Agents",
			Keywords: "chat agents sessions agent designer skill designer acp",
			Run: func(ctx context.Context, h module.Host, args map[string]any) (any, error) {
				return h.Desk().Open(ctx, viewID, module.OpenOptions{Args: args})
			},
		}},
		Settings: []module.Setting{
			{Key: "front_desk_trial", Title: "Front desk shadow trial", About: "Allow the owner to preview handling for one agent at a time in Chat. This never enables replies.", Type: module.SettingBool, Default: false, Owner: true},
			{Key: settingURL, Title: "Agent service URL", About: "Connect a service over HTTPS or loopback HTTP. Leave blank to use only local agents.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingKeyFile, Title: "Agent service token file", About: "File holding the optional bearer token. The token stays on the server.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingConsumer, Title: "Consumer identity", About: "Sent as the X-Tether-Consumer header on every call this app makes to a Tether host, and stamped as context.consumer when it opens or messages a session through a seat (open and send), so hosts and other systems can tell this app's sessions apart. The browser can't set or change it, and a page's own consumer headers are dropped. Leave blank to send none.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: "surface_mcp_url", Title: "This app's MCP endpoint for new sessions", About: "Direct new sessions to this app for cards and tool calls. Use a loopback URL such as http://127.0.0.1:8191/mcp or leave blank for the service default.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingGatewayURL, Title: "Price catalog (llm-gateway) URL", About: "Base URL of the llm-gateway whose catalog prices the agents' tokens at API rates (its /v1/catalog). Empty: no API-equivalent cost.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingGatewayKeyFile, Title: "Price catalog key file", About: "File holding an llm-gateway key with llm-gateway.models.read. Empty: no API-equivalent cost. Never sent to the browser.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingUsageURL, Title: "Subscriptions (usage-monitor) URL", About: "Base URL of the usage-monitor API (its /capacity) with the owner's subscription windows (5-hour, weekly). Empty: none shown.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingUsageKeyFile, Title: "Subscriptions key file", About: "File holding a usage-monitor key with usage-monitor.read. Empty: no subscription windows. Never sent to the browser.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: "history_messages", Title: "Messages to load", About: "How many recent messages a chat draws when opened (a turn is your message and the reply); older ones load as you scroll up.",
				Type: module.SettingInt, Default: 25},
			{Key: "recent_minutes", Title: "Recently active (minutes)", About: "An agent that answered within this many minutes sits at the top of the roster, most recent first.",
				Type: module.SettingInt, Default: 15},
			{Key: "roster_width", Title: "Roster width", About: "Width of the agent roster, in pixels. Zero uses the shared sidebar preset. Drag the divider beside it to change it.",
				Type: module.SettingInt, Default: 0},
			{Key: "pinned_seats", Title: "Initial pinned agents", About: "Initial owner pins by agent ID, comma separated. Personal changes are saved in the roster.",
				Type: module.SettingString, Default: ""},
			{Key: "seat_names", Title: "Initial agent aliases", About: "Initial owner aliases by agent ID. Set a personal alias from an agent’s menu.",
				Type: module.SettingObject, Default: map[string]any{}},
			{Key: "hidden_seats", Title: "Initially hidden agents", About: "Initially hidden agent IDs for the owner, comma separated. Use the agent menu to show or hide an agent.",
				Type: module.SettingString, Default: ""},
			{Key: "hidden_kinds", Title: "Initially hidden agent types", About: "Agent types hidden by default, separated by commas. The roster saves personal changes. Agents waiting on you still appear.",
				Type: module.SettingString, Default: "worker"},
			{Key: "roster_scope", Title: "Roster scope for a new window", About: "Initial filter for new windows. Each window keeps its selection. New windows use your last choice.",
				Type: module.SettingString, Default: "all"},
			{Key: "approvals_auto_open", Title: "Open approvals automatically", About: "Open the approvals queue when an agent asks for a tool approval.",
				Type: module.SettingBool, Default: true},
			{Key: "approvals_snooze_minutes", Title: "Approvals snooze (minutes)", About: "How long Snooze keeps the approvals queue closed.",
				Type: module.SettingInt, Default: 10},
		},
	}
}

func (m *mod) Start(_ context.Context, h module.Host) error {
	m.h = h
	local, err := newLocalInstaller(h.DataDir())
	if err != nil {
		return err
	}
	m.local = local
	h.Handle("GET /local", http.HandlerFunc(m.localOptions))
	h.Handle("POST /local", http.HandlerFunc(m.installLocal))
	h.Handle("GET /roster/preferences", http.HandlerFunc(m.rosterPreferences))
	h.Handle("PUT /roster/preferences", http.HandlerFunc(m.rosterPreferences))
	h.Handle("GET /status", http.HandlerFunc(m.status))
	h.Handle("/h/", http.HandlerFunc(m.proxy))
	m.mountUsage()
	m.mountSources()
	m.mountMailbox()
	for _, route := range []string{"GET /shadow", "PUT /shadow", "POST /shadow/check", "POST /shadow/review"} {
		h.Handle(route, http.HandlerFunc(m.shadow))
	}
	return nil
}

func (m *mod) describeWindow(_ context.Context, _ module.Host, w module.Window) (module.WindowContext, error) {
	sid, _ := w.Args["session"].(string)
	wc := module.WindowContext{Kind: "chat"}
	if sid != "" {
		wc.Ref = "chat:" + sid
	}
	return wc, nil
}

var errNotConfigured = errors.New("chat: the agent service URL is not set")

// target is the agent service's base URL and token, read at each call so a
// settings change takes effect at once.
func (m *mod) target() (*url.URL, string, error) {
	cfg := m.h.Config()
	raw := strings.TrimSpace(cfg.String(settingURL))
	if raw == "" {
		return nil, "", errNotConfigured
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, "", fmt.Errorf("chat: bad agent service URL %q", raw)
	}
	token := ""
	if f := strings.TrimSpace(cfg.String(settingKeyFile)); f != "" {
		b, err := os.ReadFile(f) //nolint:gosec // owner-configured token file path
		if err != nil {
			return nil, "", fmt.Errorf("chat: read the token file: %w", err)
		}
		token = strings.TrimSpace(string(b))
	}
	return u, token, nil
}

func (m *mod) status(w http.ResponseWriter, r *http.Request) {
	u, _, err := m.target()
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"configured": false, "error": err.Error()})
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), statusTimeout)
	defer cancel()
	req, _ := http.NewRequestWithContext(ctx, http.MethodGet, strings.TrimRight(u.String(), "/")+"/health", nil)
	stampConsumerHeader(req.Header, m.consumer())
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		writeJSON(w, http.StatusOK, map[string]any{"configured": true, "reachable": false, "url": u.String(), "error": err.Error()})
		return
	}
	defer func() { _ = resp.Body.Close() }()
	var health map[string]any
	_ = json.NewDecoder(http.MaxBytesReader(w, resp.Body, maxSeatsBody)).Decode(&health)
	writeJSON(w, http.StatusOK, map[string]any{"configured": true, "reachable": resp.StatusCode == http.StatusOK, "url": u.String(), "health": health})
}

// proxy forwards /h/<path> to the agent service's /<path>. Event streams are
// flushed as they arrive.
func (m *mod) proxy(w http.ResponseWriter, r *http.Request) {
	// The kernel strips /api/m/chat; a test host may not.
	id := r.PathValue("source")
	prefix := "/h"
	if id != "" {
		prefix = "/sources/" + id + "/h"
	}
	rest := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/m/chat"), prefix)
	if rest == "" || !strings.HasPrefix(rest, "/") || strings.Contains(rest, "..") {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": "bad_path", "message": "bad path"})
		return
	}
	if !browserProxyAllowed(r.Method, rest) {
		writeJSON(w, http.StatusNotFound, map[string]any{"code": "not_proxied", "message": "route is not available through the browser proxy"})
		return
	}
	r, done := m.track(r, id)
	defer done()
	u, token, kind, err := m.sourceTarget(r.Context(), id)
	if errors.Is(err, errSourceUnavailable) {
		writeJSON(w, 404, map[string]string{"message": "Connection unavailable."})
		return
	}
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"code": "not_configured", "message": err.Error()})
		return
	}
	if fleetPath() != "" && m.fleetRoute(w, r, id, rest) {
		return
	}
	if exoKind(kind) {
		http.Error(w, "Use task threads for this connection.", 404)
		return
	}
	if kind == "app" {
		var ok bool
		rest, ok = appConversation(r.Context(), u.String(), token, rest)
		if !ok {
			writeJSON(w, 404, map[string]string{"message": "This app does not expose that operation."})
			return
		}
	}
	// App connections speak their own protocol: they get no consumer identity, in the body or a
	// header. Every other connection is a Tether host.
	consumer := m.consumer()
	if kind == "app" {
		consumer = ""
	}
	if consumer != "" && consumerRoute(r.Method, rest) {
		body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxStampedBody))
		if err != nil {
			writeJSON(w, http.StatusRequestEntityTooLarge, map[string]any{"code": "body_too_large", "message": "request body is too large"})
			return
		}
		stamped, err := stampConsumer(body, consumer)
		if err != nil {
			writeJSON(w, http.StatusBadRequest, map[string]any{"code": "bad_body", "message": err.Error()})
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(stamped))
		r.ContentLength = int64(len(stamped))
		r.Header.Del("Content-Length")
		r.Header.Set("Content-Type", "application/json")
	}
	sent := rest
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(u)
			pr.Out.URL.Path = strings.TrimRight(u.Path, "/") + rest
			pr.Out.URL.RawPath = ""
			// The page's query as sent, but never the any_consumer break glass.
			pr.Out.URL.RawQuery = withoutAnyConsumer(r.URL.RawQuery)
			pr.Out.Host = u.Host
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("X-Adopt-Writer")
			pr.Out.Header.Del("X-HTTP-Method-Override")
			pr.Out.Header.Del("X-Method-Override")
			pr.Out.Header.Del(proxyHeaderAuth)
			if token != "" {
				pr.Out.Header.Set(proxyHeaderAuth, "Bearer "+token)
			}
			// Every request, overriding what the page sent; a page never asks for any consumer.
			stampConsumerHeader(pr.Out.Header, consumer)
		},
		ModifyResponse: func(resp *http.Response) error {
			resp.Header.Del("Set-Cookie")
			resp.Header.Del("Clear-Site-Data")
			if session, ok := archivedSession(r.Method, sent, resp.StatusCode); ok {
				m.h.Events().Publish("chat.session.archived", map[string]string{"source": id, "session": session})
			}
			// After the strip, so the synthesized answer never carries the host's cookies.
			if unsupportedStructure(r.Method, rest, resp.StatusCode) {
				return markStructureUnsupported(resp)
			}
			// A revoked upstream credential must not sign the user out of this app.
			if resp.StatusCode == http.StatusUnauthorized {
				resp.StatusCode = http.StatusForbidden
				resp.Header.Del("WWW-Authenticate")
			}
			if resp.StatusCode >= 300 && resp.StatusCode < 400 && resp.StatusCode != 304 {
				return errors.New("agent service redirect refused")
			}
			return nil
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			writeJSON(w, http.StatusBadGateway, map[string]any{"code": "seat_host_unreachable", "message": err.Error()})
		},
	}
	rp.ServeHTTP(w, r)
}

// archivedSession is the session a request archived or deleted, once its host has said so.
// Other modules listen for it: Topics lets go of what that session was managing.
func archivedSession(method, rest string, status int) (string, bool) {
	session, ok := strings.CutPrefix(rest, "/sessions/")
	return session, ok && method == http.MethodDelete && status >= 200 && status < 300 && session != "" && !strings.Contains(session, "/")
}

// unsupportedStructure is a GET of the roster structure answered "no such route": a seat host
// without Agency > Division > Cell (Tether v2 serves none). The page treats that as a flat
// roster, so the answer is an explicit 200 {"agencies":[],"supported":false}, not a 404 in the
// network log on every load.
func unsupportedStructure(method, rest string, status int) bool {
	return method == http.MethodGet && rest == "/agencies" &&
		(status == http.StatusNotFound || status == http.StatusMethodNotAllowed || status == http.StatusNotImplemented)
}

func markStructureUnsupported(resp *http.Response) error {
	_ = resp.Body.Close()
	body := []byte(`{"agencies":[],"supported":false}`)
	resp.Body = io.NopCloser(bytes.NewReader(body))
	resp.ContentLength = int64(len(body))
	resp.StatusCode, resp.Status = http.StatusOK, "200 OK"
	resp.Header.Set("Content-Type", "application/json")
	resp.Header.Set("Content-Length", strconv.Itoa(len(body)))
	resp.Header.Del("Content-Encoding")
	return nil
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	// The page SDK reads error, while the conversation client reads message.
	if result, ok := v.(map[string]string); ok && code >= 400 && result["error"] == "" && result["message"] != "" {
		result["error"] = result["message"]
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
