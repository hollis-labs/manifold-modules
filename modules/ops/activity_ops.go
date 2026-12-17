package ops

import (
	"context"
	"fmt"
	"strings"
	"time"
)

// The Ops service's `activity` verb is the one channel by workstream: Tesseract status events,
// the Torque comments of the tasks linked to the workstream, and the Registry's correlations
// (launch records), merged and ordered by the service. The workstream views read it by the
// Registry workstream id instead of reading Tesseract and Torque themselves and matching ids,
// names and coordination tasks (system-alignment S23c).

// activityItem is one item of the verb's answer, as far as the views read it.
type activityItem struct {
	At            string `json:"at"`
	Source        string `json:"source"` // tesseract.event, torque.comment, registry.correlation
	Kind          string `json:"kind"`
	Summary       string `json:"summary"`
	Actor         string `json:"actor"`
	Ref           string `json:"ref"`
	WorkstreamID  string `json:"workstream_id"`
	CorrelationID string `json:"correlation_id"`
	Session       string `json:"session"`
	Run           string `json:"run"`
	Task          string `json:"task"`
	State         string `json:"state"`
}

type activitySource struct {
	OK      bool   `json:"ok"`
	Count   int    `json:"count"`
	Partial bool   `json:"partial"`
	Error   string `json:"error"`
}

// activityAnswer is the verb's answer (oldest first).
type activityAnswer struct {
	Items     []activityItem            `json:"items"`
	Total     int                       `json:"total"`
	Returned  int                       `json:"returned"`
	Truncated bool                      `json:"truncated"`
	Sources   map[string]activitySource `json:"sources"`
}

// activity reads the roll-up of one workstream (a Registry ULID, with or without its kind).
func (s *services) activity(ctx context.Context, workstream string, since time.Time, limit int) (activityAnswer, error) {
	args := map[string]any{"workstream_id": "workstream:" + bareStream(workstream), "limit": limit}
	if !since.IsZero() {
		args["since"] = since.UTC().Format(time.RFC3339)
	}
	var out activityAnswer
	if err := s.item(ctx, "activity", args, &out); err != nil {
		return activityAnswer{}, err
	}
	return out, nil
}

// problems are the sources the verb could not read whole, named, so a quiet workstream is never
// confused with an unread one.
func (a activityAnswer) problems() []string {
	var out []string
	for _, name := range []string{"registry.correlation", "tesseract.event", "torque.comment"} {
		src, ok := a.Sources[name]
		switch {
		case !ok:
		case !src.OK:
			out = append(out, fmt.Sprintf("%s: %s", name, firstNonEmpty(src.Error, "could not be read")))
		case src.Partial:
			out = append(out, fmt.Sprintf("%s: only part was read", name))
		}
	}
	return out
}

// streamSource maps the verb's sources the view knows to its own.
var streamSource = map[string]string{"tesseract.event": "status", "torque.comment": "comment", "registry.correlation": "session"}

// row is an activity item as a stream row. Events come from the shared status channel: the Ops
// service reads that channel for a Warden caller, so they are marked shared.
func (it activityItem) row(stream string) StreamRow {
	// The verb's sources are an open set (torque.task, later ones): an unknown one is shown as it
	// is named, never folded into another.
	src := streamSource[it.Source]
	if src == "" {
		src = firstNonEmpty(it.Source, "status")
	}
	r := StreamRow{At: it.At, Source: src, State: it.State, Actor: it.Actor, Task: it.Task, Stream: stream, Session: it.Session,
		Correlation: it.CorrelationID, Shared: it.Source == "tesseract.event"}
	r.setText(strings.TrimSpace(it.Summary), "")
	return r
}

func activityRows(a activityAnswer, stream string) []StreamRow {
	rows := make([]StreamRow, 0, len(a.Items))
	for _, it := range a.Items {
		rows = append(rows, it.row(stream))
	}
	return rows
}
