/** Temporary adapter until the board extraction lane moves AlignWorkbench and align-contract
 * into modules/align/web. Then replace this board dependency with a module-local import; the
 * Requests contract and its core consumer do not change. See docs/request-sources.md.
 */
import type { RequestItem, ViewProps } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "../../../web/src/desk/AlignWorkbench"
import type { ServerAlignProposal } from "./request-model"

export { fromServerProposal } from "../../../web/src/desk/AlignWorkbench"

export function ProposalBoard({ item, win, desk, api }: ViewProps & { item: RequestItem }) {
  const proposal = item.data as ServerAlignProposal
  return <AlignWorkbench win={{ ...win, args: { ...win.args, proposal: proposal.id } }} desk={desk} api={api} />
}
