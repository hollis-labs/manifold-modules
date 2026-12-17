/**
 * Operations: the board, a workstream's drill-in, and the seed preview. The server holds the
 * data (Caster, ops/v1) and the windows; these views draw what the routes and the event
 * stream (ops.changed, ops.activity) say.
 */
import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { Board } from "./board"
import { workstreamTemplate } from "./cite"
import { EntityCard } from "./entity-card"
import { citeKinds } from "./refs.ts"
import { SeedView } from "./seed"
import { StreamsView } from "./streams"
import { WorkstreamView } from "./workstream"

export default {
  citeKinds,
  cards: { "ops.workstream": EntityCard, "ops.agent": EntityCard, "ops.host": EntityCard, "ops.followup": EntityCard },
  citeTemplates: { "ops.workstream": workstreamTemplate },
  views: { "ops/board": Board, "ops/workstream": WorkstreamView, "ops/streams": StreamsView, "ops/seed": SeedView },
} satisfies ModuleWeb
