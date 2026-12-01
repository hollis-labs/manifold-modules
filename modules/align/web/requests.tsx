import { Icon, type RequestRenderProps, type RequestSourceDefinition } from "@hollis-labs/surface-page/sdk"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { SectionLabel } from "@/components/ui/section-label"
import { fromServerProposal, ProposalBoard } from "./request-board"
import { createProposalRequests, type ServerAlignProposal } from "./request-model"

function ProposalPreview({ item, expand }: RequestRenderProps) {
  const ap = item.data as ServerAlignProposal
  const p = fromServerProposal({ ...ap })
  const buckets = p.buckets ?? []
  const triageItems = p.triageItems ?? []
  const activeItems = triageItems.filter((ti) => ti.disposition === "active")
  const settledItems = triageItems.filter((ti) => ti.disposition !== "active")
  const steps = p.timelineSteps ?? []
  const nodes = p.archNodes ?? []

  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-center justify-between gap-2">
        <div>
          <h2 className="type-body text-foreground">{ap.title}</h2>
          {ap.summary && <p className="text-muted-foreground type-chrome">{ap.summary}</p>}
        </div>
        <Button size="xs" variant="outline" className="gap-1 " onClick={expand}>
          <Icon name="maximize-2" size={12} />
          Open the full board
        </Button>
      </div>

      {buckets.length > 0 && (
        <div className="grid grid-cols-1 gap-2 @3xl/stage:grid-cols-3">
          {buckets.map((b) => {
            const inBucket = activeItems.filter((ti) => (ti.bucketId || ti.proposedBucketId) === b.id)
            return (
              <div key={b.id} className="flex flex-col gap-1.5 rounded-md border border-border/80 bg-card/60 p-2.5">
                <div className="flex items-center justify-between type-label uppercase">
                  <span>{b.title}</span>
                  <span className="text-muted-foreground">{inBucket.length}</span>
                </div>
                {inBucket.map((ti) => (
                  <div
                    key={ti.id}
                    className="truncate rounded-xs border border-border/60 bg-muted/40 px-2 py-1 type-chrome"
                  >
                    {ti.title}
                  </div>
                ))}
              </div>
            )
          })}
        </div>
      )}

      {settledItems.length > 0 && (
        <details className="type-body">
          <summary className="type-chrome">Show settled items ({settledItems.length})</summary>
          <ul className="mt-2 flex flex-col gap-1">
            {settledItems.map((settled) => (
              <li key={settled.id}>
                {settled.title} · {settled.disposition} ·{" "}
                {buckets.find((bucket) => bucket.id === settled.bucketId)?.title || settled.bucketId}
              </li>
            ))}
          </ul>
        </details>
      )}

      {steps.length > 0 &&
        (p.phases ?? []).map((phase) => (
          <section key={phase.id} className="flex flex-col gap-2 rounded-md border border-border p-3">
            <SectionLabel>{phase.title}</SectionLabel>
            {(phase.window || phase.subtitle) && (
              <p className="type-body text-muted-foreground">
                {phase.window} {phase.subtitle}
              </p>
            )}
            <ol className="flex flex-col gap-1.5 type-body">
              {steps
                .filter((step) => step.phaseId === phase.id)
                .map((step) => (
                  <li key={step.id}>
                    {step.title}
                    {step.owner ? ` · ${step.owner}` : ""}
                    {step.status !== "planned" ? ` · ${step.status}` : ""}
                  </li>
                ))}
            </ol>
          </section>
        ))}
      {nodes.length > 0 && (
        <div className="flex flex-col gap-2 rounded-md border border-border p-3 type-body">
          {nodes.map((node) => (
            <div key={node.id}>
              {node.label}
              {node.subtitle ? ` · ${node.subtitle}` : ""}
            </div>
          ))}
          {(p.archEdges ?? []).map((edge) => (
            <div key={edge.id} className="type-label text-muted-foreground">
              {nodes.find((node) => node.id === edge.from)?.label || edge.from} →{" "}
              {nodes.find((node) => node.id === edge.to)?.label || edge.to}
              {edge.label ? ` · ${edge.label}` : ""}
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

export const proposalRequests: RequestSourceDefinition = {
  id: "proposals",
  name: "Align",
  categories: ["proposal"],
  changeTopics: ["align.changed"],
  select: (args) => (typeof args.proposal === "string" && args.proposal ? `proposal:${args.proposal}` : undefined),
  create(context) {
    const requests = createProposalRequests(context)
    function ProposalNote({ item, busy, run }: RequestRenderProps) {
      const [note, setNote] = useState("")
      return (
        <form
          className="flex flex-1 items-center gap-1.5"
          onSubmit={(e) => {
            e.preventDefault()
            const text = note.trim()
            if (text)
              void run(() => requests.sendNote(item, text)).then((ok) => {
                if (ok) setNote("")
              })
          }}
        >
          <Input
            controlSize="xs"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder={`Other: tell ${item.agent} something else…`}
            className=" flex-1 "
          />
          {note.trim() && (
            <Button type="submit" size="xs" variant="secondary" disabled={busy}>
              Send
            </Button>
          )}
        </form>
      )
    }
    return { load: requests.load, Renderer: ProposalPreview, Controls: ProposalNote, Expanded: ProposalBoard }
  },
}
