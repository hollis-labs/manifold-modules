# Connection management API

A **target** is a trusted provider profile registered by the host. A **connection** is an app alias such as `tasks` that selects a target, source IDs and cache settings. A connection has an editable draft and, once activated, a working binding. Its readers keep using the last successful activation while someone edits or tests the draft.

## Automatic setup

A Substrate app can declare targets in its own config block. Call
[StartConnections](../examples/standalone/bootstrap.go) once after boot and
before accepting requests. It decodes the app's `connect` block with
`management.TargetsFromConfig` and calls `management.Bootstrap`. Provide a
`management.FileStore` path inside a private, persistent app directory or an
equivalent store. This example uses an existing dedicated key.

```yaml
config:
  viewer:
    connect:
      records:
        version: manifold.connect/v1
        provider: registry
        url_env: REGISTRY_URL
        local_key_ref: VIEWER_REGISTRY_KEY_FILE
        sources: [registry.records]
        ttl: 30s
        stale_if_error: 0s
```

Here `viewer` is the app name and `records` is both the trusted target and
initial connection alias. Bind the environment variables to the trusted
service mount and a private key path. Use a different path per installation.
Keep credentials and setup codes out of manifests. The target block is
trusted host configuration. Its contents must never come from browser input.

The same flow runs from the SDK root without a UI.

```sh
go run ./cmd/connect-admin -bootstrap -state ./viewer-settings.json \
  -target records=examples/profiles/registry.json
```

The CLI example uses `REGISTRY_KEY_FILE` as declared in that template.
Repeat `-target` for additional providers. Without `-bootstrap` the command
continues to wait for explicit setup of new connections.

### Renewable Warden tokens

Use this mode when the provider already accepts Warden tokens and the
consumer has an enrolled app identity. Have the issuer administrator grant
that app the exact audience and scopes it needs. The provider verifies the
token and enforces its own permissions. For a provider that accepts a
Substrate key, use the dedicated key above or one-time pairing below.

In the example above, replace `local_key_ref` with this block at the same
indentation. The [complete JSON profile](../examples/profiles/registry-warden.json)
works with the same CLI and bootstrap flow.

```yaml
warden:
  url_env: WARDEN_URL
  parent_file_env: APP_PARENT_FILE
  audience: registry
  scopes: [registry.read]
  ttl: 10m
```

1. Set `REGISTRY_URL` and `WARDEN_URL` to the trusted service mounts.
   Both require HTTPS or numeric loopback HTTP. Redirects are disabled.
   If using top-level `audience` to check the service manifest, it must
   match `warden.audience`. Omit it for services without that manifest.
2. Set `APP_PARENT_FILE` to the path of the app's rotating parent credential
   (0600) in a writable private directory on persistent storage. Keep one
   authoritative file per parent. Never copy a spent parent between replicas.
   Several targets for the same issuer can use that file. Reserve the file,
   its `.lock` and its `.inflight` sibling exclusively for the Warden client.
3. Start the app. Activation probes the selected reads. The Warden client
   exchanges and rotates the parent under lock, including during verification.
   Only the short-lived bearer reaches the provider. Connect checks the
   returned audience, exact scopes and expiry. It keeps the bearer in memory
   per binding and shares a renewal among concurrent requests.
4. On failure, check the mounts, grant, clocks and file permissions. Leave
   any in-flight marker intact so Warden can retry an interrupted exchange.
   If the issuer cannot settle the rotation, follow its recovery procedure.
   Reopen the connection after replacing its identity or grant.

The optional nested `ttl` requests a token lifetime in whole seconds. Omit
it for the issuer default. Connect renews on demand before the returned
expiry. The outer `ttl` controls data freshness independently. A cache hit
can return data without contacting the provider. Disable caching and stale
reads for operations that must recheck access on every request. A 401
discards the bearer. Only a bodyless GET can retry once with a fresh token.
A 403 or a failed recovery never permits stale fallback for that read.

For another issuer, assign `profiles.Config.TokenSource` in Go before
calling `management.Bootstrap`. Return `profiles.AccessToken` with an
absolute expiry for the configured mount. Keep the app identity and grant
stable for that binding. The hook owns any exchange, refresh credentials
and issuer-specific policy. Return `connect.ErrUnavailable` only for
transient failures. Other issuer errors become a generic refusal. This
server-only hook cannot be provisioned as JSON. Each target uses one
credential mode.

### One-time pairing

If the provider supports scoped Substrate pairing, enable
`httphost.publish_service` there after reviewing the routes it will expose.
Set the provider's public URL including any path prefix. The provider owner
creates a single-use code for this installation and the exact scopes it needs.
On the consumer, set these additional fields inside the target profile.

```yaml
audience: registry
pair_scopes: [registry.read]
pair_code_file_env: VIEWER_PAIR_CODE_FILE
```

1. Configure the private destination key path, with its directory already
   present. Put the code in a separate mode 0600 file and point
   `VIEWER_PAIR_CODE_FILE` at it. Use a trusted HTTPS mount or numeric loopback
   for development. Keep paths and environment bindings stable during startup.
2. For a new alias with no destination key, Connect checks the audience and
   `pairing.expected_scopes` in the anonymous service manifest. It sends the
   code and expected scopes to `POST /api/pair` on the configured mount only.
   It checks the returned scope set and probes each selected read. Only after
   success does it install the key with mode 0600 and activate the connection.
   Initial installation uses a hard link in the key directory to avoid
   overwriting a concurrently supplied key.
3. Remove the code file after success. Keep the destination key and settings
   file. A pre-existing key always wins, even when the provider rejects it.
   Rotation stays explicit. A configured audience still requires discovery
   on every open. For providers without scoped pairing use a pre-issued key
   and omit the three pairing fields.

### Short-lived tokens between Substrate apps

For a provider with Substrate identity and service discovery, keep
`local_key_ref` and `audience` on the target and add the following block.
It works with either an existing named key or one-time pairing.

```yaml
substrate_token:
  scopes: [registry.read]
  ttl: 5m
```

Connect sends the named key only to `POST /api/token` on that mount and
uses the returned bearer for provider operations. Each requested scope
must be covered by the key. When pairing, request a subset of
`pair_scopes` or the same set. The token's audience and scope set must
match the request exactly. Renewal and 401 handling follow the Warden
rules above. Failure never falls back to sending the key to the data API.
Omit `substrate_token` to continue using a key directly.

### Startup and recovery

- On success, retain the service for the app lifetime. Use `svc.Use(alias, fn)`
  for data and mount `svc.Handler()` behind the app's administrative checks.
  Call `svc.Close()` after draining requests. The GUI can read the existing
  state API. Discovery now also reports `pairing` when advertised.
- A provider outage leaves other aliases usable. Inspect the returned
  `StartupIssue` values even when the top-level error is nil. Invalid host
  configuration or a settings conflict can fail startup. Each initial probe
  has up to 30 seconds, bounded by the caller's context.
- A failed initial read with a supplied credential is retried at next boot
  while `initializing` is true. Editing, staging a key or deactivating cancels
  that retry. Previously active connections restore their last verified plan.
  Pending restores can be retried through the management API.
- `pairing_input` means the local paths or code file need attention. No code
  was submitted. Once the exchange begins, the alias is saved as a draft.
  A failed or interrupted exchange is never automatically replayed. For
  `pairing_failed` or `activation_failed`, check issuance at the provider.
  Inspect any returned credential ID and revoke an unused key before pairing
  again manually. A timeout can leave issuance unknown.
- Startup preserves inactive aliases and edited drafts. Removing a saved
  alias while keeping it declared requests fresh setup on the next boot.
  Remove the host declaration too when retiring an integration.

Run `go test -race -count=1 -run TestStandalone .` in
`examples/standalone` to exercise scoped pairing with a provider and a
consumer on Substrate v0.2.0. The test covers direct keys, a read-only
token derived from a broader key and restart after removing the code.

## Run locally

From the SDK root, use an app-owned target such as the [dedicated key example](../README.md#pair-or-supply-a-provider-key). Supply `TORQUE_URL` and `TACHYON_TORQUE_KEY_FILE` through the trusted host environment. Choose a private settings path per app instance.

```sh
go run ./cmd/connect-admin -target hub=examples/profiles/torque-local.json -state ./connect-settings.json
```

Repeat `-target alias=path` for other app profiles. The process prints a socket path in a private temporary directory. Use that path as `SOCK` in a second terminal. This example requires curl and jq.

```sh
SOCK=/tmp/connect-admin-EXAMPLE/admin.sock
admin() {
  curl -fsS --unix-socket "$SOCK" --noproxy '*' "$@"
}
base=http://localhost
admin "$base/targets"
admin "$base/targets/hub/discovery"
admin "$base/targets/hub/catalog"

tasks="$base/connections/tasks"
draft=$(admin -X PUT "$tasks" -H 'Content-Type: application/json' \
  -d '{"target":"hub","sources":["torque.tasks"],"ttl":"30s","stale_if_error":"2m"}')
match="If-Match: $(printf '%s' "$draft" | jq -c '.revision')"
admin -X POST -H "$match" "$tasks/test"
admin -X POST -H "$match" "$tasks/activate"
admin "$tasks/catalog"
admin "$tasks"
```

With `-state` the host reopens saved connections on restart. Omit the flag for a temporary session. Ctrl-C stops the host and removes the socket. Uploaded configuration cannot select arbitrary URLs, environment variables, token paths, database relations, API specs or mutations. The host controls those through registered profiles. Plans can narrow a profile's source selection. For a Reporting profile without a preset selection, choose at least one source from its catalog.

## HTTP contract

Paths are relative to the host's administrative mount. Names start with an ASCII letter or digit and may also contain dots, underscores and hyphens. The maximum length is 64 characters.

| Method | Path | Effect |
|---|---|---|
| GET | `/targets` | Show aliases, providers and preselected sources |
| GET | `/targets/{target}/discovery` | Fetch anonymous HTTP discovery metadata, omitting advertised links |
| GET | `/targets/{target}/catalog` | Inspect a target using its configured adapter and credential |
| GET | `/connections` | List drafts and active settings |
| GET | `/connections/{name}` | Read current state and revision |
| PUT | `/connections/{name}` | Create or replace the draft, without provider I/O |
| POST | `/connections/{name}/key` | Stage a replacement key `{"key":"…"}` for the next activation, without provider I/O |
| POST | `/connections/{name}/pair` | Exchange a one-time provider pairing code `{"code":"…"}` and stage the issued key |
| POST | `/connections/{name}/test` | Probe selected reads in an isolated temporary binding |
| POST | `/connections/{name}/activate` | Recheck the draft and swap the binding on success |
| GET | `/connections/{name}/catalog` | Inspect the active binding's operation descriptors |
| POST | `/connections/{name}/restore` | Retry a pending last activation without promoting the draft |
| POST | `/connections/{name}/deactivate` | Stop new readers and retain the draft |
| DELETE | `/connections/{name}` | Delete an inactive draft |

Send the whole plan as JSON on PUT. The required field is `target`. Optional fields are `sources`, `ttl`, `stale_if_error`, `stale_while_revalidate`, `retries` and `max_concurrent`. Durations use Go syntax such as `30s` or `5m`. Cache retention can be disabled with `"ttl":"0s"`. Omitted fields inherit from the registered profile and then host defaults. The response separates `draft` from `active`, which includes the verified source IDs and effective cache settings. Provider rows stay on the application's data path.

Create with PUT without `If-Match`. For every later PUT, POST or DELETE send the current quoted `ETag` as `If-Match`. A successful edit, activation or deactivation returns a new revision. Testing preserves the revision. A stale edit returns 412. Reload state before deciding whether to resubmit. Missing action preconditions return 428. Invalid settings return 422. Deleting an active binding returns 409. Provider failures use stable JSON codes such as `provider_denied` with HTTP 502. Upstream error text stays out of the response.

## Replace a credential

A local-key target can take a replacement key without a new alias. Stage it with `POST /connections/{name}/key` and the current `If-Match`, or `svc.StageKey(name, revision, reader)`. Staging rejects an empty or malformed key with 422 and returns a new revision with `key_staged: true`. The key stays in memory only. It is never returned, persisted in settings or kept across a restart. Test and activate then use the staged key. Activation verifies it at the provider before it replaces the stored credential through the target's `KeyWriter`, or `profiles.WriteKeyFile` for a key-file target. A target with a `KeySource` must also supply a `KeyWriter`. A failed activation discards the staged key and leaves the binding, the stored key and the next restart on the last working credential. Changing the draft's target or deactivating also discards it. A key write failure returns 503 `settings_unavailable`. If the key was written but the settings write then fails, the running binding keeps the previous key and a restart uses the verified new one.

## Pair from a browser

`POST /connections/{name}/pair` with the current `If-Match` takes a single-use code the owner created at the provider (`POST /api/identity/pairing-codes` there). The service exchanges it at the draft target's `POST /api/pair` and stages the issued key exactly as `POST /connections/{name}/key` does, so test and activate then verify and store it. Create the draft first with PUT. The target must be a local-key profile. A code the provider refuses returns 422 `pairing_refused`. If the provider issued a key but the connection changed during the exchange, nothing is kept and the response is 409 `pairing_unsaved` with the issued `credential` ID and name, so the owner can revoke it at the provider and pair again. Neither the code nor the key is returned or persisted. The [Connections module](../../modules/connections/) is a browser screen over these routes.

## Embed in an app

Create one service per app and mount its handler behind the host's administrative access controls. The host owns authentication, authorization and browser request protections. Stop the handler before closing the service.

```go
cfg, err := profiles.Load("examples/profiles/torque-local.json")
if err != nil { return err }
svc, err := management.Open(ctx, map[string]profiles.Config{"hub": cfg},
    connect.Policy{TTL: time.Minute}, management.FileStore(settingsPath))
if err != nil { return err }
adminMux.Handle("/connect/", http.StripPrefix("/connect", svc.Handler()))
```

Resolve the live binding for each request. Keep generated clients and source references inside the callback. In-flight readers finish with their original binding during rotation.

```go
return svc.Use("tasks", func(reg *connect.Registry) error {
    source, err := reg.Lookup("torque.tasks")
    if err != nil { return err }
    result, err := source.Read(ctx, connect.Query{Limit: 20}, false)
    if err != nil { return err }
    return render(result)
})
```

## Restart and recovery

`management.New` remains available for ephemeral hosts. `management.Open` takes a `Store` with `Load` and atomic `CompareAndSwap`. The local `FileStore` uses a private temporary file, sync, atomic rename and an adjacent advisory lock on macOS and Linux. Use one live manager per settings store. A competing process with an outdated snapshot cannot overwrite newer settings. Reopen the store after such a conflict. A storage failure returns HTTP 503 and preserves the previous binding.

The store persists revisions, aliases, the complete draft and the last activated plan with its effective settings. Stable target aliases reference host-supplied profiles. Register the same targets and destination-bound key resolvers on startup. Keep the mapping stable and allocate a new alias when changing provider or key reference. Secrets, endpoints, rows and cache entries stay outside the settings snapshot.

Startup probes each last activation separately with a fresh cache and a 30-second budget per binding within the caller's context. Missing targets, denied credentials and unavailable providers leave `restore_pending` and a redacted `restore_error`. Other bindings can start. A malformed settings store fails to open. Fix the provider and POST `/connections/{name}/restore` with the current `If-Match` to retry the saved activation. Restore leaves the settings revision and staged draft intact. Deactivation clears pending restoration as well. Activation is the only operation that promotes a draft.
