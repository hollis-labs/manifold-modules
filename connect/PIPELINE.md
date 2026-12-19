# Pipeline provider runbook

Provider revision: `shared-services` at `744728c3d688f87134380522a739996fe98eff98` (mirror of main). Files read: `pipeline/internal/server/documents.go`, `server.go` (routes and scopes), `internal/document/document.go`, `docs/INTAKE.md`. Connect base revision: `49720a6cc0ef50c9c566c5734f1910c67486671a`. Routes were read from source; nothing was called live.

Covers CW-20261218-0068 (typed document submit; revise recorded as disabled) and CW-20261218-0091 (Pipeline provider coverage, submission and receipt semantics) in one change.

## Scopes

| Scope | Opens | Used by |
| --- | --- | --- |
| `pipeline.read` | `GET /v1/items` and the other reads | `pipeline.items` read (unchanged: cursor, limit 200, no titles or locations) |
| `pipeline.document` | `POST /v1/documents` only | `submit` |

The scopes are separate. Bind reads with a `pipeline.read` credential and pass a second `HTTP` carrying the `pipeline.document` credential to `EnablePipelineWrites`. Connect never reads, stores or logs a credential. A provider 401/403 is `ErrDenied`.

## Operations (opt-in)

```go
src := connect.PipelineItems(readHTTP, policy)            // pipeline.read
reg, _ := connect.NewRegistry(src)
_ = connect.EnablePipelineWrites(src, documentHTTP, connect.AppBinding{App: "agent", Write: true})
out, err := reg.Execute(ctx, "pipeline.items", connect.Command{Operation: "submit", IdempotencyKey: "doc-2026-12-19-a",
	Input: json.RawMessage(`{"content":"# ADR\nbody","doc_type":"adr","tags":["x"]}`)})
```

`submit` v1: `POST /v1/documents`, collection scope. Input `content` (required, 1 MiB), optional `title`, `doc_type`, `source` (slug), `tags` (array, 64), `publication_path`, `notify_now`. Result `document_id, item_id, revision_id, outcome, status, idempotent_replay`.

Not offered: `source_file_path` and `submitted_by` (callers must not assert local paths or attribution), any URL or capture-by-URL input. `content`, `title`, `tags` and `publication_path` are `Sensitive`. Result rows omit the provider's title, tags and inbox reference.

## Per-operation inventory (provider `744728c3d688`, `pipeline/internal/server/server.go` Routes and `mcp.go` tools)

Status: **implemented** = Connect offers it; **unsupported** = published by the provider, not offered by Connect (no evidence of a safe typed contract, or it is outside this task). "Evidence" is the provider source; Connect evidence is in `pipeline_api_test.go`/`pipeline_test.go`.

| Provider route | MCP tool | Scope | Connect | Evidence / reason |
| --- | --- | --- | --- | --- |
| `GET /v1/items` | `item_list` | `pipeline.read` | implemented (`pipeline.items` read; cursor, limit 200) | `pipeline.go`, `pipeline_test.go` |
| `POST /v1/documents` | (none) | `pipeline.document` | implemented as `submit` | `documents.go`; `TestPipelineSubmitAcceptedThenReplayed`, `TestPipelineDenialInvalidAndConflict`, `TestPipelineInvalidInputNeverReachesProvider`, `TestPipelineUnusableResponseIsUnknown`, `TestPipelineWriteRefreshesItems` |
| `POST /v1/documents` as item revise | (none) | `pipeline.document` | **unsupported, disabled** | `document.Request` has no `item_id` or `expected_revision`; the item is keyed by body. See Revise below. `TestPipelineReviseStaysDisabled` |
| `GET /v1/capabilities` | `capabilities` | `pipeline.read` | unsupported | read; not yet typed |
| `GET /v1/reader/items/{id}` | `item_get` | `pipeline.read` | unsupported | read; not yet typed |
| `GET /v1/items/{id}/stages` | `item_stages` | `pipeline.read` | unsupported | typed stages read not yet built |
| `GET /v1/items/{id}/deliveries` | `item_deliveries` | `pipeline.read` | unsupported | typed deliveries read not yet built |
| `GET /v1/inbox`, `GET /v1/inbox/{id}` | `inbox_list`, `inbox_get` | `pipeline.read` | unsupported | inbox reads not yet built |
| `GET /v1/ledger/decisions` | `ledger_query` | `pipeline.read` | unsupported | ledger read not yet built |
| `GET /v1/media/blobs/{digest}` | (none) | `pipeline.read` | unsupported | binary content; not in scope |
| `POST /v1/inbox/{id}/corrections`, `/resolve` | `inbox_correct`, `inbox_resolve` | `pipeline.write` | unsupported | management writes; need their own reviewed contract and scope |
| `POST /v1/items/{id}/rerun`, `/v1/items/rerun` | `item_rerun`, `items_rerun` | `pipeline.write` | unsupported | management writes (bulk, dry_run) |
| `GET /v1/deliveries/dead-letters` | `dead_letters_list` | `pipeline.write` | unsupported | listed under a write scope; errors describe destinations |
| `POST /v1/deliveries/{id}/replay`, `/v1/deliveries/replay` | `delivery_replay`, `deliveries_replay` | `pipeline.write` | unsupported | management writes |
| `POST /v1/captures`, `GET/POST /v1/captures/{id}[/complete]`, `PUT .../assets/{variant}/content`, `POST /v1/bookmarks/lists` | `bookmarks_add` | `pipeline.capture` | unsupported | ingestion/capture; can carry URLs or assets, excluded by the task |
| `GET /v1/admin/status`, `GET /v1/admin/config`, `POST /v1/admin/config/reload` | `admin_status`, `config_get`, `config_reload` | `pipeline.admin` | unsupported | admin scope, deliberately not offered |
| `/v1/pull/...` | (pull routes) | read/pull/write/admin | unsupported | pull ingest; not inventoried in depth |

Only the first two rows are implemented. The remaining typed reads (stages, deliveries, inbox, ledger) and management writes are follow-ups; none was implemented or probed here. Routes were read from source only.

## Submission semantics

The provider has no idempotency header and no revision precondition. It keys the capture by the principal and the full request, and the item by the body:

| Provider | Caller sees | Cache |
| --- | --- | --- |
| 201, `outcome` inserted/updated | `Outcome`, `idempotent_replay:false` | item list and detail retired |
| 200 `idempotent_replay:true` | `Outcome` with `idempotent_replay:true` (the same request was already accepted) | retired |
| 409 `conflict` | `*ConflictError` (`errors.Is(err, ErrConflict)`) | retired |
| 400 `validation_failed`, 413, 415, 503 `capability_unavailable` | `ErrRejected` | untouched |
| 401, 403 | `ErrDenied` | whole source retired |
| anything else, timeout, unusable body | `ErrUnknownOutcome` | whole source retired |

Accepted, replayed (`Outcome.Replayed` locally, or `idempotent_replay` from the provider) and conflicting submissions are therefore distinct. There is no automatic retry. After an unknown outcome, repeat the same call with the same key: the provider answers the same request with a replay.

Follow the result by reading `pipeline.items` and matching `item_id`/`current_revision_id`; a document starts `received` and the stages run after the answer.

## Revise (disabled; upstream gap)

The provider has no "revise item X" call. `POST /v1/documents` accepts no item ID and no `expected_revision`: an item is keyed by its body, so a changed body is a new item and the same body with other fields is a new revision. Connect therefore cannot address an item or make the provider check a revision, and a "revise" would report success for a write it could not scope. `revise` is **not** published, enabled or registered; `TestPipelineReviseStaysDisabled` proves it never reaches the provider.

Blocker `manifold-connect`: provider-side item-addressed revise with `expected_revision` enforcement on `POST /v1/documents` (or a dedicated route). Enable `revise` only after that exists and a fixture proves a stale revision is refused.

## Regeneration and tests

Hand-written from the provider source at the revision above; the provider publishes no OpenAPI schema. Re-read `documents.go` and `document.go` when the revision moves. Disposable fixtures: `pipeline_api_test.go` (success, replay, revise-disabled, denial, invalid input, conflict, unknown outcome, cache refresh, catalog gating). Run `go vet ./... && go test -race ./...`.
