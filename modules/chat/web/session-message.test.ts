import assert from "node:assert/strict"
import { describe, it } from "node:test"
import {
  AMBIGUOUS,
  CHECKING,
  createMessageRequests,
  createSessionDirectory,
  findRecipient,
  type OfferedSeat,
  outside,
  type SessionDirectory,
  STALE,
  sendToPinned,
  unverified,
} from "./session-message.ts"
import type { AgentOrigin, SourceStatus } from "./sources.ts"

// Two connections that both publish a seat named "orchestrator", each with its own sessions.
const A = { id: "conn-a", name: "Sample service A" }
const B = { id: "conn-b", name: "Sample service B" }
const seat = (source: typeof A, sessions: string[]): OfferedSeat => ({
  source,
  agentID: "orchestrator",
  seat: `${source.id}:orchestrator`,
  local: false,
  name: "Orchestrator",
  sessions: sessions.map((id) => ({ id, seat: "orchestrator" })),
})
const ON_A = "orchestrator.mz0aaaa1bbbb2c"
const ON_B = "orchestrator.mz0aaaa1bbbb3d"

/** The whole directory: every connection's state and every seat it listed. */
const dir = (
  agents: OfferedSeat[],
  status: Partial<Record<string, SourceStatus>> = {},
  sources = [A, B],
): SessionDirectory => ({
  sources: sources.map((s) => ({ ...s, status: status[s.id] ?? "online" })),
  agents,
})

/** A stand-in for the seat host's POST /send: records where each send went. */
function host() {
  const posts: { source: string; seat: string; agentID: string; text: string; session: string }[] = []
  const post = async (o: AgentOrigin, text: string, session: string) => {
    posts.push({ source: o.source.id, seat: o.seat, agentID: o.agentID, text, session })
    return { session }
  }
  return { posts, post }
}

describe("a session's message goes to the seat that lists it", () => {
  it("same seat name on two connections: each session to its own connection, in either order", () => {
    for (const seats of [
      [seat(A, [ON_A]), seat(B, [ON_B])],
      [seat(B, [ON_B]), seat(A, [ON_A])],
    ]) {
      const a = findRecipient(dir(seats), seats, ON_A)
      const b = findRecipient(dir(seats), seats, ON_B)
      assert.equal(a.status === "one" && a.to.source.id, "conn-a")
      assert.equal(a.status === "one" && a.to.detail, "Sample service A")
      assert.equal(b.status === "one" && b.to.source.id, "conn-b")
    }
  })

  it("pinned when decided: a reorder after that does not move the send", async () => {
    const before = [seat(A, [ON_A]), seat(B, [ON_B])]
    const requests = createMessageRequests()
    requests.open(dir(before), before, ON_A)
    const to = requests.get()?.to
    assert.equal(to?.detail, "Sample service A", "the plan the owner sees")
    const after = [seat(B, [ON_B]), seat(A, [ON_A])]
    const h = host()
    if (!to) throw new Error("no recipient")
    await sendToPinned(dir(after), after, to, "Sample note", h.post)
    assert.deepEqual(h.posts, [
      { source: "conn-a", seat: "conn-a:orchestrator", agentID: "orchestrator", text: "Sample note", session: ON_A },
    ])
  })

  it("a session no seat lists: no recipient", () => {
    const seats = [seat(A, [ON_A])]
    assert.deepEqual(findRecipient(dir(seats), seats, ON_B), { status: "none" })
  })
})

describe("ownership is decided over every connection, and only once each has answered", () => {
  it("B still reading: checking, nothing to send; decided when B answers", () => {
    const seats = [seat(A, [ON_A])]
    const requests = createMessageRequests()
    requests.open(dir(seats, { "conn-b": "connecting" }), seats, ON_A)
    const pending = requests.get()
    assert.equal(pending?.checking, true)
    assert.equal(pending?.to, null, "Send has nowhere to go while checking")
    // B answers and also lists the session: ambiguous, never A.
    const both = [seat(A, [ON_A]), seat(B, [ON_A])]
    requests.refresh(dir(both), both)
    assert.equal(requests.get()?.checking, false)
    assert.equal(requests.get()?.to, null)
    assert.equal(requests.get()?.problem, AMBIGUOUS)
    assert.equal(requests.get()?.req, pending?.req, "the same request, decided")
  })

  it("B still reading, then answers without the session: decided as A", () => {
    const seats = [seat(A, [ON_A])]
    const requests = createMessageRequests()
    requests.open(dir(seats, { "conn-b": "connecting" }), seats, ON_A)
    const done = [seat(A, [ON_A]), seat(B, [ON_B])]
    requests.refresh(dir(done), done)
    assert.equal(requests.get()?.to?.source.id, "conn-a")
  })

  it("a send while B is still reading posts nothing", async () => {
    const seats = [seat(A, [ON_A])]
    const decided = findRecipient(dir(seats), seats, ON_A)
    if (decided.status !== "one") throw new Error("not decided")
    const h = host()
    await assert.rejects(
      sendToPinned(dir(seats, { "conn-b": "connecting" }), seats, decided.to, "Sample note", h.post),
      { message: CHECKING },
    )
    assert.equal(h.posts.length, 0)
  })

  it("only A's seat is in the roster, but B lists the session too: ambiguous, nothing sent", async () => {
    const all = [seat(A, [ON_A]), seat(B, [ON_A])]
    const roster = [seat(A, [ON_A])]
    assert.deepEqual(findRecipient(dir(all), roster, ON_A), { status: "ambiguous", count: 2 })
    const requests = createMessageRequests()
    requests.open(dir(all), roster, ON_A)
    assert.equal(requests.get()?.to, null)
    assert.equal(requests.get()?.problem, AMBIGUOUS)
  })

  it("a connection that could not answer: unverified, nothing sent", () => {
    const seats = [seat(A, [ON_A])]
    const r = findRecipient(dir(seats, { "conn-b": "offline" }), seats, ON_A)
    assert.deepEqual(r, { status: "unverified", offline: ["Sample service B"] })
    const requests = createMessageRequests()
    requests.open(dir(seats, { "conn-b": "offline" }), seats, ON_A)
    assert.equal(requests.get()?.problem, unverified(["Sample service B"]))
  })

  it("the one owner is outside the roster: named, not sent to", () => {
    const all = [seat(A, [ON_B]), seat(B, [ON_A])]
    const roster = [seat(A, [ON_B])]
    assert.deepEqual(findRecipient(dir(all), roster, ON_A), { status: "outside", connection: "Sample service B" })
    const requests = createMessageRequests()
    requests.open(dir(all), roster, ON_A)
    assert.equal(requests.get()?.problem, outside("Sample service B"))
  })
})

describe("fails closed: a stale or ambiguous recipient sends nothing", () => {
  it("stale at Send: the pinned seat no longer lists the session", async () => {
    const seats = [seat(A, [ON_A]), seat(B, [ON_B])]
    const r = findRecipient(dir(seats), seats, ON_A)
    if (r.status !== "one") throw new Error("no recipient")
    const h = host()
    const gone = [seat(A, []), seat(B, [ON_B])]
    await assert.rejects(sendToPinned(dir(gone), gone, r.to, "x", h.post), { message: STALE })
    const moved = [seat(A, []), seat(B, [ON_B, ON_A])]
    await assert.rejects(sendToPinned(dir(moved), moved, r.to, "x", h.post), { message: STALE })
    assert.equal(h.posts.length, 0)
  })

  it("ambiguous at Send: another connection now lists the session too", async () => {
    const seats = [seat(A, [ON_A]), seat(B, [ON_B])]
    const r = findRecipient(dir(seats), seats, ON_A)
    if (r.status !== "one") throw new Error("no recipient")
    const h = host()
    const both = [seat(A, [ON_A]), seat(B, [ON_B, ON_A])]
    await assert.rejects(sendToPinned(dir(both), both, r.to, "x", h.post), { message: AMBIGUOUS })
    // Even when B's seat is outside the roster.
    await assert.rejects(sendToPinned(dir(both), [seat(A, [ON_A])], r.to, "x", h.post), { message: AMBIGUOUS })
    assert.equal(h.posts.length, 0)
  })
})

describe("each request settles only itself", () => {
  const seats = [seat(A, [ON_A]), seat(B, [ON_B])]
  it("a late completion for A does not close the newer draft for B", () => {
    const requests = createMessageRequests()
    const forA = requests.open(dir(seats), seats, ON_A)
    assert.equal(requests.close(forA), true)
    const forB = requests.open(dir(seats), seats, ON_B)
    assert.equal(requests.isCurrent(forA), false)
    assert.equal(requests.close(forA), false)
    assert.equal(requests.get()?.req, forB)
    assert.equal(requests.get()?.to?.source.id, "conn-b")
  })

  it("replaced while open: the older request's completion leaves the newer one open", () => {
    const requests = createMessageRequests()
    const forA = requests.open(dir(seats), seats, ON_A)
    const forB = requests.open(dir(seats), seats, ON_B)
    assert.equal(requests.close(forA), false)
    assert.equal(requests.get()?.req, forB)
    assert.equal(requests.close(forB), true)
    assert.equal(requests.get(), null)
  })

  it("a request for the same session opened again is a new request", () => {
    const requests = createMessageRequests()
    const first = requests.open(dir(seats), seats, ON_A)
    const second = requests.open(dir(seats), seats, ON_A)
    assert.notEqual(first, second)
    assert.equal(requests.close(first), false)
    assert.equal(requests.get()?.req, second)
  })
})

describe("a decided recipient is checked again on every completed round", () => {
  it("a later round finds the session on B too: the decided request is refused, and Send posts nothing", async () => {
    const round1 = [seat(A, [ON_A]), seat(B, [])]
    const requests = createMessageRequests()
    requests.open(dir(round1), round1, ON_A)
    const to = requests.get()?.to
    assert.equal(to?.source.id, "conn-a")
    const round2 = [seat(A, [ON_A]), seat(B, [ON_A])]
    requests.refresh(dir(round2), round2)
    assert.equal(requests.get()?.to, null, "Send has nowhere to go")
    assert.equal(requests.get()?.problem, AMBIGUOUS)
    // A send already on its way with the old recipient is refused too.
    const h = host()
    if (!to) throw new Error("no recipient")
    await assert.rejects(sendToPinned(dir(round2), round2, to, "x", h.post), { message: AMBIGUOUS })
    assert.equal(h.posts.length, 0)
  })

  it("a round that confirms the same owner keeps the request as it was", () => {
    const seats = [seat(A, [ON_A]), seat(B, [ON_B])]
    const requests = createMessageRequests()
    requests.open(dir(seats), seats, ON_A)
    const before = requests.get()
    requests.refresh(dir(seats), seats)
    assert.equal(requests.get(), before)
  })

  it("the connection list could not be read: nothing is decided, nothing sent", async () => {
    const LOCAL = { id: "local", name: "This app" }
    const seats = [seat(LOCAL, [ON_A])]
    const failed: SessionDirectory = { sources: [{ ...LOCAL, status: "online" }], agents: seats, listed: false }
    const r = findRecipient(failed, seats, ON_A)
    assert.deepEqual(r, { status: "unverified", offline: ["The connection list"] })
    const requests = createMessageRequests()
    requests.open(failed, seats, ON_A)
    assert.equal(requests.get()?.to, null)
    assert.equal(requests.get()?.problem, unverified(["The connection list"]))
    // And a recipient decided before the list failed is refused at Send.
    const ok = findRecipient(dir([seat(A, [ON_A])], {}, [A]), [seat(A, [ON_A])], ON_A)
    if (ok.status !== "one") throw new Error("not decided")
    const h = host()
    await assert.rejects(
      sendToPinned({ ...dir([seat(A, [ON_A])], {}, [A]), listed: false }, [seat(A, [ON_A])], ok.to, "x", h.post),
    )
    assert.equal(h.posts.length, 0)
  })
})

describe("two readers publish to one directory: an older round never replaces a newer one", () => {
  it("window 1's late answer (Alpha only) after window 2's newer one (both): still ambiguous, 0 sends", async () => {
    const directory = createSessionDirectory()
    // Window 1 issues its reads first; B's empty reply to it is held.
    const older = directory.issue()
    // Window 2 issues later and completes: both list the session.
    const newer = directory.issue()
    const both = [seat(A, [ON_A]), seat(B, [ON_A])]
    assert.equal(directory.set({ ...dir(both), round: newer }), true)
    // Window 1's older round arrives last: Alpha alone lists it there.
    const stale = [seat(A, [ON_A]), seat(B, [])]
    assert.equal(directory.set({ ...dir(stale), round: older }), false)
    assert.deepEqual(findRecipient(directory.get(), both, ON_A), { status: "ambiguous", count: 2 })
    const requests = createMessageRequests()
    requests.open(directory.get(), both, ON_A)
    assert.equal(requests.get()?.to, null)
    assert.equal(requests.get()?.problem, AMBIGUOUS)
    // A recipient pinned to Alpha from that older view is refused at Send.
    const alpha = findRecipient(dir(stale), stale, ON_A)
    if (alpha.status !== "one") throw new Error("not decided")
    const h = host()
    await assert.rejects(sendToPinned(directory.get(), both, alpha.to, "x", h.post), { message: AMBIGUOUS })
    assert.equal(h.posts.length, 0)
  })

  it("rounds apply in issue order; the same round again is accepted", () => {
    const directory = createSessionDirectory()
    const one = directory.issue()
    const two = directory.issue()
    assert.ok(two > one)
    const seats = [seat(A, [ON_A])]
    assert.equal(directory.set({ ...dir(seats, {}, [A]), round: one }), true)
    assert.equal(directory.set({ ...dir(seats, {}, [A]), round: two }), true)
    assert.equal(directory.set({ ...dir(seats, {}, [A]), round: two }), true)
    assert.equal(directory.set({ ...dir(seats, {}, [A]), round: one }), false)
  })
})
