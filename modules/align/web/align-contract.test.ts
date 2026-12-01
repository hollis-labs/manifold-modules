import assert from "node:assert/strict"
import { test } from "node:test"
import { fromServerProposal } from "./align-contract.ts"

test("current triage tool items keep grouping, omitted active state and explicit settled state", () => {
  const proposal = fromServerProposal({
    subtype: "triage",
    proposed_by: "Planner",
    payload: {
      buckets: [{ id: "now", title: "Now" }],
      items: [
        { id: "active", title: "Visible task", bucket: "now" },
        { id: "done", title: "Settled task", bucket_id: "now", disposition: "done" },
        { id: "unassigned", title: "Unclassified task" },
      ],
    },
  })
  assert.equal(proposal.author, "Planner")
  assert.deepEqual(
    proposal.triageItems?.map((item) => [item.id, item.bucketId, item.disposition]),
    [
      ["active", "now", "active"],
      ["done", "now", "done"],
      ["unassigned", "unassigned", "active"],
    ],
  )
  assert.equal(proposal.buckets?.find((bucket) => bucket.id === "unassigned")?.title, "Unassigned")
})

test("current architecture tool nodes and edges keep their labels and connection", () => {
  const proposal = fromServerProposal({
    subtype: "architecture",
    payload: {
      nodes: [
        { id: "in", label: "Intake" },
        { id: "out", title: "Output" },
      ],
      edges: [{ id: "edge", from: "in", to: "out", label: "Transfer" }],
    },
  })
  assert.deepEqual(
    proposal.archNodes?.map((node) => node.label),
    ["Intake", "Output"],
  )
  assert.equal(proposal.archEdges?.[0].label, "Transfer")
  assert.equal(proposal.archEdges?.[0].to, "out")
})

test("current timeline tool phases and items preserve phase aliases and completion", () => {
  const proposal = fromServerProposal({
    subtype: "timeline",
    payload: {
      phases: [{ id: "one", title: "Phase one" }],
      items: [{ id: "step", title: "Timeline task", phase: "one", status: "done" }],
    },
  })
  assert.equal(proposal.phases?.[0].title, "Phase one")
  assert.equal(proposal.timelineSteps?.[0].phaseId, "one")
  assert.equal(proposal.timelineSteps?.[0].status, "done")
})

test("existing embedded draft payload aliases remain supported", () => {
  const triage = fromServerProposal({
    subtype: "triage",
    payload: {
      triageBuckets: [{ id: "later", title: "Later" }],
      triageItems: [{ id: "legacy", title: "Draft task", bucketId: "later", disposition: "parked" }],
    },
  })
  assert.equal(triage.buckets?.[0].title, "Later")
  assert.equal(triage.triageItems?.[0].disposition, "parked")
  const architecture = fromServerProposal({
    payload: {
      archNodes: [{ id: "node", label: "Draft node" }],
      archEdges: [{ id: "edge", from: "node", to: "node" }],
    },
  })
  assert.equal(architecture.archNodes?.[0].label, "Draft node")
  assert.equal(architecture.archEdges?.[0].from, "node")
  const timeline = fromServerProposal({
    subtype: "timeline",
    payload: { timelineSteps: [{ id: "step", title: "Draft step", phaseId: "orphan" }] },
  })
  assert.equal(timeline.timelineSteps?.[0].title, "Draft step")
  assert.equal(timeline.phases?.[0].id, "orphan")
})
