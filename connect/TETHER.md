# Tether v2 provider

Reads Tether v2's presence surface and, when a host opts in, launches and closes sessions the same principal owns. It covers presence, launch and lifecycle only. Legacy Tether features, terminal I/O, `send`, steer, nudge, interrupt, restart, install, staging and the seat-less `POST /launch/v1/sessions` are outside this provider.

## Contract revision

Inventoried from `github.com/hollis-labs/tether` at **718adcb603189def27397f912945891753b2133a** (the live engine): `docs/launch-api.md`, `docs/lifecycle.md`, `docs/engine.md`, `internal/host/launcher.go` (route table at lines 38-43, handlers 183-266), `internal/host/launchv1.go` (the owner-only `close` control) and `cmd/tether/readview.go`. The routes were read from source; they were not called live. Regenerate by diffing those files against the revision, then updating `tether_api.go` and this file together.

## Credentials and scopes

| Surface | Scope | Used by |
|---|---|---|
| `/presence/v1` | `tether.presence` | all reads |
| `/launch/v1` | `tether.launch` | the writes only |

A `tether.launch` key does not reach `/presence/v1`, and a `tether.presence` key does not reach `/launch/v1`. Bind reads with a presence-credentialed `HTTP` and pass a separate launch-credentialed `HTTP` to `EnableTetherWrites`. Use separate named keys and aliases for each instance (pilot, engine); never share a key between launch isolation domains, and do not widen scopes to make a call pass. Connect never reads, stores or logs a credential; a token grant is not credential verification.

**Denial handling.** HTTP 401 and 403 are `ErrDenied` on reads and writes. For a write the whole source cache is retired. A 403 on close also means the session was opened by another principal (the provider's ownership rule), so it cannot be told apart from a missing scope; check the session first with `tether.session`.

## Consumer identity

A Tether host with a consumer guard keeps each consumer app to its own sessions on the launch, presence and owner routes. Bind the `HTTP` with `h.WithTetherConsumer("<app>")`, so every read and write here carries `X-Tether-Consumer`. It never sends `X-Tether-Any-Consumer`.

## Reads

| Source | Route | Notes |
|---|---|---|
| `tether.sessions` | `GET /presence/v1/sessions` | open sessions; adds `launch_id` and `closed`. Capped at the query limit; `Truncated` if the host said `complete:false` or more rows exist |
| `tether.seats` | `GET /presence/v1/seats` | seat, shape, model, `max_sessions`, `open_sessions`, open session ids and states |
| `tether.session` | `GET /presence/v1/sessions/{id}` (`Query.ID`) | readiness: `state`, `process_alive`, `queued`, `launch_state`, `closed`, `prepared`, `recovery_state` |
| `tether.events` | `GET /presence/v1/events?after=N&limit=M` | lifecycle events of every launch. Cursor is the last `seq`; rows carry `epoch` |

Never projected: title, launch context, facts, workspace and cwd, controls, `last_status`, transcript references and recovery error text.

**Events.** `ResumeCursor` checkpoints the feed even when caught up; `NextCursor` is set only when the page was full. A changed `epoch` means the journal was lost and sequence numbers restarted: restart from an empty cursor. A page where the provider reports `missed` is `Truncated`.

**Partial availability.** Each source is read independently. A refused or unavailable route fails that source only; the others keep serving from their own caches.

## Writes (host-enabled, opt-in)

```go
src := connect.TetherSessions(presenceHTTP, policy)
reg, _ := connect.NewRegistry(src, connect.TetherSeats(presenceHTTP, policy),
	connect.TetherSession(presenceHTTP, policy), connect.TetherEvents(presenceHTTP, policy))
err := connect.EnableTetherWrites(src, launchHTTP, connect.AppBinding{App: "desk", Write: true})
out, err := reg.Execute(ctx, "tether.sessions", connect.Command{
	Operation: "launch", IdempotencyKey: launchID,
	Input: json.RawMessage(`{"seat":"build","context":{"workstream_id":"..."}}`),
})
```

Use `Registry.Execute` (not `Source.Execute`) so the related read sources are retired. The write operations are reviewed by name and version; profiles never enable them. See [WRITES.md](WRITES.md) for outcomes and redaction.

| Operation | Provider call | Idempotent | Notes |
|---|---|---|---|
| `launch` (collection) | `POST /launch/v1/seats/{seat}/sessions {launch_id, context?, wait_seconds:0}` | yes | The SDK idempotency key **is** the `launch_id`: 3-127 characters of `A-Za-z0-9._:-`, starting alphanumeric. Context: up to 16 keys `[a-z][a-z0-9_]*`, one-line values up to 200 characters; it is declared `Sensitive` |
| `close` (item) | `DELETE /launch/v1/sessions/{id}` | no | Immediate archive; 204 |
| `close_when_idle` (item) | `POST /launch/v1/sessions/{id}/close {when:"idle", expected_incarnation?}` | yes | 200 `closed` or 202 `closing` (finished by the host when the run ends) |

**Replay.** The provider records `launch_id` before creating anything. A repeat returns the same session with `replayed:true`; changed input under the same id is `409 launch_conflict` (`ErrRejected`). Within a process the SDK answers a repeat from its own record without a provider call (`Outcome.Replayed`). Either way a repeat is not a second launch; a new `launch_id` is. A failed launch keeps its `launch_id`: use a new one to try again. `launch_state` in the result tells `started`, `failed` or `closed` apart; check it.

**Ownership.** Close works only for sessions this principal launched; the provider enforces it (403), and Connect does not guess ownership.

**Failure mapping.** 401/403 `ErrDenied`. 400, 404, 429 and the documented 409 codes (`launch_conflict`, `conflict`, `session_limit`, `queued_input`, `incarnation_mismatch`, `maintenance_hold`, `invalid_request`) are `ErrRejected`: nothing applied. Everything else, including 5xx, 422, timeouts and an unusable 2xx, is an unknown outcome. Never retried automatically; read `tether.session` to reconcile, and repeat an idempotent call with the same key only after that.

**Not offered.** No start, workspace, predecessor, handoff, first-turn, runtime or terminal options on `launch`; no purge on close; no `send`.

**Cache.** A launch retires the `tether.sessions` list and `tether.seats`, `tether.session`, `tether.events`. A close also retires the session detail. An unknown outcome or denial retires the whole source and the related ones.

## Fixtures and checks

`tether_api_test.go` runs a disposable Tether host (no network beyond loopback) covering routing, redaction, launch replay, ownership denial, deferred close, failure classification, no mutation retry and cache invalidation. From `connect/`: `go vet ./...`, `gofmt -l .`, `go test -race ./...`.

## Gaps and open items

- **Live credential check is open.** Both instances reportedly returned a guard 401 on the Warden path. Nothing here calls a running Tether, Ops or Warden. Confirm the accepted credential at the provider, with separate named `tether.presence` and `tether.launch` keys for pilot and engine, and record the result.
- `/presence/v1/installations` and `/presence/v1/profiles` are readable but not yet sources.
- `GET /launch/v1/events` (this principal's launches only) is not a source; `tether.events` covers the presence feed.
- Ownership of a session cannot be checked before the write.
