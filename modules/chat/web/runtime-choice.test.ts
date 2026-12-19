import assert from "node:assert/strict"
import { test } from "node:test"
import { defaults, effortsOf, offersChoice, type Runtime, runsWith } from "./runtime-choice.ts"

const claude: Runtime = {
  id: "claude",
  label: "Claude",
  adapter: "claude",
  model: "opus",
  models: ["opus", "sonnet"],
  effort: "high",
  efforts: ["low", "high"],
}
const codex: Runtime = { id: "codex", label: "Codex", adapter: "codex", model: "gpt", models: ["gpt"] }

test("a choice is offered only when the host lists more than one way to run", () => {
  assert.equal(offersChoice({ adapter: "claude", model: "opus" }), false)
  assert.equal(offersChoice({ adapter: "codex", runtimes: [codex] }), false)
  assert.equal(offersChoice({ adapter: "claude", runtimes: [claude] }), true)
  assert.equal(offersChoice({ adapter: "codex", runtimes: [codex, { ...codex, id: "other" }] }), true)
})

test("defaults and efforts come from the runtime", () => {
  assert.deepEqual(defaults(claude), { runtime: "claude", model: "opus", effort: "high" })
  assert.deepEqual(effortsOf(claude), ["high", "low"])
  assert.deepEqual(effortsOf(codex), [])
})

test("a session shows its own choice, not its agent's default", () => {
  const seat = { adapter: "claude", model: "opus", effort: "high", runtimes: [claude, codex] }
  assert.equal(runsWith(seat, { runtime: "codex", model: "gpt" }), "Codex · gpt")
  assert.equal(runsWith(seat, { runtime: "gone", model: "old" }), "gone · old")
  assert.equal(runsWith(seat), "opus · high")
  assert.equal(runsWith({ adapter: "claude" }), "claude")
})
