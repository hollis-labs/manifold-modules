package connect

import (
	"context"
	"encoding/json"
	"net/http"
	"unicode/utf8"
)

// DiffServiceCapabilities reports a rendering installation's version,
// input bounds and features. This read sends no source text or artifacts.
func DiffServiceCapabilities(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "diff-service.capabilities", Label: "Diff service capabilities", Key: []string{"service"},
		Columns: []Column{
			{Name: "service", Type: "text"}, {Name: "version", Type: "text"}, {Name: "grammar_catalog", Type: "text"},
			{Name: "max_source_bytes", Type: "int8"}, {Name: "max_lines", Type: "int8"},
			{Name: "pierre_renderer", Type: "bool"}, {Name: "artifact_resolve", Type: "bool"}, {Name: "artifact_publish", Type: "bool"},
		}}
	return Bind(d, p, func(ctx context.Context, _ Query) (RawPage, error) {
		var caps struct {
			Service        json.RawMessage            `json:"service"`
			Version        json.RawMessage            `json:"version"`
			GrammarCatalog json.RawMessage            `json:"grammarCatalog"`
			Limits         map[string]json.RawMessage `json:"limits"`
			Features       map[string]json.RawMessage `json:"features"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/capabilities", nil, &caps); err != nil {
			return RawPage{}, err
		}
		// Keep nulls and missing fields distinct from false and zero until
		// the descriptor validates the scalar values.
		row, err := json.Marshal(map[string]json.RawMessage{
			"service": caps.Service, "version": caps.Version, "grammar_catalog": caps.GrammarCatalog,
			"max_source_bytes": caps.Limits["maxSourceBytes"], "max_lines": caps.Limits["maxLines"],
			"pierre_renderer": caps.Features["pierreRenderer"], "artifact_resolve": caps.Features["artifactResolve"],
			"artifact_publish": caps.Features["artifactPublish"],
		})
		if err != nil {
			return RawPage{}, ErrSchema
		}
		return RawPage{Rows: []json.RawMessage{row}}, nil
	}, nil)
}

// DiffSummary is the result of a line comparison. NewlineOnlyChange can be
// true even when both line counts are zero.
type DiffSummary struct {
	Added, Removed, Hunks           int
	NewlineOnlyChange, FallbackUsed bool
}

// CompareText sends both strings to the configured Diff Service. Use a trusted
// transport and only material approved for that provider. No source text goes
// through a catalog, query, cache key, renderer, or artifact publication.
func CompareText(ctx context.Context, h HTTP, before, after string) (DiffSummary, error) {
	const maxInput = 1 << 20
	if len(before) > maxInput || len(after) > maxInput || !utf8.ValidString(before) || !utf8.ValidString(after) {
		return DiffSummary{}, ErrInvalid
	}
	req := map[string]any{
		"schema": "diff.compare.request/1", "algorithm": "lines/1",
		"before":      map[string]string{"id": "before", "text": before},
		"after":       map[string]string{"id": "after", "text": after},
		"includeHtml": false, "includeCss": false, "includeTokens": false,
	}
	var resp struct {
		Schema     string
		Comparison struct {
			Algorithm                       string
			Counts                          struct{ Added, Removed, Hunks *int }
			NewlineOnlyChange, FallbackUsed *bool
		}
	}
	if err := h.DoJSON(ctx, http.MethodPost, "/v1/compare", req, &resp); err != nil {
		return DiffSummary{}, err
	}
	cmp := resp.Comparison
	c := cmp.Counts
	if resp.Schema != "diff.compare.response/1" || cmp.Algorithm != "lines/1" ||
		c.Added == nil || c.Removed == nil || c.Hunks == nil || *c.Added < 0 || *c.Removed < 0 || *c.Hunks < 0 ||
		cmp.NewlineOnlyChange == nil || cmp.FallbackUsed == nil {
		return DiffSummary{}, ErrSchema
	}
	return DiffSummary{Added: *c.Added, Removed: *c.Removed, Hunks: *c.Hunks, NewlineOnlyChange: *cmp.NewlineOnlyChange, FallbackUsed: *cmp.FallbackUsed}, nil
}
