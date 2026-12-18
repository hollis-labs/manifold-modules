# Ops provider runbook

Provider revision: `shared-services` at `ee5bd3ac15bc6b0d31929c21770def55f3c5cfc3`: `ops/operating-verbs.yaml`, `ops/TOOLS.md`, `ops/item/`, `ops/items_service.go`, `ops/activity_rollup.go`. Connect base revision: `266315cd15ec261a61f7d01aab20f0cc17ed9c6a`. The wire is the stateless MCP `tools/call` endpoint at `<base>/mcp`.

## Sources and operations

| Source or operation | Tool | Notes |
| --- | --- | --- |
| `ops.items` read | `item_list`, `item_get` | Unchanged limits and read-only default. Adds the optional `owner` column. `rev` is the revision a write must send. Skipped (unreadable) items make the list `Truncated`. |
| `ops.items` `update` v1 | `item_update` | Item scope. `ExpectedRevision` is the item `rev`, sent as the integer `base_rev`. Fields: `title`, `owner`, `priority` (p0 to p3), `parent`, `project`, `purpose`, `notes`, `triaged`. `purpose` and `notes` are marked sensitive. An empty `owner`, `parent` or `project` clears it (provider behavior). At least one field is required. |
| `ops.items` `move` v1 | `item_move` | Item scope. Fields: `to` (one of the seven stages) and `why`. |
| `ops.activity` read | `activity` | Select with `Query.WorkstreamID`: `workstream:<ULID>`, a bare ULID, or `correlation:<ULID>`. A selector is required. `Query.From` (a date) is `since`. Projects `ref, kind, source, at, actor, workstream_id/basis, correlation_id/basis, task, state, missing`. Summaries, evidence, sessions and runs are dropped. |
| `ops.activity.sources` read | `activity` | One row per backend source (`registry.correlation`, `tesseract.event`, `torque.comment`): `state` is `ok`, `partial`, `refused`, `unavailable` or `failed`, plus `count` and `dropped`. Provider error text is never kept. It issues its own provider read. |

`ops.activity` is `Truncated` when the provider cut the roll-up or any source was partial, refused or failed. Read `ops.activity.sources` to see which. A provider `forbidden` for the whole call (for example a workstream of a project the caller may not read, such as `project:surface`) is `ErrDenied` and retires the source's cache; it is never an empty roll-up.

The `ops` profile still provides only `ops.items`: activation probes every listed source and the activity sources need an ID. A host builds them directly with `connect.OpsActivity(h, p)` and `connect.OpsActivitySources(h, p)` and adds them to its `connect.NewRegistry`.

## Scopes and enabling writes

Reads use the existing named `ops.items.read` key or direct Warden `ops.read`. Writes need a credential that may call `item_update` and `item_move` (operator, orchestrator, worker and reviewer profiles may in the provider); keep read profiles on the read scope. Profile files never enable writes. The host calls:

```go
src := connect.OpsItems(h, p)
_ = connect.EnableOpsWrites(src, h, connect.AppBinding{App: "desk", Write: true})
out, err := src.Execute(ctx, connect.Command{Operation: "update", Subject: id, ExpectedRevision: strconv.Itoa(row.Rev),
	IdempotencyKey: "update-" + intent, Input: json.RawMessage(`{"title":"New title"}`)})
_, err = src.Execute(ctx, connect.Command{Operation: "move", Subject: id,
	IdempotencyKey: "move-" + intent, Input: json.RawMessage(`{"to":"queued","why":"ready"}`)})
```

Operations stay unpublished by `Describe` and the catalog until then.

## Write behavior

* One request per call, never retried, whatever `Policy.Retries` says. Reads follow the policy.
* Outcomes: `conflict` is `ErrConflict` and carries the current `rev` when the provider sends it (also returned for an item that is still ops/v1); `forbidden`, `unauthorized`, `scope_required`, `access_denied` and HTTP 401/403 are `ErrDenied` (source retired); `validation` and `not_found` are `ErrRejected` (cache untouched); every other code, a 5xx, a timeout, or an unusable reply is an unknown outcome (source retired). Only the error `code` and a numeric `current_rev` are read.
* A result must be an item whose `id` matches the subject. It is projected onto the source columns, so notes, links and gates never reach callers.
* Both operations retire the subject's detail and list views.
* Neither is marked idempotent: the provider does not deduplicate on the Connect key. After an unknown outcome, read the item. Do not repeat an `update` without re-reading its `rev`; a repeated `move` after another actor's move would undo it.

## Regenerate and verify

```sh
cd connect   # toolchain and offline cache as in the repository README
go vet ./... && go test -race ./...
```

To compare a new provider revision, diff `ops/operating-verbs.yaml` (`item_get`, `item_list`, `item_update`, `item_move`, `activity` properties and required lists), `ops/items_service.go` (`itemView`, `itemRow`, `itemError`) and `ops/activity_rollup.go` (`rollSelect` and the response keys `items`, `truncated`, `sources`) against `ops_api.go`, then rerun the tests. `Catalog.Diff` flags breaking descriptor changes. The tests use disposable local fixtures. Nothing was run against a live Ops, and no write probing was done.

## Gaps and provider blockers (tag `manifold-connect`)

* `item_move` has no `base_rev`. The provider decides moves without a revision check (a manual move wins over the watcher), so `move` cannot carry a revision check and takes no `ExpectedRevision`. Fix needs a provider change.
* `item_list` filters (stage, owner, project, priority, held, needs_triage, parent) are not exposed: Connect's `Query` has no such fields. Reads list everything (no cursor) and truncate to the limit.
* Not enabled: `item_intake` (creation, idempotent on `intake_key`), `item_hold`, `item_release`, `item_link`, `item_unlink`, `item_gate`, `suggestion_decide`, `queue_reorder`. `item_link` also writes Torque task metadata, so it needs its own review. The structured `item_update` fields (`team`, `placement`, `plan`, `budget`, `active_when`) are not typed yet.
* `activity` has no caller-default workstream here; a selector is always required. `Query.To` is unsupported. A correlation given without a workstream is readable only by operators in the provider.
* `ops.activity` carries `ref` and `kind` as its key; the provider documents no uniqueness guarantee for `ref`.
* The Events pull reader is CW-20261218-0113 and is separate from this aggregate.
* Not run against a live Ops; the `project:surface` refusal is a fixture of the provider's documented `forbidden` code.
