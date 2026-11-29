/** Deterministic board data for visual acceptance; never used by production views. */
import type { BoardData, Card } from "./api"

const card = (id: string, title: string, stage: string): Card => ({
  id,
  title,
  stage,
  owner: "fixture-engineer",
  active_when: [],
  links: [],
  correlation: {},
  transitions: [],
  rev: 1,
  children: [],
  purpose: "Confirm shared roles, readable actions, and status across narrow and wide windows.",
  task_counts: { complete: 2, in_progress: 1, planned: 2 },
})
export const opsBoardFixture: BoardData = {
  workstreams: [
    card("fixture-design", "Refine operator workflows", "planned"),
    card("fixture-copy", "Verify pinned component copies", "queued"),
    card("fixture-active", "Migrate operational views", "in_flight"),
    {
      ...card("fixture-held", "Review integration evidence", "landing"),
      held: { reason: "Awaiting independent review" },
    },
    card("fixture-complete", "Publish acceptance fixtures", "complete"),
  ],
  queue: ["fixture-copy"],
  followups: [],
}
export const opsEmptyFixture: BoardData = { workstreams: [], queue: [], followups: [] }
