import assert from "node:assert/strict"
import { test } from "node:test"
import { focusOf, moved, sortItems, sortTopics, type Topic } from "./topics-model.ts"

const item = (id: string, done = false) => ({ id, title: id, done })
const topic = (id: string, more: Partial<Topic> = {}): Topic => ({ id, seat: "s", title: id, items: [], ...more })

test("the topic this chat is focused on comes first, the rest stay in priority order", () => {
  const here = topic("c", { session: "s.1", focus: "x", items: [item("x")] })
  const all = [topic("a"), topic("b", { session: "s.2", focus: "y", items: [item("y")] }), here]
  const ids = (session: string) => sortTopics(all, session).map((t) => t.id)
  assert.deepEqual(ids("s.1"), ["c", "a", "b"])
  assert.deepEqual(ids("s.3"), ["a", "b", "c"])
  assert.equal(focusOf(all, "s.1")?.item.id, "x")
  assert.equal(focusOf(all, "s.3"), undefined)
})

test("items: in focus, open by priority, then done", () => {
  const t = topic("t", { focus: "c", items: [item("a", true), item("b"), item("c"), item("d")] })
  assert.deepEqual(
    sortItems(t).map((i) => i.id),
    ["c", "b", "d", "a"],
  )
})

test("a drop moves one id and leaves the rest alone", () => {
  assert.deepEqual(moved(["a", "b", "c"], "a", "c", true), ["b", "c", "a"])
  assert.deepEqual(moved(["a", "b", "c"], "c", "a", false), ["c", "a", "b"])
  assert.deepEqual(moved(["a", "b", "c"], "a", "gone", false), ["a", "b", "c"])
})
