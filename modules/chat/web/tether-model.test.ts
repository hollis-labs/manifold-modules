import assert from "node:assert/strict"
import { test } from "node:test"
import { restartState } from "./tether-model.ts"

test("a restart is offered whenever the session is not paused, and enabled only while nothing is in flight", () => {
  for (const state of ["idle", "stopped", "crashed"] as const)
    assert.deepEqual(restartState({ state, maintenance_hold: false }), { offered: true, enabled: true, note: "" })
  for (const state of ["running", "starting", "stalled"] as const) {
    const r = restartState({ state })
    assert.equal(r.offered, true)
    assert.equal(r.enabled, false)
    assert.match(r.note, /finish its work/)
  }
  assert.match(restartState({ state: "waiting" }).note, /approval/)
})

test("a paused session is recovered with Stop and Resume, so no restart is offered", () => {
  for (const state of ["idle", "stopped", "running"] as const)
    assert.deepEqual(restartState({ state, maintenance_hold: true }), { offered: false, enabled: false, note: "" })
})
