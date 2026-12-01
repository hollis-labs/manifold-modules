import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { agentTemplate } from "./cite.ts"
import { citeKinds } from "./refs.ts"
export default { citeKinds, citeTemplates: { "tether.agent": agentTemplate }, views: {} } satisfies ModuleWeb
