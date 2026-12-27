import assert from "node:assert/strict"
import { test } from "node:test"
import { connectable, providerNote, switchNote, unconnected } from "./machines-model.ts"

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

test("a machine just connected is not offered again while the paired list is stale", () => {
  const stale = [
    { name: "util-3", source: "" },
    { name: "build-1", source: "" },
  ]
  assert.deepEqual(
    connectable(stale, ["util-3"]).map((h) => h.name),
    ["build-1"],
  )
  const fresh = [
    { name: "util-3", source: "src_9" },
    { name: "build-1", source: "" },
  ]
  assert.deepEqual(
    connectable(fresh, []).map((h) => h.name),
    ["build-1"],
  )
})
