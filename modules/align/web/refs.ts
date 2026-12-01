import { createPrefixKind } from "@hollis-labs/surface-page/sdk"

export const citeKinds = () => [
  createPrefixKind(
    "align.proposal",
    "Alignment proposal",
    "compass",
    "align",
    /align:([A-Za-z0-9][A-Za-z0-9_-]{1,63})/g,
  ),
  createPrefixKind("align.droppad", "Drop Pad", "folder", "droppad", /droppad:([A-Za-z0-9][A-Za-z0-9_-]{1,63})/g),
]
