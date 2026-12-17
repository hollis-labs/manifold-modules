package ops

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/tetherlink"
	warden "github.com/hollis-labs/warden/client"
	"gopkg.in/yaml.v3"
)

// services reaches Torque, Tesseract and the Ops service directly, each with a short-lived
// Warden token for that audience, instead of through Tether. It answers the same read calls as
// the Tether link, so the readers do not know which one they have. It is read-only: a call it
// does not have is refused by name, and nothing falls back to Tether.
type services struct {
	cfg    servicesConfig
	client *http.Client
	// mint gets a new token for an audience (tests replace it).
	mint func(ctx context.Context, audience string) (string, time.Time, error)

	mu     sync.Mutex
	tokens map[string]*serviceToken
}

type servicesConfig struct {
	WardenURL, CredentialFile        string
	TorqueURL, TesseractURL, ItemURL string
	RegistryURL                      string
}

type serviceToken struct {
	mu    sync.Mutex
	value string
	until time.Time
}

const (
	// tokenMargin is how long before its end a token is no longer used.
	tokenMargin = time.Minute
	// maxAnswer bounds one answer read from a service.
	maxAnswer = 8 << 20
)

func servicesSettings(c module.Config) servicesConfig {
	return servicesConfig{
		WardenURL: c.String("warden_url"), CredentialFile: c.String("warden_credential_file"),
		TorqueURL: c.String("torque_url"), TesseractURL: c.String("tesseract_url"), ItemURL: c.String("ops_service_url"),
		RegistryURL: c.String("registry_url"),
	}
}

// enabled says the module is set to use the shared services rather than Tether.
func (c servicesConfig) enabled() bool { return c.WardenURL != "" || c.CredentialFile != "" }

func newServices(cfg servicesConfig) *services {
	s := &services{cfg: cfg, tokens: map[string]*serviceToken{},
		// A redirect would carry the bearer somewhere that was not configured.
		client: &http.Client{Timeout: 20 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	s.mint = func(ctx context.Context, audience string) (string, time.Time, error) {
		if cfg.WardenURL == "" || cfg.CredentialFile == "" {
			return "", time.Time{}, errors.New("set both ops.warden_url and ops.warden_credential_file in Settings")
		}
		m := &warden.Minter{Client: &warden.Client{BaseURL: cfg.WardenURL}, ParentFile: cfg.CredentialFile, Audience: audience}
		t, err := m.MintToken(ctx)
		return t.AccessToken, t.ExpiresAt, err
	}
	return s
}

func (s *services) token(ctx context.Context, audience string) (string, error) {
	s.mu.Lock()
	t := s.tokens[audience]
	if t == nil {
		t = &serviceToken{}
		s.tokens[audience] = t
	}
	s.mu.Unlock()
	t.mu.Lock()
	defer t.mu.Unlock()
	if t.value != "" && time.Now().Before(t.until) {
		return t.value, nil
	}
	v, exp, err := s.mint(ctx, audience)
	if err != nil {
		return "", fmt.Errorf("no Warden token for %s: %w", audience, err)
	}
	t.value, t.until = v, exp.Add(-tokenMargin)
	return v, nil
}

func (s *services) forget(audience string) {
	s.mu.Lock()
	t := s.tokens[audience]
	s.mu.Unlock()
	if t != nil {
		t.mu.Lock()
		t.value = ""
		t.mu.Unlock()
	}
}

// send makes one request and returns the body of a 200.
func (s *services) send(ctx context.Context, audience, method, base, path string, body []byte) ([]byte, error) {
	if base == "" {
		return nil, fmt.Errorf("the %s service has no URL in Settings", audience)
	}
	tok, err := s.token(ctx, audience)
	if err != nil {
		return nil, err
	}
	req, err := http.NewRequestWithContext(ctx, method, strings.TrimRight(base, "/")+path, bytes.NewReader(body))
	if err != nil {
		return nil, fmt.Errorf("the %s URL in Settings is not valid", audience)
	}
	req.Header.Set("Authorization", "Bearer "+tok)
	req.Header.Set("Accept", "application/json")
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
		req.Header.Set("Accept", "application/json, text/event-stream")
	}
	resp, err := s.client.Do(req) //nolint:gosec // G704: the service URL from the owner's settings
	if err != nil {
		var ue *url.Error
		if errors.As(err, &ue) {
			err = ue.Err
		}
		return nil, fmt.Errorf("%s could not be reached: %w", audience, err)
	}
	defer func() { _ = resp.Body.Close() }()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, maxAnswer+1))
	if err != nil {
		return nil, fmt.Errorf("the %s answer was cut off", audience)
	}
	if len(raw) > maxAnswer {
		return nil, fmt.Errorf("the %s answer is too large", audience)
	}
	if resp.StatusCode == http.StatusUnauthorized {
		s.forget(audience)
	}
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("%s answered %d", audience, resp.StatusCode)
	}
	return raw, nil
}

func (s *services) torque(ctx context.Context, path string, q url.Values) (string, error) {
	if len(q) > 0 {
		path += "?" + q.Encode()
	}
	raw, err := s.send(ctx, "torque", http.MethodGet, s.cfg.TorqueURL, "/api/v1"+path, nil)
	if err != nil {
		return "", err
	}
	if !json.Valid(raw) {
		return "", errors.New("torque did not answer with JSON")
	}
	// The gateway's tools wrap the record in "data"; the API answers the record.
	return `{"data":` + string(raw) + `}`, nil
}

// item calls a read tool of the Ops service (MCP over HTTP, one request a call).
func (s *services) item(ctx context.Context, tool string, args map[string]any, out any) error {
	body, _ := json.Marshal(map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call", "params": map[string]any{"name": tool, "arguments": args}})
	raw, err := s.send(ctx, "ops", http.MethodPost, s.cfg.ItemURL, "", body)
	if err != nil {
		return err
	}
	if _, data, ok := bytes.Cut(raw, []byte("data:")); ok && !json.Valid(raw) {
		raw, _, _ = bytes.Cut(data, []byte("\n"))
	}
	var answer struct {
		Error  *struct{ Message string } `json:"error"`
		Result struct {
			IsError           bool `json:"isError"`
			StructuredContent struct {
				Result json.RawMessage `json:"result"`
				Error  struct{ Code, Message string }
			} `json:"structuredContent"`
		} `json:"result"`
	}
	if json.Unmarshal(raw, &answer) != nil {
		return errors.New("the ops service did not answer with JSON")
	}
	sc := answer.Result.StructuredContent
	switch {
	case answer.Error != nil:
		return fmt.Errorf("the ops service refused %s: %s", tool, answer.Error.Message)
	case sc.Error.Code == "not_found":
		return ErrNotFound
	case answer.Result.IsError || sc.Error.Code != "":
		return fmt.Errorf("the ops service refused %s: %s", tool, firstNonEmpty(sc.Error.Message, sc.Error.Code, "no reason given"))
	case len(sc.Result) == 0:
		return fmt.Errorf("the ops service answered %s with nothing", tool)
	}
	return json.Unmarshal(sc.Result, out)
}

// items is the Ops service's list as a document listing.
func (s *services) items(ctx context.Context) (string, error) {
	var list struct {
		Items []struct {
			ID    string `json:"id"`
			Rev   int    `json:"rev"`
			Title string `json:"title"`
		} `json:"items"`
	}
	if err := s.item(ctx, "item_list", map[string]any{}, &list); err != nil {
		return "", err
	}
	out := make([]map[string]any, 0, len(list.Items))
	for _, it := range list.Items {
		out = append(out, map[string]any{"ref": DocRef(WSName(it.ID)), "rev": it.Rev, "title": it.Title})
	}
	b, err := json.Marshal(map[string]any{"items": out})
	return string(b), err
}

// document is an item as the document it was read from: front matter and body sections.
func (s *services) document(ctx context.Context, ref string) (string, error) {
	const gone = `{"state":"not_found"}`
	name, rev, pinned := strings.Cut(strings.TrimPrefix(ref, "caster://"+Namespace+"/"), "@")
	id, ok := strings.CutPrefix(name, "ws.")
	if !ok {
		// The queue and the follow-ups are not items; the board orders the Queued band itself.
		return gone, nil
	}
	if pinned {
		return "", fmt.Errorf("revision %s cannot be read: the ops service answers only the latest", rev)
	}
	var front map[string]any
	if err := s.item(ctx, "item_get", map[string]any{"id": id}, &front); errors.Is(err, ErrNotFound) {
		return gone, nil
	} else if err != nil {
		return "", err
	}
	at, _ := front["rev"].(float64)
	title, _ := front["title"].(string)
	var body Body
	for _, sec := range []struct{ key, heading string }{{"purpose", "Purpose"}, {"active_means", "Active means"}, {"notes", "Notes"}} {
		if text, _ := front[sec.key].(string); strings.TrimSpace(text) != "" {
			body.Put(sec.heading, text, bodyOrder)
		}
		delete(front, sec.key)
	}
	for _, k := range []string{"rev", "ref", "derived"} {
		delete(front, k)
	}
	head, err := yaml.Marshal(front)
	if err != nil {
		return "", err
	}
	b, err := json.Marshal(map[string]any{"state": "resolved", "revision": fmt.Sprint(int(at)), "title": title,
		"content": "---\n" + string(head) + "---\n" + body.String()})
	return string(b), err
}

func text(args map[string]any, k string) string {
	if v, ok := args[k]; ok && v != nil {
		return fmt.Sprint(v)
	}
	return ""
}

// query copies the named arguments that are set.
func query(args map[string]any, keys ...string) url.Values {
	q := url.Values{}
	for _, k := range keys {
		if v := text(args, k); v != "" {
			q.Set(k, v)
		}
	}
	return q
}

// Call answers a Tether tool name from the service that owns it.
func (s *services) Call(ctx context.Context, tool string, args map[string]any) (string, error) {
	switch tool {
	case "torque_task_get":
		return s.torque(ctx, "/tasks/"+url.PathEscape(text(args, "id")), nil)
	case "torque_task_list":
		return s.torque(ctx, "/tasks", query(args, "epic_id", "limit", "sort_by", "sort_dir"))
	case "torque_comment_list":
		return s.torque(ctx, "/comments", query(args, "entity_type", "entity_id", "limit", "sort_dir"))
	case "torque_plan_get":
		return s.torque(ctx, "/plans/"+url.PathEscape(text(args, "plan_id")), nil)
	case "torque_plan_list_children":
		return s.torque(ctx, "/plans/"+url.PathEscape(text(args, "plan_id"))+"/children", query(args, "limit", "cursor"))
	case "event_list":
		q := query(args, "limit", "payload_mode", "state_filters")
		var ns []string
		if json.Unmarshal([]byte(text(args, "namespaces")), &ns) != nil || len(ns) == 0 {
			return "", errors.New("event_list needs a namespace")
		}
		q["namespace"] = ns
		raw, err := s.send(ctx, "tesseract", http.MethodGet, s.cfg.TesseractURL, "/v1/event/log?"+q.Encode(), nil)
		return string(raw), err
	case "caster_ls":
		return s.items(ctx)
	case "caster_get":
		return s.document(ctx, text(args, "ref"))
	case "caster_put":
		return "", errors.New("Operations is read-only here: change items through the ops service")
	}
	return "", fmt.Errorf("%s is not available from the shared services yet", tool)
}

var _ tetherlink.Caller = (*services)(nil)
