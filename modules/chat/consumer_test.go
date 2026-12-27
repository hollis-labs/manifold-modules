package chat

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/hollis-labs/surface/module/moduletest"
)

func TestConsumerRoute(t *testing.T) {
	yes := []string{"/seats/worker/sessions", "/seats/worker/send"}
	no := []string{"/seats", "/seats//sessions", "/seats/worker/grants", "/chat/v1/agents/seat.worker/conversation", "/chat/v1/agents/seat.worker/conversation/reset",
		"/chat/v1/conversations/c1/turns", "/sessions/s1/start"}
	for _, p := range yes {
		if !consumerRoute("POST", p) {
			t.Errorf("POST %s not stamped", p)
		}
		if consumerRoute("GET", p) {
			t.Errorf("GET %s stamped", p)
		}
	}
	for _, p := range no {
		if consumerRoute("POST", p) {
			t.Errorf("POST %s stamped", p)
		}
	}
}

func TestStampConsumer(t *testing.T) {
	cases := map[string]string{
		``:                                       `{"context":{"consumer":"tachyon"}}`,
		`{"text":"hi","n":12345678901234567890}`: `{"context":{"consumer":"tachyon"},"n":12345678901234567890,"text":"hi"}`,
		`{"context":{"consumer":"ops","launch_id":"x"}}`: `{"context":{"consumer":"tachyon","launch_id":"x"}}`,
		`{"context":null,"session":"s1"}`:                `{"context":{"consumer":"tachyon"},"session":"s1"}`,
	}
	for in, want := range cases {
		got, err := stampConsumer([]byte(in), "tachyon")
		if err != nil || string(got) != want {
			t.Errorf("stamp(%s) = %s, %v; want %s", in, got, err, want)
		}
	}
	for _, bad := range []string{`[]`, `"x"`, `{"context":"ops"}`, `{"context":[1]}`, `{`} {
		if _, err := stampConsumer([]byte(bad), "tachyon"); err == nil {
			t.Errorf("stamp(%s) accepted", bad)
		}
	}
}

func TestProxyStampsConsumerOnOpenAndSend(t *testing.T) {
	var got []map[string]any
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		raw, _ := io.ReadAll(r.Body)
		var body map[string]any
		_ = json.Unmarshal(raw, &body)
		if r.ContentLength != int64(len(raw)) {
			t.Errorf("%s: content length %d for %d bytes", r.URL.Path, r.ContentLength, len(raw))
		}
		body["_path"] = r.URL.Path
		got = append(got, body)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	_ = h.Settings.Set(ctx, settingURL, upstream.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, "")

	// Unset: bodies pass through untouched.
	if code, body := h.Do("POST", "/h/seats/worker/send", `{"text":"hi","context":{"consumer":"ops"}}`); code != 200 {
		t.Fatalf("send unset: %d %s", code, body)
	}
	_ = h.Settings.Set(ctx, settingConsumer, "tachyon")
	for _, p := range []string{"/h/seats/worker/sessions", "/h/seats/worker/send"} {
		if code, body := h.Do("POST", p, `{"text":"hi","context":{"consumer":"ops","launch_id":"l1"}}`); code != 200 {
			t.Fatalf("%s: %d %s", p, code, body)
		}
	}
	// Not a seat open or send: untouched.
	for _, p := range []string{"/h/chat/v1/agents/seat.worker/conversation", "/h/chat/v1/conversations/c1/turns"} {
		if code, body := h.Do("POST", p, `{"text":"hi"}`); code != 200 {
			t.Fatalf("%s: %d %s", p, code, body)
		}
	}
	if len(got) != 5 {
		t.Fatalf("upstream saw %d requests", len(got))
	}
	if c := got[0]["context"].(map[string]any); c["consumer"] != "ops" {
		t.Errorf("unset stamped: %v", got[0])
	}
	for _, b := range got[1:3] {
		c, _ := b["context"].(map[string]any)
		if c["consumer"] != "tachyon" || c["launch_id"] != "l1" || b["text"] != "hi" {
			t.Errorf("%v: not stamped as tachyon with other fields kept", b)
		}
	}
	for _, b := range got[3:5] {
		if _, ok := b["context"]; ok {
			t.Errorf("conversation route stamped: %v", b)
		}
	}
	if code, body := h.Do("POST", "/h/seats/worker/send", `["not","an","object"]`); code != http.StatusBadRequest || !strings.Contains(body, "bad_body") {
		t.Errorf("non-object body: %d %s", code, body)
	}
}
