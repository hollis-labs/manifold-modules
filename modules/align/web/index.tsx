import { EntityCardRenderer as EntityCard, type ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "../../../web/src/desk/AlignWorkbench"
import { citeKinds } from "./refs.ts"
import { proposalRequests } from "./requests"

export const web: ModuleWeb = {
  requestSources: [proposalRequests],
  citeKinds,
  cards: { "align.proposal": EntityCard, "align.droppad": EntityCard },
  views: {
    "align/main": AlignWorkbench,
  },
}
export default web
