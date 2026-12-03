// Package chat is the agent chat module: chat with the seats a seat host runs
// (hollis-skunkworks/seat-host). A seat host serves each seat's sessions on the
// agent/chat conversation wire, the same wire packages/chat speaks, plus a
// small seat and lifecycle API. This module proxies both, adding the host's
// bearer token server-side, so the browser never holds it.
//
// Routes (under /api/m/chat):
//
//	GET  /status        whether the host is configured and answers
//	*    /h/...         only the explicit browser routes in proxy_routes.go
//	GET  /usage/...     usage priced at API rates, and subscription windows (usage.go)
package chat

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

func init() { module.Register(&mod{}) }

const (
	viewID          = "chat"
	settingURL      = "url"
	settingKeyFile  = "key_file"
	maxSeatsBody    = 4 << 20
	statusTimeout   = 3 * time.Second
	proxyHeaderAuth = "Authorization"
)

type mod struct {
	module.Base
	h  module.Host
	uc *usageCache
}

func (m *mod) Manifest() module.Manifest {
	return module.Manifest{
		ID:      "chat",
		Title:   "Agent chat",
		Version: "0.1.0",
		About:   "Chat with agent seats run by a seat host: continuity seats and concurrent seats with nested sessions, with state, restart and logs.",
		Views: []module.View{{
			ID: viewID, Title: "Agent chat", Icon: "messages-square", Width: 1100, Height: 760,
			Menu: true, Bare: true,
			Render:   module.Component("chat/main"),
			Describe: m.describeWindow,
		}},
		Commands: []module.Command{{
			ID: "chat.open", Title: "Agent chat: open", Section: "Agents",
			Keywords: "chat agents seats sessions agent designer skill designer acp",
			Run: func(ctx context.Context, h module.Host, args map[string]any) (any, error) {
				return h.Desk().Open(ctx, viewID, module.OpenOptions{Args: args})
			},
		}},
		Settings: []module.Setting{
			{Key: settingURL, Title: "Seat host URL", About: "The seat host's base URL (http on loopback, or https). Empty: chat is not configured, so a copy of the app never reaches a seat host it was not pointed at.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: settingKeyFile, Title: "Seat host token file", About: "File holding the seat host's bearer token. Never sent to the browser. Empty: no token is sent.",
				Type: module.SettingString, Default: "", Owner: true},
			{Key: "surface_mcp_url", Title: "This app's MCP endpoint for new sessions", About: "Set it on a second copy of the app (a dev copy) so the seat host's new sessions send their cards and tool calls here, e.g. http://127.0.0.1:8191/mcp. Empty: the seat host's own default (the main app). Loopback addresses only.",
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
			{Key: "recent_minutes", Title: "Recently active (minutes)", About: "A seat that answered within this many minutes sits at the top of the roster, most recent first.",
				Type: module.SettingInt, Default: 15},
			{Key: "roster_width", Title: "Roster width", About: "Width of the seat roster, in pixels. Zero uses the shared sidebar preset. Drag the divider beside it to change it.",
				Type: module.SettingInt, Default: 0},
			{Key: "pinned_seats", Title: "Pinned seats", About: "Seat ids pinned to the top of the roster, in order, comma separated. Pin and drag in the roster to change it.",
				Type: module.SettingString, Default: ""},
			{Key: "seat_names", Title: "Seat names", About: "Display names for seats, by seat id (only how they show here; the seat's definition is unchanged). Rename from a seat's menu.",
				Type: module.SettingObject, Default: map[string]any{}},
			{Key: "hidden_seats", Title: "Hidden seats", About: "Seat ids left out of the roster, comma separated. Hide and show from a seat's menu.",
				Type: module.SettingString, Default: ""},
			{Key: "hidden_kinds", Title: "Hidden kinds", About: "Kinds of agent the roster leaves out, comma separated (lead, specialist, orchestrator, reviewer, worker). An agent waiting on you is always listed. Change it from the roster's kinds menu.",
				Type: module.SettingString, Default: "worker"},
			{Key: "roster_scope", Title: "Roster scope for a new window", About: "Which agency, division or cell a new chat window's roster shows: all, unassigned, or agency:, division: or cell: and an id. Each window keeps its own; this is the last one picked.",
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
	h.Handle("GET /status", http.HandlerFunc(m.status))
	h.Handle("/h/", http.HandlerFunc(m.proxy))
	m.mountUsage()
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

var errNotConfigured = errors.New("chat: the seat host URL is not set")

// target is the seat host's base URL and token, read at each call so a
// settings change takes effect at once.
func (m *mod) target() (*url.URL, string, error) {
	cfg := m.h.Config()
	raw := strings.TrimSpace(cfg.String(settingURL))
	if raw == "" {
		return nil, "", errNotConfigured
	}
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
		return nil, "", fmt.Errorf("chat: bad seat host URL %q", raw)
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

// proxy forwards /h/<path> to the seat host's /<path>. Event streams are
// flushed as they arrive.
func (m *mod) proxy(w http.ResponseWriter, r *http.Request) {
	// The kernel strips /api/m/chat; a test host may not.
	rest := strings.TrimPrefix(strings.TrimPrefix(r.URL.Path, "/api/m/chat"), "/h")
	if rest == "" || !strings.HasPrefix(rest, "/") || strings.Contains(rest, "..") {
		writeJSON(w, http.StatusBadRequest, map[string]any{"code": "bad_path", "message": "bad path"})
		return
	}
	if !browserProxyAllowed(r.Method, rest) {
		writeJSON(w, http.StatusNotFound, map[string]any{"code": "not_proxied", "message": "route is not available through the browser proxy"})
		return
	}
	u, token, err := m.target()
	if err != nil {
		writeJSON(w, http.StatusServiceUnavailable, map[string]any{"code": "not_configured", "message": err.Error()})
		return
	}
	rp := &httputil.ReverseProxy{
		Rewrite: func(pr *httputil.ProxyRequest) {
			pr.SetURL(u)
			pr.Out.URL.Path = strings.TrimRight(u.Path, "/") + rest
			pr.Out.URL.RawPath = ""
			pr.Out.URL.RawQuery = r.URL.RawQuery
			pr.Out.Host = u.Host
			pr.Out.Header.Del("Cookie")
			pr.Out.Header.Del("X-Adopt-Writer")
			pr.Out.Header.Del("X-HTTP-Method-Override")
			pr.Out.Header.Del("X-Method-Override")
			pr.Out.Header.Del(proxyHeaderAuth)
			if token != "" {
				pr.Out.Header.Set(proxyHeaderAuth, "Bearer "+token)
			}
		},
		FlushInterval: -1,
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, err error) {
			writeJSON(w, http.StatusBadGateway, map[string]any{"code": "seat_host_unreachable", "message": err.Error()})
		},
	}
	rp.ServeHTTP(w, r)
}

func writeJSON(w http.ResponseWriter, code int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(code)
	_ = json.NewEncoder(w).Encode(v)
}
