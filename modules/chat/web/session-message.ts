/**
 * Messaging one Tether session from its card: where the words go, decided once and kept.
 *
 * Who owns the session is asked of the whole directory: every connection, every seat, whether or
 * not it is in the roster or can be sent to (sessionOwner). Nothing is decided until every
 * connection has answered, and only when exactly one seat lists the session; until then the
 * dialog is "checking". That seat must also be one the owner can send to (in the roster, offered
 * for sending); otherwise the dialog says so. Never a seat found again by its name, which two
 * connections may share.
 *
 * Once decided, the seat (its connection, its id on the host, the session) is pinned to the
 * request, and Send goes there and nowhere else. Before sending, the directory is asked again: the
 * pinned seat must still be the only one listing the session; otherwise nothing is sent and the
 * owner is told why.
 *
 * Each request has its own identity: a send that finishes after its dialog was closed, or after a
 * newer one opened, settles nothing but its own.
 */
import { type AgentOrigin, type Source, type SourceStatus, sessionOwner, sourceTitle } from "./sources.ts"

/** A seat with the sessions it lists. */
export type OfferedSeat = AgentOrigin & { name: string; sessions?: readonly unknown[] }

/** Every connection and every seat it lists, as last read: what ownership is decided over. */
export interface SessionDirectory {
  sources: readonly { id: string; name: string; status: SourceStatus }[]
  agents: readonly OfferedSeat[]
  /** False when the connection list itself could not be read: nothing is decided then. */
  listed?: boolean
  /** When its reads were issued, from the one sequence every reader shares (newer is larger). */
  round?: number
}

/**
 * The directory every reader (each chat window, the overlay) publishes to. Rounds are numbered
 * when their reads are issued, from one sequence shared by all of them; a round older than the
 * newest one applied is ignored, so a window's late answer never replaces another's newer one.
 */
export function createSessionDirectory() {
  let current: SessionDirectory = { sources: [], agents: [] }
  let issued = 0
  let applied = 0
  return {
    /** A number for a round of reads about to be issued. */
    issue: () => ++issued,
    get: () => current,
    /** Applies a completed round unless a newer one already was. Reports whether it applied. */
    set(next: SessionDirectory): boolean {
      const round = next.round ?? 0
      if (round < applied) return false
      applied = round
      current = next
      return true
    },
  }
}

/** Where a message goes: the seat on its connection, and the session. Fixed once decided. */
export interface PinnedRecipient {
  sessionID: string
  /** The seat's roster key: its connection and its id there. */
  seat: string
  agentID: string
  source: Source
  local: boolean
  /** As the dialog shows them. */
  label: string
  detail: string
}

export type Recipient =
  | { status: "one"; to: PinnedRecipient }
  | { status: "checking" }
  | { status: "none" }
  | { status: "ambiguous"; count: number }
  | { status: "unverified"; offline: string[] }
  | { status: "outside"; connection: string }

export const CHECKING = "Checking every connection…"
export const AMBIGUOUS =
  "More than one connection lists this session, so it is not clear where to send. Nothing was sent."
export const STALE = "This session is no longer listed where it was. Nothing was sent."
export const unverified = (offline: readonly string[]) =>
  `${offline.join(", ")} did not answer, so it is not clear which connection has this session. Nothing was sent.`
export const outside = (connection: string) =>
  `This session's agent isn't in your roster (${connection}). Add it to your roster to message it. Nothing was sent.`

/** Who a session's message would go to, decided over the whole directory. */
export function findRecipient(dir: SessionDirectory, offered: readonly OfferedSeat[], sessionID: string): Recipient {
  const found = sessionOwner(sessionID, dir.agents, dir.sources, dir.listed ?? true)
  if (found.status !== "one") return found
  const owner = found.owner
  const s = offered.find((o) => o.seat === owner.seat && o.agentID === owner.agentID && o.source.id === owner.source.id)
  if (!s) return { status: "outside", connection: owner.source.name }
  return {
    status: "one",
    to: {
      sessionID,
      seat: s.seat,
      agentID: s.agentID,
      source: { ...s.source },
      local: s.local,
      label: `${sourceTitle(s)} · session ${sessionID}`,
      detail: s.source.name,
    },
  }
}

/** What to tell the owner for a recipient that is not exactly one ("" when it is). */
export function recipientProblem(r: Recipient): string {
  switch (r.status) {
    case "one":
      return ""
    case "checking":
      return CHECKING
    case "ambiguous":
      return AMBIGUOUS
    case "unverified":
      return unverified(r.offline)
    case "outside":
      return outside(r.connection)
    case "none":
      return STALE
  }
}

/**
 * Why a pinned recipient may not be sent to now, or "" when it may: asked of the directory again,
 * the session's one owner must still be that seat on that connection.
 */
export function pinnedProblem(dir: SessionDirectory, offered: readonly OfferedSeat[], to: PinnedRecipient): string {
  const r = findRecipient(dir, offered, to.sessionID)
  if (r.status !== "one") return r.status === "none" ? STALE : recipientProblem(r)
  if (r.to.seat !== to.seat || r.to.agentID !== to.agentID || r.to.source.id !== to.source.id) return STALE
  return ""
}

/** The seat to post to: the pinned one, as it was decided. */
export const pinnedOrigin = (to: PinnedRecipient): AgentOrigin => ({
  source: to.source,
  agentID: to.agentID,
  seat: to.seat,
  local: to.local,
})

/**
 * Sends the owner's words to the pinned recipient only, after checking it against the directory
 * now: otherwise it sends nothing and throws, saying why. Nothing is looked up by name.
 */
export async function sendToPinned(
  dir: SessionDirectory,
  offered: readonly OfferedSeat[],
  to: PinnedRecipient,
  text: string,
  post: (origin: AgentOrigin, text: string, session: string) => Promise<unknown>,
): Promise<void> {
  const problem = pinnedProblem(dir, offered, to)
  if (problem) throw new Error(problem)
  await post(pinnedOrigin(to), text, to.sessionID)
}

/** One message request. Its identity is the object; its state is in MessageState. */
export type MessageRequest = { readonly sessionID: string }

/** The open request as the dialog shows it: decided (to), still checking, or why not. */
export interface MessageState {
  readonly req: MessageRequest
  readonly to: PinnedRecipient | null
  readonly checking: boolean
  readonly problem: string
}

function stateFor(req: MessageRequest, r: Recipient): MessageState {
  return {
    req,
    to: r.status === "one" ? r.to : null,
    checking: r.status === "checking",
    problem: r.status === "checking" ? "" : recipientProblem(r),
  }
}

/** The open request, if any, and who wants to know when it changes. */
export function createMessageRequests() {
  let current: MessageState | null = null
  const listeners = new Set<() => void>()
  const set = (next: MessageState | null) => {
    current = next
    for (const fn of listeners) fn()
  }
  return {
    get: () => current,
    subscribe(fn: () => void) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    /** Opens a request for the session, decided now if it can be; replaces any other. */
    open(dir: SessionDirectory, offered: readonly OfferedSeat[], sessionID: string): MessageRequest {
      const req: MessageRequest = { sessionID }
      set(stateFor(req, findRecipient(dir, offered, sessionID)))
      return req
    },
    /**
     * A new completed round: a request still checking is decided once it can be; one already
     * decided is checked again, and refused (Send disabled, the reason shown) when its seat is no
     * longer the session's one owner. One refused stays refused.
     */
    refresh(dir: SessionDirectory, offered: readonly OfferedSeat[]) {
      if (!current) return
      if (current.checking) {
        const r = findRecipient(dir, offered, current.req.sessionID)
        if (r.status !== "checking") set(stateFor(current.req, r))
        return
      }
      const to = current.to
      if (!to) return
      const problem = pinnedProblem(dir, offered, to)
      if (problem) set({ req: current.req, to: null, checking: false, problem })
    },
    /** Closes this request: only if it is still the open one. Reports whether it was. */
    close(req: MessageRequest): boolean {
      if (current?.req !== req) return false
      set(null)
      return true
    },
    /** Whether this request is still the open one (a late answer for another settles nothing). */
    isCurrent: (req: MessageRequest) => current?.req === req,
  }
}
