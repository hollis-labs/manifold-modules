/**
 * Sending to an agent always asks first. What the confirmation says, and what a dropped
 * reference is, kept apart from the page SDK so they are tested on their own.
 */

/** The fields of a dragged cite chip (application/x-surface-cite) that a send needs. */
export interface DroppedCite {
  kind: string
  id: string
  title?: string
}

/** The reference a cite chip drag carries, or null for anything else. */
export function droppedCite(raw: string): DroppedCite | null {
  if (!raw) return null
  try {
    const p = JSON.parse(raw) as { kind?: string; canonical?: string; ref?: string; raw?: string; label?: string }
    const id = p.canonical || p.ref || p.raw || ""
    if (!id) return null
    return { kind: p.kind || "ref", id, ...(p.label ? { title: p.label } : {}) }
  } catch {
    return null
  }
}

/** The desk confirmation for sending `what` to `target`: it names both, and Send is the only way on. */
export function sendQuestion(target: string, what: string, where?: string) {
  return {
    title: `Send to ${target}?`,
    message: `${what} goes to ${target}${where ? ` (${where})` : ""} as a new turn. Nothing is sent until you choose Send.`,
    confirmLabel: "Send",
  }
}

/** What a seat says about its sessions, as far as a send needs it. */
export interface SeatShape {
  shape?: "continuity" | "concurrent"
  max_sessions?: number
  sessions?: readonly unknown[]
}

/**
 * Whether "New session" on this seat really opens a distinct session. A continuity seat keeps one
 * conversation: asked for a session it answers with that one, and a send goes there (Surface's
 * local seats do exactly this), so offering "New session" would be false. A concurrent seat opens
 * one while it has room. A seat that does not say its shape is not offered one.
 */
export function canOpenSession(seat: SeatShape): boolean {
  if (seat.shape !== "concurrent") return false
  const open = seat.sessions?.length ?? 0
  return typeof seat.max_sessions === "number" && open < seat.max_sessions
}

/** The seat a Tether session id names on its host: what precedes its last dot ("" for none). */
export function sessionSeatID(sessionID: string): string {
  const i = sessionID.lastIndexOf(".")
  return i > 0 ? sessionID.slice(0, i) : ""
}
