import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { TrackersWorkbench } from "./TrackersWorkbench"

export const web: ModuleWeb = {
  views: {
    "trackers/main": TrackersWorkbench,
  },
}
export default web
