import { EntityCardRenderer as EntityCard } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "../../../web/src/desk/AlignWorkbench"
import type { ModuleWeb } from "../../../web/src/sdk"
import { citeKinds } from "./refs.ts"

export const web: ModuleWeb = {
  citeKinds,
  cards: { "align.proposal": EntityCard, "align.droppad": EntityCard },
  views: {
    "align/main": AlignWorkbench,
  },
}
export default web
