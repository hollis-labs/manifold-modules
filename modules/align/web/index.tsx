import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { AlignProposalCardRenderer, AlignWorkbench } from "./AlignWorkbench"
import { DropPadContribution } from "./DropPadContribution"

export const web: ModuleWeb = {
  views: {
    "align/main": AlignWorkbench,
    "align/droppad": (props) => <AlignWorkbench {...props} initialMode="droppad" />,
  },
  cards: { align: AlignProposalCardRenderer, proposal: AlignProposalCardRenderer },
  desktop: DropPadContribution,
}
export default web
