import assert from "node:assert/strict"
import { test } from "node:test"
import { OPEN_APPROVALS_EVENT, openApprovalsQueue, queueRows } from "./approvals-model.ts"

const rows = [{ session: "a:front" }, { session: "a:other" }]

test("the queue leaves out the chat in front, unless the owner asked for the queue", () => {
  assert.deepEqual(queueRows(rows, "a:front", false), [{ session: "a:other" }])
  assert.deepEqual(queueRows(rows, "", false), rows)
  assert.deepEqual(queueRows(rows, "a:front", true), rows)
  // The only approval waiting is the one in front: not queued by itself, listed when asked for.
  assert.deepEqual(queueRows([rows[0]], "a:front", false), [])
  assert.deepEqual(queueRows([rows[0]], "a:front", true), [rows[0]])
})

test("asking for the queue is one event the overlay listens for", () => {
  const seen: string[] = []
  const target = new EventTarget()
  target.addEventListener(OPEN_APPROVALS_EVENT, (e) => seen.push(e.type))
  openApprovalsQueue(target)
  assert.deepEqual(seen, [OPEN_APPROVALS_EVENT])
})
