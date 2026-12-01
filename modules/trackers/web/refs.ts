import { createPrefixKind } from "@hollis-labs/surface-page/sdk"

export const citeKinds = () => [
  createPrefixKind("tracker.list", "Tracker", "list-todo", "tracker", /tracker:([A-Za-z0-9][A-Za-z0-9_-]{1,63})/g),
  createPrefixKind(
    "tracker.item",
    "Tracker item",
    "list-todo",
    "tracker.item",
    /tracker\.item:([A-Za-z0-9][A-Za-z0-9_-]{1,63})/g,
  ),
]
