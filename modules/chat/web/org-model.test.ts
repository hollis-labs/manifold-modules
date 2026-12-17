import assert from "node:assert/strict"
import { test } from "node:test"
import {
  type Agency,
  createArgsWriter,
  deleteConsequence,
  emptyManager,
  errorText,
  kindOf,
  openManagerOn,
  orgFailure,
  orgRead,
  outsideScope,
  refreshAll,
  resolveManager,
  scopeMembers,
  scopeName,
  scopeToRecord,
  windowScope,
  withLeadFirst,
  withMember,
  withoutMember,
} from "./org-model.ts"

const agencies: Agency[] = [
  {
    id: "agy_demo",
    name: "Demo Studio",
    divisions: [
      {
        id: "div_eng",
        name: "Engineering",
        members: ["solo"],
        cells: [
          { id: "cel_build", name: "Build", lead: "builder", members: ["builder", "worker3", "reviewer"] },
          { id: "cel_release", name: "Release cell", members: ["release"] },
        ],
      },
    ],
  },
  { id: "agy_me", name: "Personal", divisions: [] },
]
const every = ["builder", "worker3", "reviewer", "release", "solo", "stray"]

test("a 404, 405 or 501 means the host has no structure; anything else is a failure to retry", () => {
  for (const status of [404, 405, 501]) assert.equal(orgFailure({ status }), "unsupported")
  for (const status of [500, 502, 503, 401, 400]) assert.equal(orgFailure({ status }), "error")
  assert.equal(orgFailure(new TypeError("Failed to fetch")), "error")
  assert.equal(orgFailure(null), "error")
})

test("the host's message is shown, else the error's", () => {
  const err = Object.assign(new Error("500 Internal Server Error"), {
    body: { code: "org_unavailable", message: "store unreadable" },
  })
  assert.equal(errorText(err), "store unreadable")
  assert.equal(errorText(new Error("boom")), "boom")
})

test("a scope covers its members; unassigned is every agent in none; a gone scope covers all", () => {
  assert.deepEqual([...(scopeMembers("cell:cel_build", agencies, every).ids ?? [])].sort(), [
    "builder",
    "reviewer",
    "worker3",
  ])
  assert.equal(scopeMembers("cell:cel_build", agencies, every).lead, "builder")
  assert.deepEqual([...(scopeMembers("division:div_eng", agencies, every).ids ?? [])].sort(), [
    "builder",
    "release",
    "reviewer",
    "solo",
    "worker3",
  ])
  assert.deepEqual([...(scopeMembers("unassigned", agencies, every).ids ?? [])], ["stray"])
  assert.equal(scopeMembers("all", agencies, every).ids, null)
  assert.equal(scopeMembers("cell:gone", agencies, every).ids, null)
  assert.equal(scopeName("cell:cel_build", agencies), "Build")
  assert.equal(scopeName("cell:gone", agencies), "All agents")
})

test("the outside cue: only for an agent the picked scope leaves out", () => {
  assert.equal(outsideScope("cell:cel_build", agencies, "release", "ready"), "Outside Build cell")
  assert.equal(outsideScope("cell:cel_release", agencies, "builder", "ready"), "Outside Release cell")
  assert.equal(outsideScope("division:div_eng", agencies, "stray", "ready"), "Outside Engineering division")
  assert.equal(outsideScope("agency:agy_me", agencies, "builder", "ready"), "Outside Personal")
  assert.equal(outsideScope("unassigned", agencies, "builder", "ready"), "Outside Unassigned")
  // Inside, every agency, a scope that is gone, or before/without the structure: no cue.
  assert.equal(outsideScope("cell:cel_build", agencies, "worker3", "ready"), undefined)
  assert.equal(outsideScope("cell:cel_release", agencies, "release", "ready"), undefined)
  assert.equal(outsideScope("all", agencies, "release", "ready"), undefined)
  assert.equal(outsideScope("unassigned", agencies, "stray", "ready"), undefined)
  assert.equal(outsideScope("cell:gone", agencies, "release", "ready"), undefined)
  assert.equal(outsideScope("cell:cel_build", agencies, "release", "loading"), undefined)
  assert.equal(outsideScope("cell:cel_build", [], "release", "unsupported"), undefined)
  // A failed reload keeps the last structure, so the cue stays truthful.
  assert.equal(outsideScope("cell:cel_build", agencies, "release", "error"), "Outside Build cell")
  // Membership only: a worker inside the cell is inside whatever kinds are shown.
  assert.equal(kindOf("worker"), "worker")
  assert.equal(outsideScope("cell:cel_build", agencies, "worker3", "ready"), undefined)
})

const s = (seat: string) => ({ seat })
const ids = (o: { lead?: { seat: string }; pinned: { seat: string }[]; rest: { seat: string }[] }) => [
  o.lead?.seat ?? "-",
  o.pinned.map((x) => x.seat).join(","),
  o.rest.map((x) => x.seat).join(","),
]

test("the cell's lead is first: a non-lead pinned, the lead pinned after another, the lead unpinned", () => {
  const recent = new Set<string>()
  // A non-lead is pinned, the lead is not.
  assert.deepEqual(
    ids(withLeadFirst({ pinned: [s("worker3")], rest: [s("reviewer"), s("builder")], recent }, "builder")),
    ["builder", "worker3", "reviewer"],
  )
  // The lead is pinned after another member: lifted out of the pins, the other pin keeps its place.
  assert.deepEqual(
    ids(withLeadFirst({ pinned: [s("reviewer"), s("builder")], rest: [s("worker3")], recent }, "builder")),
    ["builder", "reviewer", "worker3"],
  )
  // Nothing pinned: the lead ahead of recent and alphabetical order, which otherwise stands.
  assert.deepEqual(
    ids(withLeadFirst({ pinned: [], rest: [s("worker3"), s("builder"), s("reviewer")], recent }, "builder")),
    ["builder", "", "worker3,reviewer"],
  )
  // No lead, or a lead the roster does not list (a kind filter hides it): order unchanged, no exception.
  const plain = { pinned: [s("a")], rest: [s("b")], recent }
  assert.deepEqual(ids(withLeadFirst(plain, undefined)), ["-", "a", "b"])
  assert.deepEqual(ids(withLeadFirst(plain, "builder")), ["-", "a", "b"])
})

test("a window keeps its own scope; one that never picked keeps the default it opened with", () => {
  assert.equal(windowScope("cell:cel_build", "all"), "cell:cel_build")
  assert.equal(windowScope(undefined, "division:div_eng"), "division:div_eng")
  assert.equal(windowScope(undefined, undefined), "all")
  assert.equal(windowScope("nonsense", "all"), "all")
  assert.equal(windowScope(42, "unassigned"), "unassigned")
})

test("opening the manager keeps the selection in the same agency, list in front; another agency starts clean", () => {
  const open = {
    ...emptyManager("agy_demo"),
    picked: "cell:cel_build",
    listing: false,
    names: { "cell:cel_build": "Bui" },
  }
  assert.deepEqual(openManagerOn(open, "agy_demo"), { ...open, listing: true })
  assert.deepEqual(openManagerOn(open, undefined), { ...open, listing: true })
  assert.deepEqual(openManagerOn(open, "agy_me"), emptyManager("agy_me"))
})

test("the manager resolves what is picked, and says when it has gone", () => {
  const cell = resolveManager({ ...emptyManager("agy_demo"), picked: "cell:cel_build" }, agencies)
  assert.equal(cell.target?.level, "cell")
  assert.equal(cell.target?.path, "h/cells/cel_build")
  assert.equal(cell.missing, false)
  const division = resolveManager({ ...emptyManager("agy_demo"), picked: "division:div_eng" }, agencies)
  assert.equal(division.target?.path, "h/divisions/div_eng")
  const agency = resolveManager({ ...emptyManager("agy_demo"), picked: "agency:agy_demo" }, agencies)
  assert.equal(agency.target?.path, "h/agencies/agy_demo")
  const gone = resolveManager({ ...emptyManager("agy_demo"), picked: "cell:cel_gone" }, agencies)
  assert.equal(gone.target, undefined)
  assert.equal(gone.missing, true)
  assert.equal(gone.agency?.id, "agy_demo")
  assert.equal(resolveManager(emptyManager(), agencies).agency?.id, "agy_demo")
})

test("delete confirmations say what the host deletes, and that agents stay", () => {
  const t = (picked: string) => {
    const r = resolveManager({ ...emptyManager("agy_demo"), picked }, agencies).target
    assert.ok(r)
    return deleteConsequence(r)
  }
  assert.match(t("agency:agy_demo"), /Demo Studio, its 1 division and 2 cells\. The agents stay available/)
  assert.match(t("division:div_eng"), /Engineering and its 2 cells\. The agents stay available/)
  assert.match(t("cell:cel_build"), /Build from Engineering\. Its 3 agents stay on the agent service/)
})

test("members: the first agent in a leaderless cell leads; removing the lead clears it", () => {
  const build = resolveManager({ ...emptyManager("agy_demo"), picked: "cell:cel_build" }, agencies).target
  const release = resolveManager({ ...emptyManager("agy_demo"), picked: "cell:cel_release" }, agencies).target
  const eng = resolveManager({ ...emptyManager("agy_demo"), picked: "division:div_eng" }, agencies).target
  assert.ok(build && release && eng)
  assert.deepEqual(withoutMember(build, "builder"), { members: ["worker3", "reviewer"], lead: "" })
  assert.deepEqual(withoutMember(build, "worker3"), { members: ["builder", "reviewer"], lead: "builder" })
  assert.deepEqual(withMember(build, "solo"), { members: ["builder", "worker3", "reviewer", "solo"] })
  assert.deepEqual(withMember(release, "solo"), { members: ["release", "solo"] })
  assert.deepEqual(withMember({ ...release, members: [] }, "solo"), { members: ["solo"], lead: "solo" })
  assert.deepEqual(withoutMember(eng, "solo"), { members: [] })
})

test("delete confirmations leave out what is not there and count one as one", () => {
  const empty: Agency[] = [
    {
      id: "agy_new",
      name: "New Co",
      divisions: [
        { id: "div_bare", name: "Platform", members: [], cells: [] },
        { id: "div_one", name: "Ops", members: [], cells: [{ id: "cel_empty", name: "Night", members: [] }] },
      ],
    },
    { id: "agy_bare", name: "Bare", divisions: [] },
  ]
  const t = (agencyId: string, picked: string) => {
    const r = resolveManager({ ...emptyManager(agencyId), picked }, empty).target
    assert.ok(r)
    return deleteConsequence(r)
  }
  assert.equal(t("agy_new", "division:div_bare"), "This deletes Platform. The agents stay available.")
  assert.match(t("agy_new", "division:div_one"), /^This deletes Ops and its 1 cell\. /)
  assert.match(t("agy_new", "agency:agy_new"), /^This deletes New Co, its 2 divisions and 1 cell\. /)
  assert.match(t("agy_bare", "agency:agy_bare"), /^This deletes Bare\. The agents stay available/)
  assert.equal(t("agy_new", "cell:cel_empty"), "This deletes Night from Ops. It has no agents.")
  assert.doesNotMatch(
    [t("agy_new", "division:div_bare"), t("agy_bare", "agency:agy_bare"), t("agy_new", "cell:cel_empty")].join(" "),
    /\b0 /,
  )
})

test("a refresh reloads the seats and the structure, and one failing never stops the other", async () => {
  const done: string[] = []
  await refreshAll(
    async () => {
      throw new Error("seats down")
    },
    async () => {
      done.push("agencies")
    },
  )
  assert.deepEqual(done, ["agencies"])
  await refreshAll(
    () => {
      throw new Error("thrown at once")
    },
    async () => {
      done.push("agencies again")
    },
  )
  assert.deepEqual(done, ["agencies", "agencies again"])
})

test("a new window records the default it opened with, once; a window with a scope records nothing", () => {
  assert.equal(scopeToRecord(undefined, "unassigned"), "unassigned")
  assert.equal(scopeToRecord(undefined, "nonsense"), "all")
  assert.equal(scopeToRecord("cell:cel_build", "unassigned"), null, "a window that has its own keeps it")
  assert.equal(scopeToRecord(undefined, undefined), null, "an unread default is not recorded as all")
})

test("a window's own scope survives a remount after another window picked", () => {
  // Window A and window B open while the default is "all"; both record it.
  let saved: string = "all"
  const a: Record<string, unknown> = { scope: scopeToRecord(undefined, saved) }
  const b: Record<string, unknown> = { session: "s1", scope: scopeToRecord({}, saved) }
  // A picks Unassigned: its args change, and the pick becomes the default for new windows.
  a.scope = "unassigned"
  saved = "unassigned"
  // B remounts (a narrow window and back, a reload): it starts again from the saved default,
  // but its args win, and it records nothing.
  assert.equal(windowScope(b.scope, saved), "all")
  assert.equal(scopeToRecord(b.scope, saved), null)
  assert.equal(windowScope(a.scope, saved), "unassigned")
  // A window opened now starts on the default.
  assert.equal(windowScope(undefined, saved), "unassigned")
  assert.equal(scopeToRecord(undefined, saved), "unassigned")
})

/** A fake desk: writes are answered when the test says, and recorded. */
function fakeDesk(initial: Record<string, unknown>) {
  let shown: Record<string, unknown> = initial
  const sent: Record<string, unknown>[] = []
  const answers: (() => void)[] = []
  const timers: (() => void)[] = []
  const writer = createArgsWriter({
    setArgs: (args) => {
      sent.push(args)
      return new Promise<void>((resolve) => answers.push(resolve))
    },
    shown: () => shown,
    later: (fn) => void timers.push(fn),
  })
  return {
    writer,
    sent,
    /** The desk shows these args for the window (a change, an echo, a reconnect's replay). */
    show: (args: Record<string, unknown>) => {
      shown = args
      writer.shown(args)
    },
    /** Answers every write so far, and lets the promise callbacks run. */
    answer: async () => {
      for (const a of answers.splice(0)) a()
      await new Promise((r) => setTimeout(r, 0))
    },
    /** The settle timers run out. */
    expire: () => {
      for (const t of timers.splice(0)) t()
    },
    /** The first write's time limit runs out. */
    expireFirst: () => timers.shift()?.(),
  }
}

test("two writes to a window's args before the first is seen back keep both", async () => {
  // The window opens with a session and records its scope; the owner picks another session
  // before the desk has shown the scope back (and before it has even answered).
  const d = fakeDesk({ session: "s1" })
  void d.writer.write({ scope: "all" })
  void d.writer.write({ session: "s2" })
  assert.deepEqual(d.sent, [
    { session: "s1", scope: "all" },
    { session: "s2", scope: "all" },
  ])
  // A desk change about something else, before the answers, keeps both pending too.
  d.show({ session: "s1", other: 1 })
  void d.writer.write({ other: 2 })
  assert.deepEqual(d.sent.at(-1), { session: "s2", scope: "all", other: 2 })
  // Answered and shown back: nothing is pending.
  await d.answer()
  d.show({ session: "s2", scope: "all", other: 2 })
  assert.deepEqual(d.writer.pending(), {})
})

test("a window that missed its own echo does not write its old value over another page's change", async () => {
  const d = fakeDesk({ session: "s1", scope: "all" })
  void d.writer.write({ session: "s2" })
  await d.answer()
  // The echo never comes (the page was reconnecting); meanwhile the owner picked a session in
  // another browser. The desk shows that.
  d.show({ session: "s9", scope: "all" })
  void d.writer.write({ scope: "unassigned" })
  assert.deepEqual(d.sent.at(-1), { session: "s9", scope: "unassigned" }, "the newer session stays")
})

test("a reconnect's replay of the present state is the truth, even when two pages recorded different scopes", async () => {
  // This page recorded "all"; another page, with another default, recorded "unassigned" after it.
  const d = fakeDesk({})
  void d.writer.write({ scope: "all" })
  await d.answer()
  d.show({ scope: "unassigned" })
  void d.writer.write({ session: "s1" })
  assert.deepEqual(d.sent.at(-1), { scope: "unassigned", session: "s1" })
})

test("an answered key that the desk never shows again leaves pending after a short time", async () => {
  const d = fakeDesk({ session: "s1" })
  void d.writer.write({ session: "s2" })
  await d.answer()
  assert.equal(d.writer.pending().session?.acked, true)
  d.expire()
  assert.deepEqual(d.writer.pending(), {})
  // A write that failed is not pending either.
  const f = createArgsWriter({ setArgs: () => Promise.reject(new Error("gone")), shown: () => ({}) })
  await f.write({ scope: "all" })
  assert.deepEqual(f.pending(), {})
})

test("a write that is never answered does not hold its value over another page's change", async () => {
  // Never answered; another page sets the session meanwhile.
  let d = fakeDesk({})
  void d.writer.write({ session: "s1" })
  d.show({ session: "s9" })
  void d.writer.write({ scope: "x" })
  assert.deepEqual(d.sent.at(-1), { session: "s9", scope: "x" })
  // Never answered and the desk shows nothing new: it leaves pending a short time after it was sent.
  d = fakeDesk({ session: "s1" })
  void d.writer.write({ session: "s2" })
  d.expire()
  assert.deepEqual(d.writer.pending(), {})
})

test("an older write's time limit or failure leaves a newer write's keys pending", async () => {
  const d = fakeDesk({})
  void d.writer.write({ scope: "a" })
  await d.answer()
  void d.writer.write({ scope: "b" })
  d.expireFirst()
  assert.equal(d.writer.pending().scope?.value, "b")
  // A failed write drops only its own keys.
  const answers: { fail: () => void }[] = []
  const w = createArgsWriter({
    setArgs: () => new Promise<void>((_, fail) => answers.push({ fail: () => fail(new Error("gone")) })),
    shown: () => ({}),
    later: () => {},
  })
  void w.write({ scope: "a" })
  void w.write({ session: "s" })
  answers[0]?.fail()
  await new Promise((r) => setTimeout(r, 0))
  assert.deepEqual(Object.keys(w.pending()), ["session"])
})

test("a host without the roster structure reads as a flat roster, not as a failure to retry", () => {
  assert.deepEqual(orgRead({ agencies: [], supported: false }), { status: "unsupported", agencies: [] })
  assert.deepEqual(orgRead({ supported: false, agencies }), { status: "unsupported", agencies: [] })
  assert.deepEqual(orgRead({ agencies }), { status: "ready", agencies })
  assert.deepEqual(orgRead({}), { status: "ready", agencies: [] })
  assert.deepEqual(orgRead(undefined), { status: "ready", agencies: [] })
})
