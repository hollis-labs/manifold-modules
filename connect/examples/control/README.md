# Connect control surface

This small browser app combines three independent connections. Use it to try the SDK and its generated clients before integrating them into your own app. Run commands from the `connect/` directory of the module collection checkout, with Go, Node.js and npm access to the collection's Surface packages.

```sh
node examples/control/build.mjs
go run ./examples/control
```

Open [the control surface](http://127.0.0.1:8743). Use `-port 0` for a free port. The build resolves Surface through the collection's Go module, installs and verifies registry components under `.prep/control` and writes compiled assets to `examples/control/dist`. Rebuild after changing the frontend.

## Try it with sample data

- Search the current Torque page, open a task and change its title or status. Each action submits one provider operation. Restarting resets the sample tasks.
- Open **Breakdown** for daily Reporting totals in USD. Missing days are omitted. Partial results show a subtotal. The browser uses JavaScript numbers for display.
- Inspect a Cerberus resource and select **Check again** to fetch its status. The [generated client](../resources/client.go) returns inventory and status fields. Executable paths, URLs, logs and diagnostics stay out of the Connect cache.
- Open **Connections** and change a cache lifetime. **Test & apply** stages and probes the connection before adopting the change. Use `0s` to disable caching. Refresh a single panel or all of them to bypass the normal TTL. A configured stale fallback can still appear on an outage.

By default, settings last for this process. Pass `-settings DIR` with a private, existing directory to retain per-provider selections and cache settings. Use a dedicated directory per installation and set of profiles. Saved overrides take precedence over profile defaults. Sample and configured runs use separate files. Cached rows and keys stay out of the settings store. Each panel rechecks its saved activation independently on first use.

## Connect to providers

This is a loopback development tool with no user sign-in. Use a trusted machine and data suitable for everyone with local access. Keep the listener private. The host supplies trusted profiles and credentials at startup. See [provider key setup](../../README.md#pair-or-supply-a-provider-key).

```sh
go run ./examples/control -profile examples/profiles/torque-local.json \
  -profile examples/profiles/reporting.json -profile examples/profiles/cerberus.json
```

Supply any subset. Passing even one profile disables all fixtures. Missing panels remain unconfigured. Each provider accepts one profile.

| Panel | Example profile inputs | Operations |
|---|---|---|
| Torque | `TORQUE_URL` and `TACHYON_TORQUE_KEY_FILE` | List by cursor, get by ID, rename and transition |
| Reporting | `REPORTING_URL` and `REPORTING_TOKEN` | Catalog and `q_llm_cost_daily` via the HTTP API |
| Cerberus | `CERBERUS_URL` and `CERBERUS_KEY_FILE` | `GET /api/resources` and `GET /api/resources/{id}/status` |

Use the private HTTPS base for each API including its mount prefix. Supply provider-issued keys in owner-only files for the file references. The Reporting example uses an environment bearer. Adapt the profile to the authentication supported by your destination. Credentials and endpoints never come from the browser.

The local-key Torque profile enables **real writes**. The provider still authorizes every request. Use a read-only profile without `local_key_ref` to omit edits. Before submitting a change the backend checks the settings revision and freshly reads the selected field. Concurrent changes after that read still require provider-side concurrency control. A denied read drops the source cache. A previously cached entry may remain available until a request reaches the provider.

Torque reads up to 25 tasks per page. Reporting and Cerberus show up to 500 rows. The Cerberus inventory has no continuation token. The UI labels truncated data. Failure in one panel leaves the others available.

## Verify

```sh
go test -race ./...
go run ./cmd/connect -id demo-sync read cerberus.resources
go run ./cmd/connect -config examples/profiles/cerberus.json test cerberus.resources
```

Only the final command requires a reachable configured provider. The HTTP tests exercise edits, conflicts, read-only mode, cache invalidation, restart and recovery with disposable providers.
