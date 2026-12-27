package chat

import (
	"encoding/json"
	"errors"
	"strings"
)

// maxStampedBody bounds a session open or seat send read for stamping.
const maxStampedBody = 4 << 20

var errNotObject = errors.New("request body must be a JSON object")

// consumerRoute reports whether a browser-proxied request opens or messages a session, so it
// carries this app's consumer identity: POST /seats/{id}/sessions, POST /seats/{id}/send and
// POST /chat/v1/agents/{id}/conversation.
func consumerRoute(method, rest string) bool {
	if method != "POST" {
		return false
	}
	p := strings.Split(rest, "/")
	switch {
	case len(p) == 4 && p[1] == "seats" && p[2] != "" && (p[3] == "sessions" || p[3] == "send"):
		return true
	case len(p) == 6 && p[1] == "chat" && p[2] == "v1" && p[3] == "agents" && p[4] != "" && p[5] == "conversation":
		return true
	}
	return false
}

// stampConsumer sets context.consumer in a JSON object body to the configured identity. It
// replaces any value the client sent and keeps every other field and context key as sent. An
// empty body becomes {"context":{"consumer":...}}.
func stampConsumer(body []byte, consumer string) ([]byte, error) {
	obj := map[string]json.RawMessage{}
	if strings.TrimSpace(string(body)) != "" {
		if err := json.Unmarshal(body, &obj); err != nil || obj == nil {
			return nil, errNotObject
		}
	}
	ctx := map[string]json.RawMessage{}
	if raw, ok := obj["context"]; ok && strings.TrimSpace(string(raw)) != "null" {
		if err := json.Unmarshal(raw, &ctx); err != nil || ctx == nil {
			return nil, errors.New("context must be a JSON object")
		}
	}
	value, _ := json.Marshal(consumer)
	ctx["consumer"] = value
	encoded, _ := json.Marshal(ctx)
	obj["context"] = encoded
	return json.Marshal(obj)
}
