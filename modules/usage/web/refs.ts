import { createPrefixKind } from "@hollis-labs/surface-page/sdk"

export const citeKinds = () => [
  createPrefixKind("usage.account", "Usage account", "gauge", "usage", /usage:([A-Za-z0-9][A-Za-z0-9._-]{1,63})/g),
]
