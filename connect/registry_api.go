package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
)

// Registry wire contract: shared-services registry/openapi.yaml at revision
// f36ff472ec589c88b137c30a5a5ab6b9cd213378 (see REGISTRY.md). Reads need the
// registry.read scope and writes registry.write. Writes are opt-in through
// EnableRegistryWrites; profiles never enable them.

// registryVersion is the record's concurrency field on the wire. It is a
// revision marker, not an authenticator.
const registryVersion = "version_" + "token"

var registryResultColumns = []Column{
	{Name: "id", Type: "text"}, {Name: "kind", Type: "text"}, {Name: "schema", Type: "text"},
	{Name: "lifecycle", Type: "text"}, {Name: "publication", Type: "text"},
	{Name: "updated_at", Type: "timestamptz"}, {Name: registryVersion, Type: "text"},
}

func registryInput() []Column {
	return []Column{
		{Name: "schema", Type: "text"}, {Name: "key", Type: "text"},
		{Name: "summary", Type: "text", Optional: true},
		{Name: "payload", Type: "json"},
		{Name: "metadata", Type: "json", Optional: true},
		{Name: "source", Type: "json", Optional: true},
		{Name: "allow_unresolved", Type: "bool", Optional: true},
	}
}

// registryOperations are the reviewed typed writes for registry.records.
func registryOperations() []Operation {
	return []Operation{
		{ID: "create", Version: 1, Scope: ScopeCollection, Input: registryInput(), Result: registryResultColumns,
			Idempotent: true, Sensitive: []string{"payload", "metadata"},
			Invalidates: Invalidation{List: true}},
		{ID: "update", Version: 1, Scope: ScopeItem, Input: registryInput(), Result: registryResultColumns,
			Revision: registryVersion, Sensitive: []string{"payload", "metadata"},
			Invalidates: Invalidation{Detail: true, List: true}},
	}
}

type registryRecordInput struct {
	Schema          string          `json:"schema"`
	Key             string          `json:"key"`
	Summary         *string         `json:"summary,omitempty"`
	Payload         json.RawMessage `json:"payload"`
	Metadata        json.RawMessage `json:"metadata,omitempty"`
	Source          json.RawMessage `json:"source,omitempty"`
	AllowUnresolved *bool           `json:"allow_unresolved,omitempty"`
}

type registryRecordBody struct {
	Schema   string          `json:"schema"`
	Key      string          `json:"key"`
	Summary  string          `json:"summary,omitempty"`
	Source   json.RawMessage `json:"source,omitempty"`
	Payload  json.RawMessage `json:"payload"`
	Metadata json.RawMessage `json:"metadata,omitempty"`
}

func (in registryRecordInput) body() registryRecordBody {
	b := registryRecordBody{Schema: in.Schema, Key: in.Key, Source: in.Source, Payload: in.Payload, Metadata: in.Metadata}
	if in.Summary != nil {
		b.Summary = *in.Summary
	}
	return b
}

func (in registryRecordInput) allow() bool { return in.AllowUnresolved != nil && *in.AllowUnresolved }

// registryFailure classifies a failed write from its status and the
// documented error envelope. Only the error code is read; no provider text is
// kept. Anything that does not prove nothing was applied is left unclassified
// so the SDK reports an unknown outcome.
func registryFailure(status int, body []byte) error {
	var env struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.Unmarshal(body, &env)
	code := env.Error.Code
	switch {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 409 && code == "version_conflict":
		return &ConflictError{}
	case status == 409, status == 400, status == 404, status == 410, status == 429:
		return ErrRejected
	}
	return &HTTPError{Status: status}
}

// registryWrite sends one write exactly once and returns the record.
func registryWrite(ctx context.Context, h HTTP, method, path string, in any, wantID string) (json.RawMessage, error) {
	resp, err := h.exchange(ctx, method, path, "application/json", in)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, registryFailure(resp.StatusCode, b)
	}
	var fields map[string]json.RawMessage
	var id string
	if len(b) > maxResponseBytes || json.Unmarshal(b, &fields) != nil || DecodeField(fields, "id", false, &id) != nil || id == "" || wantID != "" && id != wantID {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return b, nil
}

// EnableRegistryWrites enables the reviewed create and update operations on a
// registry.records source for a write-capable app binding. Without this call
// the source stays read-only.
func EnableRegistryWrites(s *Source, h HTTP, app AppBinding) error {
	if s == nil || s.Describe().ID != "registry.records" {
		return fmt.Errorf("%w: not a registry.records source", ErrInvalid)
	}
	// The idempotency key comes from the request, not the typed body.
	createWithKey := func(ctx context.Context, r WriteRequest) (json.RawMessage, error) {
		var in registryRecordInput
		if json.Unmarshal(r.Input, &in) != nil {
			return nil, ErrInvalid
		}
		return registryWrite(ctx, h, http.MethodPost, "/v1/records", struct {
			Record          registryRecordBody `json:"record"`
			IdempotencyKey  string             `json:"idempotency_key"`
			AllowUnresolved bool               `json:"allow_unresolved,omitempty"`
		}{in.body(), r.IdempotencyKey, in.allow()}, "")
	}
	update := ClientWrite(func(ctx context.Context, r WriteRequest, in registryRecordInput) (json.RawMessage, error) {
		return registryWrite(ctx, h, http.MethodPut, "/v1/record", struct {
			ID              string             `json:"id"`
			Version         string             `json:"version"`
			Record          registryRecordBody `json:"record"`
			AllowUnresolved bool               `json:"allow_unresolved,omitempty"`
		}{r.Subject, r.ExpectedRevision, in.body(), in.allow()}, r.Subject)
	})
	return s.EnableOperations(app,
		ReviewedPlan{Source: "registry.records", Operations: map[string]int{"create": 1, "update": 1}},
		map[string]OperationFunc{"create": createWithKey, "update": update})
}

// RegistryKinds lists the schema names the Registry supports (kinds_list).
func RegistryKinds(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "registry.kinds", Label: "Registry schemas", Key: []string{"schema"},
		Columns: []Column{{Name: "schema", Type: "text"}}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		var kinds struct {
			Schemas []string `json:"schemas"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/kinds", nil, &kinds); err != nil {
			return RawPage{}, err
		}
		if kinds.Schemas == nil {
			return RawPage{}, ErrSchema
		}
		rows := make([]json.RawMessage, 0, min(q.Limit, len(kinds.Schemas)))
		for _, name := range kinds.Schemas[:min(q.Limit, len(kinds.Schemas))] {
			row, err := json.Marshal(map[string]string{"schema": name})
			if err != nil {
				return RawPage{}, err
			}
			rows = append(rows, row)
		}
		return RawPage{Rows: rows, Truncated: len(kinds.Schemas) > q.Limit}, nil
	}, nil)
}

// RegistryRevisions lists one record's immutable revisions, newest first.
// Select the record with Query.ID. Connect refuses an ID lookup that carries
// a cursor, so only the newest page (up to 200) is readable; an older history
// is reported as Truncated without a cursor (a partial result, see REGISTRY.md).
func RegistryRevisions(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "registry.revisions", Label: "Registry record revisions", Key: []string{"revision_id"}, Filters: []string{"id"},
		Columns: []Column{
			{Name: "revision_id", Type: "text"}, {Name: "id", Type: "text"}, {Name: "schema", Type: "text"},
			{Name: "lifecycle", Type: "text"}, {Name: "publication", Type: "text"},
			{Name: "sequence", Type: "int8"}, {Name: "updated_at", Type: "timestamptz"},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		if q.ID == "" {
			return RawPage{}, fmt.Errorf("%w: a record ID is required", ErrInvalid)
		}
		args := struct {
			Query Query `json:"query"`
		}{Query{Limit: min(q.Limit, 200)}}
		encoded, err := json.Marshal(args)
		if err != nil {
			return RawPage{}, err
		}
		var page struct {
			Revisions []json.RawMessage `json:"revisions"`
			HasMore   *bool             `json:"has_more"`
			Before    string            `json:"before_revision"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/revisions?id="+url.QueryEscape(q.ID)+"&args="+url.QueryEscape(string(encoded)), nil, &page); err != nil {
			return RawPage{}, err
		}
		if page.Revisions == nil || len(page.Revisions) > args.Query.Limit || page.HasMore == nil || *page.HasMore != (page.Before != "") || *page.HasMore && len(page.Revisions) == 0 {
			return RawPage{}, ErrSchema
		}
		for _, r := range page.Revisions {
			var f map[string]json.RawMessage
			var id string
			if json.Unmarshal(r, &f) != nil || DecodeField(f, "id", false, &id) != nil || id != q.ID {
				return RawPage{}, ErrSchema
			}
		}
		return RawPage{Rows: page.Revisions, Truncated: *page.HasMore}, nil
	}, nil)
}
