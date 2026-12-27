import assert from "node:assert/strict"
import { test } from "node:test"
import {
  applyRead,
  emptyPaired,
  markSource,
  pairedView,
  providerNote,
  switchNote,
  unconnected,
} from "./machines-model.ts"

test("each provider's profile says whose account it uses", () => {
  assert.match(providerNote({ id: "codex" }), /signed-in Codex account/)
  assert.match(providerNote({ id: "codex-work", adapter: "codex" }), /signed-in Codex account/)
  assert.match(providerNote({ id: "claude" }), /signed-in Claude account/)
  assert.match(providerNote({ id: "agy" }), /signed-in Agy account/)
  assert.doesNotMatch(providerNote({ id: "claude" }), /Codex/)
  assert.doesNotMatch(providerNote({ id: "agy" }), /Codex/)
})

test("local is text only, and a profile of an unknown provider is not called Codex", () => {
  assert.equal(providerNote({ id: "local" }), "Recent text only. No tools or file access.")
  assert.equal(switchNote({ id: "local" }), "Local models receive text only and have no tools.")
  assert.doesNotMatch(providerNote({ id: "gemini" }), /Codex|Claude|Agy/)
  assert.doesNotMatch(providerNote(undefined), /Codex/)
  assert.equal(switchNote({ id: "claude" }), providerNote({ id: "claude" }))
})

test("only paired machines without a connection are offered to connect", () => {
  const hosts = [
    { name: "worker-2", source: "src_1" },
    { name: "util-3", source: "" },
    { name: "build-1", source: "" },
  ]
  assert.deepEqual(
    unconnected(hosts).map((h) => h.name),
    ["util-3", "build-1"],
  )
  assert.deepEqual(unconnected([]), [])
})

const names = (state: Parameters<typeof pairedView>[0]) => unconnected(pairedView(state)).map((h) => h.name)

test("a connect made here holds until a newer read confirms it", () => {
  let st = applyRead(emptyPaired, 1, [
    { name: "util-3", source: "" },
    { name: "build-1", source: "" },
  ])
  st = markSource(st, "util-3", "src_9", 1)
  assert.deepEqual(names(st), ["build-1"])
  // A read issued before the connect arrives late: ignored entirely.
  st = applyRead(st, 1, [{ name: "util-3", source: "" }])
  assert.deepEqual(names(st), ["build-1"])
  // The newer read confirms the connection and settles the local change.
  st = applyRead(st, 2, [
    { name: "util-3", source: "src_9" },
    { name: "build-1", source: "" },
  ])
  assert.equal(st.local.size, 0)
  assert.deepEqual(names(st), ["build-1"])
})

test("the newest read wins over an older one that returns later", () => {
  let st = applyRead(emptyPaired, 3, [{ name: "util-3", source: "src_9" }])
  st = applyRead(st, 2, [{ name: "util-3", source: "" }])
  assert.deepEqual(names(st), [])
})

test("a disconnect made here offers the machine again before the read returns", () => {
  let st = applyRead(emptyPaired, 1, [{ name: "util-3", source: "src_9" }])
  st = markSource(st, "util-3", "", 1)
  assert.deepEqual(names(st), ["util-3"])
})

test("machine names that are Object.prototype keys are ordinary names", () => {
  for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
    const st = applyRead(emptyPaired, 1, [
      { name, source: "src_1" },
      { name: "util-3", source: "" },
    ])
    assert.deepEqual(names(st), ["util-3"], name)
    assert.equal(pairedView(st)[0].source, "src_1", name)
    const off = markSource(st, name, "", 1)
    assert.deepEqual(names(off), [name, "util-3"], name)
    const settled = applyRead(off, 2, [{ name, source: "" }])
    assert.equal(settled.local.size, 0, name)
  }
})
