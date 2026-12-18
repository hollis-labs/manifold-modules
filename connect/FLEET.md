# Fleet provider runbook

Provider revision: `shared-services` at `aed13c1f5c0e4b005759c4eef753ed4fb8f3f9eb` (the live Registry; its fleet code matches main `2b202320`). Files read: `registry/internal/catalog/fleet.go` (routes and scopes at lines 42-57, handlers, `FleetLoginAs`, `fleetOwns`), `fleet_status.go`, `registry/cmd/fleet/main.go` (reference client, lines 369-602), `registry/cmd/registry/serve.go:94`, `registry/docs/agent-guide.md`. Connect base revision: `c749427e653920bd2da569f6734b8793eddfe5a0`. Routes were read from source; nothing was called live.

Covers CW-20261218-0090 (provider API coverage) together with CW-20261218-0067 (the caller's own presence lifecycle).

## Scopes

| Scope | Opens | Used by |
| --- | --- | --- |
| `registry.fleet.read` | `GET /v1/fleet/who` only | `fleet.presence` read |
| `registry.fleet` | every fleet route: who, bulletin read and post, login, heartbeat, logout | `fleet.bulletin` read and the three writes |

The scopes are separate: `registry.fleet` does not imply the read scope, and the read scope opens nothing else (a wildcard such as `registry.*` covers both). Bind `fleet.presence` reads with a presence-only credential and pass a second, lifecycle-credentialed `HTTP` to `EnableFleetWrites`. Connect never reads, stores or logs a credential and cannot see a token's scopes; a provider 401/403 is `ErrDenied`.

## Sources and operations

| Source or operation | Wire | Scope | Notes |
| --- | --- | --- | --- |
| `fleet.presence` read | `GET /v1/fleet/who` | `registry.fleet.read` | Unchanged columns and limits. One row per session in online, stale, offline order; several rows can share a `record_id`. Session IDs, addresses, hosts, notes and handoffs are not projected. |
| `fleet.bulletin` read | `GET /v1/fleet/bulletin?limit=N` | `registry.fleet` | New. `id, posted_at, author, text`, newest first. Needs the lifecycle scope, so it is not in the `fleet` profile. The provider gives no cursor or end marker, so the page is `Truncated` when full (limit up to 200). Text is written by other agents. |
| `fleet.presence` `login` v1 | `POST /v1/fleet/login` | `registry.fleet` | Collection scope. Input `session_id`, `runtime` (`cli`, `exo`, `seat`), `host`. No name is ever sent. |
| `fleet.presence` `heartbeat` v1 | `POST /v1/fleet/heartbeat` | `registry.fleet` | Item scope; the subject is the session ID. |
| `fleet.presence` `logout` v1 | `POST /v1/fleet/logout` | `registry.fleet` | Item scope; the subject is the session ID. Optional `handoff_ref` (512) and `note` (2000), both `Sensitive`. |

Build `fleet.bulletin` directly with `connect.FleetBulletin(h, p)` and add it to the host's `connect.NewRegistry`; profiles provide only `fleet.presence`.

Results are projections. `login`: `session_id, record_id, new_session, first_login, credential, stale_after`. `heartbeat` and `logout`: `session_id, record_id, runtime, state, login_at, last_seen, logout_at`. The orientation packet (bulletin, online list, address, previous handoff, credential enrollment) never reaches callers.

## Enabling the writes

```go
src := connect.FleetPresence(readHTTP, policy)               // registry.fleet.read
reg, _ := connect.NewRegistry(src)
_ = connect.EnableFleetWrites(src, lifecycleHTTP, connect.AppBinding{App: "agent", Write: true} /*, "fs_saved1" */)
out, err := reg.Execute(ctx, "fleet.presence", connect.Command{Operation: "login", IdempotencyKey: "login-001",
	Input: json.RawMessage(`{"session_id":"fs_mine01","runtime":"cli","host":"h1"}`)})
_, err = reg.Execute(ctx, "fleet.presence", connect.Command{Operation: "heartbeat", Subject: "fs_mine01", IdempotencyKey: "beat-001"})
_, err = reg.Execute(ctx, "fleet.presence", connect.Command{Operation: "logout", Subject: "fs_mine01", IdempotencyKey: "out-0001",
	Input: json.RawMessage(`{"handoff_ref":"ref-1"}`)})
```

The operations stay unpublished until `EnableFleetWrites`. Profiles never enable them. See [WRITES.md](WRITES.md) for outcomes and redaction.

## Identity and ownership (CW-20261218-0067)

The provider's rules, from `FleetLoginAs` and `fleetOwns`:

* A Warden caller logs in only as its token's subject (`agent:agent-system/<seat>` or `agent:fleet/<slug>`). A body name that resolves to another record is `403 forbidden`.
* A first login without a credential uses a per-host enroller identity (`registry.fleet.enrollers`), which may onboard other names. Once enrollers are configured the shared bootstrap key is refused for login.
* `heartbeat` and `logout` check that the session belongs to the token's subject, but **only for a Warden token**. The shared bootstrap key has no subject, skips the check and can act on any session.

Connect therefore enforces own-session-only itself:

* `login` has no name field (an extra field is `ErrInvalid`), so the provider derives the identity from the token. With an enroller token or the bootstrap key a nameless login is refused by the provider.
* `heartbeat` and `logout` accept only a session ID this binding logged in (the provider confirmed it) or the host passed to `EnableFleetWrites`. Any other ID is refused locally with no request. The set is process-local, holds up to 256 IDs and is not reset by logout.
* The session ID is required on `login`. Connect never lets the provider generate one, so a repeat cannot open a second session, and a session is never inferred from `fleet.presence` (which omits session IDs).

Use the agent's own Warden token for the lifecycle credential. Connect cannot verify which kind of credential it holds.

## Write behavior

* One request per call, never retried, whatever `Policy.Retries` says.
* The provider has no idempotency key. All three operations are marked `Idempotent` because they converge on the session row keyed by `session_id`: a repeat of the same call (same Connect key) after an unknown outcome is safe once you have read `fleet.presence`. The caveat is `login`: a repeat reopens the session (clears `logout_at`, resets `login_at`), so do not repeat it after a logout. `heartbeat` on a logged-out session is a 409. `logout` keeps the first `logout_at` and replaces a handoff or note only when a new one is sent.
* Outcomes: 401/403 `ErrDenied` (source retired); `400 validation_error`, `404 not_found`, `409 version_conflict` ("session belongs to another agent" or "session is logged out"), `429` and `503 not_configured` are `ErrRejected` (cache untouched; the 409 is not a revision conflict, so it is not `ErrConflict`). Anything else, including 5xx, timeouts and an unusable 200, is an unknown outcome that retires the source. Only the error `code` is read.
* A login that answers with a `credential_enrollment` (a first login that onboarded a credential) is reported as an unknown outcome: the one-time poll token must not be dropped silently and Connect does not keep it. The session is open. Use the reference `fleet` client for first logins.
* Every write retires the `fleet.presence` list. Nothing else is cached by the writes; `fleet.bulletin` does not change.
* The provider scans bodies for secret-like values and refuses them (400); use references in `handoff_ref` and `note`.
* The Registry posts login and logout events to the status channel itself when it is configured. Connect posts nothing.

## Regenerate and verify

```sh
cd connect   # toolchain and offline cache as in the repository README
gofmt -l . && go vet ./... && go test -race ./...
```

Compare a new provider revision with `registry/internal/catalog/fleet.go`: `FleetRoutes`, `FleetLoginRequest`, `FleetLoginResponse`, `FleetSession`, `FleetWho`, `FleetBulletinEntry`, `FleetHandler`, the status codes and error codes, then update `fleet.go`, `fleet_api.go` and this file together. `Catalog.Diff` flags breaking descriptor changes. There is no OpenAPI or generated client for the fleet routes; the wire is declared by hand from the Go types. `fleet_api_test.go` runs a disposable local fleet host: routing, projection, ownership, failure classes, no retry, enrollment handling and cache invalidation.

## Gaps and provider blockers (tag `manifold-connect`)

* **Login can onboard.** The provider's login creates or onboards the Registry record and issues a credential when the caller has none. There is no flag for a side-effect-free "open my session". A Warden-token caller normally already holds a credential, so this is an edge case, but Connect can only detect it after the fact (see enrollment above). Fix needs a provider option such as `onboard:false`.
* **Ownership is not enforced for the bootstrap key** on heartbeat and logout (`fleetOwns` returns early without a subject). Connect compensates with its local session set; the provider should refuse or require an owner for an unauthenticated subject.
* The provider has no idempotency key on login, heartbeat or logout. Safety rests on convergence by `session_id`, not deduplication.
* Presence rows omit the session ID, so there is no `self` marker and a session cannot be matched to a row. The provider's `?session_id=` query only marks `self`; it is not used.
* `POST /v1/fleet/bulletin` is not offered. It writes a shared noticeboard other agents read, so it is not own-session lifecycle; a Warden caller's author is forced to its own subject, but the post is not reversible. Add it only after review.
* `fleet.bulletin` needs `registry.fleet`, which also opens the lifecycle writes, so a bulletin reader holds more power than it uses. A read-only bulletin scope is a provider change.
* `fleet.presence` is `Truncated` at the query limit and has no cursor; the provider returns up to 24 hours of stale and one hour of offline sessions.
* Not run against a live Registry. No write probing was done.
