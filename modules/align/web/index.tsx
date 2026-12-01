import { EntityCardRenderer as EntityCard, type ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { AlignProposalCardRenderer, AlignWorkbench } from "./AlignWorkbench"
import { DropPadContribution } from "./DropPadContribution"
import { citeKinds } from "./refs.ts"
import { proposalRequests } from "./requests"

export const web: ModuleWeb = {
  requestSources: [proposalRequests],
  citeKinds,
  cards: {
    "align.proposal": EntityCard,
    "align.droppad": EntityCard,
    align: AlignProposalCardRenderer,
    proposal: AlignProposalCardRenderer,
  },
  views: {
    "align/main": AlignWorkbench,
    "align/droppad": (props) => <AlignWorkbench {...props} initialMode="droppad" />,
  },
  desktop: DropPadContribution,
}
export default web
