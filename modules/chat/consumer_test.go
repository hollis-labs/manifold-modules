package chat

import (
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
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
		``:   `{"context":{"consumer":"tachyon"}}`,
		`{}`: `{"context":{"consumer":"tachyon"}}`,
		// Every other byte stays as sent: HTML characters, spacing, number lexemes, key order.
		`{"text":"a<b&c>", "n": [ 9007199254740993, 1.2300e+04 ]}`: `{"context":{"consumer":"tachyon"},"text":"a<b&c>", "n": [ 9007199254740993, 1.2300e+04 ]}`,
		`{"context": {"consumer":"ops", "x":"x&y"}, "z":1}`:        `{"context": {"consumer":"tachyon", "x":"x&y"}, "z":1}`,
		`{"context": { "launch_id" : "l<1>" } }`:                   `{"context": {"consumer":"tachyon", "launch_id" : "l<1>" } }`,
		`{"context":{}}`:                                           `{"context":{"consumer":"tachyon"}}`,
		`{"context":null,"session":"s1"}`:                          `{"context":{"consumer":"tachyon"},"session":"s1"}`,
		`  {"a":"\u003c"}  `:                                       `  {"context":{"consumer":"tachyon"},"a":"\u003c"}  `,
	}
	for in, want := range cases {
		got, err := stampConsumer([]byte(in), "tachyon")
		if err != nil || string(got) != want {
			t.Errorf("stamp(%s)\n got %s, %v\nwant %s", in, got, err, want)
		}
		var v any
		if err == nil && json.Unmarshal(got, &v) != nil {
			t.Errorf("stamp(%s) produced invalid JSON %s", in, got)
		}
	}
	for _, bad := range []string{`[]`, `"x"`, `{"context":"ops"}`, `{"context":[1]}`, `{`, `{} {}`,
		`{"context":{},"context":{}}`, `{"context":{"consumer":"a","consumer":"b"}}`} {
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

func TestProxySendsTheConsumerHeaderOnEveryRequest(t *testing.T) {
	type seen struct{ path, consumer, any string }
	var got []seen
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, seen{r.URL.Path, r.Header.Get(headerConsumer), r.Header.Get(headerAnyConsumer)})
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	_ = h.Settings.Set(ctx, settingURL, upstream.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, "")
	// What the page sends: it may not choose a consumer, nor ask for any.
	do := func(method, p, body string) {
		t.Helper()
		r := httptest.NewRequest(method, "/api/m/chat"+p, strings.NewReader(body))
		r.Header.Set(headerConsumer, "ops")
		r.Header.Set(headerAnyConsumer, "true")
		w := httptest.NewRecorder()
		h.ServeHTTP(w, r)
		if w.Code != 200 {
			t.Fatalf("%s %s: %d %s", method, p, w.Code, w.Body)
		}
	}
	routes := []struct{ method, path, body string }{
		{"GET", "/h/seats", ""},
		{"POST", "/h/seats/worker/sessions", `{}`},
		{"POST", "/h/seats/worker/send", `{"text":"hi"}`},
		{"GET", "/h/sessions/s1", ""},
		{"POST", "/h/sessions/s1/stop", `{}`},
		{"POST", "/h/chat/v1/agents/seat.worker/conversation", `{}`},
		{"POST", "/h/chat/v1/conversations/c1/turns", `{"text":"hi"}`},
		{"DELETE", "/h/sessions/s1", ""},
	}
	// Unset: the page's headers are still dropped, and none is sent.
	for _, rt := range routes {
		do(rt.method, rt.path, rt.body)
	}
	_ = h.Settings.Set(ctx, settingConsumer, " tachyon ")
	for _, rt := range routes {
		do(rt.method, rt.path, rt.body)
	}
	if len(got) != 2*len(routes) {
		t.Fatalf("upstream saw %d requests", len(got))
	}
	for i, s := range got {
		want := ""
		if i >= len(routes) {
			want = "tachyon"
		}
		if s.consumer != want || s.any != "" {
			t.Errorf("%s: consumer %q any %q, want %q and none", s.path, s.consumer, s.any, want)
		}
	}
}

func TestStampConsumerHeader(t *testing.T) {
	h := http.Header{}
	h.Set(headerConsumer, "ops")
	h.Add(headerConsumer, "other")
	h.Set(headerAnyConsumer, "1")
	stampConsumerHeader(h, "tachyon")
	if v := h.Values(headerConsumer); len(v) != 1 || v[0] != "tachyon" || h.Get(headerAnyConsumer) != "" {
		t.Fatalf("stamped: %v", h)
	}
	stampConsumerHeader(h, "")
	if len(h) != 0 {
		t.Fatalf("empty consumer must send none: %v", h)
	}
}

func TestServerSideTetherCallsSendTheConsumer(t *testing.T) {
	var consumers []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		consumers = append(consumers, r.URL.Path+"="+r.Header.Get(headerConsumer))
		w.WriteHeader(404)
	}))
	defer upstream.Close()
	u, _ := url.Parse(upstream.URL)
	_, _ = getSession(t.Context(), sessionConnection{url: u, consumer: "tachyon"}, "s1")
	_ = getJSONAs(t.Context(), upstream.URL+"/usage", "", "tachyon", &struct{}{})
	_, _ = changeSession(t.Context(), upstream.URL+"/sessions/s1", "", "tachyon", "s1", lifecycleRequest{Action: "stop"})
	box := &mailbox{URL: upstream.URL, consumer: "tachyon"}
	_ = box.call(t.Context(), "whoami", nil, &struct{}{})
	// changeSession reads the session first; that read answers 404 here, so it stops there.
	want := []string{"/sessions/s1=tachyon", "/usage=tachyon", "/sessions/s1=tachyon", "/v1/whoami=tachyon"}
	if len(consumers) < len(want) {
		t.Fatalf("saw %v", consumers)
	}
	for i, w := range want {
		if consumers[i] != w {
			t.Errorf("call %d: %s, want %s", i, consumers[i], w)
		}
	}
}

func TestConnectionProbeNamesTheConsumer(t *testing.T) {
	var got []string
	host := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.URL.Path+"="+r.Header.Get(headerConsumer))
		// A host that requires the header, as an enforcing consumer guard does.
		if r.Header.Get(headerConsumer) == "" && r.URL.Path == "/seats" {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		_, _ = w.Write([]byte(`{"seats":[]}`))
	}))
	defer host.Close()
	if _, err := checkConnection(t.Context(), "service", host.URL, "", "tachyon"); err != nil {
		t.Fatalf("service probe with consumer: %v", err)
	}
	if _, err := checkConnection(t.Context(), "service", host.URL, "", ""); err == nil {
		t.Fatal("probe without a consumer passed a host that requires one")
	}
	_, _ = checkConnection(t.Context(), "app", host.URL, "", "tachyon")
	if len(got) != 3 || got[0] != "/seats=tachyon" || got[1] != "/seats=" || strings.HasSuffix(got[2], "=tachyon") {
		t.Fatalf("probes: %v", got)
	}
}

func TestWithoutAnyConsumer(t *testing.T) {
	cases := map[string]string{
		"":                                  "",
		"a=1&b=2":                           "a=1&b=2",
		"q=a+b&x=%2F&&y=&z":                 "q=a+b&x=%2F&&y=&z", // byte for byte, empty parts too
		"any_consumer=1":                    "",
		"a=1&any_consumer=1&b=x%20y":        "a=1&b=x%20y",
		"any_consumer=1&any_consumer=0&a=1": "a=1", // repeated, any value
		"ANY_CONSUMER=1&Any_Consumer=1&a=2": "a=2", // any letter case
		"any%5Fconsumer=1&%61ny_consumer=1": "",    // escaped names
		"any_consumer&a=1":                  "a=1", // no value
		"many_consumers=1&any_consumer_x=1": "many_consumers=1&any_consumer_x=1",
		// Not the parameter: a name with spaces around it is another parameter to a query parser.
		"%20any_consumer=1&any_consumer+=1&a=1": "%20any_consumer=1&any_consumer+=1&a=1",
		"+ANY_CONSUMER=1&Any_Consumer%20=1":     "+ANY_CONSUMER=1&Any_Consumer%20=1",
		"consumer=ops&context.consumer=ops":     "consumer=ops&context.consumer=ops", // a narrowing filter, not the break glass
		"since=2026-01-01T00%3A00%3A00Z&n=5":    "since=2026-01-01T00%3A00%3A00Z&n=5",
	}
	for in, want := range cases {
		if got := withoutAnyConsumer(in); got != want {
			t.Errorf("withoutAnyConsumer(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestProxyDropsTheAnyConsumerQuery(t *testing.T) {
	var got []string
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		got = append(got, r.URL.RawQuery)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer upstream.Close()
	h := moduletest.Start(t, &mod{})
	ctx := t.Context()
	_ = h.Settings.Set(ctx, settingURL, upstream.URL)
	_ = h.Settings.Set(ctx, settingKeyFile, "")
	for _, consumer := range []string{"", "tachyon"} {
		_ = h.Settings.Set(ctx, settingConsumer, consumer)
		for _, p := range []string{
			"/h/seats?any_consumer=1",
			"/h/sessions/s1?ANY_CONSUMER=1&any_consumer=1",
			"/h/chat/v1/conversations/c1/events?after=7&any%5Fconsumer=1&x=a%2Bb",
		} {
			if code, body := h.Do("GET", p, ""); code != 200 {
				t.Fatalf("%s: %d %s", p, code, body)
			}
		}
	}
	want := []string{"", "", "after=7&x=a%2Bb"}
	for i, q := range got {
		if q != want[i%3] {
			t.Errorf("request %d reached Tether with query %q, want %q", i, q, want[i%3])
		}
	}
	if len(got) != 6 {
		t.Fatalf("upstream saw %d requests", len(got))
	}
}
