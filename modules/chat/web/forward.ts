/**
 * Forward to agent: an object action ("Forward to agent ▸ <seat>") on anything the page can
 * name (a cite, a note, a chat message), which hands it to that seat as a turn through the
 * seat host (POST /seats/{seat}/send: the seat's most recently active session, or a new one).
 *
 * The seat list comes from whoever last read the seat host (the chat window, the approvals
 * overlay): the action is registered again whenever it changes.
 */
import { formatObjectRef, type ObjectRef, registerObjectAction } from "@hollis-labs/surface-page/sdk"

import { type AgentOrigin, localAgents, route, sourceTitle } from "./sources"

type SeatName = AgentOrigin & { name: string; chat_only?: boolean }
let known = ""

/** Sets the seats Forward offers. Cheap to call on every poll: it re-registers only on change. */
export function setForwardSeats(agents: SeatName[]) {
  // App assistants have a native conversation but no additional-agent send route.
  const seats = agents.filter((a) => !a.assistant && !a.chat_only && a.source.kind !== "mail")
  const key = JSON.stringify(seats.map((s) => [s.seat, sourceTitle(s)]))
  if (key === known) return
  known = key
  registerObjectAction({
    id: "chat.forward-seat",
    label: "Forward to agent",
    icon: "send",
    group: "send",
    order: 5,
    children: seats.map((s) => ({
      id: `chat.forward-seat.${s.seat}`,
      label: sourceTitle(s),
      icon: "bot",
      run: async (obj, ctx) => {
        try {
          await sendToSeat(s, forwardText(obj))
          ctx.notify(`Sent to ${sourceTitle(s)}`)
        } catch (err) {
          ctx.notify(err instanceof Error ? err.message : `Could not send to ${s.name}`)
        }
      },
    })),
  })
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
