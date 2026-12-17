/**
 * The roster's Agency > Division > Cell structure, as data: what a scope covers, where an
 * agent sits, how the roster orders a cell, and what the manager has selected. No React and
 * no drawing, so it is tested on its own (org-model.test.ts).
 *
 * The seat host keeps the structure (`h/agencies`). Deleting an agency deletes its divisions
 * and cells; deleting a division deletes its cells; seats are never touched.
 */

export type Kind = "lead" | "specialist" | "orchestrator" | "reviewer" | "worker"

/** The kinds in the order a roster lists them, with the word for one and for several. */
export const KINDS: { id: Kind; one: string; many: string; icon: string }[] = [
  { id: "lead", one: "Lead", many: "Leads", icon: "crown" },
  { id: "specialist", one: "Specialist", many: "Specialists", icon: "sparkles" },
  { id: "orchestrator", one: "Orchestrator", many: "Orchestrators", icon: "workflow" },
  { id: "reviewer", one: "Reviewer", many: "Reviewers", icon: "scan-eye" },
  { id: "worker", one: "Worker", many: "Workers", icon: "hammer" },
]

/** A seat without a kind (or with one this page does not know) counts as a specialist. */
export const kindOf = (k?: string): Kind => (KINDS.some((x) => x.id === k) ? (k as Kind) : "specialist")

export interface Cell {
  id: string
  name: string
  lead?: string
  members: string[]
}

export interface Division {
  id: string
  name: string
  /** Agents that sit in the division itself, in no cell. */
  members: string[]
  cells: Cell[]
}

export interface Agency {
  id: string
  name: string
  divisions: Division[]
}

/** What the roster shows: everything, one agency, one division, one cell, or agents in none. */
export type Scope = "all" | "unassigned" | `agency:${string}` | `division:${string}` | `cell:${string}`

export const isScope = (v: unknown): v is Scope =>
  typeof v === "string" && (v === "all" || v === "unassigned" || /^(agency|division|cell):.+/.test(v))

const idOf = (scope: string) => scope.slice(scope.indexOf(":") + 1)
export const inDivision = (d: Division) => [...(d.members ?? []), ...(d.cells ?? []).flatMap((c) => c.members ?? [])]
export const inAgency = (a: Agency) => (a.divisions ?? []).flatMap(inDivision)
export const countOf = (ids: string[]) => new Set(ids).size

/**
 * Where the host's structure stands. `unsupported`: the host (or this app's proxy) has no
 * structure routes, so the roster behaves as it did before them. `error`: the routes exist and
 * failed this time; the last structure read is kept and the failure is shown with a retry.
 */
export type OrgStatus = "loading" | "ready" | "unsupported" | "error"

/** 404, 405 and 501 mean the routes are not there; anything else is a failure worth retrying. */
export function orgFailure(err: unknown): "unsupported" | "error" {
  const status = (err as { status?: unknown } | null)?.status
  return status === 404 || status === 405 || status === 501 ? "unsupported" : "error"
}

/**
 * What a read of the structure says. The proxy answers a host without it (Tether v2 serves no
 * agencies) with `supported: false` and no agencies: a flat roster, and nothing to retry.
 */
export function orgRead(r: { agencies?: Agency[]; supported?: boolean } | null | undefined): {
  status: "ready" | "unsupported"
  agencies: Agency[]
} {
  if (r?.supported === false) return { status: "unsupported", agencies: [] }
  return { status: "ready", agencies: r?.agencies ?? [] }
}

/** The agency a scope is in, if any. */
export function agencyOf(scope: string, agencies: Agency[]): Agency | undefined {
  const id = idOf(scope)
  if (scope.startsWith("agency:")) return agencies.find((a) => a.id === id)
  if (scope.startsWith("division:")) return agencies.find((a) => a.divisions.some((d) => d.id === id))
  if (scope.startsWith("cell:")) return agencies.find((a) => a.divisions.some((d) => d.cells.some((c) => c.id === id)))
  return undefined
}

/** The object a scope names, with its level, or undefined when it is gone or is no object. */
export function scopeObject(
  scope: string,
  agencies: Agency[],
): { level: "agency" | "division" | "cell"; name: string; members: Set<string>; lead?: string } | undefined {
  const id = idOf(scope)
  for (const a of agencies) {
    if (scope === `agency:${a.id}`) return { level: "agency", name: a.name, members: new Set(inAgency(a)) }
    for (const d of a.divisions) {
      if (scope === `division:${d.id}`) return { level: "division", name: d.name, members: new Set(inDivision(d)) }
      if (!scope.startsWith("cell:")) continue
      const c = d.cells.find((x) => x.id === id)
      if (c) return { level: "cell", name: c.name, members: new Set(c.members), lead: c.lead }
    }
  }
  return undefined
}

export function scopeName(scope: Scope, agencies: Agency[]): string {
  if (scope === "unassigned") return "Unassigned"
  return scopeObject(scope, agencies)?.name ?? "All agents"
}

/** The seat ids a scope covers and its lead, or null ids when it covers every agent. */
export function scopeMembers(
  scope: Scope,
  agencies: Agency[],
  every: string[],
): { ids: Set<string> | null; lead?: string } {
  if (scope === "all") return { ids: null }
  if (scope === "unassigned") {
    const placed = new Set(agencies.flatMap(inAgency))
    return { ids: new Set(every.filter((s) => !placed.has(s))) }
  }
  const o = scopeObject(scope, agencies)
  return o ? { ids: o.members, lead: o.lead } : { ids: null }
}

/**
 * The cue for an open conversation whose agent the picked scope leaves out: "Outside Build
 * cell". Membership only: a kind that is switched off never makes an agent "outside". Nothing
 * when every agent is in scope, when the scope no longer resolves, or before the structure is read.
 */
export function outsideScope(scope: Scope, agencies: Agency[], seat: string, status: OrgStatus): string | undefined {
  if (status === "unsupported" || status === "loading" || !seat || scope === "all") return undefined
  if (scope === "unassigned") {
    return agencies.some((a) => inAgency(a).includes(seat)) ? "Outside Unassigned" : undefined
  }
  const o = scopeObject(scope, agencies)
  if (!o || o.members.has(seat)) return undefined
  const noun = o.level === "agency" ? "" : ` ${o.level}`
  const named = noun && !o.name.toLowerCase().endsWith(noun) ? `${o.name}${noun}` : o.name
  return `Outside ${named}`
}

/**
 * In a cell the lead comes first, ahead of pinned and recent agents; pins and recency order the
 * rest as before. The lead is only lifted if the roster lists it: no filter exception.
 */
export function withLeadFirst<T extends { seat: string }>(
  ordered: { pinned: T[]; rest: T[]; recent: Set<string> },
  lead: string | undefined,
): { lead?: T; pinned: T[]; rest: T[]; recent: Set<string> } {
  const found = lead ? [...ordered.pinned, ...ordered.rest].find((s) => s.seat === lead) : undefined
  if (!found) return ordered
  return {
    lead: found,
    pinned: ordered.pinned.filter((s) => s.seat !== lead),
    rest: ordered.rest.filter((s) => s.seat !== lead),
    recent: ordered.recent,
  }
}

/**
 * Which scope a window shows. A window keeps its own (its args); a window that has none yet
 * keeps the default it started with, so picking in another window never moves it.
 */
export function windowScope(args: unknown, startedWith: unknown): Scope {
  if (isScope(args)) return args
  return isScope(startedWith) ? startedWith : "all"
}

/**
 * The scope a window records in its args the first time it opens, or null when it has one
 * already (or the saved default could not be read). Recorded, the window's scope survives its
 * remounts and a reload: only the window's own pick changes it, never a pick in another window.
 */
export function scopeToRecord(args: unknown, startedWith: unknown): Scope | null {
  if (isScope(args) || startedWith === undefined) return null
  return windowScope(undefined, startedWith)
}

type Args = Record<string, unknown>

/** A key a window wrote, until the desk's state takes over: the value and which write sent it. */
export interface PendingArg {
  value: unknown
  write: number
  /** The desk answered the write. */
  acked: boolean
  /** What the desk showed for the key when the write was sent. */
  base: unknown
}

/** The longest a written key stays pending, from when it is sent, answered or not. */
export const ARGS_SETTLE_MS = 3000

/**
 * Writes one window's args. The desk replaces a window's args whole, and a write is seen back
 * only a moment later; two writes in that moment (the window recording its scope as it opens, the
 * owner picking a session) would each drop the other's key. So a write carries this window's
 * pending keys over the args it was shown.
 *
 * Pending is bounded, and the desk's state wins once it has a say. A key leaves pending:
 * - when the desk shows it as written;
 * - once its write is answered, at the next args the desk shows for the window (its echo, a later
 *   change, or the present state a reconnect replays);
 * - unanswered, when the desk shows another value for it than both the one written and the one
 *   it showed when the write was sent (another page changed it since);
 * - ARGS_SETTLE_MS after it was sent, answered or not, unless a newer write of it is pending;
 * - when its write fails.
 * So a window that missed its own echo, or whose write is never answered, does not write a stale
 * value back over a newer one from another page.
 *
 * Known limits: an echo of an older write that arrives after a newer write of the same key was
 * answered is taken as the desk's state; and two pages writing the same window within a moment
 * of each other can still drop each other's keys, as the desk replaces args whole.
 */
export function createArgsWriter(o: {
  setArgs: (args: Args) => Promise<void>
  /** The args the desk shows for the window now. */
  shown: () => Args | undefined
  later?: (fn: () => void, ms: number) => void
  settleMs?: number
}) {
  let pending: Record<string, PendingArg> = {}
  let writes = 0
  const later = o.later ?? ((fn: () => void, ms: number) => void setTimeout(fn, ms))
  const keep = (test: (k: string, p: PendingArg) => boolean) => {
    pending = Object.fromEntries(Object.entries(pending).filter(([k, p]) => test(k, p)))
  }
  /** Keys the desk shows as written are done. */
  const settle = (shown: Args | undefined) => keep((k, p) => !Object.is(shown?.[k], p.value))
  return {
    write(change: Args): Promise<void> {
      const shown = o.shown()
      settle(shown)
      const write = ++writes
      for (const [k, value] of Object.entries(change)) pending[k] = { value, write, acked: false, base: shown?.[k] }
      const mine = Object.fromEntries(Object.entries(pending).map(([k, p]) => [k, p.value]))
      later(() => keep((_, p) => p.write !== write), o.settleMs ?? ARGS_SETTLE_MS)
      return o.setArgs({ ...(shown ?? {}), ...mine }).then(
        () => {
          for (const p of Object.values(pending)) if (p.write === write) p.acked = true
        },
        () => keep((_, p) => p.write !== write),
      )
    },
    /** The desk shows the window's args (a change, its echo, or a reconnect's replay). */
    shown(shown: Args | undefined) {
      settle(shown)
      keep((k, p) => !p.acked && Object.is(shown?.[k], p.base))
    },
    /** What is pending, for tests. */
    pending: (): Readonly<Record<string, PendingArg>> => pending,
  }
}

/** What the manager has open. It lives above the window's responsive layouts. */
export interface ManagerState {
  agencyId: string
  /** "", "agency:<id>", "division:<id>" or "cell:<id>". */
  picked: string
  /** In a narrow manager: the list is in front (after Back), not the picked object's detail. */
  listing: boolean
  /** Names being typed and not saved yet, by picked object. */
  names: Record<string, string>
  newAgency: string
  newDivision: string
  newCell: string
}

export const emptyManager = (agencyId = ""): ManagerState => ({
  agencyId,
  picked: "",
  listing: true,
  names: {},
  newAgency: "",
  newDivision: "",
  newCell: "",
})

/** Opening the manager on an agency: what was open in that agency stays open, with the list in front. */
export function openManagerOn(state: ManagerState, agencyId: string | undefined): ManagerState {
  if (!agencyId || agencyId === state.agencyId) return { ...state, listing: true }
  return emptyManager(agencyId)
}

export type Target =
  | { level: "agency"; id: string; name: string; path: string; agency: Agency }
  | {
      level: "division"
      id: string
      name: string
      path: string
      agency: Agency
      division: Division
      members: string[]
    }
  | {
      level: "cell"
      id: string
      name: string
      path: string
      agency: Agency
      division: Division
      cell: Cell
      members: string[]
      lead?: string
    }

const enc = encodeURIComponent

/** The manager's agency and picked object, resolved against the current structure. */
export function resolveManager(
  state: ManagerState,
  agencies: Agency[],
): { agency?: Agency; target?: Target; missing: boolean } {
  const agency = agencies.find((a) => a.id === state.agencyId) ?? agencies[0]
  if (!state.picked) return { agency, missing: false }
  const id = idOf(state.picked)
  const a = agencies.find((x) => x.id === state.agencyId)
  if (a && state.picked === `agency:${a.id}`)
    return {
      agency: a,
      target: { level: "agency", id, name: a.name, path: `h/agencies/${enc(id)}`, agency: a },
      missing: false,
    }
  for (const d of a?.divisions ?? []) {
    if (a && state.picked === `division:${d.id}`)
      return {
        agency: a,
        target: {
          level: "division",
          id,
          name: d.name,
          path: `h/divisions/${enc(id)}`,
          agency: a,
          division: d,
          members: d.members,
        },
        missing: false,
      }
    const c = state.picked.startsWith("cell:") ? d.cells.find((x) => x.id === id) : undefined
    if (a && c)
      return {
        agency: a,
        target: {
          level: "cell",
          id,
          name: c.name,
          path: `h/cells/${enc(id)}`,
          agency: a,
          division: d,
          cell: c,
          members: c.members,
          lead: c.lead,
        },
        missing: false,
      }
  }
  return { agency: a ?? agency, missing: true }
}

/** What deleting an object does, in the host's terms, for the confirmation. */
export function deleteConsequence(t: Target): string {
  const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`
  const agentsStay = "The agents stay available."
  if (t.level === "agency") {
    const cells = t.agency.divisions.reduce((n, d) => n + d.cells.length, 0)
    const held = [
      t.agency.divisions.length ? plural(t.agency.divisions.length, "division", "divisions") : "",
      cells ? plural(cells, "cell", "cells") : "",
    ].filter(Boolean)
    return `This deletes ${t.name}${held.length ? `, its ${held.join(" and ")}` : ""}. ${agentsStay}`
  }
  if (t.level === "division") {
    const cells = t.division.cells.length
    return `This deletes ${t.name}${cells ? ` and its ${plural(cells, "cell", "cells")}` : ""}. ${agentsStay}`
  }
  if (!t.members.length) return `This deletes ${t.name} from ${t.division.name}. It has no agents.`
  return `This deletes ${t.name} from ${t.division.name}. Its ${plural(t.members.length, "agent stays", "agents stay")} on the agent service.`
}

/** Reloads everything a refresh covers (the seats and the structure); one failing never stops the others. */
export async function refreshAll(...loads: (() => Promise<unknown>)[]): Promise<void> {
  await Promise.allSettled(loads.map(async (load) => load()))
}

/** Members after removing one; a cell's lead is cleared when the lead leaves. */
export function withoutMember(t: Target, seat: string): { members: string[]; lead?: string } {
  if (t.level === "agency") return { members: [] }
  const members = t.members.filter((m) => m !== seat)
  if (t.level !== "cell") return { members }
  return { members, lead: t.lead === seat ? "" : t.lead }
}

/** Members after adding one; the first agent in a cell without a lead becomes its lead. */
export function withMember(t: Target, seat: string): { members: string[]; lead?: string } {
  if (t.level === "agency") return { members: [] }
  const members = t.members.includes(seat) ? t.members : [...t.members, seat]
  if (t.level === "cell" && !t.lead && t.members.length === 0) return { members, lead: seat }
  return { members }
}

/** The host's own words for a failure: its {code, message} body (the SDK's ApiError.body), else the error's message. */
export function errorText(err: unknown): string {
  const body = (err as { body?: { message?: unknown } } | null)?.body
  if (body && typeof body.message === "string" && body.message) return body.message
  return err instanceof Error ? err.message : String(err)
}
