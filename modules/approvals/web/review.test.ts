import assert from "node:assert/strict"
import { test } from "node:test"
import {
  allFlags,
  assembleReview,
  coerce,
  countDecisions,
  filterItems,
  type ItemState,
  parseList,
  rawOf,
  readItems,
  receiptText,
  setAll,
} from "./review.ts"

const payload = {
  items: [
    {
      id: "tool:a",
      title: "a",
      summary: "Proposed: read",
      facts: [{ label: "effect", value: "read" }],
      flags: ["signal_disagreement"],
      fields: { approval_tier: "elevated", read_only: false, ttl: 600, scopes: ["x", "y"], nested: { no: 1 } },
    },
    { id: "tool:b", title: "b", flags: ["abstained", "signal_disagreement"] },
    { title: "no id: left out" },
    "not an item",
  ],
}

test("the items are read from the payload; malformed ones and non-editable fields are left out", () => {
  const items = readItems(payload)
  assert.deepEqual(
    items.map((i) => i.id),
    ["tool:a", "tool:b"],
  )
  assert.deepEqual(Object.keys(items[0]?.fields ?? {}), ["approval_tier", "read_only", "ttl", "scopes"])
  assert.deepEqual(items[1]?.fields, {})
  assert.deepEqual(readItems(undefined), [])
  assert.deepEqual(allFlags(items), ["signal_disagreement", "abstained"])
})

test("edit inputs take the proposed value's type", () => {
  assert.equal(coerce(600, "300"), 300)
  assert.equal(coerce(600, "x"), undefined)
  assert.equal(coerce(600, " "), undefined)
  assert.equal(coerce(false, true), true)
  assert.equal(coerce(false, "true"), undefined)
  assert.deepEqual(coerce(["x"], " a, ,b "), ["a", "b"])
  assert.equal(coerce("elevated", "critical"), "critical")
  assert.equal(coerce(null, "anything"), "anything")
  assert.equal(rawOf(["x", "y"]), "x, y")
  assert.equal(rawOf(600), "600")
  assert.deepEqual(parseList(""), [])
})

test("the answer needs every item decided, and carries only real edits on approved items", () => {
  const items = readItems(payload)
  const partial = assembleReview(items, { "tool:a": { outcome: "approved" } })
  assert.equal(partial.ok, false)
  assert.deepEqual(partial.ok ? [] : partial.undecided, ["tool:b"])

  const states: Record<string, ItemState> = {
    "tool:a": {
      outcome: "approved",
      // tier changed, read_only and scopes unchanged (same list, other spacing), ttl changed
      raw: { approval_tier: "critical", read_only: false, ttl: "300", scopes: "x,y", unknown: "dropped" },
      note: "  tightened  ",
    },
    "tool:b": { outcome: "denied", raw: {} },
  }
  const done = assembleReview(items, states)
  assert.ok(done.ok)
  assert.deepEqual(done.items, [
    { id: "tool:a", outcome: "approved", edits: { approval_tier: "critical", ttl: 300 }, note: "tightened" },
    { id: "tool:b", outcome: "denied" },
  ])
  assert.deepEqual(done.counts, { approved: 1, edited: 1, rejected: 1 })

  // An edit on a rejected item is not sent.
  const rejected = assembleReview(items, { ...states, "tool:a": { ...states["tool:a"], outcome: "denied" } })
  assert.ok(rejected.ok)
  assert.deepEqual(rejected.items[0], { id: "tool:a", outcome: "denied", note: "tightened" })

  // An approved item with an edit that is not of its field's type: not ready.
  const bad = assembleReview(items, { ...states, "tool:a": { outcome: "approved", raw: { ttl: "soon" } } })
  assert.equal(bad.ok, false)
  assert.deepEqual(bad.ok ? [] : bad.invalid, [{ id: "tool:a", key: "ttl" }])
})

test("approve all and reject all keep edits; filters by flag and decision", () => {
  const items = readItems(payload)
  let states: Record<string, ItemState> = { "tool:a": { raw: { ttl: "1" } } }
  states = setAll(items, states, "approved")
  assert.equal(states["tool:a"]?.raw?.ttl, "1")
  assert.ok(assembleReview(items, states).ok)
  assert.deepEqual(
    filterItems(items, states, "", "edited").map((i) => i.id),
    ["tool:a"],
  )
  assert.deepEqual(
    filterItems(items, states, "abstained", "all").map((i) => i.id),
    ["tool:b"],
  )
  states = { ...states, "tool:b": { outcome: undefined } }
  assert.deepEqual(
    filterItems(items, states, "", "undecided").map((i) => i.id),
    ["tool:b"],
  )
  states = setAll(items, states, "denied")
  assert.deepEqual(
    filterItems(items, states, "signal_disagreement", "denied").map((i) => i.id),
    ["tool:a", "tool:b"],
  )
})

test("the receipt counts what was answered", () => {
  const c = countDecisions({
    items: [
      { id: "a", outcome: "approved", edits: { x: 1 } },
      { id: "b", outcome: "approved" },
      { id: "c", outcome: "denied" },
    ],
  })
  assert.deepEqual(c, { approved: 2, edited: 1, rejected: 1 })
  assert.equal(receiptText(c ?? { approved: 0, edited: 0, rejected: 0 }), "2 approved (1 edited), 1 rejected")
  assert.equal(countDecisions({ declined: true }), undefined)
})
