import type { RequestItem, RequestSourceContext } from "@hollis-labs/surface-page/sdk"

export interface SeatApproval {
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

/** Window-local history: the host removes answered approvals from its pending endpoint. */
export function createSeatApprovalRequests({ api, getSetting, notify }: RequestSourceContext) {
  const answered = new Map<string, RequestItem>()
  let disposed = false
  return {
    dispose() {
      disposed = true
      answered.clear()
    },
    async load(signal: AbortSignal): Promise<RequestItem[]> {
      const result = await api.get<{ approvals: SeatApproval[] }>("h/approvals", { signal })
      signal.throwIfAborted()
      if (disposed) return []
      const names = (getSetting("chat.seat_names") ?? {}) as Record<string, string>
      const pending = (result?.approvals ?? []).map((sa): RequestItem => {
        const id = `seat:${sa.conversation_id}:${sa.approval_id}`
        const seatTitle = names[sa.seat] || sa.seat_name || sa.seat
        const agent = sa.title ? `${seatTitle} · ${sa.title}` : seatTitle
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
          ref: { kind: "surface.request", id },
          actions: [],
          bulkAction: "approve",
        }
        const answer = async (decision: "allow" | "deny", scope: "once" | "conversation", label: string) => {
          const response = await api.post<{ results?: { approval_id: string; error?: string }[] }>(
            "h/approvals/answer",
            {
              approvals: [{ conversation_id: sa.conversation_id, approval_id: sa.approval_id }],
              decision,
              scope,
            },
          )
          const error = response?.results?.find((r) => r.approval_id === sa.approval_id)?.error
          if (error) throw new Error(error)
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
          notify(`${label} · sent to ${seatTitle}`)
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
