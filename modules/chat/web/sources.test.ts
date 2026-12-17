import assert from "node:assert/strict"
import { test } from "node:test"
import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { answerApprovals, approvalKey, createSeatApprovalRequests, pendingApprovals } from "./request-model.ts"
import { agentsAt, fromSource, hasLifecycle, local, ref, resolveSession, scopedAPI, wire } from "./sources.ts"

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

/** A seat host's reading of one pending approval: seats, then the waiting session's conversation. */
const seatsOf = (sessions: object[]) => ({ seats: [{ seat: "same", name: "same", display_name: "Builder", sessions }] })
const waiting = { id: "session", title: "Task", state: "waiting", conversation_id: "c" }
const viewOf = (...ids: string[]) => ({
  conversation_id: "c",
  pending_approvals: ids.map((approval_id) => ({
    approval_id,
    descriptor: { tool: "Bash", description: "ls", standing: false },
  })),
})

function fixture() {
  const calls: { method: string; path: string; body: unknown }[] = []
  const api = {
    get: async (p: string) => {
      if (p === "sources") return { sources: [a, b, { id: "offline", name: "Offline" }] }
      if (p === "sources/offline/h/seats") throw new Error("unreachable")
      if (/^sources\/[ab]\/h\/seats$/.test(p))
        return seatsOf([waiting, { id: "idle", state: "idle", conversation_id: "d" }])
      assert.match(p, /^sources\/[ab]\/h\/chat\/v1\/conversations\/c$/)
      return viewOf("same")
    },
    url: (p: string) => `/m/${p}`,
  } as unknown as ModuleAPI
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const path = String(url).replace(/^\/m\//, "")
    calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(String(init.body)) : undefined })
    if (path.endsWith("/attachments")) return new Response(JSON.stringify({ attachment_id: "att" }), { status: 201 })
    if (path.endsWith("/lease/takeover")) return new Response(JSON.stringify({ attachment: "att" }), { status: 200 })
    return new Response(null, { status: 204 })
  }) as typeof fetch
  return {
    api,
    calls,
    restore: () => {
      globalThis.fetch = real
    },
  }
}

test("pending approvals come from each host's waiting sessions and their conversations, with no global route", async () => {
  const { api, restore } = fixture()
  try {
    const rows = await pendingApprovals(api, new AbortController().signal)
    assert.deepEqual(rows.map(approvalKey), ["seat:a:c:same", "seat:b:c:same"])
    assert.deepEqual(
      rows.map((x) => x.session),
      ["a:session", "b:session"],
    )
    assert.deepEqual(
      rows.map((x) => [x.seat, x.seat_name, x.title, x.tool, x.description, x.standing]),
      [
        ["same", "Builder", "Task", "Bash", "ls", false],
        ["same", "Builder", "Task", "Bash", "ls", false],
      ],
    )
  } finally {
    restore()
  }
})

test("a host that has no pending approvals, or cannot be read, costs no conversation reads and no error", async () => {
  const reads: string[] = []
  const api = {
    get: async (p: string) => {
      reads.push(p)
      if (p === "sources") return { sources: [a, { id: "down", name: "Down" }] }
      if (p === "sources/down/h/seats") throw new Error("unreachable")
      return seatsOf([
        { id: "s", state: "running", conversation_id: "c" },
        { id: "gone", state: "waiting", archived: true, conversation_id: "x" },
      ])
    },
  } as unknown as ModuleAPI
  assert.deepEqual(await pendingApprovals(api, new AbortController().signal), [])
  assert.deepEqual(reads, ["sources", "sources/a/h/seats", "sources/down/h/seats"])
  // Never the retired global queue.
  assert.equal(
    reads.some((r) => r.endsWith("/approvals")),
    false,
  )
})

test("one unreadable conversation does not hide the other waiting sessions", async () => {
  const api = {
    get: async (p: string) => {
      if (p === "sources") return { sources: [a] }
      if (p.endsWith("/h/seats"))
        return seatsOf([
          { id: "one", state: "waiting", conversation_id: "broken" },
          { id: "two", state: "waiting", conversation_id: "c" },
        ])
      if (p.endsWith("/conversations/broken")) throw new Error("500")
      return viewOf("ok")
    },
  } as unknown as ModuleAPI
  const rows = await pendingApprovals(api, new AbortController().signal)
  assert.deepEqual(
    rows.map((r) => [r.session, r.approval_id]),
    [["a:two", "ok"]],
  )
})

test("an answer attaches as controller, takes the lease, answers under it and lets go, once per conversation", async () => {
  const { api, calls, restore } = fixture()
  try {
    const rows = await pendingApprovals(api, new AbortController().signal)
    await answerApprovals(api, rows, "deny", "once")
    const order = (origin: string) =>
      calls
        .filter((c) => c.path.startsWith(`sources/${origin}/`))
        .map((c) => `${c.method} ${c.path.replace(`sources/${origin}/h/chat/v1/conversations/c`, "")}`)
    for (const origin of ["a", "b"])
      assert.deepEqual(order(origin), [
        "POST /attachments",
        "POST /lease/takeover",
        "POST /approvals/same",
        "DELETE /attachments/att",
      ])
    assert.deepEqual(calls.find((c) => c.path.endsWith("/attachments") && c.method === "POST")?.body, {
      role: "controller",
      stream: "committed",
    })
    assert.deepEqual(calls.find((c) => c.path.endsWith("/approvals/same"))?.body, {
      attachment: "att",
      decision: "deny",
      scope: "once",
    })
  } finally {
    restore()
  }
})

test("two approvals in one conversation share one attachment, and a refusal on the host is reported", async () => {
  const { calls, restore } = fixture()
  try {
    const row = (id: string) => ({
      source: a,
      session: "a:session",
      seat: "same",
      seat_name: "Builder",
      conversation_id: "c",
      approval_id: id,
      tool: "Bash",
      standing: false,
    })
    const api = { url: (p: string) => `/m/${p}` } as unknown as ModuleAPI
    await answerApprovals(api, [row("one"), row("two")], "allow", "once")
    assert.equal(calls.filter((c) => c.path.endsWith("/attachments") && c.method === "POST").length, 1)
    assert.deepEqual(
      calls.filter((c) => c.path.includes("/approvals/")).map((c) => c.path.split("/").pop()),
      ["one", "two"],
    )
    globalThis.fetch = (async (url: string) =>
      String(url).includes("/approvals/")
        ? new Response(JSON.stringify({ code: "approval_resolved", message: "already answered" }), { status: 409 })
        : String(url).endsWith("/attachments")
          ? new Response(JSON.stringify({ attachment_id: "att" }), { status: 201 })
          : new Response("{}", { status: 200 })) as typeof fetch
    await assert.rejects(answerApprovals(api, [row("one")], "allow", "once"), /First.*already answered/)
  } finally {
    restore()
  }
})

test("an approval asked every time is answered once when a standing answer was chosen", async () => {
  const seen: unknown[] = []
  const real = globalThis.fetch
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    const u = String(url)
    if (u.endsWith("/attachments") && init.method === "POST")
      return new Response(JSON.stringify({ attachment_id: "att" }), { status: 201 })
    if (u.includes("/approvals/")) {
      const body = JSON.parse(String(init.body))
      seen.push(body.scope)
      return body.scope === "conversation"
        ? new Response(JSON.stringify({ message: "asked every time" }), { status: 422 })
        : new Response(null, { status: 204 })
    }
    return new Response("{}", { status: 200 })
  }) as typeof fetch
  try {
    const api = { url: (p: string) => `/m/${p}` } as unknown as ModuleAPI
    await answerApprovals(
      api,
      [
        {
          source: a,
          session: "a:s",
          seat: "same",
          seat_name: "B",
          conversation_id: "c",
          approval_id: "x",
          tool: "t",
          standing: false,
        },
      ],
      "allow",
      "conversation",
    )
    assert.deepEqual(seen, ["conversation", "once"])
  } finally {
    globalThis.fetch = real
  }
})

test("request center answers the chosen agent only, and requires acknowledgement", async () => {
  const { api, calls, restore } = fixture()
  try {
    const requests = createSeatApprovalRequests({ api, notify: () => {} } as Parameters<
      typeof createSeatApprovalRequests
    >[0])
    const items = await requests.load(new AbortController().signal)
    assert.equal(items.length, 2)
    assert.match(items[1].agent, /Second/)
    await items[1].actions[1].run()
    assert.deepEqual([...new Set(calls.map((c) => c.path.split("/")[1]))], ["b"])
    assert.ok(calls.some((c) => c.path.endsWith("/approvals/same")))
  } finally {
    restore()
  }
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
  const asked: string[] = []
  const api = {
    get: async (path: string) => {
      asked.push(path)
      if (path === "sources")
        return {
          sources: [
            { ...a, kind: "app" },
            { ...b, kind: "service" },
          ],
        }
      if (path === "roster/preferences") return { preferences: { membership } }
      if (path === "sources/b/h/seats")
        return {
          seats: [
            { seat: "same", sessions: [{ id: "one", state: "waiting", conversation_id: "c1" }] },
            { seat: "other", sessions: [{ id: "two", state: "waiting", conversation_id: "c2" }] },
          ],
        }
      assert.match(path, /^sources\/b\/h\/chat\/v1\/conversations\/c[12]$/)
      return viewOf("x")
    },
  } as unknown as ModuleAPI
  const pending = () => pendingApprovals(api, new AbortController().signal)
  assert.deepEqual(await pending(), [])
  membership = { "b:same": true, "a:other": true }
  assert.deepEqual(
    (await pending()).map((a) => a.session),
    ["b:one"],
  )
  assert.equal(
    asked.some((p) => p.startsWith("sources/a/")),
    false,
  )
})
