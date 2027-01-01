import assert from "node:assert/strict"
import { test } from "node:test"
import { buildEnrichedDetail, SEED_KNOWLEDGE } from "./overlay.ts"
import type { Detail } from "./types.ts"

function live(id: string, kind: string, payload: Record<string, unknown>): Detail {
  return {
    record: { payload },
    brief: { id, kind, schema: `${kind}/1`, name: id, lifecycle: "active", publication: "published", edges: 0 },
    publication: "published",
    outgoing: [],
    incoming: [],
    revisions: [],
  }
}

// Seed edges are merged into live records, so an endpoint that is not a real Registry record
// shows up as a dangling, "resolved" relation.
test("no seed edge attaches the audio-suite service to a sample host", () => {
  const edges = Object.values(SEED_KNOWLEDGE).flatMap((entry) => entry.edges)
  assert.equal(
    edges.some((e) => e.relation.from.id === "service:audio-suite"),
    false,
  )
})

test("a host's services run on that host, whichever host the Registry records", () => {
  const host = buildEnrichedDetail(
    "host:example",
    live("host:example", "host", {
      services: [{ id: "service:audio-suite", kind: "service" }, { id: "project:not-a-service" }],
    }),
    {},
  )
  assert.ok(host)
  assert.deepEqual(
    host.incoming.filter((e) => e.relation.type === "runs_on").map((e) => [e.relation.from.id, e.relation.to.id]),
    [["service:audio-suite", "host:example"]],
  )
})

test("a host's own recorded edge wins over the derived one", () => {
  const detail = live("host:example", "host", { services: [{ id: "service:audio-suite" }] })
  const recorded = buildEnrichedDetail("host:example", detail, {})?.incoming[0]
  assert.ok(recorded)
  const again = buildEnrichedDetail("host:example", { ...detail, incoming: [recorded] }, {})
  assert.equal(again?.incoming.filter((e) => e.relation.type === "runs_on").length, 1)
})
