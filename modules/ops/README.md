# Operations

The owner's workstream board (`modules/ops`, in Desk). A workstream is a **concept of any size**: one task,
a feature across two repos, or a mesh-wide change such as auth, identity and secrets with smaller
workstreams under it. Each is one revisioned Caster document under the contract `ops/v1`; the module's
database is only a working copy. Torque CW-20261120-0117; the design is the Operations module design
(Tesseract workspace `project/surface/workspace/operations`, key `operations_module_design_2026_11_20`).

Operations never launches anything. Its Tether link is its own and allowlisted (`ops.go`, `allowed`): no
session launch, team, dispatch, claim or start tool is on it, and a test fails if one is added.

## Data: `ops/v1`

| Caster | Holds |
|---|---|
| `caster://ops/ws.<id>` | One workstream: YAML front matter and a Markdown body. Every write is a revision, so Caster's log is its history. |
| `caster://ops/queue` | `ops: v1` and `order: [<id>, …]`: the Queued band's launch order. One document, so a reorder is one write. |
| `caster://ops/followups` | Markdown: follow-ups a seed could not place on a workstream, for the owner. |

A workstream:

```yaml
---
ops: v1
id: registry-source-of-truth   # the Ops id: 3-64 of [a-z0-9-], not ending in a dash, never re-keyed; text form ops:<id>
title: Registry as source of truth for workstreams and correlation
owner: owner                   # a name or an agent urn
project: PRJ-20990101-0001     # optional Torque project
status_ns: project/registry/event/status   # optional: where its status entries are read
parent: auth-identity-secrets  # optional: the workstream it sits inside
stage: in_flight               # planned | parked | queued | in_flight | landing | complete | dropped
stage_since: 2026-11-20T13:37:12Z
held: {reason: "awaiting a review", since: ...}   # optional: a flag in any lane, not a stage
active_when:                   # what goal completion means for this one
  - {text: "Torque dispatch ensures workstream ids", done: false, ref: CW-20990101-0002}
links:                         # each kind is a Cite kind, so each link is a chip
  - {kind: work.item, id: garden/ab12cd34, role: origin}
  - {kind: torque.epic, id: EP-20990101-0004, role: scope}
  - {kind: torque.task, id: CW-20990101-0090, role: task, label: "Registry ensure"}
  - {kind: registry.record, id: "workstream:01J…", role: identity}
correlation:
  labels: [registry-source-of-truth]   # free-text unit_plan.workstream_id values it answers to
transitions:                   # the last 50 moves; Caster's log is the whole record
  - {from: queued, to: in_flight, at: ..., by: owner, why: "launched"}
---
## Purpose
## Active means
## Notes
```

Keys and headings Ops does not know are kept as they are when it writes.

**Writes.** Every write reads the document again and applies the change to it. Caster has no
expected-revision put ("write only if still at revision N"), so a write is checked by the revision it answers:
one further on than expected means someone wrote in between and this write now sits over theirs. Their
revision is read at once, the change applied to it again and written once more (up to twice), so the window in
which the latest revision lacks their change is one read and one put long. What a write reports always matches
what Caster holds:

- success: the change is the latest revision, built on everyone else's;
- refused ("id taken", or 409 for an update that replaces what its caller read, or when others kept writing
  through every retry): the change does not stand. The latest foreign revision seen is put back as the latest,
  and that restore is checked the same way: when someone wrote after this change it is left as they wrote it,
  and when a write lands on the restore itself, theirs is put back on top. The 409 names the revision now
  latest.

A race can still lose a write: a writer who builds on this write's revision before it is re-applied builds
without the change it overwrote. Caster's history keeps every revision, so nothing is gone from it, and a
conditional put in Caster would close the window (a follow-up below). A reorder is worked out on the queue as it
is at the write. `ops_update` needs `base_rev` for what replaces something read (notes, purpose, active_means,
active_when, labels, tick). Link kinds kept: `ops.workstream`,
`work.item`, `torque.task|epic|plan|project|sprint`, `registry.record` (`<kind>:<id>`, the chip
`registry:<kind>:<id>`), `caster.doc`, `tesseract.item|key`, `tether.agent|message`, `url`, and
`tether.team|session`, which show as text until they have a resolver.

**Ids.** The Ops id is 1:1 with the Registry workstream key: Torque dispatch's `workstream_ensure(key=<ops id>)`
mints the `workstream:<ULID>`, and Ops keeps it as the `identity` link. Ops never mints a Registry id.

## Lifecycle

`planned → parked → queued → in_flight → landing → complete`, plus the separate discarded state `dropped`. Any move is
allowed, explicit and recorded (`transitions`, and a Caster revision). Moving into Queued appends the id to
`ops/queue`; moving out removes it. The stage decides membership and the queue document decides order, so a
queue that lags a move (two writes) still shows every queued workstream, the unnamed ones last by
`stage_since`. The order is advisory: it does not drive dispatch.

Moves are the owner's. When a workstream's tasks point elsewhere (a task in progress while it is Planned, Parked or
Queued; nothing in progress and the rest done or in review while it is In Flight), Ops shows a suggested
stage with a button. It never moves anything by itself.

The board shows all six lifecycle stages in that order, including the Queued band. Parked is
between Planned and Queued. In Flight means agents are dispatched and actually working.
Landing means built work is being taken into use. Complete means the workstream met its goal;
finishing every task does not automatically complete a workstream. Dropped remains opt-in.

Old ops/v1 documents remain readable: `planning` maps to `planned`; `flight` (or `in flight`)
to `in_flight`; `review`, `in_review` and `adoption` to `landing`; `active` to `complete`.
A legacy `planning` or `planned` document with a nonempty `held.reason` reads as `parked`;
held remains a separate flag in every stage. Unknown stages retain their raw value, carry a
problem marker and appear in an Unknown stage section instead of silently becoming Planned.
New writes and tool schemas use the current vocabulary. Reading does not rewrite documents or
historical transitions. Existing `active_when` and `Active means` document fields remain compatible;
the page labels them “Complete when” and “Complete means”.

Before the live writer switches vocabulary, record a read-only report of document revisions,
stored stages and mapped stages. The writer owns the live rewrite after the compatible reader
is deployed, including staging workstreams from their current operational state. Surface does
not bulk-rewrite those documents. Caster revisions preserve the earlier content.

## Nesting

A workstream has an optional `parent`; its children are worked out from the copy. Only a workstream that
cannot sit where its document says goes to the top level, with a problem saying why: one whose own parent is not
in Ops, one on a loop of parents (lifting one breaks the loop), and the topmost of a chain deeper than allowed.
Everything under it stays under it, so nothing drops off the board. This mirrors Tether's
workstreams, which carry a parent as `;parent=ws:<id>` inside `workflow_id` rather than as a field. Rules: the
parent exists, no loops, and nothing deeper than 6 below the top, counting what is inside the workstream
being moved. `parent: ""` makes one top level.

- The board shows one level: the top concepts by default. "N inside" steps into one (a breadcrumb leads
  back), and the window's args say the level, so the agent knows it.
- The board layout toggle switches between **`Kanban | Cards | Activity | Fleet | Follow-ups`**:
  - **Activity** (`modules/ops/web/activity.tsx`, `activity-row.tsx`) renders a flight-itinerary-inspired 3-column timeline (`[Timestamp + Elapsed Delta] [Vertical Spine + Semantic Action Icon] [Milestone + Clickable Rich Card + Shaded Callout Div]`) grouped into day episodes.
  - **Follow-ups** (`modules/ops/web/followups.tsx`) renders `caster://ops/followups` as a full-page card triage workbench using the `ops/followup/v1` template (`- [KIND] <Title> | at: <Timestamp> | priority: <needs_you|high|normal|deferred> | owner: <Owner> | workstream: <ops:id> | refs: <...> :: <Summary> :: Action: <...> :: Evidence: <...>`), with click-into detail modals, workstream note routing, and inline marks.
- The Queued band lists queued siblings in launch order (without number prefixes): `ops/queue` is one global order, and a reorder moves one workstream before or after a queued sibling (same parent), or one place up or down among them.
- **`x of y` work breakdown & inline card expansion:** Every workstream card computes `done of total` (`x of y`) units of work across child workstreams, `active_when` checklist items, and linked/correlated Torque tasks (as new tasks or checks are added, `y` simply increases). Clicking a workstream card expands the units of work under it inline with status badges, per-unit notes/comments (`<UnitNotesInline />` backed by Surface Marks), **Request status**, `<ObjectActionsMenu />`, and a button to open the full workstream detail view in-place.
- Tasks and activity roll up: a workstream's roll-up reads its own links and every descendant's.

## Activity

Read when a drill-in or the board's **Activity** layout opens, on its refresh button, and every minute while an
Operations window is open (`ops.activity`); cached per workstream in the module database for a minute. One
feed, newest first, each row `{at, source, state, summary, task, workstream, verified}`:

| Source | Read |
|---|---|
| Torque (`torque`) | `torque_task_get` of each linked task and of the children of linked epics (`torque_task_list epic_id`) and plans (`torque_plan_list_children`) |
| Status comments (`comment`) | `torque_comment_list` per task; lines starting `STATUS`, `REVIEW`, `VERDICT`, `INCIDENT` or `Independent review` |
| Status stream (`status`) | `event_list` on the workstream's `status_ns`, filtered to its tasks. Shown as claimed: no writer is trusted yet |
| Ops (`ops`) | its own transitions |

Bounded: 80 tasks and 6 calls at once per roll-up, 20 comments per task, 300 rows kept. A task's read is
kept for a minute and shared by every roll-up (a task under a concept and under its child is read once); a
finished task's comments are not read. A `STATUS` comment that mirrors a status-stream entry for the same task
is shown once, as the status entry. Rows sort by their parsed time.

Directly linked tasks also reveal their immediate parent when it is a Torque `kind=plan`, and
reveal epics through `epic_id` (or an EP parent). Discovered containers expand through the same
reader as explicit links: their children count and feed Activity, `ops_get`, and the focused slot.
Discovery is one level only, seeded by the first 80 distinct direct task links; it never recursively
walks child tasks or parent cycles. Parent metadata is cached for a minute; failed reads stay retryable.
Explicit links take precedence over discovered provenance. A discovered plan is marked “via CW-…”;
“Link this plan” uses the existing owner-only link route on its source workstream, then refreshes.
Discovery itself never writes links. Epic-derived task rows show the epic and discovery task.

Linked `torque.plan` entries expand into ordered phases and tasks in the Tasks tab. Plan and phase
states come from `torque_plan_get`; child task states and STATUS comments use the same task cache and feed
as direct and epic links. A task linked several ways counts once. Plans and their children are cached for
a minute, including across parent/child workstream roll-ups. Child pages are followed up to the 80-task
bound; incomplete reads are shown as problems, not as an empty plan. At most 80 distinct plans are expanded
per roll-up. `ops_get` includes plans, and the focused workstream's slot context includes cached plans and task counts.

The board's Activity layout merges the same per-workstream caches across every level, newest first,
with a Cite chip (`ops:<id>`) on each row. Workstream, current stage, source and since (UTC) filters
are kept in the window args and applied before the global 300-row limit. Rows repeated in parent and
child roll-ups appear once; a task explicitly linked to different workstreams keeps each association.
`GET /activity` accepts `workstream`, `stage`, `source`, `since` and `refresh=1`.

A shared refresh cycle starts with in-flight workstreams, then visits all other lanes. Each batch
reads at most 12 workstreams, 240 Torque/status calls (including plan and epic expansion), and takes
at most a minute; the existing six-call concurrency limit applies. Automatic batches run at most once a minute, even with multiple viewers. Remaining workstreams continue
in the next batch, so later lanes cannot starve. Fresh caches are reused; a manual refresh starts a
new cycle when none is pending. Budget-interrupted reads preserve the previous complete cache and
retry later. The response reports pending work, truncation and source errors; partial coverage is
shown in the view. Background refresh uses the same cycle and publishes `ops.activity`; the page
does not poll. Caster board synchronization keeps its existing separate read-back schedule.

## Live agents

The board's Agents tab reads Tether's `tether_agents_live` snapshot: launched sessions and kit seats,
with authoritative host, busy/idle state, activity time and summary, and workstream identity.
Busy is shown as Awake and idle as Sleeping. Missing state stays unknown; stale registrations are
excluded. Agent and workstream references open Cite identities.

`GET /agents` and the read-only `ops_agents` tool share the same cache with Fleet. At most one
Tether snapshot is fetched per 15 seconds, with a 12-second deadline and a 500-row display bound.
Errors are cached too, and a truncated result is labelled incomplete. The open Agents/Fleet tab
triggers server refresh events; the page does not poll. A failed refresh explicitly labels any
previous observation. If Tether explicitly reports `tether_agents_live` missing, the reader temporarily uses bounded
`tether_session_list` and health reads (two list pages, at most 50 health calls, four at once).
A banner explains that kit-booted agents appear when the unified feed is deployed; unknown hosts
remain labelled. Every expired cache retries the unified feed automatically. Other source failures
never trigger this fallback and never appear as an empty healthy fleet.

## Assigned, no live agent

Gap G6 of the system-of-record brief (Torque CW-20261121-0152). Each roll-up checks its open tasks (linked,
epic, plan or discovered) that are assigned or claimed against the live agents, using the same cached reader as
the Agents tab. A task's holder is read from its typed Torque record (`liveness.go`, `taskAssignment`): Torque's
`assignment` object (CW-20261121-0148: `assignee_urn`, `tether_session_id`, `team_run_id`, `claim_id`, `source`
owner|doing|claim|dispatch, `state` active|expired|released, `end_reason`), else `metadata.owner_urn` when it is
an agent urn (until 0148 ships; Torque then projects it into `assignment`). A released assignment is no holder;
an expired one is flagged whoever is live. A holder bound to a session is live only when that session is
(`session:<id>`); otherwise its urn, or its team run (`seat:<run>`), must be live.

- Each task carries `holder: {agent, session, run, source, live: live|none|unknown, why, unconfirmed}`.
- The roll-up and the board card list `no_live_agent` (task ids); `ops_list`, `ops_get` and the slot's in-flight
  rows carry it too.
- Each flagged task adds a feed row with source `liveness` (state `no_live_agent`) to the workstream's and the
  global activity, filterable as `source=liveness`. It does not replace a card's latest activity.
- The check never guesses: unreadable or truncated live agents mark holders `unknown` and flag nothing. The
  fallback source (no kit seats) flags as `unconfirmed`.
- Roll-ups with no held task do not read the live agents.

Torque's half (CW-20261121-0148) expires an assignment when its session ends or its lease lapses; Ops covers the
window before that and owner assignments, which have no session.

## Seeding from the tracker

The owner's workstream tracker (kept by the Local Orchestrator: threads with stage, phase, owner, summary,
phase note and `[Torque id, title, state]` tasks, plus loose follow-ups) is read as data and mapped, never
copied. Always a preview first: `POST /seed/preview` (or the agent's `ops_seed`, which takes the JSON only)
keeps a plan in the module database and opens it; the owner edits it in the window and applies it there.
Nothing is written before that, and the agent cannot apply one. A path on this machine is read only from the
owner's page: an absolute path to a regular `.json` file (not a link), at most 4 MB, with one answer for every
way it can fail. Apply claims the kept preview atomically (it applies once) and applies the preview as kept,
never a plan sent with the request; an apply that wrote nothing gives the claim back.

| Tracker | Ops |
|---|---|
| `stage: flight` | In Flight |
| `stage: queued` | Queued (end of the band, in tracker order) |
| `stage: review` | Landing |
| `stage: landed` | Landing: merged or deployed work is being adopted. Complete requires the workstream goal to be met, not just its tasks to be done. |
| `name` | title, and the id (a slug of it, editable in the preview; a name with too few plain letters gets a made-up id, flagged) |
| `tasks` | `torque.task` links (role `task`, the title as label; a run `CW-…-0097..0105` is expanded). The tracker's state is not copied: Torque is read live. |
| `summary`, `phase_note`, `phase_label` | notes |
| `owner` | owner (flagged when missing) |
| `followups` | onto a workstream's notes when they name one of its tasks, or two of its distinctive name words (also a workstream Ops had already); the rest, and any whose workstream was not made, to `caster://ops/followups` |

Proposed concepts (`conceptRules` in `seed.go`), each only when it gathers two threads, all **off** until the
owner ticks them: Auth, identity and secrets (Warden, Gatecrasher, identity and service tokens, the approval
flow); Observability and status; MCP gateway and the Ops MCP; Agent runtime and chat; Fleet and placement. A
ticked concept is made as a workstream and its threads nest under it; an unticked one leaves them at the top.
An id Ops already has is skipped, never overwritten. A preview is applied once.

`testdata/tracker.json` is a synthetic tracker in the same shape (invented threads, people and ids), for the
tests.

## Routes (`/api/m/ops/`)

| Route | |
|---|---|
| `GET /agents` | Live agent observations shared with Fleet |
| `GET /activity` | Global feed with workstream, stage, source and since filters; `refresh=1` refreshes a bounded batch |
| `GET /board` (`?force=1`) | Every workstream with its cached roll-up line, the queue, the owner's follow-ups |
| `POST /workstreams` | Create |
| `GET /workstreams/{id}` | One, with its children and the path above it |
| `PUT /workstreams/{id}` | Update (`base_rev`; 409 when it moved on) |
| `POST /workstreams/{id}/move` | `{stage, why}` |
| `POST /workstreams/{id}/links`, `DELETE /workstreams/{id}/links?kind=&ref=` | Link, unlink |
| `GET /workstreams/{id}/activity` (`?refresh=1`) | The roll-up and feed |
| `GET /workstreams/{id}/history`, `GET /workstreams/{id}/at/{rev}` | Transitions and Caster revisions; one revision's text |
| `POST /queue/reorder` | `{id, before | after | dir}` |
| `POST /seed/preview`, `GET|PUT /seed/{plan}`, `POST /seed/{plan}/apply` | The seed (apply takes no body: the kept preview) |

Routes that change something (and a seed preview from a path) are the owner's own actions, from the page,
and ask nothing; anyone else (an outside client, the agent) gets 403 and uses the `ops_*` tools, which ask the
owner. Writes are recorded as the actor the core names. Every write publishes `ops.changed` `{id?, what}`.

## Agent tools and slot

| Tool | Level | |
|---|---|---|
| `ops_agents` | read | Live agent identity, host, state and last activity |
| `ops_list` | read | The board by lane at one level (`parent`, or `all`), the queue, filters `stage`, `owner`, `held` |
| `ops_get` | read | One workstream, its roll-up and last 10 activity rows |
| `ops_activity` | read | Without `id`, global activity; with `id`, a workstream roll-up. Filters: `workstream`, `stage` (global), `since`, `source`, `task`; bounded `limit` |
| `ops_streams` | read | The workstreams in flight: all together, or one with `id` (shared services only) |
| `ops_create`, `ops_update`, `ops_move`, `ops_queue_reorder`, `ops_link`, `ops_unlink` | write | Asked of the owner each time (an approval can stand) |
| `ops_seed` | act | A seed preview from the tracker's JSON, opened for the owner; writes nothing |

The `ops` slot (views `ops`, `ops.workstream`, `ops.seed`) gives lane counts, the queue head, what is in
flight with held reasons, task counts and the age of its last activity, and the workstream in front, all from
the working copy, plus a one-line latest activity across workstreams. Cite: `ops:<id>` is `ops.workstream`, resolved from the copy only; opening it runs `ops.open`.

Settings: `ops.tether_command`, or `ops.tether_url` with `ops.tether_token_file`. To use the shared services
instead, see below.

### Shared services instead of Tether

With `ops.warden_url` and `ops.warden_credential_file` set, Operations reads each service directly with a
short-lived Warden token for that audience, and never calls Tether:

| Setting | Read from it | Audience and scope |
|---|---|---|
| `ops.torque_url` | tasks, epics, plans, comments | `torque`, read |
| `ops.tesseract_url` | status namespaces | `tesseract`, read |
| `ops.ops_service_url` | items (`item_list`, `item_get`) | `ops`, `ops.read` |
| `ops.registry_url` | workstreams, and the sessions registered on them | `registry`, `registry.read` |
| `ops.stream_tasks` | Torque tasks whose posts belong to a workstream, as `<workstream id>=<task id>`, for the **Activity** window | |
| `ops.tracker_urls` | the `tracker.json` of each workstream that has one, for the **Activity** window | none: read without a token |
| `ops.status_namespaces` | which status namespaces Activity shows across the fleet; the **Activity** window marks them as the shared channel | |

- The credential is the app's own parent credential. It rotates on every mint under a lock that other Warden
  clients of the same file share. Never point it at the embedded agent's credential.
- **Read-only.** Creating, moving and editing are refused; change items through the ops service.
- Activity also shows the 50 tasks Torque changed last and the configured status namespaces, whether or not a
  workstream holds them. A workstream or stage filter leaves those rows out.
- Not available this way yet: live agents, machines, usage, revision history, the stored queue order, and the
  shared event bus.
- `ops/v2` documents are read as workstreams. Fields only v2 has are not shown.

### Workstreams in flight

The **Activity** window (`ops.streams`, command `ops.streams.open`, routes `GET /streams` and `/streams/{id}`, tool
`ops_streams`) needs the shared services. It is interim, until the shared event bus carries this, and is separate
from the board: its workstreams are Registry records, not `ops/v1` or `ops/v2` items.

- **In flight** means an active workstream with a name of its own that was created, posted to or had its tracker
  updated in the last 7 days. The Registry also holds a workstream for every Torque task, named by its id, and
  `unfiled-*` catch-alls; those are left out. The first page shows the status entries of all of them together.
- **One workstream**: its tracker (open items and blockers first), status entries, the newest comments on its
  tasks (all of them, not only `STATUS` lines), and the sessions registered on it (`correlation/1`). `ops_streams`
  and the route open any workstream by id or name, in flight or not.
- **Trackers** are `tracker/1` documents read from the addresses in `ops.tracker_urls`, matched by their `workstream_id`.
- Agents that still post on a Torque task instead of under the workstream: tie the two in `ops.stream_tasks`, and the
  task's comments show as the workstream's, here and on the first page. So do those of a tracker's coordination task.
- Writers give the workstream as a bare ULID, as `workstream:<ULID>`, as its name, or as the task its tracker is
  coordinated on. A name counts only when exactly one active workstream has it.
- Reads are kept 20 seconds (the Registry's list a minute); an open window reads again every 30. A service that
  fails is named, and the rest shows.

## Not yet

- **Status stream**: read per `status_ns` only (no cross-project read), and every row is "claimed" until
  trusted writers are configured. It is near-empty today, so Torque is the main source.
- **Registry identity**: the `identity` link is added by hand; there is no lookup by key until
  `workstream_ensure` is deployed, and no correlation records as activity.
- **Teams**: no `tether.team` Cite kind; team links show as text. No grouping of activity by team, no
  StateTimeline.
- `ops_request_agent`, `ops_launch_request`, `ops_drop` (phase 1.5), and the Planner → Task Ops hook.
- **A conditional put in Caster** (`caster_put` with an expected revision, refused when the item moved on).
  Until Caster has one, a race between writers can still lose a write (see Writes); with it, `putOver` becomes
  a plain compare-and-swap loop.

### Settle and Send to orchestration

A Complete workstream can be **settled**. Its stage stays `complete`; Caster keeps
`settled_at` (RFC3339), `settled_by`, and `settled_summary`, a one-paragraph snapshot
of the reviewed revision, completion checks, linked-task counts, tracking read time
and source warnings. Complete is the owner's judgment: unfinished linked tasks or
unavailable tracking sources are recorded, not silently treated as done. A same-stage
transition records the action. **Unsettle** clears those three fields and records
another transition; previous summaries remain in Caster revisions.

Board and `ops_list` hide settled workstreams by default. **Show settled** includes
them; Activity and direct workstream History remain available. Hiding a settled
parent promotes unfinished children to its nearest visible ancestor in the board
projection only. It never reparents or deletes documents. Unsettle before moving a
settled workstream to another stage.

- `POST /workstreams/{id}/settle` and `/unsettle`: `{base_rev}`.
- `GET /board?show_settled=1`; `ops_list` accepts `show_settled: true`.
- `ops_settle`: `{id, base_rev}`, a write tool requiring owner approval.

**Send to orchestration** is an owner-only action on Planned, Parked and Queued
cards and workstream headers. The dialog accepts an optional note. Configure
`ops.sender_address` with Surface's Tether identity; the existing Ops Tether link
must permit `tether_message_send`. This is the only additional Tether capability.
It asks the Lead Orchestrator to sequence and launch by current priorities (or
its judgment when none are set) and queue for execution. The Orchestrator handles
acknowledgement, stage movement and dispatch.

`POST /workstreams/{id}/orchestration` takes `{base_rev, request_id, note}`. The
request ID is a fresh UUID per intentional send and must stay unchanged for retries.
The note is limited to 4096 bytes. Tether receives `kind=request`, subject
`Sequence and launch: <title>`, and these flat payload fields:

- `kind=request`, `to=@claude-code`, `re=ops:<id>`, `attention=agent`,
  `awaiting=@claude-code`, plus the subject and request body;
- `intent=sequence_and_launch`, `schema_version=1`, `request_id`,
  `workstream_id` (the Ops ID / Registry key), optional `registry_id` from the
  workstream's Registry identity link, `title`, `stage`, `links:[{kind,id}]`,
  `note`, `cite=ops:<id>`, `requested_by`, and RFC3339 `at`.

Before delivery, `orchestration_request` stores `{at,note,message_id,request_id}`
with an empty receipt, plus the exact sender and serialized payload for recovery.
Those recovery fields stay out of the public Workstream JSON. Delivery uses a
stable Tether idempotency key. A failed or ambiguous send remains **Send pending**;
retry sends the same envelope, including after restart. A received message ID is
recorded without overwriting intervening stage changes, adds an Ops activity row,
and displays **Sent to orchestration**. Pending requests must be retried before
starting another. The badge confirms delivery, not execution. Caster remains the
record; no local-only outbox or dispatch mechanism is introduced.

All three action routes reject delegates. Sending has no agent tool: an agent
cannot bypass the owner's dialog through Ops. Settling through `ops_settle` uses
the usual owner-approved write-tool path.

### Fleet

The board's Fleet tab and read-only `ops_fleet` tool share the Cerberus health
projection (`GET /fleet?host=...`). The selected machine is saved in the window's
`host` argument. Tether agent placement uses the same reader and row as Agents;
unknown placement is counted, never inferred from names.

The preferred source is `cerberus_fleet_snapshot` v1: at most 100 hosts and 12
recent five-minute buckets, with CPU utilization, memory and per-mount disk usage.
Empty buckets and nullable metrics remain unknown. Each bucket shows the latest
actual observation, not an interpolated value. Older collectors may lack CPU
utilization or per-mount disks. If the snapshot read fails, the view labels its
fallback to bounded `cerberus_host_list` (four pages of 25) plus the selected
host's `cerberus_host_samples` (one hour, 5m grain, 12 entries). Fallback CPU is
core count, and fallback history contains averages. Load is never called CPU
utilization. Inventory connection details and hardware identifiers are omitted.

Fleet refreshes every 30 seconds while mounted, without overlapping browser
requests. The module shares cached reads, including failures, for 30 seconds
across tools/windows; upstream calls have a 20-second request deadline. No
background probes or machine-control actions are added.

## Workstreams in flight: one channel (S23c)

The Activity window (`ops_streams`) lists the named Registry workstreams active in the last 7 days and
opens one with its tracker, activity and sessions. The rows are the Ops service's **`activity` verb**, asked
by the Registry workstream id (`workstream:<ULID>`) through `ops.ops_service_url` with the app's own Warden
identity (audience `ops`, scope `ops.read`): status posts, the Torque comments of the tasks linked to the
workstream (Ops merges them) and the workstream's launch records, in one ordered answer. Nothing here reads
Tesseract or Torque, or matches ids, names or coordination tasks: that is the service's job.
Status posts are marked as the shared channel; a launch record is a **Sessions** row; a comment is a
**Comments** row. If the service could not read one of its sources whole (`sources` in its answer), the view
says which, so a quiet workstream is never confused with an unread one. At most 80 workstreams are asked about
per refresh (the feed says when more exist), six at a time.

Until Torque links a coordination task to its workstream (task `metadata.workstream_id`), the `stream_tasks`
setting (and the tracker's coordination task) still ties its posts to the workstream: those comments are read
from Torque by hand, with the post's tag (BLOCKED, DECISION NEEDED, MILESTONE...) as the state, and a comment the
activity answer already holds is shown once. Once the link exists the setting can go.
