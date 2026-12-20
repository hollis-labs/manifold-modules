import assert from "node:assert/strict"
import test from "node:test"
import { lifecycleTargets } from "./lifecycle.ts"

test("a stopped or crashed session can start; a live one can restart or stop", () => {
  const got = lifecycleTargets([
    { id: "a", state: "idle" },
    { id: "b", state: "stopped" },
    { id: "c", state: "crashed" },
    { id: "d", state: "running" },
  ])
  assert.deepEqual(got, { start: ["b", "c"], restart: ["a", "d"], stop: ["a", "d"] })
})

test("a session held for maintenance is never offered", () => {
  const got = lifecycleTargets([{ id: "a", state: "idle", maintenance_hold: true }])
  assert.deepEqual(got, { start: [], restart: [], stop: [] })
})
