import {
  type HostDescription,
  type ShellBridge,
  type ShellEvent,
  type ShellRequest,
  shellEvent,
  type TabState,
} from "./shell-bridge.ts"

interface MockTab {
  state: TabState
  history: string[]
  at: number
}

export function mockShell(events: EventTarget, description: Partial<HostDescription> = {}) {
  const tabs = new Map<string, MockTab>()
  const requests: ShellRequest[] = []
  const operations = [
    "open",
    "frame",
    "navigate",
    "back",
    "forward",
    "reload",
    "focus",
    "blur",
    "snapshot",
    "external",
    "state",
    "list",
    "close",
  ]
  const emit = (type: string, id: string, data?: unknown) => {
    const detail: ShellEvent = { version: 1, type, id, data }
    events.dispatchEvent(new CustomEvent(shellEvent, { detail }))
  }
  const bridge: ShellBridge = {
    version: 1,
    async describe() {
      return { kind: "chromium", platform: "linux", presentation: "overlay", operations, handoff: [], ...description }
    },
    async request(input) {
      requests.push(input)
      const { version, op, id, args } = input
      const ok = (result: unknown = null) => ({ ok: true as const, result })
      const fail = (code: string) => ({ ok: false as const, error: { code, message: code } })
      if (version !== 1) return fail("unsupported_version")
      if (!operations.includes(op)) return fail("unsupported_operation")
      if (op === "list") return ok([...tabs.values()].map(({ state }) => ({ ...state })))
      if (!id) return fail("missing_tab")
      let tab = tabs.get(id)
      if (op === "open") {
        if (tab || typeof args?.url !== "string") return fail("invalid_arguments")
        tab = {
          at: 0,
          history: [args.url],
          state: {
            id,
            url: args.url,
            title: args.url,
            loading: false,
            progress: 1,
            back: false,
            forward: false,
            visible: description.presentation === "window",
          },
        }
        tabs.set(id, tab)
        emit("state", id, { ...tab.state })
        return ok({ ...tab.state })
      }
      if (!tab) return fail("missing_tab")
      if (op === "close") {
        tabs.delete(id)
        emit("close", id)
        return ok()
      }
      if (op === "state") return ok({ ...tab.state })
      if (op === "snapshot")
        return ok({
          dataUrl:
            "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAACklEQVR4nGMAAQAABQABDQottAAAAABJRU5ErkJggg==",
        })
      if (op === "frame") tab.state.visible = args?.visible === true
      if (op === "navigate" && typeof args?.url === "string") {
        tab.history = [...tab.history.slice(0, tab.at + 1), args.url]
        tab.at++
      }
      if (op === "back" && tab.at > 0) tab.at--
      if (op === "forward" && tab.at + 1 < tab.history.length) tab.at++
      const url = tab.history[tab.at]
      Object.assign(tab.state, { url, title: url, back: tab.at > 0, forward: tab.at < tab.history.length - 1 })
      emit("state", id, { ...tab.state })
      return ok()
    },
  }
  return { bridge, requests }
}
