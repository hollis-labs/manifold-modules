package connect

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"unicode/utf8"
)

// Pipeline management writes (scope pipeline.write, separate from
// pipeline.read and pipeline.document). All are opt-in through
// EnablePipelineManagement, act on exactly one subject named by the caller,
// take no URL or path, and are never retried: none is Idempotent, so after an
// unknown outcome the caller must reconcile by reading the subject (inbox
// entry, item stages or item deliveries) before deciding. The provider has no
// idempotency key and no expected-revision check on these routes; the only
// preconditions it enforces are state ones (an inbox entry must be open, a
// delivery must be dead to be replayed), and a refusal is a conflict.
//
// Not offered: bulk rerun and bulk replay (POST /v1/items/rerun,
// /v1/deliveries/replay), dead-letter listing (pipeline.write scope; its
// errors describe destinations), admin config reload, pull run, cursor and
// preview, and captures.

const (
	pipelineMaxNote  = 2000
	pipelineMaxDests = 32
	pipelineMaxLabel = 128
)

var pipelineStages = map[string]bool{"route": true, "recipes": true, "publish": true}

func pipelineInboxOperations() []Operation {
	res := []Column{ptext("id"), ptext("item_id"), ptext("state"), otext("resolution")}
	inv := Invalidation{Detail: true, List: true}
	return []Operation{
		{ID: "correct", Version: 1, Result: res, Invalidates: inv,
			Input:     []Column{otext("facet"), otext("label"), {Name: "destinations", Type: "json", Optional: true}, otext("note")},
			Sensitive: []string{"note"}},
		{ID: "resolve", Version: 1, Result: res, Invalidates: inv,
			Input:     []Column{ptext("action"), otext("note")},
			Sensitive: []string{"note"}},
	}
}

func pipelineStageOperations() []Operation {
	return []Operation{{ID: "rerun", Version: 1,
		Input:       []Column{otext("stage")},
		Result:      []Column{ptext("item_id"), ptext("revision_id"), ptext("from"), {Name: "stages", Type: "json"}},
		Invalidates: Invalidation{Detail: true, List: true, Related: []string{"pipeline.items", "pipeline.item_deliveries"}}}}
}

func pipelineDeliveryOperations() []Operation {
	return []Operation{{ID: "replay", Version: 1,
		Result:      []Column{ptext("id"), pbool("replayed"), otext("state")},
		Invalidates: Invalidation{Detail: true, List: true}}}
}

// pipelineManageFailure classifies a failed management write. A status that
// proves nothing was applied is ErrRejected; 409 is a refusal (ConflictError);
// everything else is an unknown outcome.
func pipelineManageFailure(status int, body []byte) error {
	var env struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(body, &env)
	switch {
	case status == 401 || status == 403:
		return ErrDenied
	case status == 409 && env.Code == "conflict":
		return &ConflictError{}
	case status == 400 && env.Code == "validation_failed", status == 404 && env.Code == "not_found", status == 413, status == 415,
		status == 503 && env.Code == "capability_unavailable":
		return ErrRejected
	}
	return &HTTPError{Status: status}
}

// pipelineManage sends one POST exactly once and returns the 200 body.
func pipelineManage(ctx context.Context, h HTTP, path string, in any) ([]byte, error) {
	resp, err := h.exchange(ctx, http.MethodPost, path, "application/json", in)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if resp.StatusCode != http.StatusOK {
		return nil, pipelineManageFailure(resp.StatusCode, b)
	}
	if len(b) > maxResponseBytes {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return b, nil
}

func pipelineSubjectOf(r WriteRequest) (string, error) {
	if !pipelineID.MatchString(r.Subject) {
		return "", ErrInvalid
	}
	return url.PathEscape(r.Subject), nil
}

func pipelineText(s string, max int) bool {
	return utf8.ValidString(s) && utf8.RuneCountInString(s) <= max && !strings.ContainsRune(s, 0)
}

// EnablePipelineManagement enables the reviewed management writes for a
// write-capable app binding on the sources that carry them, using h with a
// pipeline.write credential:
//
//   - inbox: correct (a label correction needs facet and label; a route
//     correction needs destinations; exactly one kind) and resolve (action
//     accept or reject). Subject is the revision ID of the entry.
//   - itemStages: rerun (stage route, recipes or publish; default recipes).
//     Subject is the item ID. Re-queues work for the item's current revision.
//   - itemDeliveries: replay. Subject is the delivery ID. The provider only
//     replays a dead letter and reports replayed:false otherwise.
//
// Any source may be nil to leave its operations off. Without this call all
// three sources stay read-only. Profiles never enable writes. Results are
// projected to identifiers and state; notes are Sensitive.
func EnablePipelineManagement(inbox, itemStages, itemDeliveries *Source, h HTTP, app AppBinding) error {
	if inbox != nil {
		if inbox.Describe().ID != "pipeline.inbox" {
			return fmt.Errorf("%w: not a pipeline.inbox source", ErrInvalid)
		}
		type correct struct {
			Facet        string   `json:"facet,omitempty"`
			Label        string   `json:"label,omitempty"`
			Destinations []string `json:"destinations,omitempty"`
			Note         string   `json:"note,omitempty"`
		}
		corr := ClientWrite(func(ctx context.Context, r WriteRequest, in correct) (json.RawMessage, error) {
			id, err := pipelineSubjectOf(r)
			label, route := in.Facet != "" || in.Label != "", len(in.Destinations) > 0
			if err != nil || label == route || label && (in.Facet == "" || in.Label == "") || len(in.Destinations) > pipelineMaxDests ||
				!pipelineText(in.Facet, pipelineMaxLabel) || !pipelineText(in.Label, pipelineMaxLabel) || !pipelineText(in.Note, pipelineMaxNote) {
				return nil, ErrInvalid
			}
			for _, d := range in.Destinations {
				if !pipelineID.MatchString(d) {
					return nil, ErrInvalid
				}
			}
			b, err := pipelineManage(ctx, h, "/v1/inbox/"+id+"/corrections", in)
			if err != nil {
				return nil, err
			}
			return pipelineInboxRow(b, r.Subject)
		})
		type resolve struct {
			Action string `json:"action"`
			Note   string `json:"note,omitempty"`
		}
		res := ClientWrite(func(ctx context.Context, r WriteRequest, in resolve) (json.RawMessage, error) {
			id, err := pipelineSubjectOf(r)
			if err != nil || in.Action != "accept" && in.Action != "reject" || !pipelineText(in.Note, pipelineMaxNote) {
				return nil, ErrInvalid
			}
			b, err := pipelineManage(ctx, h, "/v1/inbox/"+id+"/resolve", in)
			if err != nil {
				return nil, err
			}
			return pipelineInboxRow(b, r.Subject)
		})
		if err := inbox.EnableOperations(app, ReviewedPlan{Source: "pipeline.inbox", Operations: map[string]int{"correct": 1, "resolve": 1}},
			map[string]OperationFunc{"correct": corr, "resolve": res}); err != nil {
			return err
		}
	}
	if itemStages != nil {
		if itemStages.Describe().ID != "pipeline.item_stages" {
			return fmt.Errorf("%w: not a pipeline.item_stages source", ErrInvalid)
		}
		rerun := ClientWrite(func(ctx context.Context, r WriteRequest, in struct {
			Stage string `json:"stage,omitempty"`
		}) (json.RawMessage, error) {
			id, err := pipelineSubjectOf(r)
			if err != nil || in.Stage != "" && !pipelineStages[in.Stage] {
				return nil, ErrInvalid
			}
			b, err := pipelineManage(ctx, h, "/v1/items/"+id+"/rerun", in)
			if err != nil {
				return nil, err
			}
			var out struct {
				ItemID     string   `json:"item_id"`
				RevisionID string   `json:"revision_id"`
				From       string   `json:"from"`
				Stages     []string `json:"stages"`
			}
			if json.Unmarshal(b, &out) != nil || out.ItemID == "" || out.RevisionID == "" || out.Stages == nil {
				return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
			}
			return json.Marshal(out)
		})
		if err := itemStages.EnableOperations(app, ReviewedPlan{Source: "pipeline.item_stages", Operations: map[string]int{"rerun": 1}},
			map[string]OperationFunc{"rerun": rerun}); err != nil {
			return err
		}
	}
	if itemDeliveries != nil {
		if itemDeliveries.Describe().ID != "pipeline.item_deliveries" {
			return fmt.Errorf("%w: not a pipeline.item_deliveries source", ErrInvalid)
		}
		replay := ClientWrite(func(ctx context.Context, r WriteRequest, _ struct{}) (json.RawMessage, error) {
			id, err := pipelineSubjectOf(r)
			if err != nil {
				return nil, err
			}
			b, err := pipelineManage(ctx, h, "/v1/deliveries/"+id+"/replay", struct{}{})
			if err != nil {
				return nil, err
			}
			var out struct {
				ID       string `json:"id"`
				Replayed bool   `json:"replayed"`
				State    string `json:"state"`
			}
			if json.Unmarshal(b, &out) != nil || out.ID != r.Subject {
				return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
			}
			return json.Marshal(out)
		})
		if err := itemDeliveries.EnableOperations(app, ReviewedPlan{Source: "pipeline.item_deliveries", Operations: map[string]int{"replay": 1}},
			map[string]OperationFunc{"replay": replay}); err != nil {
			return err
		}
	}
	return nil
}

func pipelineInboxRow(b []byte, id string) (json.RawMessage, error) {
	var r struct {
		ID         string `json:"id"`
		ItemID     string `json:"item_id"`
		State      string `json:"state"`
		Resolution string `json:"resolution"`
	}
	if json.Unmarshal(b, &r) != nil || r.ID != id || r.ItemID == "" || r.State == "" {
		return nil, fmt.Errorf("%w: unusable write response", ErrSchema)
	}
	return json.Marshal(r)
}
