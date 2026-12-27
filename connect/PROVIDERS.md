# Connect service profiles

Use one profile per backend installation. Select only the sources the app needs. Every source on this page is read-only. The provider decides which records the credential may read. The adapter projects a smaller set of fields for the app.

## Generate a client offline

Run from the `connect/` directory of a `connect/v0.2.0` checkout. A generated client uses the existing SDK interfaces. Its host must supply a matching source.

```sh
work=$(mktemp -d)
go build -o "$work/connect" ./cmd/connect
"$work/connect" -builtins inspect
"$work/connect" -builtins catalog > "$work/catalog.json"
mkdir "$work/records"
"$work/connect" -catalog "$work/catalog.json" generate registry.records > "$work/records/client.go"
```

Copy the generated package into your Go app. Use one directory per source. Pass the result of `conn.Lookup(records.SourceID)` to `records.New` after checking the lookup error. Import the generated package as `records`. Call `List(ctx, connect.Query{Limit: 25}, false)` on the client and check freshness and pagination alongside the rows. See the [control example](examples/control/) for binding clients to app-owned profiles.

`-builtins` reads fixed service descriptors, including Cerberus, without loading credentials or contacting providers. Use `-builtins diff "$work/catalog.json"` after an SDK update to check for incompatible changes. Use a bound profile for Torque, Reporting, PostgreSQL, GraphQL and OpenAPI. The no-flag fixture demo is unchanged.

To let a Substrate app verify and activate these profiles on startup, follow [automatic setup](management/README.md#automatic-setup). A pre-issued provider key works without a pairing endpoint.

## Bind and verify

Each [template](examples/profiles/) names environment variables. Set the URL to the service mount **before** the path in the table. Include any reverse proxy prefix. For example, set `REGISTRY_URL` to an approved HTTPS mount and `REGISTRY_KEY_FILE` to a private file containing the installation's `registry.read` key. The file should be mode 0600. Use a test installation first.

```sh
: "${REGISTRY_URL:?set the Registry base URL}"
: "${REGISTRY_KEY_FILE:?set the protected key path}"
"$work/connect" -config examples/profiles/registry.json provision "$work/registry.json"
"$work/connect" -config "$work/registry.json" test registry.records
"$work/connect" -config "$work/registry.json" -limit 25 -pages 3 walk registry.records
```

`provision` probes every selected source before saving the profile. `test` prints status without rows. `read` and `walk` print data. Keep that output private. Set `-sources tesseract.queue` before `provision` to narrow the Tesseract template, for example. Unknown or cross-provider IDs fail. A successful offline inspection says nothing about live access.

## Pick a service

The first column links to the matching profile. The scopes describe provider behavior. Review the access caveats below before provisioning.

| Profile | Source and operation | Provider access |
|---|---|---|
| [cerberus](examples/profiles/cerberus-inventory.json) | `cerberus.hosts` lists machines and reads a host by name. `cerberus.resources` lists resources and reads status by ID. See the [Cerberus runbook](cerberus/README.md) for the backend API client. | `cerberus.read` for all projections |
| [registry](examples/profiles/registry.json) | `registry.records` lists `/v1/records` and looks up an exact ID at `/v1/record`. Cursor, up to 200 per page. | `registry.read` (writes: `registry.write`, host-enabled; see [REGISTRY.md](REGISTRY.md)) |
| [ops](examples/profiles/ops.json) | `ops.items` lists items or reads one ID using `item_list` and `item_get` at `/mcp`. Partial if the store skipped unreadable items. Hosts can add `ops.activity` and `ops.activity.sources`, and enable typed `update` and `move` writes; see [OPS.md](OPS.md). | Named `ops.items.read` key or direct Warden `ops.read` (writes: host-enabled) |
| [tether](examples/profiles/tether.json) | `tether.sessions` reads Tether v2 open sessions, state, queue and liveness from `/presence/v1/sessions`. `tether.seats`, `tether.session` (readiness, by ID) and `tether.events` (lifecycle events, cursor) read the rest of the presence surface. Hosts can enable typed `launch`, `close` and `close_when_idle` writes on `tether.sessions`; see [TETHER.md](TETHER.md). No terminal content, send or steer. | `tether.presence` for reads; `tether.launch` for host-enabled writes |
| [fleet](examples/profiles/fleet.json) | `fleet.presence` reads online, stale and offline sessions from Registry's `/v1/fleet/who`. A record can have several sessions. Opt-in typed `login`, `heartbeat` and `logout` of the caller's own session, plus a `fleet.bulletin` read, need `registry.fleet`; see [FLEET.md](FLEET.md). | `registry.fleet.read` |
| [pipeline](examples/profiles/pipeline.json) | `pipeline.items` reads ingestion state and revision metadata from `/v1/items`. Cursor, up to 200. Opt-in typed document `submit` needs `pipeline.document`; see [PIPELINE.md](PIPELINE.md). | `pipeline.read` |
| [tesseract](examples/profiles/tesseract.json) | `tesseract.namespaces` pages visible names at `/v1/namespaces/list`. `tesseract.queue` reads aggregate queue state at `/v1/admin/queue`. | `tesseract.read` |
| [artifacts](examples/profiles/artifacts.json) | `artifacts.recent` reads newest metadata from `/api/artifacts`. No download, author, title or link. | Inventory reader token with `inventory_auth` enabled |
| [code-intelligence](examples/profiles/code-intelligence.json) | `code-intelligence.repos` reads index freshness and revisions from `/v1/repos`. | Configured key with `code-intelligence.read` |
| [model-intel](examples/profiles/model-intel.json) | `model-intel.offerings` posts a search to `/api/model-intel/v1/models_search`. Cursor, up to 200. Includes pricing, limits and catalog freshness. | `model-intel.read` |
| [diff-service](examples/profiles/diff-service.json) | `diff-service.capabilities` reads limits and features at `/v1/capabilities`. See the separate comparison operation below. | Named `diff.read` key for capabilities |
| [usage-monitor](examples/profiles/usage-monitor.json) | `usage-monitor.sources` and `usage-monitor.capacity` read collector and allowance state at `/api/usage-monitor/v1/sources` and `/api/usage-monitor/v1/capacity`. Several accounts may share the same provider and model group. | `usage-monitor.read` |
| [transcripts](examples/profiles/transcripts.json) | `transcripts.stats` calls `transcript_stats` at the shared host's `/mcp`. Only daily aggregates are returned. | `shared-services.mcp` and `shared-services.transcripts.stats` |
| [llm-gateway](examples/profiles/llm-gateway.json) | `llm-gateway.status` and `llm-gateway.revisions` read `/api/llm-gateway/v1/management/status` and `/api/llm-gateway/v1/management/revisions`. Revisions page up to 100. | `llm-gateway.management.read` |
| [mcp-gateway](examples/profiles/mcp-gateway.json) | `mcp-gateway.upstreams` reads runtime health at `/api/gateway/v1/management/runtime/upstreams` or one escaped ID under that route. | `mcp-gateway.read` |

## Access and runtime behavior

- Use a dedicated credential for each installation. `local_key_ref` accepts a provider-issued key or a configured service key. Follow the provider's issuance procedure. Only use pairing where the provider implements it. A named key can still have broader permissions than these operations.
- Use separate Registry and Fleet profiles even at the same mount. Call the shared host directly for statistics. The Artifacts template uses the original network-trusted read. For a protected installation set `local_key_ref` to `ARTIFACTS_KEY_FILE` and supply its reader token. Confirm the installed release supports the listed scopes. Avoid silently falling back to a broader key.
- The Ops and Diff Service bearer templates take file paths through `bearer_file_env`. They accept a named key or an appropriate Warden bearer. A named Diff Service key needs `diff.compute` for comparison. Discovery alone uses `diff.read`. Secure those files too. Reopen a static bearer binding after rotation. For automatic renewal, replace the static credential field with a [Warden block](management/README.md#renewable-warden-tokens) or set a server-side `profiles.TokenSource`. The two MCP adapters call fixed stateless operations directly with the backend identity.
- Keep one binding per identity. Templates set short TTLs and disable stale-on-error. Configure `stale_while_revalidate` and `stale_if_error` only for views that tolerate old results. Check `State` and `AsOf`. Each CLI process starts empty. Apps reuse a connection across reads.
- Follow `NextCursor` with the same filters, identity and limit. `Truncated` without a cursor is a partial result. Some services return the entire list before Connect applies a local limit. The response limit is 8 MiB. For Registry, Ops or MCP Gateway use `-id` to select one row.
- Transcript statistics default to sessions active over seven UTC calendar days through today. `-from` and `-to` select inclusive days. Groups use the session start day, which can precede the window. A full 200-group result is conservatively marked partial.
- Diff Service computes comparisons on demand. For approved text, call `connect.CompareText(ctx, h, before, after)` with an app-configured `connect.HTTP`. Both UTF-8 inputs are sent to `/v1/compare`. Connect limits each to 1 MiB and the service may impose tighter limits. This returns counts, a newline-only indicator and a fallback flag. It bypasses the catalog and Connect cache. Provisioning never submits text or publishes an artifact.
- Diff Service highlights code on demand. Call `connect.HighlightBlocks(ctx, h, blocks)` with an app-configured `connect.HTTP`. It accepts up to 64 blocks, each at most 256 KiB, with 1 MiB per batch, and posts them to `/v1/highlight`. It returns each block's lines as tokens tagged with a role (`keyword`, `string`, `number`, `comment`, `function`, `type`, or plain), mapped from the pinned github-light colours (`connect.ShikiRole`), so the app's palette colours them. A block the service could not highlight comes back with `OK` false, and an error fails the batch. Like comparison, it bypasses the catalog and cache and needs `diff-service.read`, or `diff.compute` for a named key.

## Shared Events for workstream activity

Use the [Events profile](examples/profiles/events.json) to pull the shared runtime log from `GET /v1/events`. The `events.activity` provider is independent of the in-process cache invalidator in `events.go`. It reads event metadata, summaries and selected scope identifiers. It omits payloads, private messages and arbitrary envelope fields. This is a pull adapter. It does not publish, open SSE streams or join comments to workstreams.

Have the provider owner issue a dedicated named read key for the installation (`events key create` with `--read`, without write or operator privileges). Set `EVENTS_URL` to the HTTPS service mount and `EVENTS_READER_KEY_FILE` to its protected 0600 file. A named reader needs no Warden exchange. Keep this credential separate from the Ops service key. The provider controls visibility. A workstream filter selects data within that visibility and is not an access boundary.

```sh
go run ./cmd/connect -builtins generate events.activity
go run ./cmd/connect -config examples/profiles/events.json test events.activity
go run ./cmd/connect -config examples/profiles/events.json -workstream-id "${WORKSTREAM_ID:?required}" -limit 25 read events.activity
```

Use the exact `scope.workstream_id` the publisher stamped. With no filter the source reads every event visible to the credential. A task-only event needs separate correlation data to appear in a workstream. An empty filtered page alone says nothing about whether a workstream is active.

1. Read `source.Read(ctx, connect.Query{WorkstreamID: id, Limit: 25}, false)`. The first page starts at the oldest retained event. Each request reads at most 50 events and is subject to Connect's response byte limit. Reduce the limit for unusually large events.
2. Apply rows in order and deduplicate by event ID. Save `ResumeCursor` per installation and workstream only after the page is applied, including empty filtered pages. Keep opaque cursors separate when switching providers or filters.
3. When `NextCursor` is present, set `Query.Cursor` to it and continue immediately. At the head, poll later using the saved `ResumeCursor` in `Query.Cursor`. Read with refresh for an immediate poll. The example profile caches each query for five seconds.
4. Use `errors.As` with `*connect.EventGap` for pruned history, a cursor ahead of the log or a replaced epoch. Mark the view incomplete and reconcile before adopting the suggested `ResumeCursor`. Clear the cursor to deliberately replay retained history. Surface denials separately from quiet periods.
