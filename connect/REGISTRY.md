# Registry provider runbook

Provider revision: `shared-services` at `f36ff472ec589c88b137c30a5a5ab6b9cd213378`, `registry/openapi.yaml` (HTTP API 0.1.0). Connect base revision: `9af7d7bb6288f5aafd43f8c17183f8e542fd94a0`.

## Sources and operations

| Source or operation | Wire | Scope | Notes |
| --- | --- | --- | --- |
| `registry.records` read | `GET /v1/records`, `GET /v1/record` | `registry.read` | Unchanged limits (200 per page) and cursor checks. Adds the optional `version_token` column, the revision a write must send. |
| `registry.kinds` read | `GET /v1/kinds` | `registry.read` | One row per supported schema name. Edge specifications are not exposed. |
| `registry.revisions` read | `GET /v1/revisions` | `registry.read` | Select the record with the `id` filter. Newest page only, see gaps. |
| `registry.records` `create` v1 | `POST /v1/records` | `registry.write` | Collection scope. Idempotent: the Connect key is sent as the provider `idempotency_key`. |
| `registry.records` `update` v1 | `PUT /v1/record` | `registry.write` | Item scope. `ExpectedRevision` is the record `version_token`; the provider checks it. |

Profiles still provide only `registry.records` (the default activation probes every listed source, and `registry.revisions` needs a record ID). A host builds `RegistryKinds` and `RegistryRevisions` directly with `connect.RegistryKinds(h, p)` / `connect.RegistryRevisions(h, p)` and adds them to its `connect.NewRegistry`. Profile files never enable writes. Writes need the host to call `connect.EnableRegistryWrites(source, http, connect.AppBinding{App: "...", Write: true})`. Operations stay unpublished by `Describe`, the catalog and generated clients until then. Use a credential holding `registry.write` only for that source; keep the read profile on `registry.read`.

## Write behavior

* One request per call. The SDK never retries a write, whatever `Policy.Retries` says. Reads still follow the policy.
* Provider outcomes: 409 `version_conflict` is `ErrConflict` (caches retired); 401/403 is `ErrDenied` (whole source retired); other 409 (`alias_conflict`, `workstream_closed`), 400, 404, 410 and 429 are `ErrRejected` (nothing applied); anything else, including 5xx, timeouts and an unusable 200, is an unknown outcome and retires the source. Only the error `code` is read; provider text and payloads are never kept in errors.
* A result must be a record whose `id` matches the subject (update). Fields are projected onto `id, kind, schema, lifecycle, publication, updated_at, version_token`, so payloads are never returned to callers. `payload` and `metadata` inputs are marked sensitive.
* `create` invalidates list views; `update` invalidates the subject detail and list views.
* Reconcile after an unknown outcome by reading the record. Repeat only `create`, with the same key. Never repeat an `update` blindly: re-read for the current `version_token`.
* Not enabled by default: `as_authority` (fleet-authority writers), archive, delete, verify, migrate, relations and everything under publication, import, export and maintenance.

## Regenerate and verify

```sh
cd connect   # toolchain and offline cache as in the repository README
go vet ./... && go test -race ./...
go run ./cmd/connect -catalog catalog.json generate registry.records > client.go   # see PROVIDERS.md
```

Compare a new provider revision with `registry/openapi.yaml` (`/v1/records`, `/v1/record`, `/v1/revisions`, `/v1/kinds`, their `Record`, `Page` and envelope schemas) and re-run the tests. `Catalog.Diff` flags breaking descriptor changes.

## Examples

```go
src := connect.RegistryRecords(h, p)
_ = connect.EnableRegistryWrites(src, h, connect.AppBinding{App: "desk", Write: true})
out, err := src.Execute(ctx, connect.Command{Operation: "update", Subject: id, ExpectedRevision: row.VersionToken,
	IdempotencyKey: "update-" + intent, Input: json.RawMessage(`{"schema":"service/1","key":"k","payload":{}}`)})
```

## Gaps and provider blockers (tag `manifold-connect`)

* `registry.revisions` cannot page: Connect refuses an ID lookup with a cursor, so older history is `Truncated` without a cursor. Fix needs a core rule change.
* Connect's `Query` has no kind, owner, search or publication filters, so `record_search` and filtered listing are not exposed. Draft records are not readable.
* Result shapes for `changes`, `references`, `migrations`, snapshot, diagnostics, export, import, publication and maintenance are declared as generic objects by the provider (`Object`); no typed source until the provider specifies them.
* Profile selection of `registry.kinds` and `registry.revisions` needs per-source activation probes (revisions has no ID-free read); until then hosts construct them directly.
* The Fleet namespace (`/v1/fleet/*`) belongs to the Fleet task.
* `update` has no provider idempotency key (the version check is the guard), so it is not marked idempotent.
* Not run against a live Registry; tests use disposable fixtures. No write probing was done.
