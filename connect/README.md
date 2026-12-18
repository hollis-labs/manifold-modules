# Manifold Connect

> **Provenance and role.** This is the shared Go client for the Substrate
> identity pairing contract: a browser session creates a single-use code with
> `POST /api/identity/pairing-codes`, the consumer backend exchanges it at `POST
> /api/pair`, and later requests carry the issued key as `Authorization: Bearer
> key_…`. Import it as `github.com/hollis-labs/manifold-modules/connect` (its
> own nested Go module). The code was designed and reviewed in Torque
> CW-20261217-0020, -0024, -0026 and -0027, and imported here unchanged apart
> from the module path and the removal of private host names (CW-20261218-0004,
> parent CW-20261218-0001). Credential replacement (`StageKey`,
> `profiles.WriteKeyFile`) and the lifecycle proof below were added in
> CW-20261218-0004. It is not part of the module collection under `modules/`.

An isolated Go SDK for binding an application to provider operations. The same bound source feeds a generated Go client, a runtime browser and a Surface module. The core requires Go 1.26.12 or newer and runs without an agent or Studio. The import path is `github.com/hollis-labs/manifold-modules/connect`.

## Quick start

To try this candidate before tagging, run
`go get github.com/hollis-labs/manifold-modules/connect@<commit>`
in a consuming module, substituting the reviewed commit SHA.
The nested release tag will be `connect/v0.2.0`. Use a full repository checkout for
the examples that need the parent collection or their own Go modules.

For automatic setup, see [named keys, pairing and renewable Warden tokens](management/README.md#automatic-setup). These features postdate `connect/v0.1.0`.

See [service profiles and offline generation](PROVIDERS.md) for the read-only operational adapters, their access requirements and test commands.

Try the [three-provider control surface](examples/control/README.md) for an editable Torque task queue, Reporting daily costs and Cerberus resource status. It runs locally with sample data or explicit provider profiles.

Run these commands from this directory. They use disposable Reporting, Torque and Cerberus HTTP fixtures. Each CLI invocation starts with fresh fixture data.

```sh
go run ./cmd/connect inspect
go run ./cmd/connect -limit 2 walk torque.tasks
go run ./cmd/connect -id DEMO-42 read torque.tasks
go run ./cmd/connect -from 2026-12-15 read reporting.queries.q_llm_cost_daily
go run ./cmd/connect -ttl 30s -swr 10s -stale 2m serve
```

Open [the local browser](http://127.0.0.1:8742). If a previous demo is running, pass `-port 0` before `serve` for a new port. Run a query twice to see the cache. Select the first column to inspect a record. In **Tasks**, **Rename** calls the update endpoint and **Transition** calls its own service operation. The fixture simplifies the legal status transitions. **Schema** and **Go client** show the source definition and generated code.

The browser is a disposable development aid with no user sign-in. Use it on a trusted machine with suitable data. Its table is a bounded preview. Use the typed client for decimal and large integer precision and the CLI for pagination.

## Discover and provision a connection

For app startup, see [automatic setup, one-time pairing and recovery](management/README.md#automatic-setup).

For the approved private homelab setup, use a named provider key per caller and installation. The app supplies the trusted private HTTPS base including any path prefix. Connect sends the bearer directly to that provider. Access works without an issuer, Registry, MCP gateway or an agent. Warden and other existing integrations can still supply configured transports. External providers keep their own authentication requirements.

**Standalone proof** — from the SDK root, run the following to exercise real Substrate identity, its one-use code exchange and the shared secrets library against disposable Torque-compatible task operations.

```sh
(cd examples/standalone && go test -count=1 -race ./...)
```

The [proof](examples/standalone/standalone_test.go) simulates the destination's owner browser session and verifies the named key at the provider. It reads, renames, transitions and restores a task, repeats in a fresh consumer process, rotates credentials with an overlap and exercises revocation. Only test traffic uses numeric loopback. The actual Tachyon v2 deployment and live Torque provider still need their own integration proof.

### Pair or supply a provider key

1. In the destination browser session, create a named connection using the provider's `POST /api/identity/pairing-codes`. The provider maps the trusted read/write choice to its operations. The consumer backend calls `cfg.Pair(ctx, code, save)` against the configured mount's `POST /api/pair`. The host binds setup to the initiating session and exact destination. The code is single-use. A conventional provider key can also be supplied directly to the host's store.
2. Set `Config.LocalKeyRef` to a fresh credential reference. Supply `Config.KeySource` for the app's secret store. The save callback receives the destination, reference and key reader. Persist the secret only in the host's backend. Without a `KeySource`, `LocalKeyRef` names the environment variable holding a private key file path, and `profiles.WriteKeyFile` is a ready save callback that replaces that file atomically with mode 0600. A failed store returns `profiles.ErrKeyStorage` and the provider-issued ID for revocation. Never use the hub bearer, a Warden parent or an owner session as the app key.
3. Register the trusted target and activate it through [management](management/README.md). The Torque local-key binding exposes task reads, rename and transition. The provider authorizes each request. A successful read probe alone cannot verify write access. Other adapters retain their declared operations.
4. To replace a credential in place, for example after the provider rotates it with an overlap or after re-pairing, stage the new key on the connection with `StageKey` (or `POST /connections/{name}/key`), then test and activate it. Activation verifies the staged key at the provider before it replaces the stored credential through the target's `KeyWriter` (`profiles.WriteKeyFile` by default for key files). A refused key leaves the stored key, the binding and a restart on the last working key. To re-pair into the same reference, pass a save callback that calls `StageKey`. Alternatively, register the replacement under a fresh target alias and secret reference. Deactivate a connection on known revocation. A provider denial drops cached queries for that source. Without a revocation notification, a cached read can last until refresh. Use `ttl: "0s"` where every call must reach the provider.

The standalone file-backed example uses the name of an environment variable containing a private key file path when no secret-store callback is configured. Use a distinct provider-issued key in a file with owner-only permissions. The following developer check assumes the environment and credential already exist. Browser setup belongs in the host.

```sh
go run ./cmd/connect -url-env TORQUE_URL discover
go run ./cmd/connect -config examples/profiles/torque-local.json test torque.tasks
```

`discover` makes one anonymous request to `.well-known/service.json` under the supplied base path. It reports `advertised` with Manifold service metadata, `not_found` for HTTP 404, or `html` for an HTML fallback. Other HTTP errors, redirects, invalid descriptors and documents over 1 MiB fail. Advertised links and scope defaults are informational. Connect always uses the endpoint supplied by the app. When a service publishes a descriptor, `-audience NAME` on a profile requires the advertised audience on every open before sending a bearer. This is a configuration check. The app still chooses which hosts it trusts.

Explicit adapters work independently of public discovery. For Reporting, set `REPORTING_URL` to a reachable service base and supply `REPORTING_TOKEN` through the environment. List the catalog before choosing the queries or tables the app needs.

```sh
go run ./cmd/connect -provider reporting -url-env REPORTING_URL \
  -bearer-env REPORTING_TOKEN inspect
go run ./cmd/connect -provider reporting -url-env REPORTING_URL \
  -bearer-env REPORTING_TOKEN -sources reporting.queries.q_llm_cost_daily \
  -ttl 5m -swr 30s -stale 15m provision dashboards.json
```

`provision` opens a new binding and probes each selected source with a one-row limit. Providers without a limit argument may return more data before local truncation. The command prints only provider and source IDs on success. Reporting requires an explicit selection during provisioning. Use commas for multiple IDs. The private file stores variable names, adapter settings and source selections. Configure either `bearer_env` for a token or `bearer_file_env` for an environment variable holding a local token file path. Keep the variables available at runtime.

The destination directory must exist. Creation is exclusive. Pass `-replace` for an atomic replacement after validation. Failed probes leave the previous file in place. An external change to the referenced environment or token file is independent of this safeguard.

For PostgreSQL, set `CONNECT_DATABASE_URL` to the DSN. For GraphQL and OpenAPI, choose the operations in a template and set its endpoint variable. Templates can also supply cache settings, which take precedence over CLI defaults. A local OpenAPI specification stays in place and its relative path is adjusted for the destination profile.

```sh
go run ./cmd/connect -provider postgres -url-env CONNECT_DATABASE_URL \
  -relation public.devices provision devices.json
go run ./cmd/connect -config examples/profiles/graphql.json provision tasks.json
go run ./cmd/connect -config examples/profiles/openapi.json provision inventory.json
```

### Lifecycle verified

`TestConnectionLifecycle` in [examples/standalone/lifecycle_test.go](examples/standalone/lifecycle_test.go) runs two independent Substrate apps in one process. A is the consumer, with Connect management behind its own owner session. B is the provider, with real Substrate identity from hollis-labs/substrate v0.2.0, which adds key rotation and revokes JWTs minted from a revoked key. Each step is a subtest and depends on the previous one.

| Step | Subtest | What it checks |
|---|---|---|
| a. First install | `a_first_install` | A pairs with B through a one-use code. The key exists only in A's 0600 file named by `LocalKeyRef`, not in settings or either database. A read and a reversible write succeed. B attributes both to `key:<id>` with the paired name. |
| b. Restart | `b_restart` | A new `Service` over the same settings file restores the connection without re-pairing and keeps working. |
| c. Rotation | `c_rotation` | B rotates the key with an overlap. Both keys work inside it. A stages, tests and activates the successor, which atomically replaces the key file (new inode). After the overlap only the successor works, and A keeps working, also after a restart. |
| d. Failed replacement | `d_failed_replacement` | Empty and malformed keys are refused at staging. A key B never issued and the retired predecessor fail test and activation. The binding, the key file and a restart stay on the last working key. |
| e. Explicit revoke | `e_explicit_revoke` | After B revokes A's key, A's next read, cached read and write fail with `connect.ErrDenied` wrapping HTTP 401. Every request A sent presented only the revoked key. A restart leaves `restore_pending` with `provider_denied` and no binding. A JWT minted from the key before the revoke is refused. This direct-key scenario checks revocation at B. The scoped pairing tests also exercise Connect’s optional `substrate_token` exchange. |
| f. Rollback | `f_rollback` | Re-pairing stages the new key through `StageKey`. Activation makes A work again, also after a restart. |
| g. Two copies | `g_two_copies` | A second copy of A with its own settings and key file pairs under another name. B rotates its key through `POST /api/identity/keys/{id}/rotate`. Revoking the first copy's key leaves the second copy working and attributed to its own key. |

Run it with `(cd examples/standalone && go test -race -count=3 -run TestConnectionLifecycle -v ./...)`. Step c waits about four seconds for a real overlap to end. It uses `identity.Service.RotateKey` because the HTTP route's shortest overlap is one minute. `management/key_test.go` covers the same staging rules against a fixture.

### Manage connections through the API

The [connection management API](management/README.md) lets a host register trusted target profiles and expose setup operations to a GUI or CLI. Users can inspect a target, select sources, adjust cache settings, test a draft and activate it. Apps read through the active registry. The standalone `cmd/connect-admin` host runs the same handler on a private Unix socket for development.

### Live settings in Go

Use `profiles.Discover` and `profiles.Config.Provision` for host setup tooling. Apps with their own settings store can pass a `profiles.Config` directly to a long-lived `profiles.Manager`. Here `bindings` is a zero-value manager owned by the app. The host calls `Apply` at first activation and on settings or credential changes.

```go
cfg, err := profiles.Load(profilePath)
if err != nil { return err }
if _, err = bindings.Apply(ctx, "dashboards", cfg, connect.Policy{}); err != nil {
    return err
}
```

For each request, resolve sources inside the callback so they stay bound to one identity until the request finishes.

```go
return bindings.Use("dashboards", func(reg *connect.Registry) error {
    source, err := reg.Lookup(costs.SourceID)
    if err != nil { return err }
    client, err := costs.New(source)
    if err != nil { return err }
    page, err := client.List(ctx, connect.Query{Limit: 50}, false)
    if err != nil { return err }
    return render(page)
})
```

A failed update leaves the last working binding and cache active. A successful update gets a separate cache. `bindings.Remove("dashboards")` disables new calls while in-flight callbacks finish. Call `bindings.Close()` at app shutdown. The host supplies change notifications. The CLI opens a profile once per process.

## Configure a provider

[Example profiles](examples/profiles/) contain variable names and operation selections. Only load profiles and API specifications you trust. Put the endpoint and optional bearer credential in the referenced environment variables. The SDK resolves these once when opening a profile. Reopen to rotate credentials or change identity. Bearer profiles require HTTPS or a numeric loopback address. Redirects are disabled. Legacy bearer profiles remain read-only. The local-key Torque profile enables live edits, including in the disposable browser. Use that browser only with suitable development targets.

```sh
go run ./cmd/connect -config examples/profiles/torque-hub.json test torque.tasks
go run ./cmd/connect -config examples/profiles/torque-hub.json -id "$TASK_ID" read torque.tasks
go run ./cmd/connect -config examples/profiles/reporting.json inspect
go run ./cmd/connect -config examples/profiles/reporting.json test reporting.queries.q_llm_cost_daily
go run ./cmd/connect -config examples/profiles/postgres.json -limit 20 walk postgres.public.devices
go run ./cmd/connect -config examples/profiles/graphql.json generate graphql.tasks
go run ./cmd/connect -config examples/profiles/openapi.json generate rest.devices
```

The `test` command performs a bounded read and prints freshness metadata without rows. `walk` emits each page as one JSON line. A failed walk can have already emitted pages. Check the exit status. The default page budget is 10. Use `-pages` to adjust it and `-cursor` to resume. A truncated response without a cursor, a repeated cursor or an exhausted budget returns an error.

| Provider | Selected operation | SDK write support |
|---|---|---|
| Reporting | Discover tables and queries, skip PII-marked entries, support available date filters and row limits | Reads only. Queued ingest has separate receipt semantics. |
| Torque | Task list with opaque cursor and exact GET by ID, both using the same four-field projection | Explicit editable binding for title and status. The provider decides which transitions are legal. |
| [Cerberus](cerberus/README.md) | Cached `cerberus.hosts` and `cerberus.resources` inventory with exact lookups. Generated operation catalog for the provider API. | Projections are read-only. Backends can select individual JSON operations, including conditional writes. |
| PostgreSQL | Inspect one table or view. A single integer primary key enables ordered keyset pagination. Other relations provide bounded previews. | `PostgresTable` permits explicitly mapped text edits by integer key. Use only for app-owned data where direct updates are valid. No general SQL endpoint. |
| GraphQL | Inspect a selected root list or a connection with `first`, `after`, `nodes` and `pageInfo`. Select scalar or enum fields. | `wire.Graph.Mutations` maps a named mutation taking an ID and one string argument and returning the selected object. Partial GraphQL errors fail the operation. |
| REST | Load a local OpenAPI 3 JSON or YAML file with internal references. Select a static GET returning a JSON array or a named array envelope. Optional `limit`, `cursor` and top-level next token. | Use a provider SDK for bespoke operations. The spec supplies metadata and the connection supplies the actual base URL. |
| Existing Go client | `BindClient[T]` adapts typed list and action functions. `Bind` accepts raw JSON operations. | Publish only deliberate actions and map them to provider calls. |

The older [Torque hub profile](examples/profiles/torque-hub.json) is a read-only compatibility example. It takes `TORQUE_URL` and `TORQUE_API_TOKEN`. Use `connect.Query{ID: taskID}` or `-id` for exact task lookup. It cannot be combined with a cursor. List and detail queries share invalidation after a mutation. The generated `examples/tasks` client requires an editable SDK binding. Generate from the hub profile for a read-only client.

The optional `sources` array restricts a profile to selected source IDs. Profile settings override caller defaults. Keep a separate registry for each account or deployment. An application with its own transports can pass a configured `*http.Client` directly to the adapters.

## Generate and maintain clients

```sh
go run ./cmd/connect catalog > catalog.json
go run ./cmd/connect -catalog catalog.json generate torque.tasks
go run ./cmd/connect diff catalog.json
```

`catalog` emits a portable `manifold.connect/v1` snapshot. `-catalog` enables offline inspection, generation and comparison. `diff` prints structured changes and exits nonzero on incompatible changes. For a real provider, pass its `-config` when capturing a catalog and when comparing against the saved baseline.

Generated clients embed the selected operation contract. `New` checks it before use. Additional columns and label changes are compatible. Removing a required operation, changing a selected column type, widening nullability or restricting action choices can break a consumer. The runtime projects declared top-level fields before caching or returning records. Explicit nullable and optional fields are handled separately. Nested JSON is opaque. Use a purpose-built projection for sensitive nested data.

Regenerate each example in its own package. Review changes before adopting a new snapshot.

```sh
go run ./cmd/connect generate reporting.queries.q_llm_cost_daily > examples/costs/client.go
go run ./cmd/connect generate torque.tasks > examples/tasks/client.go
go run ./cmd/connect generate cerberus.resources > examples/resources/client.go
```

## Application composition

```go
conn, err := profiles.Open(ctx, profilePath, connect.Policy{TTL: time.Minute})
if err != nil { return err }
defer conn.Close() // keep open for the lifetime of the consumer
source, err := conn.Lookup(costs.SourceID)
if err != nil { return err }
client, err := costs.New(source)
if err != nil { return err }
page, err := client.List(ctx, connect.Query{Limit: 50}, false)
```

Here `costs` is the generated [daily costs client](examples/costs/client.go). For a Surface host, pass `conn.Registry` to [the example module constructor](examples/surface/costs.go). Its test runs with Surface v0.34.1's module harness. The module exposes `GET /api/m/costs/source` and `GET /api/m/costs/daily`. The host owns the connection lifetime. The SDK has no dependency on Surface.

For design review, decide how a module contributes its source descriptor and allowed actions to a widget. Store the connection alias, source ID and operation selection in application composition. Keep endpoint and credential values out of portable layouts. No production manifest generator or Studio component was changed.

## Runtime behavior

* Each source owns a bounded memory cache. The CLI uses 32 entries per source. The SDK defaults to 128. A zero TTL disables retention. Query bounds and continuation tokens participate in cache keys.
* `fresh` is a provider read, `cached` is within TTL, `refreshing` serves a previous result during background refresh, and `stale` indicates a temporary outage. Background refresh and outage fallback have independent windows measured from TTL expiry. Both are opt-in in the SDK. The CLI defaults to a two-minute outage window.
* Concurrent readers share work. Cancelling a waiter leaves the provider call available for other waiters. The default per-source concurrency is eight. The default call budget is 15 seconds. Only transient read failures use optional exponential backoff. Provider callbacks must respect cancellation.
* Writes run once and invalidate their source even if the result is ambiguous. Verify the provider state before repeating a failed write. An earlier read cannot refill a retired cache entry. No cross-source consistency guarantee is implied.
* `Registry.NewEvents` binds provider topics to one or more source IDs. Use `Events.Publish` for trusted bus events or `Events.Webhook` with a provider-specific verifier that checks the original bytes and extracts an authenticated event ID and topic. Mount the returned handler in the owning app. There is no default public webhook listener. `Subscribe(ctx)` coalesces wake-ups for slow consumers. Re-read bound data after a wake-up. Deduplication is in memory, bounded to 4,096 delivery IDs for ten minutes.

## Verification and scope

```sh
(cd examples/standalone && go test -race ./... && go vet ./...)
go test -race ./...
go vet ./...
(cd examples/surface && go test -race ./... && go vet ./...)
sh verify-postgres.sh
```

The optional Surface example follows its SDK's Go 1.26.12 pin. The PostgreSQL script needs `initdb`, `pg_ctl` and `psql`. It creates a disposable socket-only local cluster, runs read and pagination checks, compiles a client, exercises a temporary-table edit and shuts down the cluster.

This isolated project covers the initial POC (CW-20261217-0018), core (CW-20261217-0020) and connection setup (CW-20261217-0026). Tests use local fixtures, a local GraphQL execution engine and disposable PostgreSQL. The separate live validation in CW-20261217-0024 exercised authenticated Torque reads, pagination, edits and cache invalidation on a dedicated task. Reporting was read through its loopback HTTP API on a private host with a temporary SSH transport and a read-only dashboard credential. The daily cost client and isolated Surface module both received live data. The dashboard query key identifies grouping dimensions within a day. Include the day when distinguishing rows across dates. No remote credentials are needed for the local suite. Published package paths, direct routing to Reporting from a developer machine, persistent or shared cache storage, durable event delivery, production browser pairing UI and Studio integration remain outside this build.

On 2026-12-17 the Torque hub returned HTML at the discovery path and supported explicit authenticated provisioning. Reporting returned 404 for discovery and 200 for local health on that private host at `127.0.0.1:8996`. The tailnet shared-services host routed `/pipeline/*` only in its shared-services block. `/reporting/healthz` returned 404. Provisioning and live activation of the daily cost query passed using a temporary SSH transport with the dashboard key on that host. No SSH transport is installed by Connect.
