package tether

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/hollis-labs/manifold-modules/connect"
	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/tetherlink"
)

// Cite over HTTP: Torque and Tesseract references are read straight from each service's own
// HTTP API through Connect's record reads, when the owner has set that service's URL. The
// gateway (tether_url or tether_command) still answers what HTTP does not cover (agents,
// messages, Caster) and stands in for a service whose URL is not set.
//
// records answers the cite read tools in the gateway's own shapes, so every projection in
// cite.go is the same whichever way a record was read.

const (
	settingTorqueURL        = "torque_url"
	settingTorqueKeyFile    = "torque_key_file"
	settingTesseractURL     = "tesseract_url"
	settingTesseractKeyFile = "tesseract_token_file"
	// recordTimeout bounds one HTTP read.
	recordTimeout = 15 * time.Second
)

// recordSettings are the owner's settings for reading records over HTTP.
func recordSettings() []module.Setting {
	url := func(key, title, service, example string) module.Setting {
		return module.Setting{Key: key, Title: title, Type: module.SettingString, Section: "Integrations", Owner: true, Default: "",
			About: "Base URL of " + service + "'s HTTP API (for example " + example + "). Set, references to " + service +
				" records are read from it directly; empty, through the Tether gateway if one is set. HTTPS, or plain HTTP on loopback.",
			Validate: func(v any) error {
				s, _ := v.(string)
				return validRecordURL(s)
			}}
	}
	key := func(key, title, service string) module.Setting {
		return module.Setting{Key: key, Title: title, Type: module.SettingString, Section: "Integrations", Owner: true, Default: "",
			About: "Optional: a file holding a bearer token for " + service + "'s HTTP API, read on each request. Empty sends none."}
	}
	return []module.Setting{
		url(settingTorqueURL, "Torque URL", "Torque", "https://torque.example.com"),
		key(settingTorqueKeyFile, "Torque token file", "Torque"),
		url(settingTesseractURL, "Tesseract URL", "Tesseract", "https://tesseract.example.com"),
		key(settingTesseractKeyFile, "Tesseract token file", "Tesseract"),
	}
}

// validRecordURL accepts "" (not set), an https URL, or http on a loopback host, with no
// credentials, query or fragment.
func validRecordURL(s string) error {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil
	}
	u, err := url.Parse(s)
	if err != nil || u.Host == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return errors.New("give a base URL such as https://service.example.com, with no credentials, query or fragment")
	}
	switch u.Scheme {
	case "https":
		return nil
	case "http":
		host := u.Hostname()
		if ip := net.ParseIP(host); host == "localhost" || (ip != nil && ip.IsLoopback()) {
			return nil
		}
	}
	return errors.New("the URL must be https (plain http only on loopback)")
}

// bearerFile adds the token in file, read on each request, when file is set.
type bearerFile struct {
	file string
	next http.RoundTripper
}

func (b bearerFile) RoundTrip(r *http.Request) (*http.Response, error) {
	if b.file != "" {
		tok, err := os.ReadFile(b.file) //nolint:gosec // owner-configured credential file
		if err != nil || strings.TrimSpace(string(tok)) == "" {
			return nil, connect.ErrDenied
		}
		r = r.Clone(r.Context())
		r.Header.Set("Authorization", "Bearer "+strings.TrimSpace(string(tok)))
	}
	return b.next.RoundTrip(r)
}

// recordHTTP is the Connect transport for one service, or false when its URL is not set.
func recordHTTP(cfg module.Config, urlKey, fileKey string) (connect.HTTP, bool) {
	base := strings.TrimRight(strings.TrimSpace(cfg.String(urlKey)), "/")
	if base == "" || validRecordURL(base) != nil {
		return connect.HTTP{}, false
	}
	return connect.HTTP{Base: base, Client: &http.Client{
		Timeout:       recordTimeout,
		Transport:     bearerFile{file: strings.TrimSpace(cfg.String(fileKey)), next: http.DefaultTransport},
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}, true
}

// records answers the cite read tools: Torque's and Tesseract's from their HTTP APIs when
// configured, the rest from the gateway (nil when none is set).
type records struct {
	torque    *connect.TorqueRecords
	tesseract *connect.TesseractRecords
	gateway   tetherlink.Caller
}

func newRecords(cfg module.Config, gateway tetherlink.Caller) *records {
	r := &records{gateway: gateway}
	if h, ok := recordHTTP(cfg, settingTorqueURL, settingTorqueKeyFile); ok {
		r.torque = &connect.TorqueRecords{HTTP: h}
	}
	if h, ok := recordHTTP(cfg, settingTesseractURL, settingTesseractKeyFile); ok {
		r.tesseract = &connect.TesseractRecords{HTTP: h}
	}
	return r
}

func (r *records) Call(ctx context.Context, tool string, args map[string]any) (string, error) {
	switch {
	case strings.HasPrefix(tool, "torque_") && r.torque != nil:
		return r.torqueCall(ctx, tool, args)
	case strings.HasPrefix(tool, "tesseract_") && r.tesseract != nil:
		return r.tesseractCall(ctx, tool, args)
	case r.gateway != nil:
		return r.gateway.Call(ctx, tool, args)
	}
	return "", errNotConfigured
}

func str(args map[string]any, key string) string {
	s, _ := args[key].(string)
	return strings.TrimSpace(s)
}

// data wraps a record as the Torque tools answer it: {"data": record}.
func data(raw json.RawMessage) (string, error) {
	b, err := json.Marshal(map[string]json.RawMessage{"data": raw})
	return string(b), err
}

func (r *records) torqueCall(ctx context.Context, tool string, args map[string]any) (string, error) {
	t := r.torque
	var (
		raw json.RawMessage
		err error
	)
	switch tool {
	case "torque_task_get":
		id := str(args, "id")
		if raw, err = t.Task(ctx, id); err != nil {
			return "", refusal(err)
		}
		if str(args, "comments") == "true" {
			limit, _ := strconv.Atoi(str(args, "comments_limit"))
			comments, err := t.TaskComments(ctx, id, limit)
			if err != nil {
				return "", refusal(err)
			}
			var task map[string]json.RawMessage
			if err := json.Unmarshal(raw, &task); err != nil {
				return "", fmt.Errorf("%w: task", connect.ErrSchema)
			}
			if task["comments"], err = json.Marshal(comments); err != nil {
				return "", err
			}
			if raw, err = json.Marshal(task); err != nil {
				return "", err
			}
		}
	case "torque_epic_get":
		raw, err = t.Epic(ctx, str(args, "id"))
	case "torque_project_get":
		raw, err = t.Project(ctx, str(args, "id"))
	case "torque_sprint_get":
		raw, err = t.Sprint(ctx, str(args, "id"))
	case "torque_plan_get":
		raw, err = t.Plan(ctx, str(args, "plan_id"))
	default:
		return "", fmt.Errorf("%s is not read over HTTP", tool)
	}
	if err != nil {
		return "", refusal(err)
	}
	return data(raw)
}

func (r *records) tesseractCall(ctx context.Context, tool string, args map[string]any) (string, error) {
	t := r.tesseract
	item, domain, namespace, key := str(args, "item_id"), str(args, "domain"), str(args, "namespace"), str(args, "key")
	var (
		raw json.RawMessage
		err error
	)
	switch tool {
	case "tesseract_history":
		limit, _ := args["limit"].(int)
		switch {
		case item != "":
			raw, err = t.ItemHistory(ctx, item, limit)
		case domain == "workspace":
			// As the gateway answers it: a workspace item keeps no history.
			return "", &tetherlink.RefusedError{Detail: "history_unavailable: workspace items do not retain revision history"}
		default:
			raw, err = t.KeyHistory(ctx, domain, namespace, key, limit)
		}
	case "tesseract_get":
		switch {
		case item != "":
			raw, err = t.Item(ctx, item)
		case domain == "workspace":
			raw, err = t.WorkspaceCurrent(ctx, namespace, key)
		default:
			return "", fmt.Errorf("%s by key is read only for workspace items over HTTP", tool)
		}
	default:
		return "", fmt.Errorf("%s is not read over HTTP", tool)
	}
	if err != nil {
		return "", refusal(err)
	}
	return string(raw), nil
}

// refusal is a record read's failure as cite.go reads the gateway's: a provider's refusal of
// the request (a 4xx: not found, invalid, history unavailable) is a *tetherlink.RefusedError
// naming its code; a service that is down or refused this app stays an error that fails the
// batch.
func refusal(err error) error {
	var re *connect.RecordError
	switch {
	case errors.Is(err, connect.ErrInvalid):
		return &tetherlink.RefusedError{Detail: "validation_error: not a valid id"}
	case errors.As(err, &re) && re.Status >= 400 && re.Status < 500 && !errors.Is(err, connect.ErrDenied):
		code := re.Code
		if code == "" && errors.Is(err, connect.ErrNotFound) {
			code = "not_found"
		}
		return &tetherlink.RefusedError{Detail: strings.TrimSpace(code + ": " + re.Message)}
	}
	return err
}

// gatewaySet reports whether the owner has set a way to reach the Tether gateway.
func gatewaySet(c module.Config) bool {
	return strings.TrimSpace(c.String("tether_command")) != "" || strings.TrimSpace(c.String("tether_url")) != ""
}

// recordURLSet reports whether the service a kind belongs to is read over HTTP.
func recordURLSet(c module.Config, kind string) bool {
	switch {
	case strings.HasPrefix(kind, "torque."):
		return validRecordURL(c.String(settingTorqueURL)) == nil && strings.TrimSpace(c.String(settingTorqueURL)) != ""
	case strings.HasPrefix(kind, "tesseract."):
		return validRecordURL(c.String(settingTesseractURL)) == nil && strings.TrimSpace(c.String(settingTesseractURL)) != ""
	}
	return false
}
