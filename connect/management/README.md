# Connection management API

A **target** is a trusted provider profile registered by the host. A **connection** is an app alias such as `tasks` that selects a target, source IDs and cache settings. A connection has an editable draft and, once activated, a working binding. Its readers keep using the last successful activation while someone edits or tests the draft.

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
