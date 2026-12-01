import assert from "node:assert/strict"
import test from "node:test"
import { mockShell } from "./mock-shell.ts"
import {
  detectShell,
  helperPreference,
  type ShellEvent,
  shellEvent,
  shellRequest,
  type TabState,
} from "./shell-bridge.ts"

test("a plain browser and incompatible helper both keep the web path", async () => {
  assert.equal(await detectShell({} as Window), null)
  assert.equal(await detectShell({ surfaceShellBridge: { version: 2 } } as unknown as Window), null)
  const { bridge } = mockShell(new EventTarget(), { operations: ["open", "close"] })
  assert.equal(await detectShell({ surfaceShellBridge: bridge } as unknown as Window), null)
})

test("site routing matches origin exactly and Chromium features select Chromium", () => {
  const origins = "https://one.example, https://two.example:9443"
  assert.equal(helperPreference("https://one.example/path", "os", origins, false), "chromium")
  assert.equal(helperPreference("https://one.example.attacker.example", "os", origins, false), "os")
  assert.equal(helperPreference("https://two.example", "auto", origins, false), "auto")
  assert.equal(helperPreference("", "os", "", true), "chromium")
})

test("mock host implements view lifecycle, viewport placement, snapshots and history", async () => {
  const events = new EventTarget()
  const received: ShellEvent[] = []
  events.addEventListener(shellEvent, (event) => received.push((event as CustomEvent<ShellEvent>).detail))
  const { bridge, requests } = mockShell(events)
  const host = await detectShell({ surfaceShellBridge: bridge } as unknown as Window)
  assert.ok(host)

  const first = "https://one.example/"
  const next = "https://two.example/"
  const state = await shellRequest<TabState>(host, "open", "tab", { url: first })
  assert.equal(state.visible, false)
  await shellRequest(host, "frame", "tab", { x: 1, y: 1, w: 80, h: 80, visible: true })
  assert.equal((await shellRequest<TabState>(host, "state", "tab")).visible, true)
  await shellRequest(host, "navigate", "tab", { url: next })
  assert.equal((await shellRequest<TabState>(host, "state", "tab")).url, next)
  await shellRequest(host, "back", "tab")
  assert.equal((await shellRequest<TabState>(host, "state", "tab")).url, first)
  assert.match((await shellRequest<{ dataUrl: string }>(host, "snapshot", "tab")).dataUrl, /^data:image\/png;base64,/)
  await assert.rejects(shellRequest(host, "focus", "missing"), /missing_tab/)
  await assert.rejects(shellRequest(host, "eval", "tab", { js: "" }), /does not support eval/)
  assert.deepEqual(requests[0], { version: 1, op: "open", id: "tab", args: { url: first } })
  await shellRequest(host, "close", "tab")
  assert.deepEqual(await shellRequest(host, "list"), [])
  assert.deepEqual(received.at(-1), { version: 1, type: "close", id: "tab", data: undefined })
})
