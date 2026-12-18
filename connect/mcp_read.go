package connect

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"mime"
	"net/http"
)

// callTool reads a single stateless provider operation. The adapter chooses the
// method and arguments. Profiles and callers cannot submit arbitrary RPCs.
func (h HTTP) callTool(ctx context.Context, name string, args any, out any) error {
	if args == nil {
		args = struct{}{}
	}
	req := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args}}
	resp, err := h.request(ctx, http.MethodPost, "/mcp", "application/json, text/event-stream", req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	return readToolReply(resp, out, nil)
}

// readToolReply decodes one bounded tool reply, JSON or event stream.
func readToolReply(resp *http.Response, out any, classify errorClassifier) error {
	body := &io.LimitedReader{R: resp.Body, N: maxResponseBytes + 1}
	media, _, _ := mime.ParseMediaType(resp.Header.Get("Content-Type"))
	if media != "text/event-stream" {
		b, err := io.ReadAll(body)
		if err != nil || body.N <= 0 {
			return ErrSchema
		}
		return decodeToolResponse(b, out, classify)
	}

	// Some providers send a priming event or progress notification before
	// the reply. Stop at the reply even if the HTTP stream remains open.
	stream := bufio.NewReader(body)
	var data []byte
	for {
		line, err := stream.ReadBytes('\n')
		if body.N <= 0 || err != nil && err != io.EOF {
			return ErrSchema
		}
		line = bytes.TrimRight(line, "\r\n")
		if value, ok := bytes.CutPrefix(line, []byte("data:")); ok {
			data = append(data, bytes.TrimPrefix(value, []byte(" "))...)
			data = append(data, '\n')
		}
		if len(line) == 0 || err == io.EOF {
			if len(bytes.TrimSpace(data)) != 0 {
				var msg struct {
					Method string
					ID     json.RawMessage
				}
				if json.Unmarshal(data, &msg) != nil {
					return ErrSchema
				}
				if msg.Method == "" || msg.ID != nil {
					return decodeToolResponse(data, out, classify)
				}
			}
			data = data[:0]
		}
		if err == io.EOF {
			return ErrSchema
		}
	}
}

// errorClassifier lets a write adapter read a provider error envelope (code
// and structured content) before the default read classification applies.
type errorClassifier func(code string, structured json.RawMessage) error

func decodeToolResponse(b []byte, out any, classify errorClassifier) error {
	var msg struct {
		JSONRPC string
		ID      int
		Error   json.RawMessage
		Result  struct {
			IsError           bool
			StructuredContent json.RawMessage
		}
	}
	if json.Unmarshal(b, &msg) != nil || msg.JSONRPC != "2.0" || msg.ID != 1 || msg.Error != nil {
		return ErrSchema
	}
	raw := msg.Result.StructuredContent
	var status struct{ Error *struct{ Code string } }
	if len(raw) == 0 || bytes.Equal(raw, []byte("null")) || json.Unmarshal(raw, &status) != nil {
		return ErrSchema
	}
	if status.Error != nil {
		if classify != nil {
			return classify(status.Error.Code, raw)
		}
		switch status.Error.Code {
		case "unauthorized", "forbidden", "scope_required", "access_denied":
			return ErrDenied
		case "backend_unavailable", "unavailable":
			return ErrUnavailable
		default:
			return ErrSchema
		}
	}
	if msg.Result.IsError || json.Unmarshal(raw, out) != nil {
		return ErrSchema
	}
	return nil
}

// writeTool sends one tool call exactly once (no retry). classify maps the
// provider's error code; anything it does not claim, and any 5xx, timeout or
// malformed reply, is returned as an ordinary error so the SDK reports an
// unknown outcome. Provider text is never read.
func (h HTTP) writeTool(ctx context.Context, name string, args any, out any, classify errorClassifier) error {
	req := map[string]any{"jsonrpc": "2.0", "id": 1, "method": "tools/call",
		"params": map[string]any{"name": name, "arguments": args}}
	resp, err := h.exchange(ctx, http.MethodPost, "/mcp", "application/json, text/event-stream", req)
	if err != nil {
		return err
	}
	defer resp.Body.Close()
	switch {
	case resp.StatusCode == http.StatusUnauthorized || resp.StatusCode == http.StatusForbidden:
		return ErrDenied
	case resp.StatusCode != http.StatusOK:
		return &HTTPError{Status: resp.StatusCode}
	}
	return readToolReply(resp, out, classify)
}
