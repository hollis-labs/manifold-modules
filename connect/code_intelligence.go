package connect

import (
	"context"
	"encoding/json"
	"net/http"
)

// CodeIntelligenceRepos shows per-repository index freshness. The service
// lists active repositories in one response without a continuation token.
func CodeIntelligenceRepos(h HTTP, p Policy) *Source {
	d := Descriptor{ID: "code-intelligence.repos", Label: "Repository index freshness", Key: []string{"repo"},
		Columns: []Column{
			{Name: "repo", Type: "text"}, {Name: "forge_kind", Type: "text"}, {Name: "index_profile", Type: "text"},
			{Name: "freshness", Type: "text"}, {Name: "stale", Type: "bool"},
			{Name: "indexed_commit", Type: "text", Nullable: true}, {Name: "remote_head", Type: "text", Nullable: true},
		}}
	return Bind(d, p, func(ctx context.Context, q Query) (RawPage, error) {
		// Both the whole listing and each repository have a freshness
		// envelope. Only the latter describes the individual repository.
		var page struct {
			Data struct {
				Repos []json.RawMessage `json:"repos"`
			} `json:"data"`
		}
		if err := h.DoJSON(ctx, http.MethodGet, "/v1/repos", nil, &page); err != nil {
			return RawPage{}, err
		}
		repos := page.Data.Repos
		if repos == nil {
			return RawPage{}, ErrSchema
		}
		rows := repos[:min(q.Limit, len(repos))]
		for i, raw := range rows {
			var r struct {
				Data struct {
					Repo         json.RawMessage `json:"repo"`
					ForgeKind    json.RawMessage `json:"forge_kind"`
					IndexProfile json.RawMessage `json:"index_profile"`
				} `json:"data"`
				Freshness     json.RawMessage `json:"freshness"`
				Stale         json.RawMessage `json:"stale"`
				IndexedCommit json.RawMessage `json:"indexed_commit"`
				RemoteHead    json.RawMessage `json:"remote_head"`
			}
			if json.Unmarshal(raw, &r) != nil || r.IndexedCommit == nil || r.RemoteHead == nil {
				return RawPage{}, ErrSchema
			}
			row, err := json.Marshal(map[string]json.RawMessage{
				"repo": r.Data.Repo, "forge_kind": r.Data.ForgeKind, "index_profile": r.Data.IndexProfile,
				"freshness": r.Freshness, "stale": r.Stale, "indexed_commit": r.IndexedCommit, "remote_head": r.RemoteHead,
			})
			if err != nil {
				return RawPage{}, ErrSchema
			}
			rows[i] = row
		}
		return RawPage{Rows: rows, Truncated: len(repos) > q.Limit}, nil
	}, nil)
}
