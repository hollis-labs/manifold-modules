import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import type { Choice, Runtime } from "./runtime-choice"

export interface Source {
  id: string
  name: string
  primary?: boolean
  kind?: "app" | "service" | "mail" | "exo" | "exo-queue"
}
// The source type comes from the private connection, never from a remote row.
export const isExo = (s: Source) => s.kind === "exo" || s.kind === "exo-queue"
export const hasLifecycle = (source: Source) =>
  source.id !== "local" && source.kind !== "app" && source.kind !== "mail" && !isExo(source)

export interface Connections {
  sources: Source[]
  mailbox?: boolean
  canManage: boolean
}
export const local: Source = { id: "local", name: "This app" }
export const localAgents = "/api/agent/seats"
export const ref = (source: Source, id: string) => `${source.id}:${id}`
export const route = (source: Source) => `sources/${encodeURIComponent(source.id)}`
export const wire = (source: Source) =>
  source.id === local.id ? "/api/agent" : `/api/m/chat/${route(source)}/h/chat/v1`

// Only the directory supplies routes. Agent responses cannot override the
// connection, give us a wire URL, or impersonate an embedded agent.
export function scopedAPI(api: ModuleAPI, source: Source): ModuleAPI {
  const path = (p: string) => `${route(source)}/${p}`
  return {
    get: (p, opts) => api.get(path(p), opts),
    post: (p, body) => api.post(path(p), body),
    put: (p, body) => api.put(path(p), body),
    del: (p) => api.del(path(p)),
    url: (p) => api.url(path(p)),
  }
}

export interface AgentOrigin {
  source: Source
  agentID: string
  seat: string
  local: boolean
  assistant?: boolean
  address?: string
}

export type State = "stopped" | "starting" | "idle" | "running" | "stalled" | "waiting" | "crashed"

export interface Session {
  id: string
  seat: string
  title?: string
  created_at: string
  conversation_id?: string
  state: State
  last_error?: string
  last_event_at?: string
  maintenance_hold?: boolean
  native_ref?: string
  pending_handoff?: string
  strict_resume?: boolean
  active_run?: string
  ask?: boolean
  /** What it was opened with, when its host offers a choice. */
  choice?: Choice
}

interface PublishedAgent {
  quickModel?: string
  seat: string
  transport?: string
  chat_only?: boolean
  name: string
  summary?: string
  shape: "continuity" | "concurrent"
  max_sessions: number
  adapter: string
  model?: string
  effort?: string
  /** What a new session can be opened with. Absent: the host offers no choice. */
  runtimes?: Runtime[]
  version?: string
  error?: string
  lock?: { repo_sha?: string; [k: string]: unknown }
  mcp_servers?: string[]
  surface_tools?: string[]
  dir?: string
  archived?: number
  /** Name published by the host, independent of this viewer’s alias. */
  display_name?: string
  /** Name from the definition, before applying a display name or personal alias. */
  defined_name?: string
  /** The part it plays (lead, specialist, orchestrator, reviewer, worker), from its definition. */
  kind?: string
  sessions: Session[]
}

export type Seat = AgentOrigin & PublishedAgent

export function fromSource<T extends { seat: string }>(source: Source, agent: T): T & AgentOrigin {
  return {
    ...agent,
    source,
    assistant: false,
    address: undefined,
    agentID: agent.seat,
    seat: ref(source, agent.seat),
    local: source.id === local.id,
  }
}

// Resolve old desk links only against the original app and primary service.
// A missing or ambiguous match must never pick another connection.
export function resolveSession(selected: string, agents: (AgentOrigin & { sessions: { id: string }[] })[]) {
  if (!selected || selected.includes(":")) return selected
  const matches = agents.filter((a) => (a.local || a.source.primary) && a.sessions.some((s) => s.id === selected))
  return matches.length === 1 ? ref(matches[0].source, selected) : ""
}

/** What the connections are called when their list itself could not be read. */
export const CONNECTION_LIST = "The connection list"

/** Who owns a session, asked of every connection: settled only once each has answered. */
export type SessionOwner<A> =
  | { status: "checking" }
  | { status: "none" }
  | { status: "ambiguous"; count: number }
  | { status: "unverified"; offline: string[] }
  | { status: "one"; owner: A }

/**
 * The one seat that lists a session, across every connection: the whole directory, not only the
 * roster or the seats that can be sent to. The agents and sources must be one completed round of
 * reads (useAgents' settled), never one connection's new answer beside another's old one.
 * Nothing is decided while a connection has not answered ("checking") or could not
 * ("unverified": it might list the session too), nor when the connection list itself could not be
 * read (listed false: the connections are not known). Two seats that list it are ambiguous as soon
 * as both are seen. So an item never opens, and a message never goes, on a connection that merely
 * answered first.
 */
export function sessionOwner<A extends { sessions?: readonly unknown[] }>(
  id: string,
  agents: readonly A[],
  sources: readonly { name: string; status: SourceStatus }[],
  listed = true,
): SessionOwner<A> {
  if (!id || id.includes(":")) return { status: "none" }
  const owners = agents.filter((a) =>
    (a.sessions ?? []).some((s) => typeof s === "object" && s !== null && (s as { id?: unknown }).id === id),
  )
  if (owners.length > 1) return { status: "ambiguous", count: owners.length }
  if (sources.length === 0 || sources.some((s) => s.status === "connecting")) return { status: "checking" }
  const offline = [
    ...(listed ? [] : [CONNECTION_LIST]),
    ...sources.filter((s) => s.status === "offline").map((s) => s.name),
  ]
  if (offline.length) return { status: "unverified", offline }
  return owners.length === 1 ? { status: "one", owner: owners[0] } : { status: "none" }
}

/**
 * One completed round of reads, settled together: each connection with what it answered this
 * round (online with its seats, or offline), and whether the connection list itself was read.
 * Null when the round was abandoned (a newer one started): an incomplete round settles nothing.
 */
export function settleRound<S extends Source, A>(
  round: readonly ({ source: S; agents: readonly A[] | null } | null)[],
  listed: boolean,
): { sources: (S & { status: SourceStatus })[]; agents: A[]; listed: boolean } | null {
  if (round.some((r) => r === null)) return null
  const done = round as { source: S; agents: readonly A[] | null }[]
  return {
    sources: done.map((r) => ({ ...r.source, status: r.agents ? ("online" as const) : ("offline" as const) })),
    agents: done.flatMap((r) => r.agents ?? []),
    listed,
  }
}

export async function directory(api: ModuleAPI, signal?: AbortSignal) {
  return api.get<Connections>("sources", { signal })
}

interface Setup {
  quick_model?: string
  ready: boolean
  agent: string
  wire: string
  wire_base?: string
  model?: string
}

// The primary assistant has its own native conversation. It is never inferred
// from a display name, a forwarded transport or another connection's wire URL.
async function assistantAt(api: ModuleAPI, source: Source, signal: AbortSignal): Promise<PublishedAgent | undefined> {
  let info: Setup
  if (source.id === local.id) {
    const response = await fetch("/api/agent/setup", { credentials: "same-origin", signal })
    if (!response.ok) return
    info = await response.json()
  } else if (source.kind === "app") {
    info = await scopedAPI(api, source).get<Setup>("assistant", { signal })
  } else return
  if (
    !info.ready ||
    info.wire !== "conversation" ||
    info.wire_base ||
    typeof info.agent !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/.test(info.agent)
  )
    return
  const id = info.agent
  return {
    seat: `@assistant.${id}`,
    name: "App assistant",
    quickModel: source.id === local.id && typeof info.quick_model === "string" ? info.quick_model : undefined,
    summary: `Built into ${id}`,
    model: typeof info.model === "string" ? info.model : "",
    shape: "continuity",
    max_sessions: 1,
    adapter: "",
    sessions: [{ id, seat: id, state: "idle", created_at: "" }],
  }
}

export async function agentsAt(api: ModuleAPI, source: Source, signal: AbortSignal) {
  if (isExo(source)) {
    type Task = { id: string; title: string; status: string; machine?: string; runtime?: string }
    const { tasks } = await scopedAPI(api, source).get<{ tasks: Task[] }>("tasks", { signal })
    return tasks.map(
      (t): Seat =>
        fromSource(source, {
          seat: t.id,
          name: t.title,
          summary: ["Exo task", t.status, t.runtime, t.machine].filter(Boolean).join(" · "),
          shape: "continuity",
          max_sessions: 1,
          adapter: "Exo",
          chat_only: true,
          sessions: [{ id: t.id, seat: t.id, state: "idle", created_at: "" }],
        } as PublishedAgent),
    )
  }
  const assistant = assistantAt(api, source, signal).catch(() => undefined)
  let result: { seats?: PublishedAgent[] }
  if (source.id === local.id) {
    const response = await fetch(localAgents, { credentials: "same-origin", signal })
    if (response.status === 404) return []
    if (!response.ok) throw new Error("Local agents unavailable")
    result = await response.json()
  } else {
    result = await scopedAPI(api, source).get("h/seats", { signal })
  }
  // A malformed response must stay isolated to this source. Terminal-only
  // agents use a different API and cannot be opened as chat sessions.
  const safeID = (v: unknown) =>
    typeof v === "string" && v.length > 0 && v !== "." && !v.includes("..") && !/[\\/%]/.test(v)
  const seen = new Set<string>()
  const sessions = new Set<string>()
  if (!Array.isArray(result.seats)) throw new Error("Invalid agent list")
  const rows: Seat[] = result.seats.flatMap((row) => {
    if (row.transport === "terminal") return []
    if (
      !safeID(row.seat) ||
      ((source.id === local.id || source.kind === "app") && row.seat.startsWith("@assistant.")) ||
      ["display_name", "summary", "model", "adapter", "error"].some((k) => {
        const val = Reflect.get(row, k)
        return val != null && typeof val !== "string"
      }) ||
      seen.has(row.seat) ||
      typeof row.name !== "string" ||
      !Array.isArray(row.sessions) ||
      row.sessions.some((s) => !safeID(s.id) || (source.kind === "app" && s.id !== `seat.${row.seat}`))
    )
      throw new Error("Invalid agent list")
    seen.add(row.seat)
    for (const s of row.sessions) {
      if (sessions.has(s.id)) throw new Error("Ambiguous session")
      sessions.add(s.id)
    }
    return [fromSource(source, row)]
  })
  const builtIn = await assistant
  if (builtIn && !sessions.has(builtIn.sessions[0].id)) {
    rows.unshift({ ...fromSource(source, builtIn), assistant: true })
  }
  return rows
}

export type SourceStatus = "connecting" | "online" | "offline"
export interface SourceState extends Source {
  status: SourceStatus
}

/** The connection's name, where it tells agents apart. The app's own connection needs none. */
export const connectionName = (source: Source) => (source.primary ? undefined : source.name)

export function sourceTitle(agent: { name: string; source: Source }) {
  return [agent.name, connectionName(agent.source)].filter(Boolean).join(" · ")
}
