import type { RequestRenderProps, RequestSourceDefinition } from "@hollis-labs/surface-page/sdk"
import { CodeOutput } from "@/components/ui/code-output"
import { Markdown } from "@/components/ui/markdown"
import { SectionLabel } from "@/components/ui/section-label"
import { createSeatApprovalRequests, type SeatApproval } from "./request-model"

function SeatApprovalBody({ item }: RequestRenderProps) {
  const sa = item.data as SeatApproval
  return (
    <div className="flex flex-col gap-3">
      <h2 className="type-body text-foreground">{item.title}</h2>
      {sa.description && <p className="text-muted-foreground type-chrome">{sa.description}</p>}
      {sa.input !== undefined && (
        <div className="flex min-w-0 flex-col gap-1">
          <SectionLabel>Tool input</SectionLabel>
          {typeof sa.input === "string" ? (
            <CodeOutput label="Tool input">{sa.input}</CodeOutput>
          ) : (
            <Markdown>{`~~~json\n${JSON.stringify(sa.input, null, 2)}\n~~~`}</Markdown>
          )}
        </div>
      )}
    </div>
  )
}

export const seatApprovalRequests: RequestSourceDefinition = {
  id: "seat-approvals",
  name: "Agent approvals",
  categories: ["approval"],
  agentTarget: { view: "chat", label: "Open chat" },
  changeTopics: ["chat.changed", "chat.sources.changed", "chat.roster.changed", "config.changed"],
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
