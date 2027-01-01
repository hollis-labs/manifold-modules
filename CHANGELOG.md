# Changelog

## Unreleased

## [0.13.0] - 2027-01-01

- Exercise retry boundaries with a controlled delivery clock. Match the runtime
  journal mode for Scratch import tests and bound parallel disk-heavy suites.

- Surface v0.42.0 exposes local save actions from selected modules. Notes and Drafts
  create documents, Scratch uses its add command and Frag refuses to replace an
  occupied draft when receiving a reference. Normal draft editing is unchanged.

## [0.12.0] - 2026-12-27

- **Agent Chat: front desk shadow trial.** An opt-in, owner-only preview (`front_desk_trial`, off by default) of how one agent's incoming messages would be handled: it samples completed owner-facing replies or incoming mail after enrollment, splits separate asks, proposes ask me / request options / hold for digest per item and stores your corrections privately. It never sends, acknowledges, collects or marks anything read. Stop with **Stop shadow** or **Return to Direct**. New Chat store migrations 0006 and 0007.

## [0.11.0] - 2026-12-27

- Select Surface v0.40.0 or later (bare ULIDs chip only once resolved; the Tether chat consumer header), align all six npm packages and the registry with it, and rebuild. CI now requires the corpus's prose cases against the selected Surface.
- **Agent Chat: the consumer identity on every Tether call.** With Consumer identity (`consumer`) set, every request chat makes to a Tether host carries `X-Tether-Consumer`: everything the page reaches through the proxy (opens, sends, lists, session reads and controls, conversations) and chat's own calls (status, session lifecycle, session chips, usage, paired-machine installs, the mailbox). It overrides whatever the page sent, and a page's break glass is always dropped: the `X-Tether-Any-Consumer` header and the `any_consumer` query parameter (in any case or escaping; other parameters byte for byte). App connections get neither. The body stamp on open and send is unchanged. Empty sends none.
- **Connect: fixed request headers and the Tether consumer.** `connect.HTTP` has a `Header` sent on every request, and `HTTP.WithTetherConsumer` sets `X-Tether-Consumer` for the Tether reads (`TetherSessions`, `TetherSeats`, `TetherSession`, `TetherEvents`) and the launch and close writes of `EnableTetherWrites`.
- **Cite: Torque and Tesseract references resolve over HTTP.** The tether module has four new owner settings (Integrations): `torque_url`, `tesseract_url` and an optional token file for each. With a URL set, Torque tasks, epics, projects, sprints and plans, and Tesseract items and keys, are read from that service's HTTP API through Connect, so their chips, cards and records work without a Tether gateway. The gateway still answers agents, messages and Caster, and stands in for a service whose URL is empty. Previews and records are unchanged. Each kind is ready when its own service is reachable one way or the other.
- **Connect: record reads.** `connect.TorqueRecords` (`Task`, `TaskComments`, `Epic`, `Project`, `Sprint`, `Plan`) and `connect.TesseractRecords` (`ItemHistory`, `Item`, `KeyHistory`, `WorkspaceCurrent`) read one record by id as the provider answers it. A refusal is a `*connect.RecordError` with the provider's code, matching `connect.ErrNotFound`, `ErrDenied` or `ErrUnavailable`.

## [connect/v0.4.0] - 2026-12-27

- `connect.TorqueRecords` and `connect.TesseractRecords` record reads, `connect.HTTP.Header` and `HTTP.WithTetherConsumer` (listed under 0.11.0).

## [0.10.0] - 2026-12-27

- **Cite: more references are recognised, and a corpus keeps it that way.** A shared detection corpus (`internal/citecorpus`, fabricated values, byte-identical to Surface's) runs through the module kinds and server parsers. The misses it found are fixed, and inline code that is wholly one id becomes that reference.
- **Cite: Tesseract and Tether session references.** New `tesseract.item`, `tesseract.key` and `tether.session` kinds with resolvers, so a knowledge item, a handoff key or a session id shows as a chip with its own card (Handoff and History for knowledge items).
- **Agent Chat: Send to….** A reference can be sent to an agent, a session or a new session from its card, its record or the actions menu, or dropped on an agent in the roster. Every send asks for confirmation first.
- **Agent Chat: Connections lists your paired machines.** The Connections dialog shows each paired machine with a Connect button, and Disconnect removes the right one.
- **Agent Chat: a consumer identity on what chat opens.** A new owner setting, Consumer identity (`consumer`), stamps `context.consumer` on the sessions chat opens and the messages it sends through Tether, overriding anything the page supplied. Only those two routes are changed, the rest of each body is forwarded byte for byte, and an empty setting changes nothing.
- Select Surface v0.39.0 or later, align all six npm packages and the registry with it, and rebuild.

- **Agent Chat: references you paste or type become chips.** A task id, a path, an artifact, pull request, image or web address in the message you are writing shows as a chip behind your text, and stays a chip in your sent message. Backspace just after a chip, or Escape just after pasting it, keeps that one as plain text, in the message it is sent in (bound to that message as it is sent); a queued message keeps its choice through Edit, and so does the draft it is put back into. The text sent to the agent is unchanged. Needs a Surface page SDK with `useComposerChips` (`plainKeys`, `keepAsText`) and the `prompt-input` registry item with `marks`.

- **Connect: code highlighting through the Diff Service.** `connect.HighlightBlocks` sends a batch of code blocks to `/v1/highlight` and returns each block's lines as role-tagged tokens, never HTML, for the app's palette to colour. `connect.ShikiRole` maps the pinned github-light colours to roles. Each failed block is reported separately, and the batch fails as one on transport, denial or schema errors.

- **Topics: what you and each agent are working through.** A new `topics` module, and a Topics button beside Activity in Agent Chat. Each topic has a list of items to check off, with the one in focus first and the rest in priority order; the agent sets the order and you can drag to change it. Settle & archive takes a topic off the list without checking anything off. A topic belongs to an agent and one chat manages it at a time, until it is released, settled, moved by you, or its chat is archived or deleted. With each topic the agent keeps the story so far, where you left off, how you work on it and what it relates to, so its next chat can pick it up. Select the `topics` module to get it; agents need this app's tools (`topic_*`) granted by their host. Chat now publishes `chat.session.archived`.

- **Agent Chat: no "Primary" under agent names.** Agents on the app's own connection show just their name, with their sessions underneath. Agents on other connections still name theirs.

- **Agent Chat: asks for the model when you start a session.** When the host offers a choice for an agent, clicking an agent with no sessions, "+" and New session in its "…" menu all open one dialog for provider, model and effort, with the defaults selected. It replaces the small menu beside "+". Agents with no choice start at once, as before.

- **Agent Chat: start, restart and stop from the roster.** The "…" menu on an agent and on each of its sessions has Start, Restart and Stop, whichever apply. On an agent with several sessions they act on all of them, and the menu says how many. An agent's menu also has New session.

- **Manifold Connect** adds typed write operations (`Operation`, `EnableOperations`, `Execute`): opt-in, source-scoped, revision-checked, idempotency-keyed writes with typed conflict, denial and unknown-outcome errors, no blind retry, scoped cache invalidation, catalog diffing and generated client methods. Existing `Action` / `Mutation` are unchanged. See `connect/WRITES.md`.

## [connect/v0.3.0] - 2026-12-27

- `connect.HighlightBlocks` and `connect.ShikiRole` for the Diff Service (listed under 0.10.0), plus the typed Pipeline, Fleet, Tether, Ops and Registry operations merged since connect/v0.2.0.

## [0.9.0] - 2026-12-19

- The Diagram editor and its SVG and PNG exports now use the shared Surface diagram renderer. Read-only views in other apps can display the same saved body with Surface's `DiagramView`.
- Select Surface v0.38.0 or later, align all six npm packages and the registry with the selected SDK, then install the `diagram` item and rebuild. Existing saved diagrams keep their coordinates. Connect has its own version.

- **Agent Chat: choose the provider, model and effort for a new session.** When the host lists `runtimes` for an agent, a small menu beside "+" offers them; "+" alone still starts the default. The session header shows what that session runs with. Agents whose host lists no choice look as before. Needs a Tether v2 host with per-session runtimes.

## [0.8.0] - 2026-12-19

- Diagram keeps its resizable library open beside the drawing on wide screens. Narrow views have a way back to the list. Switching drawings or starting a new one asks before discarding edits.
- Fixed the template menu and improved fitting wide drawings on small screens.
- Use Surface v0.37.1 or later. Sync the matching registry, including `sidebar`, and install the new Diagram dependencies `item` and `icon-button`. See [how to reuse the editor](README.md#reuse-the-diagram-editor). Connect remains independently versioned.

## [0.7.0] - 2026-12-18

- Notes uses shared navigation rows and nearby destinations. Drag a note title, use its route icon or select a destination with the keyboard. Routing still asks for confirmation and transfers a reference to the note.
- Upgrade the collection with Surface v0.37.0 or later. Match the npm packages and registry to the Go SDK, sync the `item` component and rebuild the page. The independent Connect module keeps its own version.

## [connect/v0.2.0] - 2026-12-18

- Declare app connections at startup with dedicated keys or scoped Substrate pairing. Restore working connections after restart and isolate setup failures per provider.
- Opt into renewable Warden bearers or exchange a Substrate key for a narrower short-lived token. Hosts can supply a custom token source. A 401 can retry a bodyless GET once. Writes are never replayed by the credential transport.
- Generate clients offline from built-in provider profiles. Read Cerberus inventory and stored fleet metrics, select server-side Cerberus operations explicitly, and resume shared Events activity by workstream.
- Upgrade the independent Connect Go module with Go 1.26.12 or newer. The standalone example uses Substrate v0.2.0. Existing direct key profiles continue to work.

## [0.6.0] - 2026-12-18

- **Connections** adds a browser setup module. The host supplies a connection manager. Users can pair, stage credentials, test and activate a binding.
- **Agent Chat** reads approvals on the chat wire, opens the approvals queue from the roster, and offers restart in session controls. Profile dialogs name the provider and the proxy forwards adapter and mode.
- **Manifold Connect** ships independently as `connect/v0.1.0`. Its Go SDK includes generated clients, connection management and credential rotation. The control example combines Torque edits with Reporting costs and read-only Cerberus resource status.

- **Activity finds more trackers.** A tracker whose `workstream_id` is a slug of its own is matched to its workstream by its title (the Registry name), and a tracker that lists its rows under `tasks` is read as `items`.
- **The Activity window reads the Ops `activity` verb (S23c).** Each workstream's rows now come from the Ops service's `activity(workstream)`, asked by the Registry workstream id: status posts, the comments of the tasks linked to the workstream and its launch records together, one channel by workstream. The view no longer reads Tesseract or Torque itself or matches names, ids and coordination tasks. Needs `ops.ops_service_url` (the Ops `/mcp`) beside the shared services settings; an activity source the service could not read whole is named in the view's errors, never shown as an empty workstream.
- **Operations over the shared services.** With `ops.warden_url` and `ops.warden_credential_file`, Operations reads Torque, Tesseract and the ops service directly with the app's own Warden identity, read-only, without Tether. Activity then also shows recent fleet-wide tasks and status entries that no workstream holds. Apps that use the Tether settings are unchanged.
- Operations reads `ops/v2` items as workstreams.
- **Workstreams in flight.** A new **Activity** window (and the `ops_streams` tool) shows the named Registry workstreams active in the last 7 days with their status entries together, and one workstream's tracker, status, comments and sessions. Needs the shared services settings and the new `ops.registry_url`; trackers come from the new `ops.tracker_urls`, and `ops.stream_tasks` ties in a Torque task whose agents post there.

## [0.5.1] - 2026-12-15

- Move the collection to Surface `v0.34.1` (SSH connection multiplexing and single-call remote `ReadDir` in core Places).
- **Notes (remote Places performance):** Avoid per-file `ReadFile` calls when listing notes in a remote SSH Place; hydrate `# Heading` titles in a single `Grep` call and cache remote listings briefly (15s TTL, invalidated immediately on writes, renames, deletes, and folder/place changes).

## [0.5.0] - 2026-12-15

### Surface v0.34.0 and shared core Places for Files and Notes

- Move the collection to Surface `v0.34.0` (`go.mod` and `collection.json`).
- **Files uses core Places (`module.PlacesOf`).** Local and SSH remote places are stored in Surface's shared Places registry (`Settings → Places`) instead of a Files-only list. Existing local places in `files.db` and legacy `files.remotes` entries migrate automatically into core Places on first start, and `files.*` routes, tools, citations and palette search continue to work across both local and remote places.
- **Notes supports core Places (`notes.place` and `place:<id>`).** Notes can now point at any shared core Place — local or SSH remote — by setting `notes.place` to a place ID (with an optional relative subfolder in `notes.folder`) or by setting `notes.folder` to `place:<id>[/<subpath>]`. Listing, reading, editing, creating, renaming, deleting, search, backlinks, asset serving and file resolution all work over core Places.

### Notes: a calmer library, safer editing and reference routing (#12)

What users get:

- **A tighter library.** One line per note: its title, with the folder shown only where it helps (and the matching line while searching). Notes with the same title are told apart by folder or file name. Each row has its own **…** menu (open in a new window, rename, delete with the existing confirmation) that acts on that note whatever is open, on touch and from the keyboard. A note with unsaved words shows a **Draft** marker, so it can still be found after you switch notes. Saving never moves a row under the pointer.
- **Read and Edit are the main switch**, with Split as a secondary choice and a way out of it. The existing **A note opens in** setting (`notes.layout`: preview, edit or split) stays the single default; a temporary switch never changes it, and a note you just created always opens for writing (including from the **New note** and first **today's note** commands).
- **Route a note's reference.** Drag a row, or choose **Route…**, to send the note's reference (never its text, selection or unsaved body) to Drop Pad, the agent's context tray or the clipboard. Routing shows a preview first, Escape cancels, and nothing is sent without confirming.
- **Editing that protects your words.** Unsaved words survive leaving a note, a save that fails (with a clear retry), a note deleted elsewhere (restore it with your words), a conflict (use theirs or keep mine, reversible while you have not written on) and a narrow-window round trip, which also keeps native undo. The window asks before closing while words are held. A note that could not be read opens read-only, so nothing is saved over it.
- **Changed: no content-bearing generic actions from an open note.** The header of an open note no longer carries the SDK's generic object menu, which was given the note's text (including unsaved words) and so offered **Copy raw**, **Save as…**, **Export as Markdown**, **Forward to agent**, **Add note**, **Pin**, **Bookmark** and **Add to agent context** with that content. This follows the approved reference-only design for Notes (no unsaved body in anything that can be transferred). The generic menu is still reachable under **Route… → More actions**, for an identity-only object (kind, id and title, never the text): every entry remains and none is disabled, and the ones that read content act on the reference. **Export as Markdown** downloads a file with the note's title, reference, kind and id; **Copy raw** copies the reference (or the saved Cite record the app holds, never the editor's words); **Save as…** (Scratchpad, Frag, a note or a draft) carries only the title and reference. The note's own **…** menu (open in new window, rename, route, delete) is on its row and in its header.
- **Narrow windows and large text.** The library moves behind **All notes** below 640 px at the normal text size and earlier as text is scaled up; controls are at least 24 px; long titles, folders and unbroken references wrap.

Module and registry notes:

- Notes adds the `notes.place` setting (optional core Place ID); `notes.layout` keeps its values.
- Notes now lists `dropdown-menu` among its registry requirements (and no longer imports `item` or `toggle-group` directly). Apps that install Notes' closure from the pinned Surface registry get the extra item.
- Uses only the installed public SDK (`formatObjectRef`, `useObjectActions`, the Cite transfer convention, and `ObjectActionsMenu` for the reference-only Route dialog menu). Drop Pad appears as a destination only while an app registers it.

### Visual and narrow-layout passes across modules (#13–#17)

- **Scratch and Viewer (#13):** focus/touch-reachable open buttons, rounded pins, long-word wrapping, and removal of call-site restyles.
- **Chat, Work, Trackers, Workflows, Inbox, Approvals (#14):** touch-target sizing, wrapping, and shared theme tokens.
- **Align, Diagram, Drafts, Frag, Reader (#15):** glow, token, wrapping, and narrow-layout polish.
- **Ops, Registry, Viewer, Drafts, Design (#16):** status tones, shared type roles, narrow layouts, and error states.
- **Trackers, Registry, Workflows (#17):** card bodies and tab strips survive narrow widths.

## [0.4.0] - 2026-12-13

### Chat: a personal roster across apps, services and paired machines (#6)

What users get:

- **A personal roster.** Each signed-in person keeps their own aliases, pins, order, hidden agents, filters and personal groups. **Remove from chat** and **Manage agents → My roster** edit the list, and **Browse agents** adds agents back. Removing an entry never deletes an agent, its history or its upstream identity. The existing `pinned_seats`, `seat_names`, `hidden_seats` and `hidden_kinds` settings now only seed the owner's profile until its first save.
- **Connections.** Add other Manifold apps, agent services and Exo hubs to one roster, each with its own label and credential. Disconnect revokes the route and deletes the local token file. It doesn't touch the remote service or its token.
- **Session controls** on connected services that support maintenance: pause, stop, strict resume, or start fresh with a handoff note.
- **Create local agent** (owner only, identity enabled): install a first local assistant from an operator-approved model catalog.
- **Deploy agent** to an explicitly paired machine, then switch an installed agent's model or remove and restore it from **Manage agents**.
- Chat with directory contacts through an optional mailbox, and follow Exo tasks in chat.
- The approvals overlay keeps settled requests filtered out across every source.

New Chat module store. Apps must back it up:

- Chat now declares a module store, `<app data>/modules/chat/chat.db`, with migrations `0001`-`0005`: `roster_preferences` (per-viewer preferences) and `chat_sources` (connections, with `kind` and per-grant targets). The migrations run on first start.
- Every app that includes Chat must declare this store's backup in its deploy descriptor (a `sqlite_backup` preflight entry for `modules/chat/chat.db`) and add it to the host backup sources. Without that entry, the `deploy.stores` check fails, as it does for Studio today. This store is separate from the app's top-level `chat.db`.
- Connection tokens are stored as per-connection files (mode 0600) in the module data directory, in plaintext by default. Set `SURFACE_CHAT_TOKEN_STORE=systemd` to encrypt new tokens with user-scoped systemd credentials. Keep that directory and its backups private.
- The collection's registry requirements now include `checkbox` and `textarea`.

Integrations: all of them are optional. Local agents and the primary `chat.url` service work without any of them, and a missing integration leaves local and direct chat available.

| Integration | Turn it on with | Needs |
|---|---|---|
| Manifold app or agent service | **Connections** | The remote app's or service's URL, plus a dedicated key if it requires one |
| Tether v2 sessions | **Connections → Agent service** | A Tether key with `tether.session` |
| Exo tasks | **Connections → Exo tasks** | An Exo hub key. Read-only by default; **Allow queued messages** also needs the hub's write permission |
| Paired machines (**Deploy agent**, **Manage agents**) | `SURFACE_CHAT_MACHINES` | Per host: a Tether catalog, a `tether.session` key and a separate `tether.install` key |
| Mailbox | `SURFACE_CHAT_MAILBOX` | A Messaging address and credential, plus a trusted directory executable |
| First local agent | `SURFACE_CHAT_APP_ID`, `SURFACE_CHAT_LOCAL_MODELS` and related settings | Identity enabled and a loopback OpenAI-compatible model |

Exo, Tether and the paired machines keep control of their own runtimes. Disconnecting a connection leaves remote tasks, sessions and installations running. `modules/chat/README.md` has the setup steps.

Upgrade notes:

- Drain any queued chat messages before upgrading. The new client won't replay messages that were queued against the old unqualified chat endpoint.
- The browser proxy no longer forwards `PATCH /seats/{id}`. Session titles have their own route.

## [0.3.2] - 2026-12-13

- Released from `maint/v0.3` as v0.3.0 plus the Drafts icon fix below (#7) only. It retracts v0.3.1.

## [0.3.1] - 2026-12-13 (retracted)

- Drafts: the **New** button shows its icon again. It used `file-plus-2`, a lucide alias that is no longer in the icon set; it now uses `file-plus-corner`, as Diagram does (#7).
- Tagged from main by mistake, so it also carries the Chat roster work (#6): a personal roster across apps, services and paired machines, a new Chat module store (migrations 0001-0005), and Exo, Tether and machine integrations. That work is not documented here yet and will be released separately. Use v0.3.2 for the icon fix alone.

## [0.3.0] - 2026-12-12

- Chat: owners can **Settle** an approval in the approval overlay (one row, or **Settle all**). It leaves the attention queue while the decision itself is untouched, and it can be found and restored in Requests. This needs a host with Surface's settlement interface (Surface v0.31.0 or later); older hosts keep **Dismiss all** (#3).
- Move to Surface v0.32.0 and Substrate `70c58ddc26e8` (Substrate's opt-in service discovery and telemetry modules).

## [0.2.0] - 2026-12-03

- Adopt Surface v0.30.0 shared headers, sidebars, activity timelines, cards and navigation across the module views. Apps can read the updated registry requirements for their selected modules from `collection.json`.
- Update Chat with a hierarchical seat roster, dock context, and a contained Activity overlay. New rosters use the shared sidebar width, and saved widths remain effective.
- Update Operations board lanes and detail peeks, Files breadcrumbs and sortable rows, Registry record headers, Drafts review actions, and the Usage overview.
- Apply compact cards in Usage, distinguish current and prior chart series using theme colors, and show contextual status and risk colors in Chat requests and Operations details.

## [0.1.0] - 2026-12-01

- Extract reusable Go/web modules from Surface into an independently released collection, preserving filtered history, original license and partial pre-move ancestors.
- Generate collection package/web/registry metadata from registrations and actual frontend imports; consume the app's selected Surface SDK and registry closure.
- Reuse canonical pinned-SDK style policy and retain the reviewed module-only legacy baseline with no new-debt allowance.
- Verify public contract seams, module concurrency, frontend/browser behavior and external-source production builds with app-owned edit and missing-entry probes.
