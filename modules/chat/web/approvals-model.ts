/**
 * The approvals queue lists the pending approvals of every session except the one in front: that
 * chat shows its own inline. When the owner asks for the queue (the "need you" count), it lists
 * all of them, the one in front included, since the owner asked to see everything waiting.
 */
export const OPEN_APPROVALS_EVENT = "chat:open-approvals"

/** Ask the approvals queue to open, wherever the request came from. */
export function openApprovalsQueue(target: Pick<EventTarget, "dispatchEvent"> = window) {
  target.dispatchEvent(new CustomEvent(OPEN_APPROVALS_EVENT))
}

export function queueRows<T extends { session: string }>(rows: T[], inFront: string, asked: boolean): T[] {
  return asked ? rows : rows.filter((a) => a.session !== inFront)
}
