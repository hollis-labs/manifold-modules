import type { RequestRenderProps, RequestSourceDefinition } from "@hollis-labs/surface-page/sdk"
import { SectionLabel } from "@/components/ui/section-label"
import { createSeatApprovalRequests, type SeatApproval } from "./request-model"

function SeatApprovalBody({ item }: RequestRenderProps) {
  const sa = item.data as SeatApproval
  return (
    <div className="flex flex-col gap-3">
      <h2 className="type-body text-foreground">{item.title}</h2>
      {sa.description && <p className="text-muted-foreground type-chrome">{sa.description}</p>}
      {sa.input !== undefined && (
        <div className="rounded-md border border-border/80 bg-muted/35 p-3">
          <div className="mb-1">
            <SectionLabel>Tool Input</SectionLabel>
          </div>
          <pre className="type-identifier overflow-x-auto text-foreground type-chrome whitespace-pre-wrap">
            {typeof sa.input === "string" ? sa.input : JSON.stringify(sa.input, null, 2)}
          </pre>
        </div>
      )}
    </div>
  )
}

export const seatApprovalRequests: RequestSourceDefinition = {
  id: "seat-approvals",
  name: "Seat approvals",
  categories: ["approval"],
  agentTarget: { view: "chat", label: "Open chat" },
  changeTopics: ["chat.changed", "config.changed"],
  create(context) {
    return {
      ...createSeatApprovalRequests(context),
      Renderer: SeatApprovalBody,
      // The existing upstream host approvals endpoint has no Surface change event.
      // Keep its refresh cadence in this adapter until the host exposes a subscription.
      subscribe(refresh) {
        const timer = window.setInterval(() => {
          if (document.visibilityState === "visible") refresh()
        }, 3500)
        return () => window.clearInterval(timer)
      },
    }
  },
}
