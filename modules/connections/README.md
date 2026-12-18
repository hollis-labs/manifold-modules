# Connections

A browser screen for an app's provider connections. It is a thin view over the app's
[Connect management service](../../connect/management/README.md). The owner can:

- list the connections with their state (active, restore pending, not active) and whether a new key is staged;
- pair a provider with a one-time pairing code;
- replace a key by staging it, testing it and then activating it;
- deactivate a connection, restore a pending activation, and remove an inactive one.

The module stores nothing. Targets, settings, staged keys and provider checks belong to the management service.

## Wire it into an app

Import the module and give it the management handler before the app serves:

```go
import (
	"github.com/hollis-labs/manifold-modules/connect/management"
	"github.com/hollis-labs/manifold-modules/modules/connections"
)

svc, err := management.Open(ctx, targets, policy, management.FileStore(settingsPath))
if err != nil { return err }
connections.Mount(connections.Backend{Manage: svc.Handler()})
```

The module has no Go dependency on Connect. Any handler with the management HTTP contract works. Until `Mount` is called, the view says connections are not set up.

Access depends on sign-in:

- **Sign-in on:** only a person whose role is owner or admin can use the routes.
- **Sign-in off:** the app's one local owner can use them.
- **`Backend.Allow`:** replaces both rules with your own.

Every route refuses a request the browser marks `Sec-Fetch-Site: cross-site` (403 `cross_site`), and every POST must be `Content-Type: application/json` (415 `expected_json`). A page on another site cannot drive the screen with a form or a "simple" request that skips the CORS preflight.

## Routes

Paths are relative to `/api/m/connections/`. Each route forwards to the management handler. Every POST body is JSON and takes only the fields that its action names. The module turns `revision` into `If-Match` before forwarding.

| Route | Body | Management call |
|---|---|---|
| `GET targets` | | `GET /targets` |
| `GET connections` | | `GET /connections` |
| `POST connections/{name}/create` | `target` | `PUT /connections/{name}` |
| `POST connections/{name}/pair` | `revision`, `code` | `POST /connections/{name}/pair` |
| `POST connections/{name}/key` | `revision`, `key` | `POST /connections/{name}/key` |
| `POST connections/{name}/test` | `revision` | `POST /connections/{name}/test` |
| `POST connections/{name}/activate` | `revision` | `POST /connections/{name}/activate` |
| `POST connections/{name}/restore` | `revision` | `POST /connections/{name}/restore` |
| `POST connections/{name}/deactivate` | `revision` | `POST /connections/{name}/deactivate` |
| `POST connections/{name}/delete` | `revision` | `DELETE /connections/{name}` |

## Keys and codes

The owner types a key or pairing code into a password field. The page sends it once in a request body and clears the field straight away. It is never echoed, logged, kept in browser storage or put in a URL. After staging, the page shows only that a key is staged.

Activate stays disabled until a test of the connection's current revision passes. Staging a key creates a new revision, so it needs a new test. If the provider refuses an activation, the page says that the last working key is still in use. The management service discards the refused key.
