package connect

import (
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestEventsActivityReplay(t *testing.T) {
	const ws = "workstream:demo"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		v := r.URL.Query()
		if r.Method != "GET" || r.URL.Path != "/mount/v1/events" || v.Get("scope.workstream_id") != ws || v.Get("limit") != "1" {
			t.Error("unexpected activity request")
		}
		switch v.Get("after") {
		case "0":
			fmt.Fprint(w, `{"head":"11","next":"4","epoch":"log","events":[{"schema_version":"1","id":"first","cursor":"4","kind":"task.changed","time":"t","recorded_at":"t","app":"demo","scope":{"workstream_id":"workstream:demo","task_id":"task","private":"secret"},"task_id":"forged","payload":{"secret":"secret"},"actor":{"urn":"secret"}}]}`)
		case "4":
			if v.Get("epoch") != "log" {
				t.Error("missing epoch")
			}
			fmt.Fprint(w, `{"head":"11","next":"11","epoch":"log","events":[]}`)
		case "11":
			fmt.Fprint(w, `{"head":"12","next":"12","epoch":"log","events":[{"schema_version":"1","id":"new","cursor":"12","kind":"task.changed","app":"demo","time":"t","recorded_at":"t","scope":{"workstream_id":"workstream:demo"}}]}`)
		default:
			t.Error("unexpected position")
		}
	}))
	defer srv.Close()
	s := EventsActivity(HTTP{Base: srv.URL + "/mount", Client: srv.Client()}, Policy{TTL: time.Minute})
	q := Query{WorkstreamID: ws, Limit: 1}
	read := func() Result {
		t.Helper()
		p, err := s.Read(t.Context(), q, false)
		if err != nil {
			t.Fatal(err)
		}
		return p
	}
	first := read()
	if !first.Truncated || first.NextCursor == "" || read().State != "cached" {
		t.Fatal("missing continuation or cache")
	}
	row := string(first.Rows[0])
	if strings.Contains(row, "secret") || strings.Contains(row, "forged") || !strings.Contains(row, `"task_id":"task"`) {
		t.Fatal(row)
	}
	q.Cursor = first.NextCursor
	caught := read()
	if caught.NextCursor != "" || caught.Truncated || caught.ResumeCursor == "" {
		t.Fatal("lost idle checkpoint")
	}
	q.Cursor = caught.ResumeCursor
	if row := string(read().Rows[0]); !strings.Contains(row, `"new"`) {
		t.Fatal(row)
	}
	q.WorkstreamID = "another"
	if _, err := s.Read(t.Context(), q, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("cross-workstream resume", err)
	}
	if _, err := s.Read(t.Context(), Query{Cursor: "raw"}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal(err)
	}
	if _, err := Cerberus(HTTP{}, Policy{}).Read(t.Context(), Query{WorkstreamID: ws}, false); !errors.Is(err, ErrInvalid) {
		t.Fatal("unsupported workstream", err)
	}
}

func TestEventsActivityGapAndMalformedReplay(t *testing.T) {
	pos := eventPosition{Epoch: "log", After: "9", Workstream: "workstream:one"}
	for _, code := range []string{"pruned", "epoch_changed", "cursor_ahead"} {
		var reply eventPage
		if err := json.Unmarshal([]byte(fmt.Sprintf(`{"epoch":"new","head":"12","next":"11","events":[],"gap":{"reason":%q}}`, code)), &reply); err != nil {
			t.Fatal(err)
		}
		_, err := reply.project(pos, 1)
		var gap *EventGap
		if !errors.As(err, &gap) || !errors.Is(err, ErrIncomplete) || gap.Reason != code {
			t.Fatal(err)
		}
		recovery, err := eventStart(Query{Cursor: gap.ResumeCursor, WorkstreamID: pos.Workstream})
		if err != nil || recovery.Epoch != "new" || recovery.After != "11" {
			t.Fatal(recovery, err)
		}
	}
	for _, body := range []string{
		`{"epoch":"log","head":"12","next":"9","events":[]}`,
		`{"epoch":"log","head":"12","next":"13","events":[]}`,
		`{"epoch":"changed","head":"12","next":"12","events":[]}`,
		`{"epoch":"log","head":"12","next":"12","events":null}`,
		`{"epoch":"log","head":"12","next":"12","events":[{"schema_version":"1","id":"bad","cursor":"12","scope":{"workstream_id":"workstream:two"}}]}`,
		`{"epoch":"log","head":"12","next":"12","events":[{"schema_version":"1","id":"bad","cursor":"9","scope":{"workstream_id":"workstream:one"}}]}`,
	} {
		var reply eventPage
		if err := json.Unmarshal([]byte(body), &reply); err != nil {
			t.Fatal(err)
		}
		if _, err := reply.project(pos, 1); !errors.Is(err, ErrSchema) {
			t.Fatal(body, err)
		}
	}
}

func TestEventGapDiscardsCachedPage(t *testing.T) {
	var calls atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if calls.Add(1) == 1 {
			fmt.Fprint(w, `{"epoch":"log","head":"9","next":"9","events":[]}`)
			return
		}
		fmt.Fprint(w, `{"epoch":"log","head":"30","next":"20","events":[],"gap":{"reason":"pruned"}}`)
	}))
	defer srv.Close()
	s := EventsActivity(HTTP{Base: srv.URL, Client: srv.Client()}, Policy{TTL: time.Minute, StaleIfError: time.Hour})
	q := Query{Cursor: eventPosition{Epoch: "log", After: "9"}.token()}
	if _, err := s.Read(t.Context(), q, false); err != nil {
		t.Fatal(err)
	}
	for _, refresh := range []bool{true, false} {
		if _, err := s.Read(t.Context(), q, refresh); !errors.Is(err, ErrIncomplete) {
			t.Fatal("served a cached answer after a gap", err)
		}
	}
}
