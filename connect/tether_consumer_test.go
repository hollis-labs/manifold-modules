package connect

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestWithTetherConsumerOnReadsAndWrites(t *testing.T) {
	var seen []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		seen = append(seen, r.Method+" "+r.URL.Path+" consumer="+r.Header.Get(TetherConsumerHeader)+" any="+r.Header.Get("X-Tether-Any-Consumer")+" accept="+r.Header.Get("Accept"))
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer srv.Close()
	base := HTTP{Base: srv.URL, Client: srv.Client(), Header: http.Header{"X-Tether-Any-Consumer": {"1"}, "Accept": {"text/html"}}}
	h := base.WithTetherConsumer(" tachyon ")
	if base.Header.Get(TetherConsumerHeader) != "" || base.Header.Get("X-Tether-Any-Consumer") != "1" {
		t.Fatal("WithTetherConsumer changed the original's headers")
	}
	var out map[string]any
	if err := presenceGet(t.Context(), h, "/sessions", &out); err != nil {
		t.Fatal(err)
	}
	if _, _, err := tetherSend(t.Context(), h, http.MethodPost, "/seats/build/sessions", map[string]any{"launch_id": "l-1"}, http.StatusOK); err != nil {
		t.Fatal(err)
	}
	if _, _, err := tetherSend(t.Context(), h, http.MethodDelete, "/sessions/s-1", nil, http.StatusOK); err != nil {
		t.Fatal(err)
	}
	none := base.WithTetherConsumer("")
	if err := presenceGet(t.Context(), none, "/seats", &out); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"GET /presence/v1/sessions consumer=tachyon any= accept=application/json",
		"POST /launch/v1/seats/build/sessions consumer=tachyon any= accept=application/json",
		"DELETE /launch/v1/sessions/s-1 consumer=tachyon any= accept=application/json",
		"GET /presence/v1/seats consumer= any= accept=application/json",
	}
	if len(seen) != len(want) {
		t.Fatalf("seen %q", seen)
	}
	for i := range want {
		if seen[i] != want[i] {
			t.Errorf("request %d: %s\nwant %s", i, seen[i], want[i])
		}
	}
}
