# Pipeline provider runbook

Provider revision: `shared-services` at `744728c3d688f87134380522a739996fe98eff98` (mirror of main). Files read: `pipeline/internal/server/documents.go`, `server.go` (routes and scopes), `internal/document/document.go`, `docs/INTAKE.md`. Connect base revision: `49720a6cc0ef50c9c566c5734f1910c67486671a`. Routes were read from source; nothing was called live.

Covers CW-20261218-0068 (typed document submit and revise) and CW-20261218-0091 (Pipeline provider coverage, submission and receipt semantics) in one change.

## Scopes

| Scope | Opens | Used by |
| --- | --- | --- |
| `pipeline.read` | `GET /v1/items` and the other reads | `pipeline.items` read (unchanged: cursor, limit 200, no titles or locations) |
| `pipeline.document` | `POST /v1/documents` only | `submit` and `revise` |

The scopes are separate. Bind reads with a `pipeline.read` credential and pass a second `HTTP` carrying the `pipeline.document` credential to `EnablePipelineWrites`. Connect never reads, stores or logs a credential. A provider 401/403 is `ErrDenied`.

## Operations (opt-in)

```go
src := connect.PipelineItems(readHTTP, policy)            // pipeline.read
reg, _ := connect.NewRegistry(src)
_ = connect.EnablePipelineWrites(src, documentHTTP, connect.AppBinding{App: "agent", Write: true})
out, err := reg.Execute(ctx, "pipeline.items", connect.Command{Operation: "submit", IdempotencyKey: "doc-2026-12-19-a",
	Input: json.RawMessage(`{"content":"# ADR\nbody","doc_type":"adr","tags":["x"]}`)})
```

| Operation | Wire | Scope | Input | Result |
| --- | --- | --- | --- | --- |
| `submit` v1 | `POST /v1/documents` | collection | `content` (required, 1 MiB), optional `title`, `doc_type`, `source` (slug), `tags` (array, 64), `publication_path`, `notify_now` | `document_id, item_id, revision_id, outcome, status, idempotent_replay` |
| `revise` v1 | `POST /v1/documents` | item (subject = `item_id`), requires `ExpectedRevision` = the `current_revision_id` read from `pipeline.items` | same | same; `Outcome.Revision` is the new `revision_id` |

Not offered: `source_file_path` and `submitted_by` (callers must not assert local paths or attribution), any URL or capture-by-URL input, and every other pipeline write. `content`, `title`, `tags` and `publication_path` are `Sensitive`: not kept by the SDK beyond the call. Result rows omit the provider's title, tags and inbox reference.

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

## Revise limits (upstream gap)

The provider has no "revise item X" call. A document for an existing item is the **same body** with other fields (tags, `doc_type`, title, `notify_now`), which becomes a new revision of that item. A changed body is a new item. `revise` therefore:

* requires the item and the revision the caller read, so a stale view is a caller error before any request;
* cannot make the provider check the revision (no precondition);
* checks the answer: if it names another item, the write already applied and is reported as an unknown outcome (never success, never retried).

Recorded as blocker `manifold-connect`: no provider-side `expected_revision` or item-addressed revise on `POST /v1/documents`. Until it exists, `revise` is a same-body metadata revision only.

## Regeneration and tests

Hand-written from the provider source at the revision above; the provider publishes no OpenAPI schema. Re-read `documents.go` and `document.go` when the revision moves. Disposable fixtures: `pipeline_api_test.go` (success, replay, revision, denial, invalid input, conflict, unknown outcome, cache refresh, catalog gating). Run `go vet ./... && go test -race ./...`.
