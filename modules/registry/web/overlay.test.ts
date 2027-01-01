import assert from "node:assert/strict"
import { test } from "node:test"
import { buildEnrichedDetail, SEED_KNOWLEDGE } from "./overlay.ts"
import type { Detail, Edge, LocalRecordOverride } from "./types.ts"

function live(
  id: string,
  kind: string,
  payload: Record<string, unknown>,
  lifecycle = "active",
  outgoing: Edge[] = [],
): Detail {
  return {
    record: { payload },
    brief: { id, kind, schema: `${kind}/1`, name: id, lifecycle, publication: "published", edges: 0 },
    publication: "published",
    outgoing,
    incoming: [],
    revisions: [],
  }
}

const runsOn = (d: Detail | null) => (d?.outgoing ?? []).filter((e) => e.relation.type === "runs_on")
const hostOf = (e: Edge) => e.relation.to.id

function recordedEdge(from: string, to: string): Edge {
  return {
    id: "edge:payload:recorded-1",
    inverse: "hosts",
    target_state: "resolved",
    relation: {
      type: "runs_on",
      status: "proposed",
      source: "authored",
      from: { authority: "registry", kind: "service", id: from },
      to: { authority: "registry", kind: "host", id: to },
    },
  }
}

const override = (id: string, removedEdgeIds: string[]): Record<string, LocalRecordOverride> => ({
  [id]: {
    brief: live(id, "service", {}).brief,
    payload: {},
    addedEdges: [],
    removedEdgeIds,
    updatedAt: "2027-01-01T00:00:00Z",
  } as LocalRecordOverride,
})

// Seed edges are merged into live records, so an endpoint that is not a real Registry record
// shows up as a dangling, "resolved" relation.
test("no seed edge attaches the audio-suite service to a sample host", () => {
  const edges = Object.values(SEED_KNOWLEDGE).flatMap((entry) => entry.edges)
  assert.equal(
    edges.some((e) => e.relation.from.id === "service:audio-suite"),
    false,
  )
})

test("an active service with a bare host name and no inverse listing runs on exactly that host", () => {
  const svc = buildEnrichedDetail(
    "service:example-svc",
    live("service:example-svc", "service", { host: "example-box" }),
    {},
  )
  assert.deepEqual(runsOn(svc).map(hostOf), ["host:example-box"])
  assert.equal(runsOn(svc)[0].target_state, "resolved")
})

test("a qualified host ID is kept as is", () => {
  const svc = buildEnrichedDetail(
    "service:example-svc",
    live("service:example-svc", "service", { host: "host:example-box" }),
    {},
  )
  assert.deepEqual(runsOn(svc).map(hostOf), ["host:example-box"])
})

test("a recorded edge is preferred and not duplicated", () => {
  const recorded = recordedEdge("service:example-svc", "host:example-box")
  const svc = buildEnrichedDetail(
    "service:example-svc",
    live("service:example-svc", "service", { host: "example-box" }, "active", [recorded]),
    {},
  )
  assert.equal(runsOn(svc).length, 1)
  assert.equal(runsOn(svc)[0].id, "edge:payload:recorded-1")
  // Unlinking the recorded edge must not bring the same relationship back under a derived ID.
  const detail = live("service:example-svc", "service", { host: "example-box" }, "active", [recorded])
  const unlinked = buildEnrichedDetail("service:example-svc", detail, override("service:example-svc", [recorded.id]))
  assert.deepEqual(runsOn(unlinked), [])
})

test("a service that is not active, or names no host, gets no derived edge", () => {
  assert.equal(
    runsOn(buildEnrichedDetail("service:old", live("service:old", "service", { host: "example-box" }, "archived"), {}))
      .length,
    0,
  )
  assert.equal(
    runsOn(buildEnrichedDetail("service:old", live("service:old", "service", { host: "example-box" }, "retired"), {}))
      .length,
    0,
  )
  assert.equal(runsOn(buildEnrichedDetail("service:nohost", live("service:nohost", "service", {}), {})).length, 0)
})

test("a host's own service list does not invent relationships", () => {
  const host = buildEnrichedDetail(
    "host:example-box",
    live("host:example-box", "host", { services: [{ id: "service:example-svc" }, { id: "service:gone" }] }),
    {},
  )
  assert.deepEqual(
    host?.incoming.filter((e) => e.relation.type === "runs_on"),
    [],
  )
})

test("unlinking a derived edge sticks when the record is read again", () => {
  const detail = live("service:example-svc", "service", { host: "example-box" })
  const first = runsOn(buildEnrichedDetail("service:example-svc", detail, {}))
  assert.equal(first.length, 1)
  const again = buildEnrichedDetail("service:example-svc", detail, override("service:example-svc", [first[0].id]))
  assert.deepEqual(runsOn(again), [])
})

test("unlinking a derived edge leaves a distinct recorded edge with its own ID", () => {
  const recorded = recordedEdge("service:example-svc", "host:other-box")
  const detail = live("service:example-svc", "service", { host: "example-box" }, "active", [recorded])
  const first = runsOn(buildEnrichedDetail("service:example-svc", detail, {}))
  const derived = first.find((e) => hostOf(e) === "host:example-box")
  assert.ok(derived)
  const again = runsOn(
    buildEnrichedDetail("service:example-svc", detail, override("service:example-svc", [derived.id])),
  )
  assert.deepEqual(
    again.map((e) => [e.id, hostOf(e)]),
    [["edge:payload:recorded-1", "host:other-box"]],
  )
})
