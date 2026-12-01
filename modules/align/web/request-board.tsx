import type { RequestItem, ViewProps } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "./AlignWorkbench"
import type { ServerAlignProposal } from "./request-model"

export { fromServerProposal } from "./align-contract"

export function ProposalBoard({ item, win, desk, api }: ViewProps & { item: RequestItem }) {
  const proposal = item.data as ServerAlignProposal
  return <AlignWorkbench win={{ ...win, args: { ...win.args, proposal: proposal.id } }} desk={desk} api={api} />
}
