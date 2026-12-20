import assert from "node:assert/strict"
import { test } from "node:test"
import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { answerApprovals, approvalKey, createSeatApprovalRequests, pendingApprovals } from "./request-model.ts"
import {
  agentsAt,
  fromSource,
  hasLifecycle,
  local,
  ref,
  resolveSession,
  scopedAPI,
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
