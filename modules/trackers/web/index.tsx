import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { EntityCard } from "./entity-card"
import { citeKinds } from "./refs.ts"
import { TrackersWorkbench } from "./TrackersWorkbench"

export const web: ModuleWeb = {
  citeKinds,
  cards: { "tracker.item": EntityCard, "tracker.list": EntityCard },
  views: { "trackers/main": TrackersWorkbench },
}
export default web
