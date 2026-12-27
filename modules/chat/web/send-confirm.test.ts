import assert from "node:assert/strict"
import { describe, it } from "node:test"
import { canOpenSession, droppedCite, sendQuestion, sessionSeatID } from "./send-confirm.ts"

describe("sending asks first", () => {
  it("the question names the target and what goes to it", () => {
    const q = sendQuestion("worker · Sample track", "Sample handoff", "Primary")
    assert.equal(q.title, "Send to worker · Sample track?")
    assert.match(q.message, /Sample handoff goes to worker · Sample track \(Primary\)/)
    assert.match(q.message, /Nothing is sent until you choose Send/)
    assert.equal(q.confirmLabel, "Send")
  })
  it("reads a dragged cite chip, and nothing else", () => {
    assert.deepEqual(
      droppedCite(JSON.stringify({ kind: "tether.session", canonical: "worker.mz0aaaa1bbbb2c", label: "worker" })),
      { kind: "tether.session", id: "worker.mz0aaaa1bbbb2c", title: "worker" },
    )
    assert.deepEqual(droppedCite(JSON.stringify({ raw: "CW-20990101-7001" })), { kind: "ref", id: "CW-20990101-7001" })
    assert.equal(droppedCite(""), null)
    assert.equal(droppedCite("not json"), null)
    assert.equal(droppedCite(JSON.stringify({ kind: "url" })), null)
  })
})

describe("New session is offered only where it opens one", () => {
  it("not on a continuity seat: it answers with its one conversation (the pinned Surface's local seats)", () => {
    // The pinned contract: POST /seats/{seat}/sessions on a continuity seat returns the existing
    // session, and the send goes to it. "New session" there would deliver into that conversation.
    const local = { shape: "continuity" as const, max_sessions: 1, sessions: [{ id: "seat.sample-local" }] }
    assert.equal(canOpenSession(local), false)
    assert.equal(canOpenSession({ ...local, sessions: [] }), false)
  })
  it("on a concurrent seat with room, not on a full one", () => {
    assert.equal(canOpenSession({ shape: "concurrent", max_sessions: 3, sessions: [{}] }), true)
    assert.equal(canOpenSession({ shape: "concurrent", max_sessions: 1, sessions: [{}] }), false)
  })
  it("not when the seat does not say", () => {
    assert.equal(canOpenSession({}), false)
    assert.equal(canOpenSession({ shape: "concurrent" }), false)
  })
})

describe("a session's seat", () => {
  it("is what precedes the session id's last dot, the seat's id on its host", () => {
    assert.equal(sessionSeatID("worker.mz0aaaa1bbbb2c"), "worker")
    assert.equal(sessionSeatID("sample-seat.mz0aaaa1bbbb3d"), "sample-seat")
    assert.equal(sessionSeatID("no-dot"), "")
  })
})
