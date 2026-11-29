/** Deterministic API data for visual acceptance; never used by production views. */
import type { Brief, Detail, Overview, Page } from "./types"
export const registryRecordFixture: Brief = {
  id: "project:surface",
  kind: "project",
  schema: "project",
  name: "Surface",
  summary: "Shared operational workspace, semantic roles, and compact components.",
  owner: "agent:surface-lead",
  lifecycle: "active",
  publication: "draft",
  edges: 2,
}
export const registryPageFixture: Page = {
  records: [
    registryRecordFixture,
    {
      ...registryRecordFixture,
      id: "project:fixture",
      name: "Component acceptance",
      lifecycle: "experimental",
      edges: 0,
    },
  ],
  has_more: false,
}
export const registryOverviewFixture: Overview = {
  publication: "draft",
  kinds: [{ kind: "project", schemas: ["project"], count: 2 }],
  reviews: [],
  total: 2,
}
export const registryDetailFixture: Detail = {
  brief: registryRecordFixture,
  publication: "draft",
  outgoing: [],
  incoming: [],
  revisions: [],
  record: { payload: { name: "Surface", summary: registryRecordFixture.summary, lifecycle: "active" } },
}
