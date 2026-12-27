package chat

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strings"
)

// The headers a Tether host reads a caller's consumer identity from. Hosts guard launch, presence
// and owner/chat calls on the first; the second asks a host to act across consumers, which a page
// may never do.
const (
	headerConsumer    = "X-Tether-Consumer"
	headerAnyConsumer = "X-Tether-Any-Consumer"
)

// anyConsumerParam is the query parameter a Tether host also reads as asking to act across consumers
// (?any_consumer=1). Like headerAnyConsumer, a page may never send it.
const anyConsumerParam = "any_consumer"

// withoutAnyConsumer is a raw query with every any_consumer parameter removed, whatever its value,
// however its name is escaped and in any letter case; every other parameter is kept byte for byte.
func withoutAnyConsumer(raw string) string {
	if raw == "" || !strings.Contains(strings.ToLower(raw), "any") && !strings.Contains(raw, "%") {
		return raw
	}
	parts := strings.Split(raw, "&")
	kept := parts[:0]
	for _, p := range parts {
		name, _, _ := strings.Cut(p, "=")
		if decoded, err := url.QueryUnescape(name); err == nil {
			name = decoded
		}
		// Exactly the name a query parser yields (no trimming: " any_consumer" is another parameter),
		// in any letter case.
		if strings.EqualFold(name, anyConsumerParam) {
			continue
		}
		kept = append(kept, p)
	}
	return strings.Join(kept, "&")
}

// stampConsumerHeader sets this app's consumer identity on a request bound for a Tether host and
// drops any consumer header already there, so neither the page nor a caller can choose another.
// An empty consumer sends none.
func stampConsumerHeader(h http.Header, consumer string) {
	h.Del(headerConsumer)
	h.Del(headerAnyConsumer)
	if consumer != "" {
		h.Set(headerConsumer, consumer)
	}
}

// consumer is the owner's Consumer identity setting, read at the moment of use.
func (m *mod) consumer() string {
	if m.h == nil {
		return ""
	}
	return strings.TrimSpace(m.h.Config().String(settingConsumer))
}

// maxStampedBody bounds a session open or seat send read for stamping.
const maxStampedBody = 4 << 20

var (
	errNotObject     = errors.New("request body must be a JSON object")
	errContextObject = errors.New("context must be a JSON object")
	errDuplicateKey  = errors.New("context and context.consumer may appear only once")
)

// consumerRoute reports whether a browser-proxied request opens or messages a session through a
// seat, so it carries this app's consumer identity: POST /seats/{id}/sessions and
// POST /seats/{id}/send. Chat conversation routes attach to existing sessions and don't take
// context, so they are left alone.
func consumerRoute(method, rest string) bool {
	if method != "POST" {
		return false
	}
	p := strings.Split(rest, "/")
	return len(p) == 4 && p[1] == "seats" && p[2] != "" && (p[3] == "sessions" || p[3] == "send")
}

// member is one key of a JSON object and the byte span of its value.
type member struct {
	key        string
	start, end int
}

// scanObject reads a JSON object without re-encoding it. It returns the offset just after the
// opening brace and each member's value span, so a caller can splice one value and leave every
// other byte exactly as sent.
func scanObject(b []byte) (open int, members []member, err error) {
	dec := json.NewDecoder(bytes.NewReader(b))
	if tok, err := dec.Token(); err != nil || tok != json.Delim('{') {
		return 0, nil, errNotObject
	}
	open = int(dec.InputOffset())
	for dec.More() {
		tok, err := dec.Token()
		if err != nil {
			return 0, nil, errNotObject
		}
		key, _ := tok.(string)
		var raw json.RawMessage
		if err := dec.Decode(&raw); err != nil {
			return 0, nil, errNotObject
		}
		end := int(dec.InputOffset())
		members = append(members, member{key: key, start: end - len(raw), end: end})
	}
	if tok, err := dec.Token(); err != nil || tok != json.Delim('}') {
		return 0, nil, errNotObject
	}
	if _, err := dec.Token(); err != io.EOF {
		return 0, nil, errNotObject
	}
	return open, members, nil
}

// find returns the only member named key, or false. A repeated key is an error: hosts and
// proxies disagree on which copy wins.
func find(members []member, key string) (member, bool, error) {
	var found member
	n := 0
	for _, m := range members {
		if m.key == key {
			found, n = m, n+1
		}
	}
	if n > 1 {
		return member{}, false, errDuplicateKey
	}
	return found, n == 1, nil
}

// splice returns b with [start,end) replaced by v.
func splice(b []byte, start, end int, v []byte) []byte {
	out := make([]byte, 0, len(b)-(end-start)+len(v))
	out = append(out, b[:start]...)
	out = append(out, v...)
	return append(out, b[end:]...)
}

// insert adds `"key":value` as the first member of the object whose body starts at open.
func insert(b []byte, open int, hasMembers bool, key string, value []byte) []byte {
	field := append(quote(key), ':')
	field = append(field, value...)
	if hasMembers {
		field = append(field, ',')
	}
	return splice(b, open, open, field)
}

func quote(s string) []byte {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(s)
	return bytes.TrimRight(buf.Bytes(), "\n")
}

// stampConsumer sets context.consumer in a JSON object body to the configured identity. It
// replaces any value the client sent. Only that value (or the inserted context) changes; every
// other byte of the body stays exactly as sent. An empty body becomes
// {"context":{"consumer":...}}.
func stampConsumer(body []byte, consumer string) ([]byte, error) {
	if len(bytes.TrimSpace(body)) == 0 {
		body = []byte("{}")
	}
	open, members, err := scanObject(body)
	if err != nil {
		return nil, err
	}
	ctx, ok, err := find(members, "context")
	if err != nil {
		return nil, err
	}
	value := quote(consumer)
	if !ok {
		return insert(body, open, len(members) > 0, "context", append(append([]byte("{"), append(quote("consumer"), ':')...), append(value, '}')...)), nil
	}
	raw := body[ctx.start:ctx.end]
	if string(raw) == "null" {
		return splice(body, ctx.start, ctx.end, append(append([]byte("{"), append(quote("consumer"), ':')...), append(value, '}')...)), nil
	}
	cOpen, cMembers, err := scanObject(raw)
	if err != nil {
		return nil, errContextObject
	}
	cur, ok, err := find(cMembers, "consumer")
	if err != nil {
		return nil, err
	}
	var stamped []byte
	if ok {
		stamped = splice(raw, cur.start, cur.end, value)
	} else {
		stamped = insert(raw, cOpen, len(cMembers) > 0, "consumer", value)
	}
	return splice(body, ctx.start, ctx.end, stamped), nil
}
