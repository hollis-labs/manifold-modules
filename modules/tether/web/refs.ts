import { createCasterKind } from "./refs/caster.ts"
import { createTesseractKinds } from "./refs/tesseract.ts"
import { createTetherKinds } from "./refs/tether.ts"
import { createTorqueKinds } from "./refs/torque.ts"

export const citeKinds = () => [
  ...createTetherKinds(),
  ...createTesseractKinds(),
  ...createTorqueKinds(),
  createCasterKind(),
]
