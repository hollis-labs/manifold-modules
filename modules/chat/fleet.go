package chat

// An optional owner-managed directory of portable agents. The page can select
// an agent and an advertised runtime, never a URL, workspace, env or key.
import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
)

type fleetRuntime struct {
	ID      string   `json:"id"`
	Label   string   `json:"label"`
	Adapter string   `json:"adapter"`
	Model   string   `json:"model"`
	Models  []string `json:"models"`
	Effort  string   `json:"effort"`
	Efforts []string `json:"efforts"`
}
type fleetAgent struct {
	Seat     string         `json:"seat"`
	Name     string         `json:"name"`
	Summary  string         `json:"summary"`
	Digest   string         `json:"digest"`
	Runtimes []fleetRuntime `json:"runtimes"`
}
type fleetHost struct {
	AuthOff bool                      `json:"auth_off"`
	URL     string                    `json:"url"`
	Key     string                    `json:"key_file"`
	Native  bool                      `json:"native"`
	Options map[string]map[string]any `json:"options"`
}
type fleetConfig struct {
	Consumer string               `json:"consumer"`
	Hosts    map[string]fleetHost `json:"hosts"`
	Agents   []fleetAgent         `json:"agents"`
}

func fleetPath() string { return os.Getenv("SURFACE_CHAT_FLEET") }

type placement struct {
	pairedMachine
	host     fleetHost
	consumer string
	agents   []fleetAgent
}

// AuthOff is an explicit pairing option for a host that permits keyless
// launches. A missing or unreadable configured key never selects this mode.
func (m *mod) placements(ctx context.Context) []placement {
	var f fleetConfig
	if json.Unmarshal(machineFile(fleetPath()), &f) != nil || f.Consumer == "" || f.Consumer != m.consumer() {
		return nil
	}
	var result []placement
	for _, p := range paired(ctx) {
		h, ok := f.Hosts[p.Name]
		if !ok || h.URL != p.URL+"/launch/v1" || (h.Key == "") != h.AuthOff || (h.Key != "" && (h.Key == p.Session || h.Key == p.Install)) {
			continue
		}
		dest := placement{p, h, f.Consumer, nil}
		for _, a := range f.Agents {
			a.Runtimes = slices.DeleteFunc(slices.Clone(a.Runtimes), func(rt fleetRuntime) bool { return !h.Native && h.Options[rt.ID] == nil })
			if len(a.Runtimes) > 0 {
				dest.agents = append(dest.agents, a)
			}
		}
		result = append(result, dest)
	}
	return result
}
func (p placement) sourceID() string { return fmt.Sprintf("%x", sha256.Sum256([]byte(p.URL))) }
func (m *mod) placement(ctx context.Context, id string) (placement, bool) {
	for _, p := range m.placements(ctx) {
		if p.sourceID() == id {
			return p, true
		}
	}
	return placement{}, false
}

func (p placement) launch(ctx context.Context, path, content string, data io.Reader, out any) bool {
	key := strings.TrimSpace(string(machineFile(p.host.Key)))
	if !p.host.AuthOff && (key == "" || key == strings.TrimSpace(string(machineFile(p.Session)))) {
		return false
	}
	method := "GET"
	if data != nil {
		method = "POST"
	}
	req, err := http.NewRequestWithContext(ctx, method, p.host.URL+path, data)
	if err != nil {
		return false
	}
	if !p.host.AuthOff {
		req.Header.Set("Authorization", "Bearer "+key)
	}
	stampConsumerHeader(req.Header, p.consumer)
	if content != "" {
		req.Header.Set("Content-Type", content)
	}
	client := http.Client{Timeout: 45 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return false
	}
	defer resp.Body.Close()
	return resp.StatusCode/100 == 2 && json.NewDecoder(io.LimitReader(resp.Body, maxSeatsBody)).Decode(out) == nil
}

// Only project fields the roster displays. In particular, launcher facts,
// workspace paths and the rest of the launch context stay off the page.
type fleetSession struct {
	ID          string            `json:"id"`
	Seat        string            `json:"seat"`
	State       string            `json:"state"`
	Created     string            `json:"created_at"`
	Last        string            `json:"last_event_at,omitempty"`
	Title       string            `json:"title,omitempty"`
	Active      string            `json:"active_run,omitempty"`
	Closed      bool              `json:"closed,omitempty"`
	Context     map[string]string `json:"context,omitempty"`
	LaunchState string            `json:"launch_state,omitempty"`
}

func (p placement) label(a fleetAgent) string {
	if p.host.Native {
		return a.Seat
	}
	return "personal-" + a.Seat
}

func (p placement) roster(ctx context.Context, w http.ResponseWriter) {
	var page struct {
		Complete bool
		Sessions []fleetSession
	}
	if !p.launch(ctx, "/sessions?consumer="+url.QueryEscape(p.consumer), "", nil, &page) || !page.Complete {
		writeJSON(w, 502, map[string]string{"message": "Machine session list unavailable."})
		return
	}
	rows := []any{}
	for _, a := range p.agents {
		sessions := []fleetSession{}
		for _, s := range page.Sessions {
			if s.Closed || s.Context["consumer"] != p.consumer || s.Seat != p.label(a) || (!p.host.Native && s.Context["agent"] != a.Seat) {
				continue
			}
			s.Context = nil
			s.Seat = a.Seat
			sessions = append(sessions, s)
		}
		rt := a.Runtimes[0]
		rows = append(rows, map[string]any{"seat": a.Seat, "name": a.Name, "summary": a.Summary, "shape": "concurrent", "max_sessions": 1000, "adapter": rt.Adapter, "model": rt.Model, "effort": rt.Effort, "runtimes": a.Runtimes, "sessions": sessions, "chat_only": true})
	}
	writeJSON(w, 200, map[string]any{"seats": rows})
}

func (p placement) stage(ctx context.Context, a fleetAgent) string {
	root, err := os.OpenRoot(filepath.Dir(fleetPath()))
	if err != nil {
		return ""
	}
	defer root.Close()
	f, err := root.Open(a.Seat + ".tar")
	if err != nil {
		return ""
	}
	defer f.Close()
	// Check the local bundle before handing it to the transport. Tether
	// verifies the bytes again before publishing the immutable reference.
	hash := sha256.New()
	if _, err = io.Copy(hash, f); err != nil || fmt.Sprintf("sha256:%x", hash.Sum(nil)) != a.Digest {
		return ""
	}
	if _, err = f.Seek(0, io.SeekStart); err != nil {
		return ""
	}
	var stage struct{ Ref, Digest string }
	if !p.launch(ctx, "/staging?digest="+url.QueryEscape(a.Digest), "application/x-tar", f, &stage) || stage.Digest != a.Digest {
		return ""
	}
	return stage.Ref
}

func (p placement) open(w http.ResponseWriter, r *http.Request, a fleetAgent) {
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"message": msg}) }
	var choice struct{ Runtime, Model, Effort string }
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 4096))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&choice); err != io.EOF && (err != nil || dec.Decode(new(any)) != io.EOF) {
		fail(400, "Invalid choice.")
		return
	}
	rt := a.Runtimes[0]
	for _, opt := range a.Runtimes {
		if opt.ID == choice.Runtime {
			rt = opt
		}
	}
	if choice.Runtime != "" && choice.Runtime != rt.ID || choice.Model != "" && !slices.Contains(rt.Models, choice.Model) || choice.Effort != "" && !slices.Contains(rt.Efforts, choice.Effort) {
		fail(400, "Runtime unavailable.")
		return
	}
	if choice.Model == "" {
		choice.Model = rt.Model
	}
	if choice.Effort == "" {
		choice.Effort = rt.Effort
	}
	body := map[string]any{"launch_id": p.consumer + "-" + rand.Text(), "context": map[string]string{"consumer": p.consumer, "agent": a.Seat}}
	if p.host.Native {
		body["seat"] = a.Seat
		body["choice"] = map[string]string{"runtime": rt.ID, "model": choice.Model, "effort": choice.Effort}
	} else {
		ref := p.stage(r.Context(), a)
		if ref == "" {
			fail(502, "Could not stage this agent on the selected machine.")
			return
		}
		spec := p.host.Options[rt.ID]
		spec["label"], spec["adapter"], spec["model"], spec["effort"] = p.label(a), rt.Adapter, choice.Model, choice.Effort
		body["runtime"] = spec
		body["workspace"] = map[string]string{"mode": "staged", "staging": ref}
	}
	data, _ := json.Marshal(body)
	var s fleetSession
	if !p.launch(r.Context(), "/sessions", "application/json", bytes.NewReader(data), &s) || s.ID == "" || s.Closed || s.Seat != p.label(a) || s.Context["consumer"] != p.consumer || s.LaunchState == "failed" || s.State == "crashed" {
		fail(502, "Launch failed or unconfirmed. Check the machine roster before retrying.")
		return
	}
	writeJSON(w, 201, map[string]string{"id": s.ID})
}

// Never fall through to a host seat open/send on an unknown definition.
func (m *mod) fleetRoute(w http.ResponseWriter, r *http.Request, id, rest string) bool {
	p, ok := m.placement(r.Context(), id)
	if !ok {
		http.NotFound(w, r)
		return true
	}
	w.Header().Set("Cache-Control", "private, no-store")
	if rest == "/seats" && r.Method == "GET" {
		p.roster(r.Context(), w)
		return true
	}
	if strings.HasPrefix(rest, "/sessions/") || strings.HasPrefix(rest, "/chat/v1/") {
		return false
	}
	for _, a := range p.agents {
		if rest == "/seats/"+a.Seat+"/sessions" && r.Method == "POST" {
			p.open(w, r, a)
			return true
		}
	}
	http.NotFound(w, r)
	return true
}
