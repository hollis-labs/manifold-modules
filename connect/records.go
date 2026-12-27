package connect

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

// Record reads: one Torque or Tesseract record by its id, as the provider answers it. They are
// what a reference (a Cite chip, a record window) needs, where a Source is what a table needs:
// no paging, no projection, the provider's own JSON. Every read is a GET.

// ErrNotFound is a record read's answer for an id with nothing behind it (or nothing the caller
// may read: the providers do not tell the two apart).
var ErrNotFound = errors.New("no such record")

// RecordError is a provider's refusal of a record read: its HTTP status and, when the provider
// sent one, its error code and message. It matches ErrNotFound (404, 410), ErrDenied (401, 403)
// and ErrUnavailable (5xx).
type RecordError struct {
	Status  int
	Code    string
	Message string
}

func (e *RecordError) Error() string {
	if e.Code != "" {
		return fmt.Sprintf("provider HTTP %d: %s", e.Status, e.Code)
	}
	return fmt.Sprintf("provider HTTP %d", e.Status)
}

func (e *RecordError) Unwrap() error {
	switch {
	case e.Status == http.StatusNotFound || e.Status == http.StatusGone:
		return ErrNotFound
	case e.Status == http.StatusUnauthorized || e.Status == http.StatusForbidden:
		return ErrDenied
	case e.Status >= 500:
		return ErrUnavailable
	}
	return nil
}

// maxRecordBytes bounds one record read.
const maxRecordBytes = 4 << 20

// getRecord reads one JSON document. A refusal is a *RecordError carrying the provider's code.
func (h HTTP) getRecord(ctx context.Context, path string) (json.RawMessage, error) {
	resp, err := h.exchange(ctx, http.MethodGet, path, "application/json", nil)
	if err != nil {
		return nil, err
	}
	defer func() { _ = resp.Body.Close() }()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxRecordBytes+1))
	if err != nil {
		return nil, ErrUnavailable
	}
	if resp.StatusCode != http.StatusOK {
		e := &RecordError{Status: resp.StatusCode}
		// Tesseract answers {code, message}; Torque {error}.
		var env struct {
			Code    string `json:"code"`
			Message string `json:"message"`
			Error   string `json:"error"`
		}
		if json.Unmarshal(b, &env) == nil {
			e.Code, e.Message = env.Code, env.Message
			if e.Message == "" {
				e.Message = env.Error
			}
		}
		return nil, e
	}
	if len(b) > maxRecordBytes {
		return nil, fmt.Errorf("%w: record over 4 MiB", ErrSchema)
	}
	if !json.Valid(b) {
		return nil, fmt.Errorf("%w: malformed JSON response", ErrSchema)
	}
	return b, nil
}

// recordSegment is an id as one escaped path segment, or ErrInvalid.
func recordSegment(id string) (string, error) {
	id = strings.TrimSpace(id)
	if id == "" || id == "." || id == ".." || strings.ContainsAny(id, "/\\?#") || len(id) > 256 {
		return "", ErrInvalid
	}
	return url.PathEscape(id), nil
}

// TorqueRecords reads single Torque records by id over Torque's REST API (/api/v1).
type TorqueRecords struct{ HTTP HTTP }

func (t TorqueRecords) get(ctx context.Context, collection, id string) (json.RawMessage, error) {
	seg, err := recordSegment(id)
	if err != nil {
		return nil, err
	}
	return t.HTTP.getRecord(ctx, "/api/v1/"+collection+"/"+seg)
}

// identity checks that a record answers for the id asked, at its top level or under key.
func identity(raw json.RawMessage, key, id string) error {
	var doc map[string]json.RawMessage
	if json.Unmarshal(raw, &doc) != nil {
		return fmt.Errorf("%w: expected an object", ErrSchema)
	}
	if key != "" {
		if json.Unmarshal(doc[key], &doc) != nil {
			return fmt.Errorf("%w: expected %s", ErrSchema, key)
		}
	}
	var got string
	if json.Unmarshal(doc["id"], &got) != nil || got != id {
		return fmt.Errorf("%w: unexpected record identity", ErrSchema)
	}
	return nil
}

func (t TorqueRecords) one(ctx context.Context, collection, key, id string) (json.RawMessage, error) {
	raw, err := t.get(ctx, collection, id)
	if err != nil {
		return nil, err
	}
	if err := identity(raw, key, strings.TrimSpace(id)); err != nil {
		return nil, err
	}
	return raw, nil
}

// Task is one task (GET /api/v1/tasks/{id}): the typed record with its tags.
func (t TorqueRecords) Task(ctx context.Context, id string) (json.RawMessage, error) {
	return t.one(ctx, "tasks", "", id)
}

// TaskComments is a task's newest comments, at most limit (1 to 100), oldest first. Torque's
// comment list pages oldest first, so it is read newest first and reversed.
func (t TorqueRecords) TaskComments(ctx context.Context, id string, limit int) ([]json.RawMessage, error) {
	seg, err := recordSegment(id)
	if err != nil {
		return nil, err
	}
	limit = min(max(limit, 1), 100)
	raw, err := t.HTTP.getRecord(ctx, "/api/v1/tasks/"+seg+"/comments?sort_dir=desc&limit="+strconv.Itoa(limit))
	if err != nil {
		return nil, err
	}
	var page struct {
		Items []json.RawMessage `json:"items"`
	}
	if json.Unmarshal(raw, &page) != nil || page.Items == nil {
		return nil, fmt.Errorf("%w: expected items array", ErrSchema)
	}
	for i, j := 0, len(page.Items)-1; i < j; i, j = i+1, j-1 {
		page.Items[i], page.Items[j] = page.Items[j], page.Items[i]
	}
	return page.Items, nil
}

// Epic is one epic (GET /api/v1/epics/{id}).
func (t TorqueRecords) Epic(ctx context.Context, id string) (json.RawMessage, error) {
	return t.one(ctx, "epics", "", id)
}

// Project is one project (GET /api/v1/projects/{id}).
func (t TorqueRecords) Project(ctx context.Context, id string) (json.RawMessage, error) {
	return t.one(ctx, "projects", "", id)
}

// Sprint is one sprint (GET /api/v1/sprints/{id}).
func (t TorqueRecords) Sprint(ctx context.Context, id string) (json.RawMessage, error) {
	return t.one(ctx, "sprints", "", id)
}

// Plan is one plan (GET /api/v1/plans/{id}): {plan, progress, task}, the plan's task under task.
func (t TorqueRecords) Plan(ctx context.Context, id string) (json.RawMessage, error) {
	return t.one(ctx, "plans", "task", id)
}

// TesseractRecords reads single Tesseract items over Tesseract's HTTP API (/v1).
type TesseractRecords struct{ HTTP HTTP }

var (
	tesseractItemID   = regexp.MustCompile(`^[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	tesseractKeyPart  = regexp.MustCompile(`^[A-Za-z0-9_.:/-]{1,400}$`)
	tesseractRevision = map[string]bool{"memory": true, "knowledge": true, "event": true}
)

// historyQuery is a history read's limit: 1 to 100.
func historyQuery(v url.Values, limit int) string {
	v.Set("limit", strconv.Itoa(min(max(limit, 1), 100)))
	return v.Encode()
}

// ItemHistory is an item's revisions, newest first (GET /v1/items/{id}/history):
// {results, manifest}. A workspace item has no history: the provider answers 400
// history_unavailable, which is a *RecordError with that code.
func (t TesseractRecords) ItemHistory(ctx context.Context, itemID string, limit int) (json.RawMessage, error) {
	if !tesseractItemID.MatchString(itemID) {
		return nil, ErrInvalid
	}
	return t.HTTP.getRecord(ctx, "/v1/items/"+itemID+"/history?"+historyQuery(url.Values{}, limit))
}

// Item is an item's current value (GET /v1/items/{id}): a revision, or a workspace item.
func (t TesseractRecords) Item(ctx context.Context, itemID string) (json.RawMessage, error) {
	if !tesseractItemID.MatchString(itemID) {
		return nil, ErrInvalid
	}
	return t.HTTP.getRecord(ctx, "/v1/items/"+itemID)
}

// KeyHistory is a keyed entry's revisions in one revisioned domain (memory, knowledge or
// event), newest first (GET /v1/{domain}/history): {results, manifest}.
func (t TesseractRecords) KeyHistory(ctx context.Context, domain, namespace, key string, limit int) (json.RawMessage, error) {
	if !tesseractRevision[domain] || !tesseractKeyPart.MatchString(namespace) || !tesseractKeyPart.MatchString(key) {
		return nil, ErrInvalid
	}
	return t.HTTP.getRecord(ctx, "/v1/"+domain+"/history?"+historyQuery(url.Values{"namespace": {namespace}, "key": {key}}, limit))
}

// WorkspaceCurrent is a workspace item's current value by namespace and key
// (GET /v1/workspace/current).
func (t TesseractRecords) WorkspaceCurrent(ctx context.Context, namespace, key string) (json.RawMessage, error) {
	if !tesseractKeyPart.MatchString(namespace) || !tesseractKeyPart.MatchString(key) {
		return nil, ErrInvalid
	}
	return t.HTTP.getRecord(ctx, "/v1/workspace/current?"+url.Values{"namespace": {namespace}, "key": {key}}.Encode())
}
