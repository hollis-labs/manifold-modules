import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { AlignWorkbench } from "../../../web/src/desk/AlignWorkbench"
import { proposalRequests } from "./requests"

export const web: ModuleWeb = {
  requestSources: [proposalRequests],
  views: {
    "align/main": AlignWorkbench,
  },
}
export default web
