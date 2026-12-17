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
        const result = await scopedAPI(api, source).get<{ approvals?: SeatApproval[] }>("h/approvals", {
          signal: AbortSignal.any([signal, AbortSignal.timeout(2300)]),
        })
        return (result.approvals ?? [])
          .filter((a) => !source.kind || inRoster({ source, seat: ref(source, a.seat) }, membership))
          .map((a) => ({ ...a, source, session: ref(source, a.session) }))
      } catch {
        // Some services only support inline approvals. A failed source never
        // supplies actionable rows or prevents healthy services answering.
        return []
      }
    }),
  )
  signal.throwIfAborted()
  return rows.flat()
}

export async function answerApprovals(
  api: ModuleAPI,
  items: SeatApproval[],
  decision: "allow" | "deny",
  scope: "once" | "conversation",
) {
  const byID = new Map<string, SeatApproval[]>()
  for (const item of items) {
    const bucket = byID.get(item.source.id) ?? []
    bucket.push(item)
    byID.set(item.source.id, bucket)
  }
  const failures = await Promise.all(
    [...byID.values()].map(async (batch) => {
      const origin = batch[0].source
      try {
        const response = await scopedAPI(api, origin).post<{ results?: { approval_id: string; error?: string }[] }>(
          "h/approvals/answer",
          {
            approvals: batch.map((a) => ({ conversation_id: a.conversation_id, approval_id: a.approval_id })),
            decision,
            scope,
          },
        )
        const results = response.results ?? []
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
