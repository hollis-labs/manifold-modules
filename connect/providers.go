package connect

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strings"
)

var ErrDenied = errors.New("provider refused access")

type HTTPError struct{ Status int }

func (e *HTTPError) Error() string { return fmt.Sprintf("provider HTTP %d", e.Status) }
func (e *HTTPError) Unwrap() error {
	switch e.Status {
	case 401, 403:
		return ErrDenied
	case 502, 503, 504, 500:
		return ErrUnavailable
	}
	return nil
}

// HTTP takes an app-configured transport. Credentials stay outside descriptors.
type HTTP struct {
	Base   string
	Client *http.Client
	// Header is sent on every request (for example the consumer identity a Tether host reads;
	// see WithTetherConsumer). Content-Type and Accept are the request's own.
	Header http.Header
}

const maxResponseBytes = 8 << 20

// request shares status mapping across JSON endpoints and fixed MCP reads.
// The caller owns the body of a successful response.
func (h HTTP) request(ctx context.Context, method, path, accept string, in any) (*http.Response, error) {
	resp, err := h.exchange(ctx, method, path, accept, in)
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != 200 {
		resp.Body.Close()
		return nil, &HTTPError{resp.StatusCode}
	}
	return resp, nil
}

// exchange sends one request and returns the response whatever its status,
// so a caller can read a provider's error envelope. Transport failures map to
// ErrDenied, ErrUnavailable or the context error.
func (h HTTP) exchange(ctx context.Context, method, path, accept string, in any) (*http.Response, error) {
	if h.Client == nil {
		return nil, fmt.Errorf("%w: missing HTTP client", ErrInvalid)
	}
	var buf bytes.Buffer
	if in != nil {
		if err := json.NewEncoder(&buf).Encode(in); err != nil {
			return nil, err
		}
	}
	endpoint := h.Base
	if path != "" {
		endpoint = strings.TrimRight(endpoint, "/") + path
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, &buf)
	if err != nil {
		return nil, err
	}
	for k, vs := range h.Header {
		req.Header[http.CanonicalHeaderKey(k)] = append([]string(nil), vs...)
	}
	if in != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	req.Header.Set("Accept", accept)
	resp, err := h.Client.Do(req)
	if err != nil {
		if errors.Is(err, ErrDenied) {
			return nil, ErrDenied
		}
		if ctx.Err() != nil {
			return nil, ctx.Err()
		}
		return nil, ErrUnavailable
	}
	return resp, nil
}

// DoJSON performs a single bounded request for a JSON operation returning HTTP 200.
func (h HTTP) DoJSON(ctx context.Context, method, path string, in, out any) error {
	resp, err := h.request(ctx, method, path, "application/json", in)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return err
	}
	if len(b) > maxResponseBytes {
		return errors.New("response over 8 MiB")
	}
	if err := json.Unmarshal(b, out); err != nil {
		return fmt.Errorf("%w: malformed JSON response", ErrSchema)
	}
	return nil
}

var safeName = regexp.MustCompile("^[a-zA-Z_][a-zA-Z0-9_]*$")

type Report struct {
	Table       string   `json:"table"`
	Description string   `json:"description"`
	Columns     []Column `json:"columns"`
	Key         []string `json:"natural_key"`
	PII         bool     `json:"contains_pii"`
}

func Reporting(ctx context.Context, h HTTP, p Policy) ([]*Source, error) {
	var sources []*Source
	for _, kind := range []string{"queries", "tables"} {
		var cat map[string][]Report
		if err := h.DoJSON(ctx, "GET", "/v1/"+kind, nil, &cat); err != nil {
			return nil, err
		}
		if _, ok := cat[kind]; !ok {
			return nil, fmt.Errorf("missing %s catalog", kind)
		}
		for _, t := range cat[kind] {
			if t.PII || !safeName.MatchString(t.Table) {
				continue
			}
			path := "/v1/queries/"
			if kind == "tables" {
				path = "/v1/rows/"
			}
			d := Descriptor{ID: "reporting." + kind + "." + t.Table, Label: t.Description, Columns: t.Columns, Key: t.Key}
			if d.Label == "" {
				d.Label = t.Table
			}
			for _, c := range t.Columns {
				if c.Name == "day" || c.Name == "observed_at" || c.Name == "snapshot_date" {
					d.Filters = []string{"from", "to"}
					break
				}
			}
			sources = append(sources, Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
				v := url.Values{"limit": {fmt.Sprint(q.Limit)}}
				if q.From != "" {
					v.Set("from", q.From)
				}
				if q.To != "" {
					v.Set("to", q.To)
				}
				var page RawPage
				err := h.DoJSON(ctx, "GET", path+t.Table+"?"+v.Encode(), nil, &page)
				if err == nil && page.Rows == nil {
					return RawPage{}, fmt.Errorf("%w: expected rows array", ErrSchema)
				}
				return page, err
			}, nil))
		}
	}
	return sources, nil
}

// Torque is a bespoke projection. Provider verbs stay distinct.
func Torque(h HTTP, p Policy, editable bool) *Source {
	const tasks = "/api/v1/tasks"
	d := Descriptor{
		ID: "torque.tasks", Label: "Tasks", Filters: []string{"id"}, Cursor: true, Key: []string{"id"},
		Columns: []Column{{Name: "id", Type: "text"}, {Name: "title", Type: "text"}, {Name: "status", Type: "text"}, {Name: "priority", Type: "int4"}},
		Actions: []Action{{ID: "rename", Field: "title"}, {ID: "transition", Field: "status", Options: []string{"todo", "doing", "review", "done"}}},
	}
	taskPath := func(id string) (string, error) {
		if strings.ContainsAny(id, "/\\") || id == "." || id == ".." || strings.TrimSpace(id) == "" {
			return "", ErrInvalid
		}
		return tasks + "/" + url.PathEscape(id), nil
	}
	var apply Apply
	if editable {
		apply = func(ctx context.Context, m Mutation) (json.RawMessage, error) {
			path, err := taskPath(m.ID)
			if err != nil || strings.TrimSpace(m.Value) == "" {
				return nil, ErrInvalid
			}
			method, key := "PUT", "title"
			if m.Action == "transition" {
				method, key = "POST", "status"
				path += "/transition"
			}
			var row json.RawMessage
			err = h.DoJSON(ctx, method, path, map[string]string{key: m.Value}, &row)
			return row, err
		}
	}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID != "" {
			path, err := taskPath(q.ID)
			if err != nil {
				return RawPage{}, err
			}
			var row json.RawMessage
			if err := h.DoJSON(ctx, "GET", path, nil, &row); err != nil {
				return RawPage{}, err
			}
			var task struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(row, &task) != nil || task.ID != q.ID {
				return RawPage{}, fmt.Errorf("%w: unexpected task identity", ErrSchema)
			}
			return RawPage{Rows: []json.RawMessage{row}}, nil
		}
		var result struct {
			Items []json.RawMessage
			Meta  struct {
				Next      string `json:"next_cursor"`
				More      bool   `json:"has_more"`
				Truncated bool   `json:"truncated"`
			}
		}
		v := url.Values{"limit": {fmt.Sprint(q.Limit)}}
		if q.Cursor != "" {
			v.Set("cursor", q.Cursor)
		}
		err := h.DoJSON(ctx, "GET", tasks+"?"+v.Encode(), nil, &result)
		if err == nil && result.Items == nil {
			return RawPage{}, fmt.Errorf("%w: expected items array", ErrSchema)
		}
		return RawPage{Rows: result.Items, NextCursor: result.Meta.Next, Truncated: result.Meta.More || result.Meta.Truncated}, err
	}, apply)
}
