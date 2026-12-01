import type { RequestItem, RequestSourceContext } from "@hollis-labs/surface-page/sdk"

export interface ServerAlignProposal {
  id: string
  subtype: string
  title: string
  summary?: string
  proposed_by: string
  created_at: string
  status: string
  rev: number
  target_ref?: string
  payload?: Record<string, unknown>
}

/** Terminal states accepted by the owning Align store (not UI action verbs). */
export type AlignDecision = "approved" | "changes_requested" | "parked"

export function createProposalRequests({ api, notify }: RequestSourceContext) {
  return {
    async load(signal: AbortSignal): Promise<RequestItem[]> {
      const proposals = await api.get<ServerAlignProposal[]>("proposals", { signal })
      signal.throwIfAborted()
      return (proposals ?? []).map((ap): RequestItem => {
        const done = ["approved", "changes_requested", "parked"].includes(ap.status)
        const decide = async (decision: AlignDecision, label: string) => {
          await api.post(`proposals/${encodeURIComponent(ap.id)}/decide`, { decision, decided_by: "owner" })
          notify(`${label} · ${ap.title}`)
        }
        return {
          id: `proposal:${ap.id}`,
          category: "proposal",
          title: ap.title,
          subtitle: ap.summary || `${ap.subtype} proposal`,
          agent: ap.proposed_by || "Planning Agent",
          created: ap.created_at,
          ageText: "",
          status: ap.status,
          done,
          held: ap.status === "parked",
          data: ap,
          ref: { kind: "align.proposal", id: ap.id },
          outcomeText:
            ap.status === "approved"
              ? "Approved"
              : ap.status === "changes_requested"
                ? "Changes requested"
                : ap.status === "parked"
                  ? "Parked"
                  : undefined,
          actions: done
            ? []
            : [
                {
                  id: "approve",
                  label: "Approve as proposed",
                  primary: true,
                  run: () => decide("approved", "Approved"),
                },
                { id: "changes", label: "Send back", run: () => decide("changes_requested", "Changes requested") },
                { id: "park", label: "Park", run: () => decide("parked", "Parked") },
              ],
          expanded: {
            title: `Proposal Board · ${ap.title}`,
            icon: "sparkles",
            target: { view: "align", options: { args: { proposal: ap.id } }, label: "Open in Align window" },
          },
        }
      })
    },
    async sendNote(item: RequestItem, note: string) {
      const proposal = item.data as ServerAlignProposal
      await api.post(`proposals/${encodeURIComponent(proposal.id)}/decide`, {
        decision: "changes_requested",
        note,
        decided_by: "owner",
      })
      notify(`Sent note to ${item.agent}`)
    },
  }
}
