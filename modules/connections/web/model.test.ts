import assert from "node:assert/strict"
import { test } from "node:test"
import {
  type Connection,
  canActivate,
  currentCheck,
  errorText,
  issuedCredential,
  keyLine,
  refusedText,
  statusOf,
  validName,
} from "./model.ts"

const draft: Connection = { name: "tasks", revision: "r1", draft: { target: "hub" } }
const active: Connection = { ...draft, revision: "r2", active: { target: "hub", sources: ["torque.tasks"] } }

test("status follows the active and pending plans", () => {
  assert.equal(statusOf(draft), "draft")
  assert.equal(statusOf(active), "active")
  assert.equal(
    statusOf({ ...draft, restore_pending: { target: "hub" }, restore_error: "provider_denied" }),
    "restore_pending",
  )
})

test("Activate waits for a passing test of the same revision", () => {
  assert.equal(canActivate(draft, undefined), false)
  assert.equal(canActivate(draft, { revision: "r1", staged: false, ok: false, error: "provider_denied" }), false)
  assert.equal(canActivate(draft, { revision: "r0", staged: false, ok: true }), false, "an older revision")
  assert.equal(canActivate(draft, { revision: "r1", staged: false, ok: true }), true)
  // Staging a new key makes a new revision, so the earlier pass no longer counts.
  const staged = { ...draft, revision: "r3", key_staged: true }
  assert.equal(canActivate(staged, { revision: "r1", staged: false, ok: true }), false)
  assert.equal(currentCheck(staged, { revision: "r1", staged: false, ok: true }), undefined)
  assert.equal(canActivate(staged, { revision: "r3", staged: true, ok: true }), true)
})

test("a refused activation voids the test of the discarded key", () => {
  // The service discards the staged key and keeps the revision.
  const after = { ...active, revision: "r3", key_staged: false }
  const passed = { revision: "r3", staged: true, ok: true }
  assert.equal(currentCheck(after, passed), undefined)
  assert.equal(canActivate(after, passed), false)
})

test("the key is only ever described by its state", () => {
  const staged = { ...active, key_staged: true }
  for (const c of [draft, active, staged]) assert.doesNotMatch(keyLine(c), /key_/)
  assert.match(keyLine(staged), /staged \(hidden\)/)
  assert.match(keyLine(active), /stored key/)
})

test("a refused activation says what is still in use", () => {
  assert.match(refusedText(active, "provider_denied"), /refused the key\. The last working key is still in use\./)
  assert.match(refusedText(draft, "provider_denied"), /Nothing was changed/)
})

test("error codes read as sentences and unknown codes are named", () => {
  assert.match(errorText("pairing_refused"), /pairing code/)
  assert.equal(errorText("something_new"), "The request failed (something_new).")
})

test("connection names follow the management rule", () => {
  assert.equal(validName("tasks.prod-1"), true)
  assert.equal(validName("-tasks"), false)
  assert.equal(validName("a".repeat(65)), false)
  assert.equal(validName("has space"), false)
})

test("an unsaved pairing names the issued credential", () => {
  assert.deepEqual(issuedCredential({ error: "pairing_unsaved", credential: { id: "k1", name: "app" } }), {
    id: "k1",
    name: "app",
  })
  assert.equal(issuedCredential({ error: "pairing_refused" }), undefined)
  assert.equal(issuedCredential(null), undefined)
})
