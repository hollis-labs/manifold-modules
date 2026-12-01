import { TrackersWorkbench } from "../../../web/src/desk/TrackersWorkbench"
import type { ModuleWeb } from "../../../web/src/sdk"
import { EntityCard } from "./entity-card"
import { citeKinds } from "./refs.ts"

export const web: ModuleWeb = {
  citeKinds,
  cards: { "tracker.item": EntityCard, "tracker.list": EntityCard },
  views: {
    "trackers/main": TrackersWorkbench,
  },
}
export default web
