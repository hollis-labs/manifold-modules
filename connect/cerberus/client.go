// Package cerberus provides uncached access to explicitly selected Cerberus
// operations. Keep this client and its unprojected responses on the app server.
package cerberus

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"maps"
	"net"
	"net/http"
	"net/url"
	"slices"
	"strings"

	"github.com/hollis-labs/manifold-modules/connect"
)

// Operation identifies an exact method and router pattern.
type Operation string

func (op Operation) Scope() string { return scopes[op] }

// Operations lists the provider contract without contacting a server.
func Operations() []Operation { return slices.Sorted(maps.Keys(scopes)) }

// Request uses named path segments and provider-native JSON. DataToken is a
// per-request data session token, never a profile setting.
type Request struct {
	Path        map[string]string
	Query       url.Values
	Body        any
	IfMatch     string
	LastEventID string
	DataToken   string `json:"-"`
}

type Client struct {
	base       string
	http       *http.Client
	enabled    map[Operation]bool
	invalidate func()
}

// Validate rejects unknown, duplicate and out-of-scope selections. A nil
// scope list means the credential has no scope declaration.
func Validate(ops []Operation, grantedScopes []string) error {
	seen := make(map[Operation]bool)
	for _, op := range ops {
		if op.Scope() == "" || seen[op] || grantedScopes != nil && !slices.Contains(grantedScopes, op.Scope()) {
			return connect.ErrInvalid
		}
		seen[op] = true
	}
	return nil
}

// New snapshots the selection. No operation is enabled implicitly.
func New(h connect.HTTP, ops []Operation, invalidate func()) (*Client, error) {
	if h.Client == nil || Validate(ops, nil) != nil {
		return nil, connect.ErrInvalid
	}
	u, err := url.Parse(h.Base)
	if err != nil || u.Hostname() == "" || (u.Scheme != "https" && u.Scheme != "http") || u.User != nil || u.RawQuery != "" || u.ForceQuery || strings.Contains(h.Base, "#") {
		return nil, connect.ErrInvalid
	}
	if u.Scheme != "https" && !net.ParseIP(u.Hostname()).IsLoopback() {
		return nil, connect.ErrInvalid
	}
	client := *h.Client
	client.CheckRedirect = func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }
	c := &Client{strings.TrimRight(h.Base, "/"), &client, make(map[Operation]bool), invalidate}
	for _, op := range ops {
		c.enabled[op] = true
	}
	return c, nil
}

func (c *Client) Operations() []Operation { return slices.Sorted(maps.Keys(c.enabled)) }

// Resolve against the same ServeMux precedence rules as the provider.
// A path parameter such as "_events" must never select another operation.
var routes = func() *http.ServeMux {
	m := http.NewServeMux()
	for op := range scopes {
		m.Handle(string(op), http.NotFoundHandler())
	}
	return m
}()

func (op Operation) resolve(params map[string]string) (string, string, error) {
	method, pattern, _ := strings.Cut(string(op), " ")
	parts := strings.Split(pattern, "/")
	used := 0
	for i, p := range parts {
		if !strings.HasPrefix(p, "{") {
			continue
		}
		v := params[p[1:len(p)-1]]
		if strings.TrimSpace(v) == "" || v == "." || v == ".." || strings.ContainsAny(v, "/\\%\x00\r\n") {
			return "", "", connect.ErrInvalid
		}
		parts[i] = url.PathEscape(v)
		used++
	}
	path := strings.Join(parts, "/")
	u, err := url.Parse(path)
	if err != nil || used != len(params) {
		return "", "", connect.ErrInvalid
	}
	if _, match := routes.Handler(&http.Request{Method: method, URL: u}); match != string(op) {
		return "", "", connect.ErrInvalid
	}
	return method, path, nil
}

// Do performs one bounded JSON call. The caller owns out. Errors never
// contain provider bodies, credentials, path arguments or transport details.
func (c *Client) Do(ctx context.Context, op Operation, in Request, out any) error {
	if !c.enabled[op] {
		return connect.ErrDenied
	}
	method, path, err := op.resolve(in.Path)
	if err != nil {
		return err
	}
	if (op == PostDataV1Query) != (in.DataToken != "") ||
		in.LastEventID != "" && op != GetHostsEvents ||
		method == http.MethodGet && in.Body != nil {
		return connect.ErrInvalid
	}
	if q := in.Query.Encode(); q != "" {
		path += "?" + q
	}
	var body bytes.Buffer
	if in.Body != nil {
		if err := json.NewEncoder(&body).Encode(in.Body); err != nil {
			return connect.ErrInvalid
		}
	}
	req, err := http.NewRequestWithContext(ctx, method, c.base+path, &body)
	if err != nil {
		return connect.ErrInvalid
	}
	req.Header.Set("Accept", "application/json")
	req.Header.Set("X-Cerberus-Api", "v1")
	if in.Body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	if in.IfMatch != "" {
		req.Header.Set("If-Match", in.IfMatch)
	}
	if in.LastEventID != "" {
		req.Header.Set("Last-Event-ID", in.LastEventID)
	}
	if in.DataToken != "" {
		req.Header.Set("X-Cerberus-Data-Token", in.DataToken)
	}
	if err := ctx.Err(); err != nil {
		return err
	}
	// Some read-scoped POSTs (including probe) also update state. Even a
	// transport error can follow a committed change.
	if method != http.MethodGet && c.invalidate != nil {
		defer c.invalidate()
	}
	resp, err := c.http.Do(req)
	if err != nil {
		if errors.Is(err, connect.ErrDenied) {
			if method == http.MethodGet && c.invalidate != nil {
				c.invalidate()
			}
			return connect.ErrDenied
		}
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return connect.ErrUnavailable
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		e := &connect.HTTPError{Status: resp.StatusCode}
		if errors.Is(e, connect.ErrDenied) && method == http.MethodGet && c.invalidate != nil {
			c.invalidate()
		}
		return e
	}
	if op == PostDataV1Query && resp.Header.Get("Cerberus-Data-Version") != "1" {
		return connect.ErrSchema
	}
	if resp.StatusCode == http.StatusNoContent && out == nil {
		return nil
	}
	const limit = 8 << 20
	data, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		return connect.ErrUnavailable
	}
	if len(data) > limit || !json.Valid(data) || out != nil && json.Unmarshal(data, out) != nil {
		return connect.ErrSchema
	}
	return nil
}
