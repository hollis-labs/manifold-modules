# Cerberus for app backends

Run these commands from the Connect module directory. Set `CERBERUS_URL` to the HTTPS service mount and `CERBERUS_KEY_FILE` to a private file containing the app's key. Use `cerberus.read` for inventory. Use a loopback IP for local HTTP fixtures.

## Machine inventory

Start with the [inventory profile](../examples/profiles/cerberus-inventory.json). For a machines-only app set `sources` to `["cerberus.hosts"]`. The [resource profile](../examples/profiles/cerberus.json) keeps its original selection.

```sh
go run ./cmd/connect -config examples/profiles/cerberus-inventory.json test cerberus.hosts
go run ./cmd/connect -builtins generate cerberus.hosts > examples/hosts/client.go
```

Use the [generated package](../examples/hosts/client.go) as `hosts` with a long-lived registry. The same code works inside a managed binding's `Use` callback.

```go
func inventory(ctx context.Context, r *connect.Registry, name string) (connect.Snapshot[hosts.Row], error) {
    source, err := r.Lookup(hosts.SourceID)
    if err != nil {
        return connect.Snapshot[hosts.Row]{}, err
    }
    client, err := hosts.New(source)
    if err != nil {
        return connect.Snapshot[hosts.Row]{}, err
    }
    return client.List(ctx, connect.Query{ID: name, Limit: 500}, false)
}
```

An empty name lists hosts. Pass the returned `Name` for a single machine. The cache uses the profile's TTL, stale policy and refresh flag. Check `State`, `AsOf` and `Truncated` on the snapshot. Each row's `Stale` describes Cerberus probe data independently. The list endpoint has no continuation cursor. Only selected scalar fields enter the cache. A resource's optional `Host` may match `Name`. Leave placement unknown when absent.

## Fleet dashboard

Select `cerberus.fleet_snapshot` for stored reachability, roles, last seen, stale state, latest CPU, memory and disk metrics, metric gaps and an hour of history. This source uses `cerberus.read` and never initiates a probe. Use `connect.CerberusFleetSnapshot` for a direct binding. It follows provider offsets within the requested limit and reports a continuation cursor when more hosts remain.

Apps with a local metrics adapter under `cerberus.hosts` should map their existing dashboard to `cerberus.fleet_snapshot` when switching to the SDK. Keep the app-facing alias if needed. The SDK's `cerberus.hosts` is inventory and detail only.

## Select backend operations

The Go package `github.com/hollis-labs/manifold-modules/connect/cerberus` has a generated operation catalog covering the Cerberus application router. Each operation has a method, exact path template and required scope. Calls use the provider's JSON shapes. The CLI lists the available or configured operations without resolving credentials.

```sh
go run ./cmd/connect -builtins operations cerberus
go run ./cmd/connect -config examples/profiles/cerberus-inventory.json operations cerberus
```

The inventory profile enables zero raw operations. To add host history, place this field in the trusted app profile alongside `sources`.

```json
{ "cerberus_operations": ["GET /api/hosts/{name}/history"] }
```

Use `conn.Cerberus` from `profiles.Open` when configured. A managed app leases its client for the duration of the callback. The client returns unprojected data, which can include sensitive fields. Select safe fields before displaying or logging anything.

```go
var history json.RawMessage
err := service.UseCerberus("inventory", func(c *cerberus.Client) error {
    return c.Do(ctx, cerberus.GetHostsByNameHistory, cerberus.Request{
        Path: map[string]string{"name": name},
    }, &history)
})
```

- Use `cerberus.Operations()` for the full catalog, `c.Operations()` for configured operations and `op.Scope()` for the required scope. The service enforces actual access. Pairing scopes, when configured, must cover the selection. Verification probes only selected read projections. Management HTTP callers cannot add or execute raw operations.
- Supply named path parameters, `url.Values` in `Query`, and a Go value or `json.RawMessage` in `Body`. Pass a typed pointer or `*json.RawMessage` for the result. The caller owns request and response schemas. Use `LastEventID` for host events. Only the data query accepts `DataToken` and requires its versioned response.
- A conditional host edit needs explicit `GET /api/hosts/_revision` and `PATCH /api/hosts/{name}` selections, plus a credential with read and admin access. Read the revision with `cerberus.GetHostsRevision`. Supply it as `IfMatch` on `cerberus.PatchHostsByName` with a provider-approved patch and any required acknowledgment or approval. On HTTP 409 refresh and reconcile the edit. Respect provider plans, confirmation and approval steps.
- Raw calls bypass the projection cache and Connect retries. Responses are limited to 8 MiB. A non-GET attempt invalidates all projections on that binding, including when the outcome is uncertain. A separate reader binding requires its own refresh. Errors expose status through `*connect.HTTPError` and omit provider bodies.

## Refresh coverage

The initial catalog came from Cerberus revision `cc0a8a0`. Run against a trusted checkout with Go and Python 3. The generator executes a temporary Go overlay inside the provider module, reads `API.Routes()` and rewrites only the generated Go catalog. The two unknown-action error handlers are excluded. Shared platform routes and MCP tools are separate contracts.

```sh
python3 cerberus/generate.py "$CERBERUS_CHECKOUT"
git diff -- cerberus/operations.go
go test -race ./...
```

Review additions, removals, path changes and scopes. Check the provider's request and response contracts for changed operations. Regeneration leaves existing profile selections unchanged. The routing tests exercise every generated operation against a disposable server without issuing live writes.
