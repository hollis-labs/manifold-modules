# Connect service profiles

Use one profile per backend installation. Select only the sources the app needs. Every source on this page is read-only. The provider decides which records the credential may read. The adapter projects a smaller set of fields for the app.

## Generate a client offline

Run from the `connect/` directory of a checkout containing these adapters. The `connect/v0.1.0` release predates the adapters and the `-builtins` flag. A generated client uses the existing SDK interfaces. Its host must supply a matching source.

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
| [registry](examples/profiles/registry.json) | `registry.records` lists `/v1/records` and looks up an exact ID at `/v1/record`. Cursor, up to 200 per page. | `registry.read` |
| [ops](examples/profiles/ops.json) | `ops.items` lists items or reads one ID using `item_list` and `item_get` at `/mcp`. Partial if the store skipped unreadable items. | Direct Warden bearer with `ops.read` |
| [tether](examples/profiles/tether.json) | `tether.sessions` reads Tether v2 open sessions, state, queue and liveness from `/presence/v1/sessions`. No terminal content or launch actions. | `tether.presence` |
| [fleet](examples/profiles/fleet.json) | `fleet.presence` reads online, stale and offline sessions from Registry's `/v1/fleet/who`. A record can have several sessions. | `registry.fleet`, also permits presence changes |
| [pipeline](examples/profiles/pipeline.json) | `pipeline.items` reads ingestion state and revision metadata from `/v1/items`. Cursor, up to 200. | `pipeline.read` |
| [tesseract](examples/profiles/tesseract.json) | `tesseract.namespaces` pages visible names at `/v1/namespaces/list`. `tesseract.queue` reads aggregate queue state at `/v1/admin/queue`. | `tesseract.read` |
| [artifacts](examples/profiles/artifacts.json) | `artifacts.recent` reads newest metadata from `/api/artifacts`. No download, author, title or link. | Anonymous on a trusted network |
| [code-intelligence](examples/profiles/code-intelligence.json) | `code-intelligence.repos` reads index freshness and revisions from `/v1/repos`. | Configured key with `code-intelligence.read` |
| [model-intel](examples/profiles/model-intel.json) | `model-intel.offerings` posts a search to `/api/model-intel/v1/models_search`. Cursor, up to 200. Includes pricing, limits and catalog freshness. | `model-intel.read` |
| [diff-service](examples/profiles/diff-service.json) | `diff-service.capabilities` reads limits and features at `/v1/capabilities`. See the separate comparison operation below. | Warden bearer with `diff-service.read` |
| [usage-monitor](examples/profiles/usage-monitor.json) | `usage-monitor.sources` and `usage-monitor.capacity` read collector and allowance state at `/api/usage-monitor/v1/sources` and `/api/usage-monitor/v1/capacity`. Several accounts may share the same provider and model group. | `usage-monitor.read` |
| [transcripts](examples/profiles/transcripts.json) | `transcripts.stats` calls `transcript_stats` at the shared host's `/mcp`. Only daily aggregates are returned. | `shared-services.mcp` and `shared-services.read` |
| [llm-gateway](examples/profiles/llm-gateway.json) | `llm-gateway.status` and `llm-gateway.revisions` read `/api/llm-gateway/v1/management/status` and `/api/llm-gateway/v1/management/revisions`. Revisions page up to 100. | `llm-gateway.management.read` |
| [mcp-gateway](examples/profiles/mcp-gateway.json) | `mcp-gateway.upstreams` reads runtime health at `/api/gateway/v1/management/runtime/upstreams` or one escaped ID under that route. | `mcp-gateway.read` |

## Access and runtime behavior

- Use a dedicated credential for each installation. `local_key_ref` accepts a provider-issued key or a configured service key. Follow the provider's issuance procedure. Only use pairing where the provider implements it. A named key can still have broader permissions than these operations.
- Use separate Registry and Fleet profiles even at the same mount. Defer Fleet where a presence-only credential is required. Keep Artifacts on an approved trusted route. Transcripts requires broader access than statistics alone. Defer those connections until the access model is approved.
- Ops and Diff Service require a valid provider-audience token. The bearer templates take file paths through `bearer_file_env`. Secure those files too. Reopen the binding after rotation or supply an app-owned renewing HTTP transport to a source constructor. A profile loads its credential once. Connect does not mint tokens. The two MCP adapters call fixed stateless operations directly with the backend identity.
- Keep one binding per identity. Templates set short TTLs and disable stale-on-error. Configure `stale_while_revalidate` and `stale_if_error` only for views that tolerate old results. Check `State` and `AsOf`. Each CLI process starts empty. Apps reuse a connection across reads.
- Follow `NextCursor` with the same filters, identity and limit. `Truncated` without a cursor is a partial result. Some services return the entire list before Connect applies a local limit. The response limit is 8 MiB. For Registry, Ops or MCP Gateway use `-id` to select one row.
- Transcript statistics default to sessions active over seven UTC calendar days through today. `-from` and `-to` select inclusive days. Groups use the session start day, which can precede the window. A full 200-group result is conservatively marked partial.
- Diff Service computes comparisons on demand. For approved text, call `connect.CompareText(ctx, h, before, after)` with an app-configured `connect.HTTP`. Both UTF-8 inputs are sent to `/v1/compare`. Connect limits each to 1 MiB and the service may impose tighter limits. This returns counts, a newline-only indicator and a fallback flag. It bypasses the catalog and Connect cache. Provisioning never submits text or publishes an artifact.
