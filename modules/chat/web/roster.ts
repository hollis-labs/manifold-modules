/**
 * The roster's order: pinned seats first, in the viewer's order; then seats that answered
 * recently, most recent first; then the rest by name. A seat drops back to its place once it
 * has been quiet for the "recently active" window.
 */

export interface RosterSeat {
  seat: string
  name: string
  sessions: { last_event_at?: string; state: string }[]
}

/** When the seat last did anything, as epoch ms (0: never seen). A running seat counts as now. */
export function lastActive(s: RosterSeat, now: number): number {
  let at = 0
  for (const x of s.sessions) {
    if (x.state === "running" || x.state === "waiting") return now
    const t = x.last_event_at ? Date.parse(x.last_event_at) : 0
    if (Number.isFinite(t) && t > at) at = t
  }
  return at
}

export interface Ordered<T> {
  pinned: T[]
  rest: T[]
  /** Seats in `rest` that are there because they were recently active. */
  recent: Set<string>
}

export function orderRoster<T extends RosterSeat>(
  seats: T[],
  pins: string[],
  recentMs: number,
  now: number,
): Ordered<T> {
  const bySeat = new Map(seats.map((s) => [s.seat, s]))
  const pinned = pins.map((p) => bySeat.get(p)).filter((s): s is T => !!s)
  const pinnedIds = new Set(pinned.map((s) => s.seat))
  const others = seats.filter((s) => !pinnedIds.has(s.seat))
  const active = others
    .map((s) => ({ s, at: lastActive(s, now) }))
    .filter((x) => x.at > 0 && now - x.at <= recentMs)
    .sort((a, b) => b.at - a.at)
  const recent = new Set(active.map((x) => x.s.seat))
  const alpha = others.filter((s) => !recent.has(s.seat)).sort((a, b) => a.name.localeCompare(b.name))
  return { pinned, rest: [...active.map((x) => x.s), ...alpha], recent }
}

export const parsePins = (csv: string | undefined): string[] =>
  (csv ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)

/** Moves `seat` to just before `before` (or to the end) within the pins. */
export function movePin(pins: string[], seat: string, before: string | null): string[] {
  const without = pins.filter((p) => p !== seat)
  const at = before ? without.indexOf(before) : -1
  if (at < 0) return [...without, seat]
  return [...without.slice(0, at), seat, ...without.slice(at)]
}

// A roster stores display choices only. No record here can add an agent to
// the result of source discovery or grant access to a conversation.
export interface PersonalGroup {
  id: string
  name: string
  members: string[]
}

export type Membership = Record<string, boolean>

// New private connections are opt-in. Existing connections and local agents
// retain their original visibility until the viewer chooses otherwise.
export function inRoster(
  agent: { seat: string; assistant?: boolean; source: { kind?: string } },
  membership: Membership,
) {
  return Object.hasOwn(membership, agent.seat) ? membership[agent.seat] : !agent.source.kind && !agent.assistant
}

export function membershipChange(
  key: string,
  include: boolean,
  choices: { membership: Membership; hidden: string[]; pinned: string[]; groups: PersonalGroup[] },
): RosterChange {
  const membership = { ...choices.membership, [key]: include }
  const without = (list: string[]) => list.filter((item) => item !== key)
  const hidden = without(choices.hidden)
  if (include) return { membership, hidden }
  return {
    membership,
    hidden,
    pinned: without(choices.pinned),
    groups: choices.groups.map((g) => ({ ...g, members: without(g.members) })),
  }
}

export interface Choices {
  membership?: Membership
  groups?: PersonalGroup[]
  aliases: Record<string, string>
  pinned: string[]
  hidden: string[]
}

export interface RosterFilter {
  scope: string
  hiddenKinds: string
}

export type RosterChange = Partial<Choices> & { filter?: RosterFilter }

interface StoredChoices extends Choices {
  filters?: Record<string, RosterFilter>
}

export interface RosterView {
  source: string
  tag: string
  inherit?: boolean
  preferences?: StoredChoices
}

export function personalRoster(view: RosterView | null, legacy: Choices & { filter?: RosterFilter }) {
  // Only old app settings lack source-qualified references.
  const key = (id: string) => (id.startsWith("local:") ? id : `${view?.source}:${id}`)
  const old: Choices = view?.inherit ? legacy : { aliases: {}, pinned: [], hidden: [] }
  const prefs: StoredChoices = view?.preferences ?? {
    aliases: Object.fromEntries(
      Object.entries(old.aliases)
        .filter(([, value]) => typeof value === "string" && value.trim())
        .map(([k, v]) => [key(k), v]),
    ),
    pinned: [...new Set(old.pinned.map(key))],
    hidden: [...new Set(old.hidden.map(key))],
  }
  const filter = view ? (prefs.filters?.[view.source] ?? (view.inherit ? legacy.filter : undefined)) : undefined
  return {
    filter: view ? filter || { scope: "all", hiddenKinds: "worker" } : undefined,
    aliases: prefs.aliases,
    pinned: prefs.pinned,
    hidden: prefs.hidden,
    groups: prefs.groups ?? [],
    membership: prefs.membership ?? {},
    update(change: RosterChange): StoredChoices {
      if (!view) throw new Error("Roster preferences unavailable")
      const selected = change.filter ?? filter
      return {
        filters: selected ? { ...prefs.filters, [view.source]: selected } : prefs.filters,
        aliases: change.aliases ?? prefs.aliases,
        hidden: change.hidden ?? prefs.hidden,
        pinned: change.pinned ?? prefs.pinned,
        groups: change.groups ?? prefs.groups,
        membership: change.membership ?? prefs.membership,
      }
    },
  }
}

export function shownAgents<T extends RosterSeat>(all: T[], hidden: string[], reveal: boolean): T[] {
  if (reveal) return all
  const ids = new Set(hidden)
  return all.filter((s) => !ids.has(s.seat) || s.sessions.some((x) => x.state === "waiting"))
}

export function agentLabel(
  s: { seat: string; name: string; display_name?: string },
  aliases: Record<string, string>,
): string {
  return (Object.hasOwn(aliases, s.seat) && aliases[s.seat]) || s.display_name || s.name
}
