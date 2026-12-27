import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { agentTemplate, tesseractTemplate } from "./cite.ts"
import { citeKinds } from "./refs.ts"
export default {
  citeKinds,
  citeTemplates: {
    "tether.agent": agentTemplate,
    "tesseract.item": tesseractTemplate,
    "tesseract.key": tesseractTemplate,
  },
  views: {},
} satisfies ModuleWeb
