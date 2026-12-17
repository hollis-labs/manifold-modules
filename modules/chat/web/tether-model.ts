import type { Session } from "./sources"

/**
 * Whether the session controls offer "Restart the agent", and why not. A restart stops the agent
 * process and resumes its saved session, so it is offered only while nothing is in flight: an idle,
 * stopped or crashed agent. A paused session (a maintenance hold) is recovered with Stop and Resume
 * instead, and the host refuses a restart under a hold.
 */
export function restartState(session: Pick<Session, "state" | "maintenance_hold">): {
  offered: boolean
  enabled: boolean
  note: string
} {
  if (session.maintenance_hold) return { offered: false, enabled: false, note: "" }
  const state = session.state
  if (state === "idle" || state === "stopped" || state === "crashed") return { offered: true, enabled: true, note: "" }
  return {
    offered: true,
    enabled: false,
    note:
      state === "waiting"
        ? "Answer the pending approval, or wait for it to expire, before restarting."
        : "Wait for the agent to finish its work before restarting.",
  }
}
