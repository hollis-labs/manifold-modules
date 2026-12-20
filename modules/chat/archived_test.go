package chat

import (
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"

	"github.com/hollis-labs/surface/module"
	"github.com/hollis-labs/surface/module/moduletest"
)

func TestArchivedSessionIsAnnouncedOnceTheHostHasDoneIt(t *testing.T) {
	upstream := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/sessions/seat.busy" {
			w.WriteHeader(http.StatusConflict)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer upstream.Close()
	m := &mod{}
	h := moduletest.Start(t, m)
	if err := h.Config().Set(t.Context(), settingURL, upstream.URL); err != nil {
		t.Fatal(err)
	}
	var got []string
	stop := h.Events().Subscribe("chat.session.archived", func(e module.Event) { got = append(got, string(e.Data)) })
	defer stop()
	for _, c := range []struct{ method, path string }{
		{"DELETE", "/h/sessions/seat.busy"},         // refused by the host
		{"POST", "/h/sessions/seat.one/stop"},       // stopping keeps the session
		{"DELETE", "/h/sessions/seat.one/queue/q1"}, // a queued message, not the session
		{"DELETE", "/h/sessions/seat.one"},
		{"DELETE", "/h/sessions/seat.two?purge=1"},
	} {
		h.Do(c.method, c.path, "")
	}
	want := []string{`{"session":"seat.one","source":""}`, `{"session":"seat.two","source":""}`}
	if !slices.Equal(got, want) {
		t.Fatalf("announced %v, want %v", got, want)
	}
}
