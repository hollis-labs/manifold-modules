package chat

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// Only a named private service and a roster selection grant these controls.
// Read the saved runtime reference from Tether. Never accept one from a client.
type tetherStatus struct {
	ID           string `json:"id"`
	Agent        string `json:"seat"`
	Conversation string `json:"conversation_id"`
	State        string `json:"state"`
	Held         *bool  `json:"maintenance_hold"`
	Active       string `json:"active_run"`
	Archived     bool   `json:"archived"`
	Native       string `json:"native_ref"`
	Pending      string `json:"pending_handoff"`
	Strict       bool   `json:"strict_resume"`
}

type lifecycleRequest struct {
	Action       string `json:"action"`
	Agent        string `json:"agent"`
	Conversation string `json:"conversation_id"`
	State        string `json:"state"`
	Held         *bool  `json:"held"`
	Note         string `json:"note"`
	Confirm      bool   `json:"confirm"`
}

var sessionName = regexp.MustCompile(`^[a-zA-Z0-9_][a-zA-Z0-9_.:-]{0,190}$`)

func (m *mod) lifecycle(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"message": msg}) }
	source, id := r.PathValue("source"), r.PathValue("session")
	var in lifecycleRequest
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	dec.DisallowUnknownFields()
	if !sessionName.MatchString(id) || strings.Contains(id, "..") || dec.Decode(&in) != nil || dec.Decode(new(any)) != io.EOF || in.Held == nil || in.Agent == "" || in.Conversation == "" || len(in.Note) > 8192 ||
		(in.Action == "handoff" && (!in.Confirm || strings.TrimSpace(in.Note) == "")) || (in.Action != "handoff" && (in.Confirm || in.Note != "")) {
		fail(400, "Check the session and handoff details.")
		return
	}
	r, done := m.track(r, source)
	defer done()
	ctx, cancel := context.WithTimeout(r.Context(), 45*time.Second)
	defer cancel()
	u, token, kind, err := m.sourceTarget(ctx, source)
	if err != nil || kind != "service" || sourceOwner(ctx) == "" || !m.selectedRef(ctx, source+":"+in.Agent) {
		fail(403, "Select this agent on your own service connection first.")
		return
	}
	key := source + "/" + id
	if _, busy := m.changing.LoadOrStore(key, true); busy {
		fail(409, "Another session change is in progress.")
		return
	}
	defer m.changing.Delete(key)
	endpoint := strings.TrimRight(u.String(), "/") + "/sessions/" + url.PathEscape(id)
	st, reason := changeSession(ctx, endpoint, token, m.consumer(), id, in)
	if reason != "" {
		fail(409, reason)
		return
	}
	writeJSON(w, 200, map[string]any{"held": *st.Held, "state": st.State, "handoff_pending": st.Pending != ""})
}

// Stop, select a runtime, start and release are separate decisions. A failed
// recovery never sends a prompt, retries with a fresh runtime or lifts a hold.
func changeSession(ctx context.Context, endpoint, token, consumer, id string, in lifecycleRequest) (tetherStatus, string) {
	var st tetherStatus
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	call := func(method, suffix string, body any) bool {
		var buf bytes.Buffer
		if body != nil {
			if err := json.NewEncoder(&buf).Encode(body); err != nil {
				return false
			}
		}
		req, err := http.NewRequestWithContext(ctx, method, endpoint+suffix, &buf)
		if err != nil {
			return false
		}
		if token != "" {
			req.Header.Set(proxyHeaderAuth, "Bearer "+token)
		}
		stampConsumerHeader(req.Header, consumer)
		if body != nil {
			req.Header.Set("Content-Type", "application/json")
		}
		res, err := client.Do(req)
		if err != nil {
			return false
		}
		defer res.Body.Close()
		var next tetherStatus
		if res.StatusCode != 200 || json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(&next) != nil ||
			next.ID != id || next.Agent != in.Agent || next.Conversation != in.Conversation || next.Held == nil || next.Archived || next.Active != "" {
			return false
		}
		st = next
		return true
	}
	const changed = "Session unavailable, busy or changed. Refresh its status before trying again."
	if !call("GET", "", nil) || st.State != in.State || *st.Held != *in.Held {
		return st, changed
	}
	switch in.Action {
	case "hold", "release":
		hold := in.Action == "hold"
		if hold == *st.Held || (hold && st.State != "idle" && st.State != "stopped") {
			return st, changed
		}
		if !call("PUT", "/maintenance", map[string]bool{"hold": hold}) || *st.Held != hold {
			return st, "Tether could not change the pause. Check for queued work or pending approvals."
		}
	case "stop":
		if !*st.Held || (st.State != "idle" && st.State != "crashed") || !call("POST", "/stop", struct{}{}) || !*st.Held || st.State != "stopped" {
			return st, changed
		}
	case "resume", "handoff":
		if !*st.Held || st.State != "stopped" {
			return st, changed
		}
		native, note := st.Native, st.Pending
		if in.Action == "handoff" {
			if note != "" {
				return st, "There is already a handoff for the next message."
			}
			native, note = "", strings.TrimSpace(in.Note)
		} else if native == "" && note == "" {
			return st, "No saved runtime is available."
		}
		if !call("PATCH", "/native", map[string]any{"native_ref": native, "pending_handoff": note, "strict_resume": true}) ||
			!*st.Held || st.State != "stopped" || st.Native != native || st.Pending != note || !st.Strict {
			return st, "Could not verify the saved runtime. Check Tether before retrying."
		}
		if !call("POST", "/start", struct{}{}) || !*st.Held || st.State != "idle" || st.Native == "" || (native != "" && st.Native != native) || st.Pending != note || !st.Strict {
			return st, "Tether could not confirm the requested runtime. Check session status before releasing the pause."
		}
	default:
		return st, "Unknown session change."
	}
	return st, ""
}
