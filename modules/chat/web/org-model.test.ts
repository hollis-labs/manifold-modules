import assert from "node:assert/strict"
import { test } from "node:test"
import {
  type Agency,
  argsToWrite,
  deleteConsequence,
  dropArgs,
  emptyManager,
  errorText,
  kindOf,
  openManagerOn,
  orgFailure,
  outsideScope,
  refreshAll,
  resolveManager,
  scopeMembers,
  scopeName,
  scopeToRecord,
  settleArgs,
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
  assert.match(t("agency:agy_demo"), /Demo Studio, its 1 division and 2 cells\. The agents themselves are not deleted/)
  assert.match(t("division:div_eng"), /Engineering and its 2 cells\. The agents themselves are not deleted/)
  assert.match(t("cell:cel_build"), /Build from Engineering\. Its 3 agents stay on the seat host/)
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
  assert.equal(
    t("agy_new", "division:div_bare"),
    "This deletes Platform. The agents themselves are not deleted; they stay on the seat host.",
  )
  assert.match(t("agy_new", "division:div_one"), /^This deletes Ops and its 1 cell\. /)
  assert.match(t("agy_new", "agency:agy_new"), /^This deletes New Co, its 2 divisions and 1 cell\. /)
  assert.match(t("agy_bare", "agency:agy_bare"), /^This deletes Bare\. The agents themselves/)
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

test("two writes to a window's args before the first is seen back keep both", () => {
  // The window opens with a session and records its scope; the owner picks another session
  // before the desk has shown the scope back.
  const shown = { session: "s1" }
  const first = argsToWrite(shown, {}, { scope: "all" })
  assert.deepEqual(first.args, { session: "s1", scope: "all" })
  const second = argsToWrite(shown, first.pending, { session: "s2" })
  assert.deepEqual(second.args, { session: "s2", scope: "all" }, "the scope is not dropped")
  // The desk shows the first write: the scope is settled, the session still pending.
  const settled = settleArgs(second.pending, first.args)
  assert.deepEqual(settled, { session: "s2" })
  // Once it shows the second, nothing is pending, so a later change by someone else is kept.
  assert.deepEqual(settleArgs(settled, second.args), {})
  assert.deepEqual(argsToWrite({ session: "s3", scope: "all" }, {}, { scope: "unassigned" }).args, {
    session: "s3",
    scope: "unassigned",
  })
  // A write that failed stops being pending; one changed again since stays.
  assert.deepEqual(dropArgs({ scope: "all", session: "s2" }, { scope: "all" }), { session: "s2" })
  assert.deepEqual(dropArgs({ scope: "unassigned" }, { scope: "all" }), { scope: "unassigned" })
})
