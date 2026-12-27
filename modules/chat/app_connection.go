package chat

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"regexp"
	"strings"
)

// appRoute narrows the existing browser allowlist to Surface's local agents.
// It never addresses another installation's connected services or settings.
func appRoute(path string) (string, bool) {
	switch {
	case path == "/seats", strings.HasPrefix(path, "/seats/") && (strings.HasSuffix(path, "/sessions") || strings.HasSuffix(path, "/send")):
		return "/api/agent" + path, true
	case strings.HasPrefix(path, "/chat/v1/conversations/"),
		strings.HasPrefix(path, "/chat/v1/agents/seat.") && strings.HasSuffix(path, "/conversation"):
		return "/api/agent" + strings.TrimPrefix(path, "/chat/v1"), true
	default:
		return "", false
	}
}

// Probe just the requested directory. Never retry another protocol or send
// credentials to a redirected URL. Do not reflect upstream error bodies.
// consumer is this app's identity for a Tether host (a service connection); app connections get none.
func checkConnection(ctx context.Context, kind, endpoint, token, consumer string) (string, error) {
	path := "/seats"
	if kind == "app" {
		path, _ = appRoute(path)
	}
	ctx, cancel := context.WithTimeout(ctx, statusTimeout)
	defer cancel()
	failed := errors.New("Could not reach this service. Check the URL and try again.")
	invalid := errors.New("No compatible agent list found. Check the connection type and base URL.")
	if exoKind(kind) {
		if token == "" {
			return "", errors.New("Use a dedicated Exo key.")
		}
		var b exoBridge
		b.base, b.token = endpoint, token
		if _, err := b.tasks(ctx); err != nil {
			return "", errors.New("Cannot read Exo tasks. Check the hub URL and key permissions.")
		}
		return "exo", nil
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint+path, nil)
	if err != nil {
		return "", failed
	}
	if token != "" {
		req.Header.Set(proxyHeaderAuth, "Bearer "+token)
	}
	if kind != "app" {
		stampConsumerHeader(req.Header, consumer)
	}
	client := &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return "", failed
	}
	defer resp.Body.Close()
	switch resp.StatusCode {
	case 401, 403:
		return "", errors.New("Access denied. Check the connection token and its permissions.")
	case 200:
	default:
		return "", invalid
	}
	var result struct {
		ChatOnly bool `json:"chat_only"`
		Seats    []struct {
			Seat      string `json:"seat"`
			Name      string `json:"name"`
			Transport string `json:"transport"`
			Sessions  []struct {
				ID string `json:"id"`
			} `json:"sessions"`
		} `json:"seats"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(nil, resp.Body, maxSeatsBody))
	if dec.Decode(&result) != nil || dec.Decode(new(any)) != io.EOF || result.Seats == nil {
		return "", invalid
	}
	seen := make(map[string]bool)
	sessions := make(map[string]bool)
	valid := func(id string) bool {
		return id != "" && id != "." && !strings.Contains(id, "..") && !strings.ContainsAny(id, `\/%`)
	}
	for _, a := range result.Seats {
		if a.Transport == "terminal" {
			continue
		}
		if !valid(a.Seat) || seen[a.Seat] || a.Name == "" || a.Sessions == nil {
			return "", invalid
		}
		seen[a.Seat] = true
		for _, session := range a.Sessions {
			if !valid(session.ID) || sessions[session.ID] || (kind == "app" && session.ID != "seat."+a.Seat) {
				return "", invalid
			}
			sessions[session.ID] = true
		}
	}
	if kind == "app" && result.ChatOnly {
		if token == "" || len(result.Seats) > 1 {
			return "", invalid
		}
		if len(result.Seats) == 0 {
			return "assistant", nil
		}
		return "agent." + result.Seats[0].Seat, nil
	}
	return "", nil
}

// Surface describes its own assistant separately from the additional agents.
// Exclude proxied transports. They need an explicit connection to their owner.
type assistantSetup struct {
	Ready bool   `json:"ready"`
	Agent string `json:"agent"`
	Model string `json:"model"`
	Wire  string `json:"wire"`
	Base  string `json:"wire_base,omitempty"`
}

func appAssistant(ctx context.Context, endpoint, token string) assistantSetup {
	var info assistantSetup
	err := getJSON(ctx, strings.TrimRight(endpoint, "/")+"/api/agent/setup", token, &info)
	if err != nil || !info.Ready || info.Wire != "conversation" || info.Base != "" || !appName.MatchString(info.Agent) {
		return assistantSetup{}
	}
	return info
}

var appName = regexp.MustCompile(`^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$`)

func (m *mod) assistant(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	id := r.PathValue("source")
	r, done := m.track(r, id)
	defer done()
	u, token, kind, err := m.sourceTarget(r.Context(), id)
	if err != nil || kind != "app" {
		http.Error(w, "Connection unavailable", 404)
		return
	}
	writeJSON(w, 200, appAssistant(r.Context(), u.String(), token))
}

// Accept only the app's current assistant when opening a non-local-agent wire.
func appConversation(ctx context.Context, endpoint, token, path string) (string, bool) {
	const prefix = "/chat/v1/agents/"
	const suffix = "/conversation"
	if strings.HasPrefix(path, prefix) && strings.HasSuffix(path, suffix) && !strings.HasPrefix(path, prefix+"seat.") {
		id := strings.TrimSuffix(strings.TrimPrefix(path, prefix), suffix)
		if !appName.MatchString(id) || appAssistant(ctx, endpoint, token).Agent != id {
			return "", false
		}
		return "/api/agent/agents/" + id + suffix, true
	}
	return appRoute(path)
}
