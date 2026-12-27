package chat

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"

	"github.com/hollis-labs/surface/module"
)

// Optional operator integration. Directory adapters emit identity and presence,
// never authorities, URLs, credentials, session handles or message destinations.
type mailbox struct {
	Owner      string `json:"owner"`
	Address    string `json:"address"`
	URL        string `json:"url"`
	Credential string `json:"credential"`
	Directory  string `json:"directory"`
	token      string
	consumer   string
}
type contact struct {
	ID        string `json:"id"`
	Principal string `json:"principal"`
	Address   string `json:"address"`
	Name      string `json:"name"`
	Summary   string `json:"summary,omitempty"`
	Presence  string `json:"presence"`
	Host      string `json:"host,omitempty"`
	Runtime   string `json:"runtime,omitempty"`
}
type endpoint struct {
	Address   string `json:"address"`
	Principal string `json:"principal"`
	Display   string `json:"display"`
	Name      string `json:"name"`
	Summary   string `json:"summary"`
	Disabled  bool   `json:"disabled"`
	Receive   string `json:"receive"`
}
type mailItem struct {
	ID       string `json:"id"`
	From     string `json:"from"`
	To       string `json:"to"`
	Text     string `json:"text"`
	Kind     string `json:"kind,omitempty"`
	ReplyTo  string `json:"reply_to,omitempty"`
	Status   string `json:"status"`
	Reason   string `json:"reason,omitempty"`
	Created  string `json:"created_at"`
	Receipt  string `json:"receipt_at,omitempty"`
	Answered string `json:"replied_at,omitempty"`
}

func (m *mod) mountMailbox() {
	m.h.Handle("GET /mail/contacts", http.HandlerFunc(m.mail))
	m.h.Handle("GET /mail/threads/{contact}", http.HandlerFunc(m.mail))
	m.h.Handle("POST /mail/threads/{contact}", http.HandlerFunc(m.mail))
	m.h.Handle("POST /mail/collect", http.HandlerFunc(m.mail))
}

func privateFile(path string) ([]byte, error) {
	if !filepath.IsAbs(path) {
		return nil, os.ErrPermission
	}
	st, err := os.Stat(path)
	if err != nil || !st.Mode().IsRegular() || st.Mode().Perm()&0077 != 0 || st.Size() > 65536 {
		return nil, os.ErrPermission
	}
	return os.ReadFile(path)
}
func userMailbox(ctx context.Context) *mailbox {
	u, ok := module.UserOf(ctx)
	if !ok || !u.Person() || u.ID == "" || u.Role != "owner" {
		return nil
	}
	b, err := privateFile(os.Getenv("SURFACE_CHAT_MAILBOX"))
	var box mailbox
	if err != nil || json.Unmarshal(b, &box) != nil || box.Owner != u.ID || !validEndpoint(box.URL) || !filepath.IsAbs(box.Directory) || box.Address == "" {
		return nil
	}
	return &box
}

var errMail = errors.New("Messaging unavailable")

func (box *mailbox) call(ctx context.Context, path string, body, target any) error {
	method := http.MethodGet
	var input io.Reader
	if body != nil {
		data, err := json.Marshal(body)
		if err != nil {
			return err
		}
		input = bytes.NewReader(data)
		method = http.MethodPost
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(box.URL, "/")+"/v1/"+path, input)
	if err != nil {
		return errMail
	}
	req.Header.Set("Authorization", "Bearer "+box.token)
	stampConsumerHeader(req.Header, box.consumer)
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	client := http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}
	resp, err := client.Do(req)
	if err != nil {
		return errMail
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 {
		return errMail
	}
	return json.NewDecoder(io.LimitReader(resp.Body, 4<<20)).Decode(target)
}
func (box *mailbox) verify(ctx context.Context) error {
	sealed, err := privateFile(box.Credential)
	if err != nil {
		return errMail
	}
	key, err := connectionCredential(ctx, "mailbox", "decrypt", sealed)
	if err != nil || len(key) == 0 {
		return errMail
	}
	box.token = strings.TrimSpace(string(key))
	var identity struct{ Kind, Address string }
	if box.call(ctx, "whoami", nil, &identity) != nil || identity.Kind != "endpoint" || identity.Address != box.Address {
		return errMail
	}
	return nil
}

func (box *mailbox) endpoints(ctx context.Context) (map[string]endpoint, error) {
	var data struct {
		Endpoints []endpoint `json:"endpoints"`
	}
	if box.call(ctx, "endpoints", nil, &data) != nil {
		return nil, errMail
	}
	valid := make(map[string]endpoint)
	own := false
	for _, ep := range data.Endpoints {
		if ep.Disabled {
			continue
		}
		if ep.Address == box.Address {
			own = ep.Receive == "pull"
			continue
		}
		if ep.Principal == "" || strings.Count(ep.Address, "@") != 1 {
			continue
		}
		if _, exists := valid[ep.Address]; exists {
			return nil, errMail
		}
		valid[ep.Address] = ep
	}
	if !own {
		return nil, errMail
	}
	return valid, nil
}
func (box *mailbox) ref(ep endpoint) string {
	return fmt.Sprintf("%x", sha256.Sum256([]byte(box.URL+"\x00"+box.Address+"\x00"+ep.Principal+"\x00"+ep.Address)))
}
func (box *mailbox) contacts(ctx context.Context, eps map[string]endpoint) ([]contact, error) {
	// Only an absolute operator-supplied executable. No shell, browser arguments,
	// inherited provider secrets, or access to user session data through stdin.
	cmd := exec.CommandContext(ctx, box.Directory)
	cmd.Env = []string{"HOME=" + os.Getenv("HOME"), "PATH=/usr/bin:/bin"}
	out, err := cmd.Output()
	var data struct {
		Agents []contact `json:"agents"`
	}
	if err != nil || len(out) > 4<<20 || json.Unmarshal(out, &data) != nil || data.Agents == nil {
		return nil, errMail
	}
	rows := []contact{}
	seen := map[string]bool{}
	for _, a := range data.Agents {
		ep, ok := eps[a.Address]
		if !ok || a.Principal != ep.Principal || seen[a.Address] {
			continue
		}
		a.ID = box.ref(ep)
		a.Name = ep.Display
		if a.Name == "" {
			a.Name = ep.Name
		}
		if a.Name == "" {
			a.Name = a.Address
		}
		a.Summary = ep.Summary
		if a.Presence != "online" && a.Presence != "offline" {
			a.Presence = "stale"
		}
		rows = append(rows, a)
		seen[a.Address] = true
	}
	sort.Slice(rows, func(i, j int) bool {
		if (rows[i].Presence == "online") != (rows[j].Presence == "online") {
			return rows[i].Presence == "online"
		}
		return rows[i].Address < rows[j].Address
	})
	return rows, nil
}

func (m *mod) selected(ctx context.Context, key string) bool { return m.selectedRef(ctx, "mail:"+key) }
func (m *mod) selectedRef(ctx context.Context, key string) bool {
	var raw string
	var pref preferences
	return m.h.Store().QueryRowContext(ctx, "SELECT preferences FROM roster_preferences WHERE viewer=?", sourceOwner(ctx)).Scan(&raw) == nil &&
		json.Unmarshal([]byte(raw), &pref) == nil && pref.Membership[key]
}

func (m *mod) mail(w http.ResponseWriter, r *http.Request) {
	w.Header().Set("Cache-Control", "private, no-store")
	box := userMailbox(r.Context())
	if box != nil {
		box.consumer = m.consumer()
	}
	fail := func(code int, msg string) { writeJSON(w, code, map[string]string{"message": msg}) }
	if box == nil {
		fail(403, "No mailbox for this account.")
		return
	}
	ctx, cancel := context.WithTimeout(r.Context(), 10*time.Second)
	defer cancel()
	key := r.PathValue("contact")
	if key != "" && !m.selected(ctx, key) {
		fail(403, "Add this agent to chat first.")
		return
	}
	unavailable := func() { fail(503, "Messaging is unavailable. Check the connection and try again.") }
	if box.verify(ctx) != nil {
		unavailable()
		return
	}
	eps, err := box.endpoints(ctx)
	if err != nil {
		unavailable()
		return
	}
	if key == "" {
		if r.Method == "POST" {
			// Dedicated pull endpoint only. The delivery log is the durable inbox.
			var batch struct {
				Messages []mailItem `json:"messages"`
			}
			if box.call(ctx, "receive", map[string]any{"ack": "auto", "max": 50}, &batch) != nil {
				unavailable()
				return
			}
			writeJSON(w, 200, map[string]int{"collected": len(batch.Messages)})
			return
		}
		contacts, err := box.contacts(ctx, eps)
		if err != nil {
			fail(503, "The agent directory is unavailable.")
			return
		}
		writeJSON(w, 200, map[string]any{"address": box.Address, "contacts": contacts})
		return
	}
	var peer endpoint
	for _, ep := range eps {
		if box.ref(ep) == key {
			peer = ep
			break
		}
	}
	if peer.Address == "" {
		fail(404, "This agent is no longer available.")
		return
	}
	if r.Method == "POST" {
		contacts, err := box.contacts(ctx, eps)
		if err != nil {
			unavailable()
			return
		}
		for _, c := range contacts {
			if c.ID == key {
				box.send(ctx, w, r, peer)
				return
			}
		}
		fail(403, "The agent is no longer listed.")
		return
	}
	var history struct {
		Messages []mailItem `json:"messages"`
	}
	if box.call(ctx, "messages?limit=100&with="+url.QueryEscape(peer.Address), nil, &history) != nil {
		unavailable()
		return
	}
	items := []mailItem{}
	for i := len(history.Messages) - 1; i >= 0; i-- {
		msg := history.Messages[i]
		if msg.From == peer.Address && msg.To == box.Address || msg.From == box.Address && msg.To == peer.Address {
			items = append(items, msg)
		}
	}
	writeJSON(w, 200, map[string]any{"messages": items})
}

var mailNonce = regexp.MustCompile(`^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$`)
var mailID = regexp.MustCompile(`^[A-Za-z0-9_-]{1,150}$`)

func (box *mailbox) send(ctx context.Context, w http.ResponseWriter, r *http.Request, peer endpoint) {
	var input struct {
		Text  string    `json:"text"`
		ID    string    `json:"id"`
		Sent  time.Time `json:"sent"`
		Reply string    `json:"reply,omitempty"`
	}
	dec := json.NewDecoder(http.MaxBytesReader(w, r.Body, 32<<10))
	dec.DisallowUnknownFields()
	if dec.Decode(&input) != nil || dec.Decode(new(any)) != io.EOF || strings.TrimSpace(input.Text) == "" || len(input.Text) > 8192 || !mailNonce.MatchString(input.ID) || input.Sent.IsZero() || time.Until(input.Sent) > 5*time.Minute {
		writeJSON(w, 400, map[string]string{"message": "Enter a message of up to 8,192 bytes and check the device clock."})
		return
	}
	if input.Reply != "" {
		var orig mailItem
		if !mailID.MatchString(input.Reply) || box.call(ctx, "messages/"+input.Reply, nil, &orig) != nil || orig.From != peer.Address || orig.To != box.Address || orig.ID != input.Reply {
			writeJSON(w, 400, map[string]string{"message": "That message cannot be answered here."})
			return
		}
	}
	payload := map[string]any{"text": input.Text, "to": peer.Address, "client_msg_id": input.ID, "first_sent_at": input.Sent, "request": input.Reply == "", "reply_to": input.Reply}
	var result struct {
		ID     string `json:"id"`
		Status string `json:"status"`
		Reason string `json:"reason,omitempty"`
	}
	if box.call(ctx, "messages", payload, &result) != nil || result.Status == "" {
		writeJSON(w, 502, map[string]string{"message": "Delivery unconfirmed. Check the thread before retrying the same request."})
		return
	}
	writeJSON(w, 200, result)
}
