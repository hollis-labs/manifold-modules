import assert from "node:assert/strict"
import { test } from "node:test"
import {
  agentLabel,
  inRoster,
  membershipChange,
  movePin,
  orderRoster,
  parsePins,
  personalRoster,
  shownAgents,
} from "./roster.ts"

const seat = (id: string, name: string, at?: number, state = "idle") => ({
  seat: id,
  name,
  sessions: at === undefined ? [] : [{ state, last_event_at: new Date(at).toISOString() }],
})

test("pinned first in order; then recently active, newest first; then the rest by name", () => {
  const now = Date.parse("2026-11-28T12:00:00Z")
  const min = 60_000
  const seats = [
    seat("c", "Charlie", now - 30 * min),
    seat("a", "Alpha"),
    seat("d", "Delta", now - 2 * min),
    seat("b", "Bravo", now - 5 * min),
    seat("e", "Echo", now - 60 * min, "running"),
    seat("z", "Zulu", now - 1 * min),
  ]
  const o = orderRoster(seats, ["z", "a", "gone"], 15 * min, now)
  assert.deepEqual(
    o.pinned.map((s) => s.seat),
    ["z", "a"],
  )
  assert.deepEqual(
    o.rest.map((s) => s.seat),
    ["e", "d", "b", "c"],
  )
  assert.deepEqual([...o.recent].sort(), ["b", "d", "e"])
})

test("pins parse and move", () => {
  assert.deepEqual(parsePins(" a, b ,,c"), ["a", "b", "c"])
  assert.deepEqual(movePin(["a", "b", "c"], "c", "a"), ["c", "a", "b"])
  assert.deepEqual(movePin(["a", "b", "c"], "a", null), ["b", "c", "a"])
  assert.deepEqual(movePin(["a", "b"], "n", "b"), ["a", "n", "b"])
})

const legacy = {
  aliases: { dev: "My dev", "local:dev": "My local dev" },
  pinned: ["dev", "local:dev", "dev"],
  hidden: ["dev"],
  filter: { scope: "cell:tools", hiddenKinds: "worker,lead" },
}
const initial = { source: "one", tag: "1", inherit: true }

test("only an unsaved owner or standalone view inherits the existing settings", () => {
  const owner = personalRoster(initial, legacy)
  assert.deepEqual(owner.pinned, ["one:dev", "local:dev"])
  assert.deepEqual(owner.aliases, { "one:dev": "My dev", "local:dev": "My local dev" })
  assert.deepEqual(owner.filter, legacy.filter)
  const member = personalRoster({ ...initial, inherit: false }, legacy)
  assert.deepEqual(member.aliases, {})
  assert.deepEqual(member.hidden, [])
  assert.deepEqual(member.pinned, [])
  assert.deepEqual(member.filter, { scope: "all", hiddenKinds: "worker" })
  const cleared = owner.update({ aliases: {}, pinned: [], hidden: [] })
  const saved = personalRoster({ ...initial, inherit: false, preferences: cleared }, legacy)
  assert.deepEqual(saved.aliases, {})
  assert.deepEqual(saved.pinned, [])
  assert.deepEqual(saved.hidden, [])
  assert.deepEqual(saved.filter, legacy.filter)
  const offline = personalRoster(null, legacy)
  assert.deepEqual(offline.aliases, {})
  assert.throws(() => offline.update({ pinned: [] }))
})

test("the same ID on two hosts and a local agent keeps independent choices across switches", () => {
  const one = personalRoster(initial, legacy)
  const first = one.update({})
  const two = personalRoster({ source: "two", tag: "2", preferences: first }, legacy)
  assert.equal(two.aliases["two:dev"], undefined)
  assert.equal(two.aliases["local:dev"], "My local dev")
  assert.equal(two.filter?.scope, "all")
  const filter = { scope: "division:ops", hiddenKinds: "" }
  const groups = [{ id: "g", name: "Team", members: ["one:dev", "two:dev", "local:dev"] }]
  const second = two.update({
    aliases: { ...two.aliases, "two:dev": "Second" },
    pinned: [...two.pinned, "two:dev"],
    hidden: [...two.hidden, "two:dev"],
    filter,
    groups,
  })
  const back = personalRoster({ source: "one", tag: "3", preferences: second }, legacy)
  assert.equal(back.aliases["one:dev"], "My dev")
  assert.deepEqual(back.filter, legacy.filter)
  assert.deepEqual(back.hidden, ["one:dev", "two:dev"])
  assert.deepEqual(back.pinned, [...one.pinned, "two:dev"])
  assert.deepEqual(back.groups, groups)
  const again = personalRoster({ source: "two", tag: "4", preferences: back.update({ groups: [] }) }, legacy)
  assert.equal(again.aliases["two:dev"], "Second")
  assert.deepEqual(again.filter, filter)
  assert.deepEqual(again.groups, [])
  assert.deepEqual(again.hidden, ["one:dev", "two:dev"])
  assert.deepEqual(first, one.update({}), "updating the second host mutated the first view")
})

test("personal labels never mutate the source, invent agents, or hide a pending question", () => {
  const agent = Object.freeze({ ...seat("dev", "Dev"), display_name: "Source name" })
  assert.equal(agentLabel(agent, legacy.aliases), "My dev")
  assert.equal(agentLabel(agent, {}), "Source name")
  assert.equal(agentLabel(seat("constructor", "Dev"), {}), "Dev")
  assert.equal(agent.name, "Dev")
  const waiting = seat("reviewer", "Reviewer", 1, "waiting")
  const agents = [agent, waiting]
  const shown = shownAgents(agents, ["dev", "reviewer"], false)
  assert.deepEqual(shown, [waiting])
  assert.deepEqual(shownAgents(agents, ["dev"], true), agents)
  assert.deepEqual(orderRoster(shown, ["dev", "unknown"], 1000, 1000).pinned, [])
})

test("new source membership is opt-in and private removal cleans only that reference", () => {
  const app = { seat: "a:same", source: { kind: "app" } }
  const service = { seat: "b:same", source: { kind: "service" } }
  const original = { seat: "local:same", source: {} }
  assert.equal(inRoster(original, {}), true)
  assert.equal(inRoster({ ...original, assistant: true }, {}), false)
  assert.equal(inRoster(app, {}), false)
  assert.equal(inRoster(service, { "a:same": true }), false)
  const list = [app.seat, service.seat]
  const choices = {
    membership: { "a:same": true, "b:same": true },
    groups: [{ id: "g", name: "Group", members: list }],
    pinned: list,
    hidden: list,
    aliases: { "a:same": "Private" },
  }
  const roster = personalRoster({ ...initial, preferences: choices }, legacy)
  const saved = roster.update(membershipChange(app.seat, false, roster))
  assert.deepEqual(saved.pinned, [service.seat])
  assert.deepEqual(saved.groups?.[0].members, [service.seat])
  assert.equal(inRoster(app, saved.membership ?? {}), false)
  assert.equal(inRoster(service, saved.membership ?? {}), true)
  const back = personalRoster({ ...initial, preferences: saved }, legacy)
  assert.deepEqual(back.update({ aliases: {} }).membership, saved.membership)
  assert.equal(inRoster(app, back.update(membershipChange(app.seat, true, back)).membership ?? {}), true)
  assert.deepEqual(list, ["a:same", "b:same"])
})

test("removal persists across roster reloads for every kind of agent, including local defaults", () => {
  for (const [source, kind, assistant] of [
    ["local", undefined, true],
    ["local", undefined, false],
    ["primary", undefined, false],
    ["app", "app", true],
    ["service", "service", false],
    ["registry", "mail", false],
    ["tasks", "exo", false],
    ["queue", "exo-queue", false],
  ] as const) {
    const seat = `${source}:same`
    const agent = { seat, assistant, source: { kind } }
    const other = "unrelated:same"
    const choices = {
      membership: { [other]: true, ...(kind || assistant ? { [seat]: true } : {}) },
      hidden: [seat],
      pinned: [seat, other],
      groups: [{ id: "a", name: "Team", members: [seat, other] }],
      aliases: { [seat]: "Alias" },
    }
    assert.equal(inRoster(agent, choices.membership), true)
    const next = { ...choices, ...membershipChange(seat, false, choices) }
    const reloaded = personalRoster(
      { source: "primary", tag: "v2", preferences: JSON.parse(JSON.stringify(next)) },
      choices,
    )
    assert.equal(inRoster(agent, reloaded.membership), false)
    assert.equal(reloaded.membership[other], true)
    assert.deepEqual(reloaded.hidden, [])
    assert.deepEqual(reloaded.pinned, [other])
    assert.deepEqual(reloaded.groups[0].members, [other])
    assert.equal(reloaded.aliases[seat], "Alias")
    assert.equal(inRoster(agent, membershipChange(seat, true, reloaded).membership ?? {}), true)
  }
})
