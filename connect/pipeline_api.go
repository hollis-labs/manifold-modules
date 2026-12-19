package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"regexp"
	"strings"
	"unicode/utf8"
)

// Pipeline document wire contract: shared-services pipeline POST /v1/documents
// (scope pipeline.document) at 744728c3d688f87134380522a739996fe98eff98; see
// PIPELINE.md. The provider answers 201 (accepted), 200 with
// idempotent_replay (the same request again), 400 validation_failed, 409
// conflict and 503 capability_unavailable. It has no idempotency header and no
// revision precondition: it keys the request by its content.

const (
	pipelineDocumentVersion = "pipeline.document.v1"
	pipelineMaxContent      = 1 << 20
	pipelineMaxTags         = 64
	pipelineMaxTag          = 128
)

var pipelineSlug = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,63}$`)

var pipelineResult = []Column{
	{Name: "document_id", Type: "text"}, {Name: "item_id", Type: "text"}, {Name: "revision_id", Type: "text"},
	{Name: "outcome", Type: "text"}, {Name: "status", Type: "text"}, {Name: "idempotent_replay", Type: "bool"},
}

var pipelineInput = []Column{
	{Name: "content", Type: "text"},
	{Name: "title", Type: "text", Optional: true}, {Name: "doc_type", Type: "text", Optional: true},
	{Name: "tags", Type: "json", Optional: true}, {Name: "publication_path", Type: "text", Optional: true},
	{Name: "notify_now", Type: "bool", Optional: true}, {Name: "source", Type: "text", Optional: true},
}

// pipelineOperations are the reviewed typed writes for pipeline.items.
// Idempotent: the provider derives the capture from the request, so the same
// request from the same key replays its stored answer.
func pipelineOperations() []Operation {
	inv := Invalidation{Detail: true, List: true}
	return []Operation{
		{ID: "submit", Version: 1, Scope: ScopeCollection, Idempotent: true, Input: pipelineInput, Result: pipelineResult,
			Sensitive: []string{"content", "title", "publication_path", "tags"}, Invalidates: inv},
		// revise sends a document for an existing item. The provider keys an item by its
		// body, so only the same body with other fields is a new revision of the subject.
		// ExpectedRevision is the revision the caller read (current_revision_id).
		{ID: "revise", Version: 1, Scope: ScopeItem, Idempotent: true, Revision: "revision_id", Input: pipelineInput, Result: pipelineResult,
			Sensitive: []string{"content", "title", "publication_path", "tags"}, Invalidates: inv},
	}
}

type pipelineDocInput struct {
	Content         string   `json:"content"`
	Title           string   `json:"title,omitempty"`
	DocType         string   `json:"doc_type,omitempty"`
	Tags            []string `json:"tags,omitempty"`
	PublicationPath string   `json:"publication_path,omitempty"`
	NotifyNow       bool     `json:"notify_now,omitempty"`
	Source          string   `json:"source,omitempty"`
}

type pipelineDocRequest struct {
	ContractVersion string `json:"contract_version"`
	pipelineDocInput
}

// pipelineFailure classifies a failed write from its status and problem code.
// A status that proves nothing was applied is ErrRejected; 409 is a conflict
// that applied nothing; everything else is an unknown outcome.
func pipelineFailure(status int, body []byte) error {
	var env struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &env)
	switch {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 409 && env.Code == "conflict":
		return &ConflictError{}
	case status == 400 && env.Code == "validation_failed", status == 413, status == 415,
		status == 503 && env.Code == "capability_unavailable":
		return ErrRejected
	}
	return &HTTPError{Status: status}
}

func pipelineCheck(in pipelineDocInput) error {
	switch {
	case strings.TrimSpace(in.Content) == "", len(in.Content) > pipelineMaxContent, !utf8.ValidString(in.Content),
		in.DocType != "" && !pipelineSlug.MatchString(in.DocType),
		in.Source != "" && !pipelineSlug.MatchString(in.Source),
		len(in.Tags) > pipelineMaxTags, utf8.RuneCountInString(in.Title) > 500, utf8.RuneCountInString(in.PublicationPath) > 1000:
		return ErrInvalid
	}
	for _, t := range in.Tags {
		if strings.TrimSpace(t) == "" || utf8.RuneCountInString(t) > pipelineMaxTag || strings.ContainsAny(t, ",\r\n\x00") {
			return ErrInvalid
		}
	}
	return nil
}

// pipelineSend sends one document exactly once. Both 200 and 201 are success.
func pipelineSend(ctx context.Context, h HTTP, in pipelineDocInput) (json.RawMessage, error) {
	resp, err := h.exchange(ctx, http.MethodPost, "/v1/documents", "application/json", pipelineDocRequest{pipelineDocumentVersion, in})
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK && resp.StatusCode != http.StatusCreated {
		return nil, pipelineFailure(resp.StatusCode, b)
	}
	if len(b) > maxResponseBytes {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return b, nil
}

// pipelineRow projects the provider's result and checks it against the status.
func pipelineRow(b []byte) (json.RawMessage, *struct{ ItemID, RevisionID string }, error) {
	var r struct {
		SchemaVersion string `json:"schema_version"`
		DocumentID    string `json:"document_id"`
		ItemID        string `json:"item_id"`
		RevisionID    string `json:"revision_id"`
		Outcome       string `json:"outcome"`
		Status        string `json:"status"`
		Replay        bool   `json:"idempotent_replay"`
	}
	if json.Unmarshal(b, &r) != nil || r.SchemaVersion != "pipeline.document.result.v1" || r.DocumentID == "" || r.ItemID == "" || r.RevisionID == "" || r.Outcome == "" {
		return nil, nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	row, err := json.Marshal(map[string]any{"document_id": r.DocumentID, "item_id": r.ItemID, "revision_id": r.RevisionID,
		"outcome": r.Outcome, "status": r.Status, "idempotent_replay": r.Replay})
	return row, &struct{ ItemID, RevisionID string }{r.ItemID, r.RevisionID}, err
}

// EnablePipelineWrites enables the reviewed submit and revise operations on a
// pipeline.items source for a write-capable app binding. h must carry a
// pipeline.document credential, separate from the pipeline.read credential the
// reads use. Without this call the source stays read-only. Profiles never
// enable writes. Nothing here fetches a URL: content is sent as given.
//
// submit reports the provider's outcome in the row: outcome inserted/updated/
// skipped and idempotent_replay (a replay of the same request). A different
// request that the provider refuses to bind is a ConflictError.
//
// revise requires the item and the revision the caller read. The provider has
// no revision precondition, so Connect checks the answer: if it names another
// item (the body changed, so it is a new item) the write already happened and
// is reported as an unknown outcome, never as success.
func EnablePipelineWrites(s *Source, h HTTP, app AppBinding) error {
	if s == nil || s.Describe().ID != "pipeline.items" {
		return fmt.Errorf("%w: not a pipeline.items source", ErrInvalid)
	}
	send := func(ctx context.Context, in pipelineDocInput) (json.RawMessage, string, string, error) {
		if err := pipelineCheck(in); err != nil {
			return nil, "", "", err
		}
		b, err := pipelineSend(ctx, h, in)
		if err != nil {
			return nil, "", "", err
		}
		row, ids, err := pipelineRow(b)
		if err != nil {
			return nil, "", "", err
		}
		return row, ids.ItemID, ids.RevisionID, nil
	}
	submit := ClientWrite(func(ctx context.Context, r WriteRequest, in pipelineDocInput) (json.RawMessage, error) {
		row, _, _, err := send(ctx, in)
		return row, err
	})
	revise := ClientWrite(func(ctx context.Context, r WriteRequest, in pipelineDocInput) (json.RawMessage, error) {
		row, item, _, err := send(ctx, in)
		if err != nil {
			return nil, err
		}
		if item != r.Subject {
			return nil, fmt.Errorf("%w: document answered for another item", ErrSchema)
		}
		return row, nil
	})
	return s.EnableOperations(app,
		ReviewedPlan{Source: "pipeline.items", Operations: map[string]int{"submit": 1, "revise": 1}},
		map[string]OperationFunc{"submit": submit, "revise": revise})
}
