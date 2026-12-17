import type { ModuleAPI, RequestItem, RequestSourceContext } from "@hollis-labs/surface-page/sdk"
import { inRoster, type RosterView } from "./roster.ts"
import { directory, hasLifecycle, ref, type Source, scopedAPI } from "./sources.ts"

export interface SeatApproval {
  source: Source
  session: string
  seat: string
  seat_name: string
  title?: string
  conversation_id: string
  approval_id: string
  tool: string
  description?: string
  input?: unknown
  standing: boolean
  expires_at?: string
}

export const approvalKey = (a: SeatApproval) =>
  `seat:${a.source.id}:${encodeURIComponent(a.conversation_id)}:${encodeURIComponent(a.approval_id)}`

export const approvalTitle = (a: SeatApproval) =>
  [a.seat_name || a.seat, a.source.name, a.title].filter(Boolean).join(" · ")

// A seat host keeps no cross-session approvals queue. What it has is the chat wire every session
// already speaks: GET seats lists each session with its conversation and a "waiting" state while
// a permission is pending, GET conversation lists that conversation's pending approvals, and an
// answer is POST approvals under an attachment that holds the input lease. Tether v2 serves
// exactly this (and no global /approvals), so the queue is built from those routes.
interface SeatsView {
  seats?: {
    seat: string
    name?: string
    display_name?: string
    sessions?: { id: string; title?: string; state?: string; conversation_id?: string; archived?: boolean }[]
  }[]
}

interface ConversationView {
  conversation_id?: string
  pending_approvals?: {
    approval_id: string
    descriptor?: {
      tool?: string
      description?: string
      input?: unknown
      standing?: boolean
      toolCall?: { rawInput?: unknown }
    }
    reason?: string
    expires_at?: string
  }[]
}

const enc = encodeURIComponent

/** The pending approvals of one seat host, from its seats and the waiting sessions' conversations. */
async function approvalsAt(api: ModuleAPI, source: Source, signal: AbortSignal): Promise<SeatApproval[]> {
  const host = scopedAPI(api, source)
  const { seats = [] } = await host.get<SeatsView>("h/seats", { signal })
  const waiting = seats.flatMap((seat) =>
    (seat.sessions ?? [])
      .filter((s) => s.state === "waiting" && s.conversation_id && !s.archived)
      .map((s) => ({ seat, session: s })),
  )
  const found = await Promise.all(
    waiting.map(async ({ seat, session }) => {
      try {
        const view = await host.get<ConversationView>(
          `h/chat/v1/conversations/${enc(session.conversation_id as string)}`,
          {
            signal,
          },
        )
        return (view.pending_approvals ?? []).map(
          (p): SeatApproval => ({
            source,
            session: session.id,
            seat: seat.seat,
            seat_name: seat.display_name || seat.name || seat.seat,
            title: session.title,
            conversation_id: session.conversation_id as string,
            approval_id: p.approval_id,
            tool: p.descriptor?.tool ?? "",
            description: p.descriptor?.description ?? p.reason,
            input: p.descriptor?.input ?? p.descriptor?.toolCall?.rawInput,
            // Only an approval that says "standing": false is asked every time.
            standing: p.descriptor?.standing !== false,
            expires_at: p.expires_at,
          }),
        )
      } catch {
        // One conversation that cannot be read must not hide the others.
        signal.throwIfAborted()
        return []
      }
    }),
  )
  return found.flat()
}

export async function pendingApprovals(api: ModuleAPI, signal: AbortSignal) {
  const { sources } = await directory(api, signal)
  const choices = sources.some((s) => s.kind === "service")
    ? await api.get<RosterView>("roster/preferences", { signal }).catch(() => null)
    : null
  const membership = choices?.preferences?.membership ?? {}
  const rows = await Promise.all(
    sources.filter(hasLifecycle).map(async (source) => {
      if (source.kind && !Object.keys(membership).some((k) => k.startsWith(source.id + ":") && membership[k])) return []
      try {
        const result = await approvalsAt(api, source, AbortSignal.any([signal, AbortSignal.timeout(2300)]))
        return result
          .filter((a) => !source.kind || inRoster({ source, seat: ref(source, a.seat) }, membership))
          .map((a) => ({ ...a, source, session: ref(source, a.session) }))
      } catch {
        // A failed source never supplies actionable rows or prevents healthy services answering.
        return []
      }
    }),
  )
  signal.throwIfAborted()
  return rows.flat()
}

/** One request to a seat host through the module's route; the answer routes reply 204 or JSON. */
async function hostCall<T>(
  api: ModuleAPI,
  source: Source,
  method: string,
  path: string,
  body?: unknown,
): Promise<T | undefined> {
  const res = await fetch(scopedAPI(api, source).url(path), {
    method,
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  const parsed = text ? (JSON.parse(text) as T & { message?: string }) : undefined
  if (!res.ok)
    throw new Error(
      (parsed as { message?: string } | undefined)?.message || `The agent service answered ${res.status}.`,
    )
  return parsed
}

/**
 * Answer one conversation's approvals: attach as its controller, take the input lease (the owner
 * answering from the queue is the owner, wherever else the conversation is open), answer each,
 * and let go. Each result says whether that approval reached the agent.
 */
async function answerConversation(
  api: ModuleAPI,
  origin: Source,
  conversation: string,
  batch: SeatApproval[],
  decision: "allow" | "deny",
  scope: "once" | "conversation",
): Promise<{ approval_id: string; error?: string }[]> {
  const base = `h/chat/v1/conversations/${enc(conversation)}`
  let attachment = ""
  try {
    const attached = await hostCall<{ attachment_id: string }>(api, origin, "POST", `${base}/attachments`, {
      role: "controller",
      stream: "committed",
    })
    attachment = attached?.attachment_id ?? ""
    if (!attachment) throw new Error("The agent service gave no attachment.")
    await hostCall(api, origin, "POST", `${base}/lease/takeover`, { attachment })
  } catch (err) {
    const error = err instanceof Error ? err.message : "Answer unconfirmed"
    return batch.map((a) => ({ approval_id: a.approval_id, error }))
  }
  const results: { approval_id: string; error?: string }[] = []
  for (const a of batch) {
    const send = (scope: "once" | "conversation") =>
      hostCall(api, origin, "POST", `${base}/approvals/${enc(a.approval_id)}`, { attachment, decision, scope })
    try {
      try {
        await send(scope)
      } catch (err) {
        // An approval asked every time takes no standing answer: allow it once instead.
        if (decision !== "allow" || scope === "once" || a.standing) throw err
        await send("once")
      }
      results.push({ approval_id: a.approval_id })
    } catch (err) {
      results.push({ approval_id: a.approval_id, error: err instanceof Error ? err.message : "Answer unconfirmed" })
    }
  }
  await hostCall(api, origin, "DELETE", `${base}/attachments/${enc(attachment)}`).catch(() => {})
  return results
}

export async function answerApprovals(
  api: ModuleAPI,
  items: SeatApproval[],
  decision: "allow" | "deny",
  scope: "once" | "conversation",
) {
  const byConversation = new Map<string, SeatApproval[]>()
  for (const item of items) {
    const key = `${item.source.id}\u0000${item.conversation_id}`
    byConversation.set(key, [...(byConversation.get(key) ?? []), item])
  }
  const failures = await Promise.all(
    [...byConversation.values()].map(async (batch) => {
      const origin = batch[0].source
      try {
        const results = await answerConversation(api, origin, batch[0].conversation_id, batch, decision, scope)
        const failed = results.find((x) => x.error)
        if (failed) throw new Error(failed.error)
        const expected = batch.map((x) => x.approval_id).sort()
        const acknowledged = results.map((x) => x.approval_id).sort()
        if (JSON.stringify(expected) !== JSON.stringify(acknowledged))
          throw new Error("Answer unconfirmed. Check the original conversation.")
        return ""
      } catch (err) {
        return `${origin.name} — ${err instanceof Error ? err.message : "Answer unconfirmed"}`
      }
    }),
  )
  if (failures.some(Boolean)) throw new Error(failures.filter(Boolean).join("\n"))
}

/** Window-local history: the host removes answered approvals from its pending endpoint. */
export function createSeatApprovalRequests({ api, notify }: RequestSourceContext) {
  const answered = new Map<string, RequestItem>()
  let disposed = false
  return {
    dispose() {
      disposed = true
      answered.clear()
    },
    async load(signal: AbortSignal): Promise<RequestItem[]> {
      const approvals = await pendingApprovals(api, signal)
      signal.throwIfAborted()
      if (disposed) return []
      const pending = approvals.map((sa): RequestItem => {
        const id = approvalKey(sa)
        const agent = approvalTitle(sa)
        const item: RequestItem = {
          id,
          category: "approval",
          title: `Run: ${sa.tool || "tool call"}`,
          subtitle: sa.description,
          agent,
          ageText: "live",
          risk: "medium",
          status: "pending",
          done: false,
          small: true,
          data: sa,
          expanded: {
            title: agent,
            target: { view: "chat", label: "Open chat", options: { key: sa.session, args: { session: sa.session } } },
          },
          ref: { kind: "surface.request", id },
          actions: [],
          bulkAction: "approve",
        }
        const answer = async (decision: "allow" | "deny", scope: "once" | "conversation", label: string) => {
          await answerApprovals(api, [sa], decision, scope)
          if (disposed) return
          answered.set(id, {
            ...item,
            status: decision,
            done: true,
            ageText: "now",
            outcomeText: label,
            actions: [],
            bulkAction: undefined,
          })
          notify(`${label} · sent to ${agent}`)
        }
        item.actions = [
          { id: "approve", label: "Approve", primary: true, run: () => answer("allow", "once", "Approved") },
          { id: "deny", label: "Deny", danger: true, run: () => answer("deny", "once", "Denied") },
        ]
        if (sa.standing)
          item.actions.push({
            id: "session",
            label: "Always allow for session",
            run: () => answer("allow", "conversation", "Approved for session"),
          })
        return item
      })
      // A successful answer wins over an asynchronously draining pending response.
      return [...pending.filter((item) => !answered.has(item.id)), ...[...answered.values()].reverse()]
    },
  }
}
