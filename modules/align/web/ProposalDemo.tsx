import type { ViewProps } from "@hollis-labs/surface-page/sdk"
import { AlignProposalCardRenderer } from "./AlignWorkbench"

export function ProposalDemo({ api, desk }: Pick<ViewProps, "api" | "desk">) {
  return (
    <section aria-label="Visual Alignment Proposal Card">
      <div className="w-full">
        <AlignProposalCardRenderer
          api={api}
          desk={desk}
          card={{
            id: "card-align-demo-1",
            kind: "align",
            version: "1",
            title: "Proposal: Surface Visual Alignment & Drop Pad Architecture",
            status: "pending",
            payload: {
              proposal_id: "prop-arch-01",
              mode: "architecture",
              question:
                "Review or adjust the 3-lane architecture flow in the Alignment Workbench, then approve to save as a citeable reference.",
              summary:
                "Adds Visual Alignment Proposals, Drop Pad file/ref collections, and Native Trackers with arbitrary agent metadata/extras JSON.",
              nodes: [
                { id: "n1", label: "Entity Card Renderer", lane: "Frontend", delta: "added" },
                { id: "n2", label: "Align & Drop Pad Workbench", lane: "Frontend", delta: "added" },
                { id: "n3", label: "Cite & Card Store", lane: "Backend", delta: "modified" },
                { id: "n4", label: "Trackers SQLite Store", lane: "Data & Storage", delta: "added" },
              ],
            },
          }}
          respond={async () => {}}
        />
      </div>
    </section>
  )
}
