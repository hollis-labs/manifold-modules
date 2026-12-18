# Build and operate a Manifold Connect integration

Use this runbook to connect a Manifold app to a service or database. It covers **Connect v0.1.0** and the optional **Connections module in manifold-modules v0.6.0**. The SDK and the module ship separately. The SDK runs in the app backend. The app controls who can use it.

| I want to… | Start here |
|---|---|
| Try the CLI or dashboard without credentials | [Build and explore](#build-and-explore) |
| Add a new API and generate a working Go client | [Build a client from OpenAPI](#build-a-client-from-openapi) |
| Connect to an existing service or database | [Choose a source](#choose-a-source) and [configure a destination](#configure-a-destination) |
| Add setup screens or automate installation | [Manage connections in a Manifold app](#manage-connections-in-a-manifold-app) |
| Integrate a provider with its own SDK, writes or callbacks | [Extend the SDK](#extend-the-sdk) |
| Change a contract, rotate keys or diagnose a failure | [Verify and operate](#verify-and-operate) |

## Build and explore

Use a full checkout for the browser example and the nested test modules. The SDK declares Go 1.25 and selects the Go 1.26.12 toolchain. Use Go 1.26.12 for the full checkout. The browser build also needs Node.js, npm and access to the Surface packages. The collection CI uses Node 24.

```sh
git clone --branch connect/v0.1.0 https://github.com/hollis-labs/manifold-modules.git
cd manifold-modules/connect
```

Start in `connect/` for all commands below unless marked otherwise. Keep flags before the command. The examples use a POSIX shell. Keep the first terminal open so `$lab` continues to point to your temporary build directory.

```sh
umask 077
lab=$(mktemp -d)
go build -o "$lab/connect" ./cmd/connect
go build -o "$lab/connect-admin" ./cmd/connect-admin
"$lab/connect" inspect
"$lab/connect" -id DEMO-42 read torque.tasks
"$lab/connect" test cerberus.resources
"$lab/connect" test reporting.queries.q_llm_cost_daily
```

With no profile, these commands use disposable HTTP fixtures. Expect a sample task and two successful read probes. `test` reports freshness without printing records. `read` prints rows. Each CLI invocation starts a new process with an empty cache.

For a quick schema browser run `"$lab/connect" serve` and open the printed loopback URL. For the [multi-provider example](examples/control/README.md), run the following, then stop it with Ctrl-C when done.

```sh
node examples/control/build.mjs
go build -o "$lab/control" ./examples/control
"$lab/control" -port 0
```

Look for **Sample data**. Try a task edit, open the daily spend breakdown and inspect a resource. **Connections** in this example adjusts cache lifetimes. The reusable [Connections module](../modules/connections/README.md) handles pairing and replacement in an app. Both development browsers are for trusted local use and have no user sign-in.

## Choose a source

A **profile** describes how the backend reaches one provider. A **source** is a specific data operation with a stable ID, row shape, query options and explicit actions. One profile can expose several sources. Use one binding per account and installation.

| Provider | Where to start | Current scope |
|---|---|---|
| Torque | [Local-key profile](examples/profiles/torque-local.json) · [Go client](examples/tasks/client.go) | `torque.tasks` lists by cursor or fetches one ID. Local-key bindings expose rename and transition. The provider checks permissions and valid transitions. |
| Shared Reporting | [Profile](examples/profiles/reporting.json) · [Go client](examples/costs/client.go) | The HTTP adapter discovers non-PII tables and queries. `reporting.queries.q_llm_cost_daily` reads model spend. Include the day when grouping across dates. No ingest. |
| Cerberus | [Profile](examples/profiles/cerberus.json) · [Go client](examples/resources/client.go) | `cerberus.resources` reads a bounded inventory or status by ID. No lifecycle actions, logs or executable paths. |
| PostgreSQL | [Profile](examples/profiles/postgres.json) | `postgres.public.devices` illustrates one table or view. A single integer primary key enables keyset pagination. Use a restricted DSN. |
| GraphQL | [Profile](examples/profiles/graphql.json) | `graphql.tasks` selects a root and scalar or enum fields. Introspection must be available. Supports lists and Relay-style connections. |
| REST | [Profile](examples/profiles/openapi.json) · [Spec](examples/profiles/devices.yaml) | `rest.devices` illustrates an OpenAPI 3 GET with an array envelope and optional cursor. |
| Existing provider client | [Typed adapter](sdk.go) | Map the provider's generated or hand-written Go client to explicit list and action functions. |

Prefer the service API when it owns validation, audit or workflow transitions. Use PostgreSQL directly for approved relations where those semantics are unnecessary. The three-panel example only accepts Torque, Reporting and Cerberus. Other sources work through the CLI and SDK. A new source needs an app view if you want it on a dashboard.

## Build a client from OpenAPI

This exercise builds an independent consumer against the published SDK. It uses the `lab` directory and CLI from [Build and explore](#build-and-explore). No real provider or keys are needed.

### 1. Serve one example resource

In a second terminal with Python 3, run the following. Serve only the new temporary directory. Leave this terminal open until the exercise ends.

```sh
www=$(mktemp -d)
printf '%s\n' '{"items":[{"id":7,"name":"Atlas"}],"next":null}' > "$www/devices"
python3 -m http.server 18764 --bind 127.0.0.1 --directory "$www"
```

### 2. Select and probe the operation

Back in the first terminal, review [devices.yaml](examples/profiles/devices.yaml). The GET operation ID is `devices`. The profile maps `items` to rows and `next` to the next cursor. Only the host supplies the base URL. The OpenAPI adapter accepts a local JSON or YAML spec with internal references.

```sh
export DEVICES_URL=http://127.0.0.1:18764
mkdir -p "$lab/app/internal/devices"
cp examples/profiles/devices.yaml examples/profiles/openapi.json "$lab/app/"
"$lab/connect" -config "$lab/app/openapi.json" inspect
"$lab/connect" -config "$lab/app/openapi.json" -ttl 1m provision "$lab/app/inventory.json"
"$lab/connect" -config "$lab/app/inventory.json" test rest.devices
```

Expect `rest.devices` and a successful probe. `provision` makes a fresh read of each selected source before publishing a profile. It records the selections and retains a relative path to the spec. Keep the spec with the profile when packaging the app. Existing profiles require an explicit `-replace` after review.

### 3. Generate and use a typed client

Save a catalog first so later builds can generate without a live provider. The generated package is named `client`. Give each operation its own directory and import alias.

```sh
"$lab/connect" -config "$lab/app/inventory.json" catalog > "$lab/app/catalog.json"
"$lab/connect" -catalog "$lab/app/catalog.json" generate rest.devices \
  > "$lab/app/internal/devices/client.go"
(
  cd "$lab/app" || exit 1
  go mod init example.com/control
  go get github.com/hollis-labs/manifold-modules/connect@v0.1.0
)
```

Save the following as `$lab/app/main.go`. For an existing app, generate into its own package, use its module path in the `devices` import and skip `go mod init`.

```go
package main

import (
    "context"
    "fmt"
    "log"

    devices "example.com/control/internal/devices"
    "github.com/hollis-labs/manifold-modules/connect"
    "github.com/hollis-labs/manifold-modules/connect/profiles"
)

func main() {
    if err := run(context.Background()); err != nil {
        log.Fatal(err)
    }
}

func run(ctx context.Context) error {
    conn, err := profiles.Open(ctx, "inventory.json", connect.Policy{})
    if err != nil { return err }
    defer conn.Close()
    src, err := conn.Lookup(devices.SourceID)
    if err != nil { return err }
    client, err := devices.New(src)
    if err != nil { return err }
    for _, refresh := range []bool{false, false, true} {
        page, err := client.List(ctx, connect.Query{Limit: 10}, refresh)
        if err != nil { return err }
        fmt.Println(page.State, len(page.Rows))
    }
    return nil
}
```

```sh
(
  cd "$lab/app" || exit 1
  go fmt ./...
  go mod tidy
  go run .
)
```

Expect `fresh 1`, `cached 1`, then `fresh 1`. The middle call reused the first response. The final call requested a refresh. Leave the Python server running for the optional management exercise, then stop it with Ctrl-C. In a real app, open once at startup, pass request contexts into reads and close at shutdown. For dynamic browsing use `src.Describe()` and `src.Read(ctx, query, refresh)` in place of a generated client.

To repeat with your API, replace the spec, path, envelope names and URL variable. Select a static GET with an HTTP 200 JSON response. Inspect the resulting ID and fields before generating. Review any nested JSON separately because the projection only filters top-level fields.

## Configure a destination

Start with a trusted [example profile](examples/profiles/). Keep configuration and secrets outside the app's public assets and source tree. Pick one named credential per provider and app installation. Use HTTPS with the exact mount prefix. For GraphQL, supply the full query endpoint. For PostgreSQL, use a DSN. Each field below names a host environment variable.

| Field | Value supplied by the host |
|---|---|
| `url_env` | The URL or DSN. A DSN may itself contain credentials. |
| `local_key_ref` | Path to a dedicated owner-only key file, or a reference resolved by the host's `KeySource`. Supports staging and pairing where the provider offers them. |
| `bearer_file_env` | Path to an existing bearer file, for providers using a conventional static bearer. |
| `bearer_env` | A bearer injected by the host. Avoid passing secret values on the command line. |

For example, this profile selects one read-only operation. The environment variables hold the HTTPS base and the path to the private key file. The JSON can be reviewed without exposing either value.

```json
{
  "version": "manifold.connect/v1",
  "provider": "cerberus",
  "url_env": "CERBERUS_URL",
  "local_key_ref": "CERBERUS_KEY_FILE",
  "sources": ["cerberus.resources"],
  "ttl": "30s"
}
```

Select at most one HTTP credential field. Keep a file-backed key in a private directory with file mode `0600`. For a custom secret store, implement both `KeySource` and `KeyWriter` for replacement. A provider that uses OAuth or another handshake needs a host implementation or existing client that supplies its authenticated transport. The generic profile never runs an arbitrary login flow.

### Verify and provision a service

The operator supplies `CERBERUS_URL` and `CERBERUS_KEY_FILE` through the host environment. Use a provider key with `cerberus.read`. An optional `discover` request only checks `.well-known/service.json`. If it returns HTML or 404, use a known adapter against the verified base. Setting `audience` makes a matching advertisement mandatory.

```sh
"$lab/connect" -url-env CERBERUS_URL discover
"$lab/connect" -config examples/profiles/cerberus.json inspect
"$lab/connect" -config examples/profiles/cerberus.json provision "$lab/cerberus.json"
"$lab/connect" -config "$lab/cerberus.json" test cerberus.resources
```

`provision` verifies access and writes a profile. The provider or its owner issues credentials separately. To keep the binding, use an app-private destination directory that already exists instead of `$lab`. For a local control surface, pass one `-profile` per enabled provider.

```sh
mkdir -p "$lab/settings"
"$lab/control" -port 0 -settings "$lab/settings" -profile "$lab/cerberus.json"
```

Expect **Live profiles** and only the configured panel. Supplying a profile disables every fixture. Settings persist in this directory. Keep a different settings directory for each installation. Restart this example after adding a profile. Never use a live task as a write test without an approved disposable record.

### Provider recipes

Run the relevant commands below after configuring their environment variables. Each example uses its own credential.

- **Torque.** Supply `TORQUE_URL` and `TACHYON_TORQUE_KEY_FILE` for the local-key profile. Choose `torque.read` for reads and add `torque.write` for authorized task edits. The local-key adapter advertises write actions before the provider checks them. To hide edits entirely, use a read-only token and a bearer-file profile without `local_key_ref`. Generate the client against that read-only contract.
- **Reporting.** Supply `REPORTING_URL` and a private file path in `REPORTING_KEY_FILE`. Request `reporting.read` for the HTTP API. A provider using static `auth.api_keys` needs an operator to install the named key's hash and reload the service if required. Verify the authenticated catalog even when health succeeds. Select only the queries the app needs.
- **GraphQL.** Set `GRAPHQL_URL`, choose the exact root and fields in the template and add a credential reference if needed. Inspect the result before selecting `graphql.tasks`.
- **PostgreSQL.** Set `CONNECT_DATABASE_URL` for a least-privilege role. Replace `public.devices` with an approved relation. Use a view to limit columns where appropriate.

```sh
"$lab/connect" -config examples/profiles/torque-local.json test torque.tasks
"$lab/connect" -provider reporting -url-env REPORTING_URL \
  -local-key-ref REPORTING_KEY_FILE inspect
"$lab/connect" -config examples/profiles/reporting.json \
  -local-key-ref REPORTING_KEY_FILE provision "$lab/reporting.json"
"$lab/connect" -config "$lab/reporting.json" test reporting.queries.q_llm_cost_daily
"$lab/connect" -config examples/profiles/graphql.json inspect
"$lab/connect" -provider postgres -url-env CONNECT_DATABASE_URL \
  -relation public.devices provision "$lab/devices.json"
```

The Reporting command overrides the template's `bearer_env` with a file reference. Once provisioned, the saved profile uses that reference. For a catalog with many operations, use `inspect` first, then narrow it with `-sources id1,id2` before provisioning.

## Manage connections in a Manifold app

Use `profiles.Open` for a fixed profile. For owner-managed settings, give one `management.Service` per app instance the trusted profiles. A **target** is the host's name for a profile, such as `inventory`. A **connection** is the app's stable alias, such as `devices`. A connection selects a target, sources and cache policy. Draft changes leave the active binding available until activation succeeds.

### Host setup

Add `github.com/hollis-labs/manifold-modules/connect@v0.1.0` to the app. Select `connections` from the [collection](../README.md#connect-to-remote-providers) for the optional GUI. Its import is `github.com/hollis-labs/manifold-modules/modules/connections`. The management package is `github.com/hollis-labs/manifold-modules/connect/management`. In the consuming app, run `go get github.com/hollis-labs/manifold-modules/modules/connections@v0.6.0` for the Go side of the screen. Follow the app’s normal module selection and frontend build steps to include its UI. Mount the backend before serving, then close the service after the host stops accepting requests.

```go
cfg, err := profiles.Load(profilePath)
if err != nil { return err }
targets := map[string]profiles.Config{"inventory": cfg}
svc, err := management.Open(ctx, targets, connect.Policy{TTL: time.Minute},
    management.FileStore(settingsPath))
if err != nil { return err }
connections.Mount(connections.Backend{Manage: svc.Handler()})
```

Use one live manager per settings file. Keep the target mapping stable across restarts. Give a different destination or account a new target alias. Protect direct administration endpoints with the app's access controls. The [Connections module](../modules/connections/README.md) documents its owner and admin checks.

### Choose a setup path

- **Pair in the GUI.** Register a local-key target first. At a provider supporting the pairing contract, create a one-time code. In **Connections → Pair a provider**, name the connection, choose the target and enter the code. Select **Test**, then **Activate**. Stage a replacement key on an existing connection with **Stage key**. Re-test after each change.
- **Use the API.** For a preconfigured profile, create a draft with `PUT /connections/devices`. Send the plan below. Use the quoted revision as `If-Match` on `POST /connections/devices/test` and then `POST /connections/devices/activate`. Test preserves the revision. Fetch the latest state before editing. The [management API](management/README.md#http-contract) lists all endpoints relative to the host's management mount.
- **Use the CLI locally.** Run `"$lab/connect-admin" -target inventory="$lab/app/inventory.json" -state "$lab/state.json"` with the device server running and `DEVICES_URL` set. Use the private socket and commands below from another terminal. Stop the admin host with Ctrl-C when finished. This process manages its own bindings. To update a deployed app, call that app’s management API.

Replace `SOCK` with the printed socket path. This example requires curl and jq. Use a new state path for a fresh exercise. A repeat against saved state needs the existing revision. Read it with `GET /connections/devices` before updating the plan.

```sh
SOCK=/tmp/connect-admin-EXAMPLE/admin.sock
connect_admin_request() {
  curl -fsS --unix-socket "$SOCK" --noproxy '*' "$@"
}
url=http://localhost/connections/devices
plan='{"target":"inventory","sources":["rest.devices"],"ttl":"30s",
  "stale_while_revalidate":"10s","stale_if_error":"2m","retries":1,"max_concurrent":4}'
draft=$(connect_admin_request -X PUT "$url" -H 'Content-Type: application/json' -d "$plan")
match="If-Match: $(printf '%s' "$draft" | jq -c '.revision')"
connect_admin_request -X POST -H "$match" "$url/test" &&
  connect_admin_request -X POST -H "$match" "$url/activate"
connect_admin_request "$url"
```

Look for `active.sources` containing `rest.devices` and the effective TTL. The [full API walkthrough](management/README.md#run-locally) also covers discovery and catalog inspection.

Use the active binding inside each app request. Keep generated clients inside the callback so rotation can safely retire old bindings. Here `render` is the host's response function.

```go
return svc.Use("devices", func(reg *connect.Registry) error {
    src, err := reg.Lookup(devices.SourceID)
    if err != nil { return err }
    client, err := devices.New(src)
    if err != nil { return err }
    page, err := client.List(ctx, connect.Query{Limit: 25}, false)
    if err != nil { return err }
    return render(page)
})
```

### Tune cache behavior

The draft overrides the profile, which overrides host defaults. Cache entries belong to a source and query in memory. The settings store persists the last activation and draft. Restarts start with empty data caches.

| State | What the app is showing |
|---|---|
| `fresh` | A provider response. |
| `cached` | A saved response still within its TTL. |
| `refreshing` | The last response while a background read runs. |
| `stale` | A saved response during a transient provider failure. Display its `as_of` time. |

Both stale windows start at TTL expiry. Set `ttl` to `0s` to disable retention. A forced refresh bypasses the fresh-cache shortcut but can still return a stale fallback. Require `fresh` when checking state before a write. Bound concurrency and retry only transient reads. A provider denial clears the source cache once received. Until the next provider call, cached data may still be visible after revocation.

## Extend the SDK

### Add a provider with its own client

Start with the smallest user operation, for example listing jobs with status. If a supported profile can express it, follow the OpenAPI exercise or adapt a template. For an existing SDK, put the translation in the consuming app first. The following adapter accepts a function that calls the provider and returns only the public fields.

```go
type Job struct {
    ID     string `json:"id"`
    Status string `json:"status"`
}

func jobsSource(list func(context.Context, connect.Query) (connect.Page[Job], error)) (*connect.Source, error) {
    d := connect.Descriptor{
        ID: "builds.jobs", Label: "Jobs", Key: []string{"id"},
        Columns: []connect.Column{
            {Name: "id", Type: "text"},
            {Name: "status", Type: "text"},
        },
    }
    return connect.BindClient(d, connect.Policy{TTL: 30 * time.Second},
        connect.ClientOps[Job]{List: list})
}
```

1. Implement `list` with the provider SDK. Honor context cancellation and `q.Limit`. For cursor support set `Descriptor.Cursor`, pass through `q.Cursor` and return `NextCursor`. Mark incomplete results `Truncated` even when there is no cursor. Only advertise `id` filtering if the adapter can verify the returned identity.
2. Distinguish missing fields (`Optional`) from explicit nulls (`Nullable`). Keep sensitive data out of the row type. Map denials to `connect.ErrDenied`, transient outages to `connect.ErrUnavailable` and shape mismatches to `connect.ErrSchema`.
3. Register the result with `connect.NewRegistry(source)` and use `reg.Lookup("builds.jobs")`. For a typed client, pass `source.Describe()` to `connect.Generate`. For raw HTTP JSON, see [the Cerberus adapter](cerberus.go) and [its tests](cerberus_test.go).
4. To ship a new built-in provider through profiles, register validation and construction in [profiles/config.go](profiles/config.go), update [CLI setup](cmd/connect/setup.go), add a secret-free template and test a disposable provider. A Go binding alone does not add a provider to the CLI or a card to the control example.

### Add a deliberate write

Declare each `connect.Action` with its ID, field and allowed options where applicable. Implement `ClientOps.Apply` or a raw `Apply` callback. Keep verbs distinct, as in [Torque](providers.go). The GraphQL and PostgreSQL JSON profiles expose reads. In Go, `wire.Graph.Mutations` maps a named ID-plus-string mutation and `connect.PostgresTable` permits explicitly mapped text edits by integer key.

For verification, capture the initial value on a disposable record. Change it, read it back, check the list and detail caches, restore it and verify again. Connect calls the write once and invalidates that source. After an ambiguous failure, read the provider before deciding whether to retry. Use provider-side conditional writes when conflicting edits matter. Invalidate other affected sources explicitly.

### Handle a callback

Use one event router per binding. Define the topics and affected sources in the host. For a long-lived registry, the following setup takes a provider-specific `verify` function of type `connect.VerifyEvent`.

```go
events, err := reg.NewEvents(map[string][]string{"job.changed": {"builds.jobs"}})
if err != nil { return err }
handler, err := events.Webhook(verify)
if err != nil { return err }
mux.Handle("/hooks/builds", handler)
```

Verify the signature and replay rules against the original bytes. Return a verified `connect.Event{ID: deliveryID, Topic: "job.changed"}`. A valid callback invalidates cached data. Subscribers should re-read after each wake-up. Trusted internal notifications can use `events.Publish`. Rebuild the router when the binding changes.

The [webhook handler](events.go) accepts POST bodies up to 1 MiB. Expect 204 on acceptance or a duplicate, 401 on verification failure and 422 for an invalid event or unknown topic. Deduplication is bounded and in memory. Use a durable queue elsewhere if every delivery must survive a restart.

## Verify and operate

### Before adopting a change

- **Contract.** Save the previous catalog. Run `"$lab/connect" -config "$lab/app/inventory.json" diff "$lab/app/catalog.json"` for the exercise, substituting the current profile and previous snapshot for your app. A breaking diff exits nonzero. Regenerate in a separate directory, review the changes and compile the consumer. A matching catalog cannot detect an undocumented response change. Probe the live endpoint too.
- **Data.** Verify the intended account, empty results, a representative row, pagination and the denied path. `walk` emits one JSON line per page. Check its exit status before treating an export as complete. Pagination stops on a repeated cursor, a truncated page without a cursor or an exhausted budget.
- **Credentials.** Stage a successor during an overlap, test, activate, verify a fresh read and restart the consumer to prove restoration. Then retire the previous key at the provider. A staged key stays in memory until activation. A different destination needs its own target and key.
- **Rollback.** Keep the last working profile, spec and credential reference until validation completes. A failed probe leaves the previous active binding available. If an activated replacement must be reverted, stage and activate a still-valid predecessor or pair again. Deactivate on known revocation.

From `connect/`, run the relevant checks. The standalone and Surface examples are separate modules. The PostgreSQL script needs `initdb`, `pg_ctl` and `psql` on the path and uses a disposable socket-only cluster.

```sh
go test -race ./... && go vet ./...
(cd examples/standalone && go test -race ./... && go vet ./...)
(cd examples/surface && go test -race ./... && go vet ./...)
(cd .. && go test -race ./modules/connections && go vet ./modules/connections)
sh verify-postgres.sh
```

### Diagnose a failure

| Symptom | Next action |
|---|---|
| HTML or 404 from a data operation | Check the base URL and mount prefix. A browser fallback can return 200. Verify the exact API route. |
| Provider 401 or 403 | Check the caller's credential, audience, scope and file permissions. Verify provider acceptance separately from endpoint health. A successful read does not prove write access. |
| `ErrSchema` or client construction fails | Inspect the selected fields, optionality, nullability and actions. Compare the catalog and check the actual response envelope. |
| `412` or `428` on the management API | Fetch the current revision, review concurrent edits and supply the quoted `If-Match`. |
| `restore_pending` | Resolve the missing target, credential or outage. Use **Restore** for the saved activation. Activate only when you intend to promote the draft. |
| `pairing_unsaved` | Revoke the issued credential ID at the provider before pairing again. |
| Settings write failed | Check ownership, space and concurrent writers. If a new key was written before settings failed, verify the stored key before restarting. See [recovery details](management/README.md#restart-and-recovery). |

### Plan the next integration

Record the user action, provider owner, trusted interface, one example response with sensitive values removed, source ID, allowed fields, pagination, requested writes, permission scopes, acceptable age and failure behavior. Identify a disposable test record and rollback steps. Separate what the SDK already supports from what the app still needs to render or operate.
