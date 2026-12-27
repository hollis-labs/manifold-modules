/**
 * Send to an agent: anything the page can name (a cite, a note, a chat message) handed to a seat
 * as a turn through the seat host: POST /seats/{seat}/send (the seat's most recently active
 * session, or a new one), or into a new session it opens first.
 *
 * Nothing is ever sent without the owner's confirmation, which names the target. With a page SDK
 * that has Surface's generic Send to… slot (registerSendTargets), the seats are offered there and
 * Surface asks; with an older one, the "Forward to agent" action asks through the desk's confirm.
 * A reference dropped on an agent in the roster goes the same way (sendRefToSeat).
 *
 * The seat list comes from whoever last read the seat host (the chat window, the approvals
 * overlay): the targets are registered again whenever it changes.
 */
import * as sdk from "@hollis-labs/surface-page/sdk"
import { formatObjectRef, type ObjectRef, registerObjectAction } from "@hollis-labs/surface-page/sdk"

import { canOpenSession, type SeatShape, sendQuestion } from "./send-confirm"
import { createSessionDirectory, type SessionDirectory } from "./session-message"
import { type AgentOrigin, localAgents, route, sourceTitle } from "./sources"

type SeatName = AgentOrigin & SeatShape & { name: string; chat_only?: boolean }

/** A Send to… target, as Surface's slot takes it (newer page SDKs). */
interface SendTarget {
  id: string
  label: string
  detail?: string
  icon?: string
  send: (obj: ObjectRef) => Promise<void>
}

/** The parts of the Send to… slot this module uses, when the selected page SDK has them. */
const slot = sdk as unknown as {
  registerSendTargets?: (provider: (obj: ObjectRef) => readonly SendTarget[]) => () => void
  sendWithConfirmation?: (obj: ObjectRef, target: SendTarget, notify?: (message: string) => void) => Promise<boolean>
}

let known = ""
let unregister: (() => void) | undefined
// The seats last offered, with the sessions each lists: a session card's Message finds the one
// seat that lists its session (session-message.ts). Views that depend on them subscribe
// (onSeatsChange), since the seats arrive after the page draws.
let offered: readonly SeatName[] = []
let seatsVersion = 0
const seatListeners = new Set<() => void>()

/** Be told when the offered seats change: a subscribe for useSyncExternalStore. */
export function onSeatsChange(fn: () => void): () => void {
  seatListeners.add(fn)
  return () => seatListeners.delete(fn)
}
export const getSeatsVersion = () => seatsVersion
/** The seats last offered, each with its connection and the sessions it lists. */
export const offeredSeats = (): readonly SeatName[] => offered

// Every connection and every seat, as last read (in the roster or not, sendable or not): who owns
// a session is decided over all of it (session-message.ts).
const directory = createSessionDirectory()
let directoryKey = ""
/** The whole directory, as last read: the newest completed round any reader published. */
export const sessionDirectory = (): SessionDirectory => directory.get()
/** Numbers a round of reads as it is issued, from the sequence every reader shares. */
export const issueDirectoryRound = (): number => directory.issue()

/** Whoever read the connections hands over the whole directory. Cheap to call on every poll. */
export function setSessionDirectory(next: SessionDirectory) {
  const key = JSON.stringify([
    next.listed ?? true,
    next.sources.map((s) => [s.id, s.status]),
    next.agents.map((a) => [a.seat, a.agentID, sessionIDs(a)]),
  ])
  if (!directory.set(next)) return
  if (key === directoryKey) return
  directoryKey = key
  seatsVersion++
  for (const fn of seatListeners) fn()
}

type Confirm = (q: { title: string; message?: string; confirmLabel?: string }) => Promise<boolean>
// The desk's confirmation, set by the chat window (setForwardConfirm). Until then the browser's,
// which is the desk's own default: there is never a send without asking.
let ask: Confirm = async (q) => window.confirm(`${q.title}\n\n${q.message ?? ""}`)

/** The chat window hands over its desk's confirmation. */
export function setForwardConfirm(confirm: Confirm) {
  ask = confirm
}

/**
 * The targets a seat offers: its current session (or a new one), and, only where the seat really
 * opens a distinct session (canOpenSession), an explicit new session.
 */
function seatTargets(s: SeatName): SendTarget[] {
  const label = sourceTitle(s)
  const current: SendTarget = {
    id: `chat.seat.${s.seat}`,
    label,
    detail: s.source.name,
    icon: "bot",
    send: (obj) => sendObject(s, obj),
  }
  if (!canOpenSession(s)) return [current]
  return [
    current,
    {
      id: `chat.seat.${s.seat}.new`,
      label: `New session · ${label}`,
      detail: s.source.name,
      icon: "terminal",
      send: (obj) => sendObject(s, obj, true),
    },
  ]
}

async function sendObject(s: SeatName, obj: ObjectRef, fresh = false): Promise<void> {
  const text = forwardText(obj)
  if (fresh) {
    const session = await openSession(s)
    await sendToSeat(s, text, session)
    return
  }
  await sendToSeat(s, text)
}

/** Ask, then send: what an older page SDK's action and a drop do (Surface's slot asks for itself). */
async function confirmThenSend(target: SendTarget, obj: ObjectRef, notify: (message: string) => void) {
  if (slot.sendWithConfirmation) {
    await slot.sendWithConfirmation(obj, target, notify)
    return
  }
  const q = sendQuestion(target.label, obj.title || formatObjectRef(obj), target.detail)
  if (!(await ask(q))) return
  try {
    await target.send(obj)
    notify(`Sent to ${target.label}`)
  } catch (err) {
    notify(err instanceof Error ? err.message : `Could not send to ${target.label}`)
  }
}

const sessionIDs = (s: SeatShape) =>
  (s.sessions ?? []).map((x) => (typeof x === "object" && x !== null ? String((x as { id?: unknown }).id ?? "") : ""))

/** Sets the seats Send to… offers. Cheap to call on every poll: it re-registers only on change. */
export function setForwardSeats(agents: SeatName[]) {
  // App assistants have a native conversation but no additional-agent send route.
  const seats = agents.filter((a) => !a.assistant && !a.chat_only && a.source.kind !== "mail")
  const key = JSON.stringify(seats.map((s) => [s.seat, sourceTitle(s), canOpenSession(s)]))
  const listed = (list: readonly SeatName[]) => JSON.stringify(list.map((s) => [s.seat, s.agentID, sessionIDs(s)]))
  const changed = key !== known || listed(seats) !== listed(offered)
  offered = seats
  if (changed) {
    seatsVersion++
    for (const fn of seatListeners) fn()
  }
  if (key === known) return
  known = key
  unregister?.()
  const targets = seats.flatMap(seatTargets)
  if (slot.registerSendTargets) {
    unregister = slot.registerSendTargets(() => targets)
    return
  }
  unregister = registerObjectAction({
    id: "chat.forward-seat",
    label: "Forward to agent",
    icon: "send",
    group: "send",
    order: 5,
    children: targets.map((t) => ({
      id: `chat.forward.${t.id}`,
      label: t.label,
      icon: t.icon ?? "bot",
      run: (obj, ctx) => confirmThenSend(t, obj, ctx.notify),
    })),
  })
}

/** A reference dropped on an agent in the roster: sent to it once the owner confirms. */
export function sendRefToSeat(s: SeatName, obj: ObjectRef, notify: (message: string) => void = () => {}) {
  const [current] = seatTargets(s)
  return confirmThenSend(current, obj, notify)
}

/** What the seat is told: what the thing is, its reference, and its text when there is one. */
export function forwardText(obj: ObjectRef): string {
  const ref = formatObjectRef(obj)
  const lines = [`[Forwarded by the owner: ${obj.title || obj.kind}]`, ref]
  if (obj.subtitle) lines.push(obj.subtitle)
  if (obj.url) lines.push(obj.url)
  if (obj.body?.trim()) lines.push("", obj.body.trim())
  return lines.join("\n")
}

/** Opens a new session on the seat and returns its id. */
async function openSession(agent: AgentOrigin): Promise<string> {
  const base = agent.local ? localAgents : `/api/m/chat/${route(agent.source)}/h/seats`
  const res = await fetch(`${base}/${encodeURIComponent(agent.agentID)}/sessions`, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: "{}",
  })
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string }
    throw new Error(body.message || `The agent service answered ${res.status}.`)
  }
  const s = (await res.json()) as { id?: string }
  if (!s.id) throw new Error("The agent service opened no session.")
  return s.id
}

export async function sendToSeat(agent: AgentOrigin, text: string, session = ""): Promise<{ session: string }> {
  const base = agent.local ? localAgents : `/api/m/chat/${route(agent.source)}/h/seats`
  const url = `${base}/${encodeURIComponent(agent.agentID)}/send`
  const res = await fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text, ...(session ? { session } : {}) }),
  })
  if (res.status === 409) throw new Error("The agent is busy with a turn; forward again when it finishes.")
  if (!res.ok) {
    const body = (await res.json().catch(() => ({}))) as { message?: string }
    throw new Error(body.message || `The agent service answered ${res.status}.`)
  }
  return (await res.json()) as { session: string }
}
