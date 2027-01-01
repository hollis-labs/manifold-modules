package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
)

// Paired machines are an optional operator-managed extension. The pairing
// supplies two independent credentials. Only the session credential can ever
// become a normal service connection. Both stay server-side.
type pairedMachine struct {
	Name    string `json:"name"`
	URL     string `json:"url"`
	Session string `json:"session"`
	Install string `json:"install"`
}

func machineFile(path string) []byte {
	info, err := os.Lstat(path)
	if err != nil || !info.Mode().IsRegular() || info.Mode().Perm()&0077 != 0 || info.Size() > 65536 {
		return nil
	}
	data, _ := os.ReadFile(path)
	return data
}

func paired(ctx context.Context) []pairedMachine {
	owner := sourceOwner(ctx)
	var pair struct {
		Owner string          `json:"owner"`
		Hosts []pairedMachine `json:"hosts"`
	}
	if !strings.HasPrefix(owner, "user:") || json.Unmarshal(machineFile(os.Getenv("SURFACE_CHAT_MACHINES")), &pair) != nil || pair.Owner != owner {
		return nil
	}
	seen := map[string]bool{}
	for _, m := range pair.Hosts {
		if !sessionName.MatchString(m.Name) || seen[m.Name] || !validEndpoint(m.URL) || strings.HasSuffix(m.URL, "/") || m.Session == m.Install {
			return nil
		}
		seen[m.Name] = true
	}
	return pair.Hosts
}

func (m *mod) machineSource(ctx context.Context, p pairedMachine) string {
	var id string
	if m.h.Store().QueryRowContext(ctx, "SELECT id FROM chat_sources WHERE viewer=? AND endpoint=? AND kind='service' AND authenticated=1", sourceOwner(ctx), p.URL).Scan(&id) != nil {
		return ""
	}
	return id
}
func (m *mod) machines(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	if fleetPath() != "" {
		writeJSON(w, 200, []any{})
		return
	}
	hosts := paired(r.Context())
	list := []map[string]string{}
	for _, p := range hosts {
		list = append(list, map[string]string{"name": p.Name, "source": m.machineSource(r.Context(), p)})
	}
	writeJSON(w, 200, list)
}
func (m *mod) machine(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"message": msg}) }
	if fleetPath() != "" {
		http.NotFound(w, r)
		return
	}
	var p pairedMachine
	for _, host := range paired(r.Context()) {
		if host.Name == r.PathValue("machine") {
			p = host
		}
	}
	if p.Name == "" {
		fail(403, "Machine unavailable.")
		return
	}
	if strings.HasSuffix(r.URL.Path, "/connect") {
		token := strings.TrimSpace(string(machineFile(p.Session)))
		if token == "" {
			fail(503, "Machine pairing unavailable.")
			return
		}
		payload, _ := json.Marshal(map[string]string{"name": p.Name, "kind": "service", "url": p.URL, "token": token})
		req := r.Clone(r.Context())
		req.Body = io.NopCloser(bytes.NewReader(payload))
		m.addSource(w, req)
		return
	}
	id := m.machineSource(r.Context(), p)
	if id == "" {
		fail(403, "Connect the machine first.")
		return
	}
	r, done := m.track(r, id)
	defer done()
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	token := strings.TrimSpace(string(machineFile(p.Install)))
	_, session, kind, err := m.sourceTarget(ctx, id)
	if err != nil || kind != "service" || token == "" || session == "" || session != strings.TrimSpace(string(machineFile(p.Session))) || token == session {
		fail(403, "Check the machine pairing.")
		return
	}
	var buf bytes.Buffer
	if r.Method == http.MethodPost {
		var in struct {
			Action       string `json:"action,omitempty"`
			Model        string `json:"model,omitempty"`
			Version      string `json:"version,omitempty"`
			Name         string `json:"name"`
			Profile      string `json:"profile"`
			Revision     string `json:"revision"`
			Workspace    string `json:"workspace"`
			Definition   string `json:"definition"`
			Instructions string `json:"instructions,omitempty"`
			Source       string `json:"source,omitempty"`
			Confirm      bool   `json:"confirm,omitempty"`
		}
		dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 24<<10))
		dec.DisallowUnknownFields()
		if dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF || !in.Confirm || in.Source != id {
			fail(400, "Check the selected destination and confirm.")
			return
		}
		in.Source = ""
		// Older runners only accept create requests without management fields.
		if in.Action == "" {
			in.Confirm = false
		}
		_ = json.NewEncoder(&buf).Encode(in)
	}
	req, err := http.NewRequestWithContext(ctx, r.Method, p.URL+"/installations", &buf)
	if err != nil {
		fail(503, "Check the machine address.")
		return
	}
	req.Header.Set(proxyHeaderAuth, "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	stampConsumerHeader(req.Header, m.consumer())
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	res, err := client.Do(req)
	if err != nil {
		fail(502, "Machine unreachable. Check Browse agents before retrying.")
		return
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case 423:
		fail(423, "This agent is busy, on hold or has a pending handoff. Finish pending work before retrying.")
		return
	case 409:
		fail(409, "This workspace already exists or has changed. Reopen Manage agents to refresh or restore it.")
		return
	case 422:
		fail(422, "Check the workspace, provider and model. Reopen to refresh available choices.")
		return
	case 200, 201:
	default:
		fail(502, "Machine unavailable. Check Browse agents before retrying.")
		return
	}
	// Return only the public catalog or the installation receipt.
	var reply struct {
		ID        string `json:"id,omitempty"`
		Revision  string `json:"revision"`
		Templates []struct {
			ID      string   `json:"id"`
			Name    string   `json:"name"`
			Summary string   `json:"summary"`
			Skills  []string `json:"skills"`
		} `json:"templates,omitempty"`
		Installations []struct {
			Workspace string `json:"workspace"`
			Name      string `json:"name"`
			Profile   string `json:"profile"`
			Model     string `json:"model"`
			Version   string `json:"version"`
			Removed   bool   `json:"removed"`
		} `json:"installations,omitempty"`
		Profiles []struct {
			Models []string `json:"models,omitempty"`
			ID     string   `json:"id"`
			Model  string   `json:"model"`
			Label  string   `json:"label"`
			// The provider that runs the profile and its permission mode, so the page can say
			// whose account it uses. Both are optional: an older host sends neither.
			Adapter string `json:"adapter,omitempty"`
			Mode    string `json:"mode,omitempty"`
		} `json:"profiles,omitempty"`
	}
	if json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&reply) != nil || reply.Revision == "" || (r.Method == "POST" && !sessionName.MatchString(reply.ID)) {
		fail(502, "Could not verify the installation. Check Browse agents.")
		return
	}
	writeJSON(w, res.StatusCode, reply)
}
