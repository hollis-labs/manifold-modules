# Chat

The roster shows agents provided by this app and the connected services you can access. Local agents work without a service connection. The roster has no dependency on a fleet directory.

## Personal choices

Each signed-in person can use **Set personal alias**, pin and reorder agents, hide agents and choose filters. Clear an alias and press Enter to return to the published name. A hidden agent with a pending question stays visible within the current scope. Approval prompts use the identity supplied by the source. Changes to the shared organization structure and explicit session controls still go to the service.

The module stores personal choices in its own SQLite store. With authentication disabled, everyone using that app shares one local profile. Existing app settings remain shared configuration. They seed the owner or local profile until its first save. New personal choices never go into app settings.

Choose **⋯ → Remove from chat** on any agent, or open **Manage agents** to edit the full personal roster. With paired machines, the first tab is **My roster**. This list includes hidden agents and saved references to unavailable sources. It works without Tether or any deployment permissions. Removing an entry clears its pin, personal groups and current selection, preserving its alias. Use **Add back** in the open dialog or **Browse agents** later. Re-adding does not restore pins or group membership. No agent process, upstream identity, task or history is deleted.

## Personal groups and connections

In the agent sidebar, open **Connections** to add a trusted service. Give it a distinct label, its HTTPS URL (or loopback HTTP) and, if required, a dedicated bearer token. A signed-in owner can connect private services. The additional routes are unavailable to other accounts and service keys. With authentication off, anyone who can access the app acts as its single operator. Only use that mode in a trusted local environment.

Choose **Manifold app** for a Surface application that exposes its own agents. Enter the app’s base URL, including any path prefix. If it requires identity, open **Settings → Integrations → Manage API keys**. Earlier versions may put API keys in the account menu. Choose **Chat with** the specific agent or app assistant and set an expiry. Connect a second agent at the same URL with its own label and key. The host identifies each grant. Earlier hosts may offer only app-wide **Read and act** access. Upgrading leaves existing permissions intact. **Agent service** connects a standalone service with the chat and lifecycle protocol. Connecting tests the agent list at the chosen destination before storing the credential. The test never sends a message or follows a redirect.

**Browse agents** searches local and connected sources by agent name, connection, summary, ID, adapter or model. Use **Add to chat** or **Remove from chat** to choose individual agents. Newly connected agents and ready built-in assistants start unselected. Existing connections and additional agents installed in this app keep their original visibility. Removing a selection also removes its pins and personal group memberships. Aliases survive. Unavailable selections retain their references without live controls. Disconnecting retires the whole connection identity.

The app checks each native assistant’s setup metadata separately. A ready assistant opens its own conversation, including its attachment and input lease. An assistant already proxied through another service is excluded. Built-in assistants have no forwarding or lifecycle controls. Ordinary agents inside a connected app can receive forwards, with session management staying in that app. The roster does not recursively import the other app’s connections. Selections control presentation only. Authority always comes from the source.

Select **New personal group**, choose agents from any visible sources and save. A group can include agents with identical display names. Pick the group from the source filter to edit it. A group stores references only. Deleting one leaves its agents, runtime policy, conversations and shared organization unchanged. Unavailable members remain until explicitly removed. The original agency, division and cell editor remains scoped to the primary service.

**Disconnect** revokes the private route, cancels its streams and removes the local token file. It leaves the remote process and remote token active. Revoke the token at its issuer when retiring a connection. Adding the URL again creates a fresh identity. Unsent messages bound to the retired route stay in their old browser storage and never follow a new connection. Before upgrading, drain legacy queues that used the unqualified chat endpoint. The new client cannot safely replay those against an unknown source.

## Tether v2 sessions

Under **Connections → Agent service**, enter the Tether base URL and a dedicated key with `tether.session` access. Select the published agents to show in this roster. Opening one starts or attaches to a session on its own host. Tether retains control of its runtime and stored history. The connection key can cover multiple sessions on that host. Selecting one agent is a display choice and does not narrow the Tether key.

**Session controls** appears on private service connections when the host reports maintenance support. Pause new messages while idle, stop the runtime, then choose **Resume saved session** to require strict resume. A failed restore keeps the pause. **Start fresh with handoff** needs a note and confirmation. This replaces the saved runtime reference. Existing chat history stays visible. Release the pause before continuing. Tether keeps the note until the next successful prompt. Disconnecting alone leaves the runtime and any pause in place.

The module handles `POST /sources/{source}/sessions/{session}/lifecycle` for the owner’s selected agent and conversation. It verifies live state, denies active work and keeps direct maintenance and native selection routes out of the browser proxy. A pending note cannot be overwritten here. The browser cannot supply a runtime reference. The host remains responsible for durable state, queue admission, approval checks and runtime startup. These controls do not reconfigure a host, import a fleet or provision a new machine.

## Assistant response modes

With a matching Surface host and chat SDK, the local built-in Assistant can advertise an optional Quick chat model. New composer views start in **Quick chat**. **Full tools** retains the app's normal tool policy. Use it for attached context and larger inputs. The mode is stored with each queued message. Mode selection is confined to this composer. Other connected apps, local agents and service sessions keep their own provider behavior.

## Exo tasks

Choose **Connections → Exo tasks**. Enter a unique name, the hub base URL and a dedicated API key created in Exo. The default is read-only. The optional **Allow queued messages** setting also requires the hub's write permission. That key can have wider access at its issuer. A narrow single-agent key from a different app cannot open this connection.

Choose **Add to chat** for each task you want to follow. The connection and task ID identify the thread. The attempt picker shows that attempt’s worker text and inbox entries. No raw terminal, approval or tool events appear here. The UI marks partial history at the upstream limits of 200 inbox messages or 2,000 events. The visible thread refreshes every ten seconds.

The server rechecks the active attempt and running session before queuing a message. A draft stays bound to the attempt where it started until explicitly reassigned. Inspect the inbox before retrying uncertain delivery. Exo owns scheduling, interruptions, session control and retries. Disconnecting leaves workers and tasks running.

## Optional mailbox

The signed-in owner can browse verified directory contacts and add them to a personal roster. Each contact supports asynchronous requests and replies. Its home system keeps control of its sessions and tools. Other accounts and service keys have no mailbox access.

Set `SURFACE_CHAT_MAILBOX` to the absolute path of a private JSON file with the following fields. Keep this file and the credential readable only by the service user. Give this installation a dedicated pull endpoint.

| Field | Value |
|---|---|
| `owner` | The local identity user ID of the designated owner |
| `address` | The mailbox's full Messaging address |
| `url` | Messaging base URL, HTTPS or loopback HTTP |
| `credential` | Absolute path to a credential for this endpoint. For `SURFACE_CHAT_TOKEN_STORE=systemd`, encrypt it with user-scoped systemd credentials named `chat.mailbox`. The default store expects plaintext. |
| `directory` | Absolute path to a trusted executable. It runs without arguments with only HOME and a minimal PATH. |

The directory returns JSON with an `agents` array. Each entry supplies `principal`, `address` and `presence` (online, stale or offline), with optional `runtime` and `host`. Discovery and sending require matching principal and full address in the active Messaging directory. Roster references also include the service and sender. A missing integration leaves local and direct chat available.

**Send request** asks for an answer. **Reply** links to a specific incoming message. Opening a thread reads the latest 100 log entries for that address. **Collect mail** accepts up to 50 deliveries across the entire dedicated mailbox, including contacts outside the current view. It does not pull from the agents' own inboxes. The service retains the delivery log. Directory membership never grants runtime control.

## First local agent

This optional setup path is for an application with identity enabled. The owner can select **Create local agent**, name the assistant and choose from local models offered by the operator. The application sends a fixed test prompt to the chosen model, checks the response, validates the definition and publishes the two matching provider files together. A failed check leaves setup available. Installation is local to the application and grants no fleet membership.

To enable setup, configure the service with these values. Here `<dir>` means the chat module’s private data directory, normally `<app data>/modules/chat`. Supply absolute paths in the environment.

| Setting | Value |
|---|---|
| `SURFACE_CHAT_APP_ID` | The application ID |
| `SURFACE_CHAT_LOCAL_MODELS` | Path to the operator’s JSON array of models |
| `SURFACE_AGENT_PROVIDERS_FILE` | `<dir>/local/providers.yaml` |
| `SURFACE_SEATS_DIR` | `<dir>/local/agents` |
| `SURFACE_CHAT_ACTIVATION` | `manual` for a user-managed restart, or `supervised` when a manager restarts clean exits |
| `SURFACE_CHAT_TOKEN_STORE` | `systemd` on Linux to protect new connection tokens with user-scoped systemd credentials |

Example catalog entry in the array

```json
[{"label":"Local assistant","model":"example","url":"http://127.0.0.1:11434/v1","context":32768}]
```

The URL must be an OpenAI Chat Completions endpoint on IPv4 loopback with a port and `/v1` base path. Set `context` to the model server’s actual per-request context size. The minimum is 16384 tokens. Verify a full agent turn with the app’s tools before offering a model. The short probe verifies inference only. The first turn can take several minutes on CPU. Only the owner can read options or submit the installation, and the browser cannot supply a URL, path, key or model outside the catalog.

In supervised mode the owner confirms a brief interruption. Surface receives an interrupt after a successful first installation, drains requests and exits. The manager starts it again. The browser waits for the local conversation to appear. Manual activation leaves the server running until its owner reopens it. The installer cannot replace an existing local installation. Additional agent installation, custom templates and provider editing are separate work.

The systemd store requires user-scoped `systemd-creds` on the server. Back up the host's credential material separately. Existing plaintext connections need to be reconnected when changing stores. Encryption failures never fall back to plaintext.

## Integration

- Read the current profile with `GET /api/m/chat/roster/preferences`. Save with `PUT` to that route using the latest `tag` and the updated `preferences`. Reload on conflict. The server derives the viewer from the request. Service credentials cannot read or write profiles.
- The `chat.roster.changed` event invalidates cached views. Its payload contains no viewer, agent or preference data.
- Personal references only decorate entries returned by a source. A saved reference cannot add an agent, grant access, launch a session or change a published name. The browser proxy no longer forwards `PATCH /seats/{id}`. Session titles have a separate route.
- The primary app connection still uses `chat.url` and `chat.key_file`. Its legacy identity is a URL fingerprint. Replacing a service in place can reuse its preferences. Use separate named connections for independent services. Connections identify routes, with no automatic deduplication by URL, Registry identity, or agent name.
- `GET /api/m/chat/sources` returns allowed connection IDs and labels. `POST` accepts a name, URL and optional write-only token. New clients also specify a `kind` of `app`, `service`, `exo` or `exo-queue`. Omitting it preserves the original standalone behavior for older clients. Named credentials live in per-connection files with mode 0600 in the module data directory. The default stores plaintext. The systemd option stores encrypted credentials. Keep that directory and backups private. `DELETE /api/m/chat/sources/{id}` removes a private connection. A `chat.sources.changed` event carries no connection details.
- Action, conversation and usage routes use `/api/m/chat/sources/{id}/h/…` and `/api/m/chat/sources/{id}/usage/…`. The source authorizes the connection token. A roster reference grants no additional authority. For an app connection the server translates only the supported conversation and additional-agent paths to the remote app’s native API. The private `GET /sources/{id}/assistant` route returns a limited view of a ready native assistant. Local references use the app's own endpoints. Only the primary service receives any configured app MCP override.
- This version supports the existing agent chat and lifecycle protocol. Terminal-only entries are excluded. Services without an aggregate approvals endpoint can still present decisions in their conversations.
- A service without the Agency > Division > Cell structure (Tether v2) shows a flat roster: the module answers the structure read with an explicit "not supported" instead of passing the service's 404 to the page.

## Deploy to a paired machine

**Deploy agent** appears for the designated signed-in owner when `SURFACE_CHAT_MACHINES` points to a private JSON file. This is optional. First-agent setup still works independently.

The file contains `owner` in the form `user:<identity id>` and a `hosts` array. Each entry contains a unique machine `name`, an HTTPS or loopback `url`, and absolute paths in `session` and `install` to two separate private credential files. Use owner-only files in a private operator directory. The session key needs `tether.session` and the installation key needs `tether.install`. Do not mount the operator directory in an agent workspace.

Connect the destination before browsing or installing. The module records a normal private service connection using only the session key. It checks the pairing, owner, source ID and confirmation before forwarding an installation request to that specific host. The browser cannot change the target URL, credentials, executables or working directory root. The server returns public metadata and the installation receipt.

The destination must run Tether with an enabled catalog. Select a role or choose **Create an agent**, choose an available provider and model, review the destination and confirm. Installing a copy gives it a new workspace and local history. The app adds a personal roster reference. Open it to start the agent. If the connection drops, check **Browse existing agents** before retrying. Disconnecting leaves the installation in place. To retire a pairing permanently, also remove the operator configuration and revoke its two keys.

### Manage installed agents

Choose a machine tab in **Manage agents**, or choose **Manage agent** from an installed agent's menu. Only the designated pairing owner sees machine controls. The machine checks its own catalog, installation version and idle state. The separate `tether.install` credential authorizes changes for all installer-managed workspaces on that machine. Review existing key grants before upgrading the host.

- **Review changes → Save changes** changes the provider or model for one installation. The next message starts a fresh provider session. Existing messages stay visible in chat. Earlier turns are not forwarded to the new session.
- **Remove from machine → Confirm removal** stops the agent and takes it out of service for everyone using that machine. Its saved workspace and history remain there. Find it under **Manage agents → [machine] → Removed** to restore it.
- For a personal list change, use **Hide from the roster** or **Remove from chat**. These never modify the installation.

## Front desk shadow trial

An owner can enable **Front desk shadow trial** in Chat settings. It defaults off. In an eligible service agent or mailbox contact’s action menu, choose **Front desk** and **Start shadow**. One source and agent pair per owner can participate at a time. A mail contact and a session agent remain separate even when their names match.

While Chat is open, the panel checks every 30 seconds. Refresh checks immediately. Normal delivery continues. The observer reads the latest 25 runs for each open conversation or 100 mailbox messages. Long histories, closed sessions, unavailable sources or clock differences may leave gaps. There is no ingestion guarantee. Only completed assistant text and incoming mail after enrollment are eligible. Hosts must correctly label automated and peer turns. No message is sent, acknowledged, collected or marked read by the observer.

The preview uses simple rules to propose an owner decision, a clarification or a digest. Corrections are review data only. The owner’s private Chat store keeps source identifiers, excerpts of up to 1,600 characters and the latest correction separately from the original proposal. The panel shows the most recent 100 stored entries for that origin, including earlier trials. Choose **Return to Direct** or **Stop shadow** to stop sampling. This preserves previous review records. Turning off the setting suspends the trial until re-enabled. Relay and automatic decisions are unavailable.

The host assigns a separate item ID to each clear question or list item before proposing a disposition. Stable item IDs are private to this store. They are review references only. A correction changes one item and has no delivery effect. Ambiguous requests and text too long for a complete preview require checking the source. Existing single-item reviews keep their IDs and previous corrections when upgrading.

### Portable fleet mode

Set SURFACE_CHAT_FLEET to a private JSON file alongside the portable tar archives.
Set chat.consumer to its consumer. Only the signed-in SURFACE_CHAT_MACHINES owner
gets sources. A host name must occur in both files and its launch URL must be
the paired URL plus /launch/v1. The session and launch keys are distinct private
files. An invalid fleet file yields an empty directory. Unset the variable to
restore standard discovery. This filters listings, with no access control implied.

The manifest has consumer, hosts (by name) and agents (array). Each host gives
url, key_file and options keyed by runtime ID (fixed trusted Tether runtime
fields such as env_files), or native=true for pre-rendered personal seats.
Each agent gives seat, name, summary, digest (sha256 of adjacent SEAT.tar)
and runtimes (id, label, adapter, model, models, effort, efforts). Use only
clean, credential-free inputs. A staged session carries context.agent and
the personal- seat prefix. The machine dropdown selects a placement.

On explicitly auth-off machines the operator can set auth_off=true in place
of key_file for launch calls only. A missing configured launch key always
fails. Chat still needs its own session pairing. Do not enable this option
for an authenticated host.
