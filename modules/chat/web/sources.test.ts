import assert from "node:assert/strict"
import { test } from "node:test"
import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { answerApprovals, approvalKey, createSeatApprovalRequests, pendingApprovals } from "./request-model.ts"
import {
  agentsAt,
  CONNECTION_LIST,
  fromSource,
  hasLifecycle,
  local,
  ref,
  resolveSession,
  scopedAPI,
  sessionOwner,
  settleRound,
  sourceTitle,
  wire,
} from "./sources.ts"

const a = { id: "a", name: "First", primary: true }
const b = { id: "b", name: "Second" }
const raw = { seat: "same", name: "Builder", source: a, local: true, wire_base: "wrong", sessions: [{ id: "session" }] }
const agents = [a, b, local].map((s) => fromSource(s, raw))

test("routes, session keys and wire bases come from the connection, even with conflicting upstream fields", () => {
  assert.deepEqual(
    agents.map((x) => x.seat),
    ["a:same", "b:same", "local:same"],
  )
  assert.deepEqual(
    agents.map((x) => x.local),
    [false, false, true],
  )
  assert.equal(agents[1].source, b)
  assert.deepEqual(
    agents.map((x) => wire(x.source)),
    ["/api/m/chat/sources/a/h/chat/v1", "/api/m/chat/sources/b/h/chat/v1", "/api/agent"],
  )
  assert.equal(resolveSession("session", agents), "")
  assert.equal(resolveSession("session", agents.slice(0, 2)), "a:session")
  assert.equal(resolveSession("session", [agents[1]]), "")
  assert.equal(resolveSession(ref(b, "session"), [agents[0]]), "b:session")
  const api = scopedAPI({ url: (s: string) => s } as ModuleAPI, b)
  assert.equal(api.url("h/sessions/session"), "sources/b/h/sessions/session")
})

test("a session opened as an item: its one owner over every connection, once each has answered", () => {
  const on = (source: typeof a, sessions: string[]) =>
    fromSource(source, { seat: "same", name: "Builder", sessions: sessions.map((id) => ({ id })) })
  const answered = (status: Record<string, "connecting" | "online" | "offline"> = {}) =>
    [a, b].map((s) => ({ ...s, status: status[s.id] ?? "online" }))
  // Only the secondary connection lists it: it opens there (an old desk link would not).
  const secondary = [on(a, ["other"]), on(b, ["session"])]
  const owner = sessionOwner("session", secondary, answered())
  assert.equal(owner.status === "one" && ref(owner.owner.source, "session"), "b:session")
  assert.equal(resolveSession("session", secondary), "")
  // A still reading: nothing is decided, even though B has answered with it.
  assert.deepEqual(sessionOwner("session", [on(b, ["session"])], answered({ a: "connecting" })), { status: "checking" })
  // B still reading: nothing is decided, even though A has answered with it (either order).
  assert.deepEqual(sessionOwner("session", [on(a, ["session"])], answered({ b: "connecting" })), { status: "checking" })
  // Listed by two connections: ambiguous as soon as both are seen.
  assert.deepEqual(sessionOwner("session", [on(a, ["session"]), on(b, ["session"])], answered()), {
    status: "ambiguous",
    count: 2,
  })
  // A connection that could not answer might list it: not decided.
  assert.deepEqual(sessionOwner("session", [on(b, ["session"])], answered({ a: "offline" })), {
    status: "unverified",
    offline: ["First"],
  })
  // Listed by none, empty, qualified, or no connections read yet.
  assert.deepEqual(sessionOwner("missing", secondary, answered()), { status: "none" })
  assert.deepEqual(sessionOwner("", secondary, answered()), { status: "none" })
  assert.deepEqual(sessionOwner(ref(b, "session"), secondary, answered()), { status: "none" })
  assert.deepEqual(sessionOwner("session", secondary, []), { status: "checking" })
})

function fixture() {
  const calls: { path: string; body: unknown }[] = []
  const api = {
    get: async (p: string) => {
      if (p === "sources") return { sources: [a, b, { id: "offline", name: "Offline" }] }
      if (p === "sources/offline/h/approvals") throw new Error("unreachable")
      assert.match(p, /^sources\/[ab]\/h\/approvals$/)
      return {
        approvals: [
          {
            session: "session",
            seat: "same",
            seat_name: "Builder",
            approval_id: "same",
            conversation_id: "c",
            source: a,
          },
        ],
      }
    },
    post: async (path: string, body: unknown) => {
      calls.push({ path, body })
      return { results: [{ approval_id: "same" }] }
    },
  } as unknown as ModuleAPI
  return { api, calls }
}
test("bulk approval on matching conversation and approval IDs reaches each origin once", async () => {
  const { api, calls } = fixture()
  const rows = await pendingApprovals(api, new AbortController().signal)
  assert.deepEqual(rows.map(approvalKey), ["seat:a:c:same", "seat:b:c:same"])
  assert.deepEqual(
    rows.map((x) => x.session),
    ["a:session", "b:session"],
  )
  await answerApprovals(api, rows, "deny", "once")
  assert.deepEqual(
    calls.map((c) => c.path),
    ["sources/a/h/approvals/answer", "sources/b/h/approvals/answer"],
  )
  for (const call of calls)
    assert.deepEqual(call.body, {
      decision: "deny",
      scope: "once",
      approvals: [{ approval_id: "same", conversation_id: "c" }],
    })
})
test("request center answers the chosen agent only, and requires acknowledgement", async () => {
  const { api, calls } = fixture()
  const requests = createSeatApprovalRequests({ api, notify: () => {} } as Parameters<
    typeof createSeatApprovalRequests
  >[0])
  const items = await requests.load(new AbortController().signal)
  assert.equal(items.length, 2)
  assert.match(items[1].agent, /Second/)
  await items[1].actions[1].run()
  assert.deepEqual(
    calls.map((c) => c.path),
    ["sources/b/h/approvals/answer"],
  )
  const rows = await pendingApprovals(api, new AbortController().signal)
  await assert.rejects(
    answerApprovals({ ...api, post: async <T>() => ({ results: [] }) as T }, rows, "allow", "once"),
    /unconfirmed/,
  )
})

test("app discovery distinguishes a built-in assistant from a same-name agent and ignores external wires", async () => {
  const source = { id: "shop", name: "Workshop", kind: "app" as const }
  let wireBase = ""
  let session = "seat.same"
  const api = {
    get: async (path: string) => {
      if (path === "sources/shop/assistant")
        return { ready: true, agent: "same", wire: "conversation", wire_base: wireBase }
      assert.equal(path, "sources/shop/h/seats")
      return { seats: [{ ...raw, assistant: true, sessions: [{ id: session }] }] }
    },
  } as unknown as ModuleAPI
  const browse = () => agentsAt(api, source, new AbortController().signal)
  const both = await browse()
  assert.deepEqual(
    both.map((a) => [a.seat, a.assistant, a.sessions[0].id]),
    [
      ["shop:@assistant.same", true, "same"],
      ["shop:same", false, "seat.same"],
    ],
  )
  assert.equal(hasLifecycle(source), false)
  wireBase = "/other"
  assert.deepEqual(
    (await browse()).map((a) => a.seat),
    ["shop:same"],
  )
  session = "unexpected"
  await assert.rejects(browse(), /Invalid agent list/)
})

test("approvals from an opt-in connection only include selected agents and never query an app for aggregate approvals", async () => {
  let membership = {}
  const api = {
    get: async (path: string) => {
      if (path === "sources")
        return {
          sources: [
            { ...a, kind: "app" },
            { ...b, kind: "service" },
          ],
        }
      if (path === "roster/preferences") return { preferences: { membership } }
      assert.equal(path, "sources/b/h/approvals")
      return {
        approvals: [
          { seat: "same", session: "one" },
          { seat: "other", session: "two" },
        ],
      }
    },
  } as unknown as ModuleAPI
  const pending = () => pendingApprovals(api, new AbortController().signal)
  assert.deepEqual(await pending(), [])
  membership = { "b:same": true, "a:other": true }
  assert.deepEqual(
    (await pending()).map((a) => a.session),
    ["b:one"],
  )
})

test("only agents on another connection carry its name", () => {
  assert.equal(sourceTitle({ name: "Builder", source: { id: "a", name: "Primary", primary: true } }), "Builder")
  assert.equal(sourceTitle({ name: "Builder", source: { id: "b", name: "Office" } }), "Builder · Office")
})

test("ownership is decided over completed rounds only: never one connection's new answer beside another's old one", () => {
  const on = (source: typeof a, sessions: string[]) =>
    fromSource(source, { seat: "same", name: "Builder", sessions: sessions.map((id) => ({ id })) })
  // Round 1: both online, neither lists the session.
  const round1 = settleRound(
    [
      { source: a, agents: [on(a, [])] },
      { source: b, agents: [on(b, [])] },
    ],
    true,
  )
  assert.ok(round1)
  assert.deepEqual(sessionOwner("session", round1.agents, round1.sources, round1.listed), { status: "none" })
  // Round 2, while B's read is held: A answered with the session, B has not. Nothing settles, so
  // the decision stays round 1's; A's new row is never paired with B's old empty list.
  assert.equal(settleRound([{ source: a, agents: [on(a, ["session"])] }, null], true), null)
  // Round 2 complete: both list it. Ambiguous.
  const round2 = settleRound(
    [
      { source: a, agents: [on(a, ["session"])] },
      { source: b, agents: [on(b, ["session"])] },
    ],
    true,
  )
  assert.ok(round2)
  assert.deepEqual(sessionOwner("session", round2.agents, round2.sources, round2.listed), {
    status: "ambiguous",
    count: 2,
  })
  // A connection that could not answer this round is offline in it.
  const round3 = settleRound(
    [
      { source: a, agents: [on(a, ["session"])] },
      { source: b, agents: null },
    ],
    true,
  )
  assert.deepEqual(
    round3?.sources.map((s) => s.status),
    ["online", "offline"],
  )
  assert.deepEqual(sessionOwner("session", round3?.agents ?? [], round3?.sources ?? [], round3?.listed), {
    status: "unverified",
    offline: ["Second"],
  })
})

test("a connection list that could not be read decides nothing, even when the local agents list the session", () => {
  // GET sources failed: the round has only the local agents, which list the session.
  const round = settleRound(
    [{ source: local, agents: [fromSource(local, { seat: "same", name: "Builder", sessions: [{ id: "session" }] })] }],
    false,
  )
  assert.ok(round)
  assert.equal(round.listed, false)
  assert.deepEqual(sessionOwner("session", round.agents, round.sources, round.listed), {
    status: "unverified",
    offline: [CONNECTION_LIST],
  })
})
