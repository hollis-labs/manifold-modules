import type { ViewProps } from "@hollis-labs/surface-page/sdk"
import { ArrowLeft, ArrowRight, CornerDownLeft, ExternalLink, Plus, RotateCw, X } from "lucide-react"
import { type FormEvent, useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ViewHeader } from "@/components/ui/view-header"
import {
  helperPreference,
  type ShellEvent,
  type ShellFrame,
  type ShellHost,
  shellEvent,
  shellRequest,
  type TabState,
} from "./shell-bridge.ts"

function viewportFrame(element: HTMLElement): ShellFrame {
  const rect = element.getBoundingClientRect()
  const { x, y, width: w, height: h } = rect
  // Sample the interior, including the edges where a small floating window can overlap.
  const points = [0.01, 0.25, 0.5, 0.75, 0.99]
  const visible =
    !document.hidden &&
    w > 0 &&
    h > 0 &&
    points.every((dy) => points.every((dx) => element.contains(document.elementFromPoint(x + w * dx, y + h * dy))))
  return { x, y, w, h, visible }
}

export function HelperView({
  host,
  api,
  initialUrl,
  chromiumOrigins,
  leave,
}: {
  host: ShellHost
  api: ViewProps["api"]
  initialUrl: string
  chromiumOrigins: string
  leave: () => void
}) {
  const [tabs, setTabs] = useState<TabState[]>([])
  const [active, setActive] = useState("")
  const [address, setAddress] = useState("")
  const [error, setError] = useState("")
  const [snapshot, setSnapshot] = useState("")
  const ownedTabs = useRef(new Set<string>())
  const live = useRef(false)
  const overlay = useRef<HTMLDivElement>(null)
  const current = tabs.find((tab) => tab.id === active)
  const isOverlay = host.description.presentation === "overlay"

  const saveTab = useCallback((state: TabState) => {
    setTabs((old) =>
      old.some(({ id }) => id === state.id) ? old.map((tab) => (tab.id === state.id ? state : tab)) : [...old, state],
    )
  }, [])

  const fail = useCallback((cause: unknown) => {
    if (live.current) setError(cause instanceof Error ? cause.message : "The helper request failed")
  }, [])

  const openTab = useCallback(
    async (url: string, background = false) => {
      const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) =>
        byte.toString(16).padStart(2, "0"),
      ).join("")
      ownedTabs.current.add(id)
      try {
        const state = await shellRequest<TabState>(host, "open", id, { url })
        if (!ownedTabs.current.has(id)) {
          await shellRequest(host, "close", id)
          return
        }
        saveTab(state)
        if (!background) setActive(id)
      } catch (cause) {
        ownedTabs.current.delete(id)
        fail(cause)
      }
    },
    [host, saveTab, fail],
  )

  const discard = useCallback((id: string) => {
    ownedTabs.current.delete(id)
    setTabs((old) => old.filter((tab) => tab.id !== id))
    setActive((old) => (old === id ? "" : old))
  }, [])

  useEffect(() => {
    live.current = true
    const onShellEvent = (event: Event) => {
      const { detail } = event as CustomEvent<ShellEvent>
      if (detail?.version !== 1 || !detail.id || !ownedTabs.current.has(detail.id)) return
      if (detail.type === "state") {
        const state = detail.data as TabState
        if (state?.id === detail.id) saveTab(state)
      }
      if (detail.type === "focus" && !isOverlay) setActive(detail.id)
      if (detail.type === "close") discard(detail.id)
      if (detail.type === "error" || detail.type === "crashed") {
        setError((detail.data as { message?: string })?.message ?? "The helper could not load the page")
      }
      if (detail.type === "open") {
        const data = detail.data as { url?: string; background?: boolean }
        if (data?.url) void openTab(data.url, data.background)
      }
    }
    window.addEventListener(shellEvent, onShellEvent)
    const owned = ownedTabs.current
    return () => {
      live.current = false
      window.removeEventListener(shellEvent, onShellEvent)
      for (const id of owned) void shellRequest(host, "close", id).catch(() => {})
      owned.clear()
    }
  }, [host, openTab, saveTab, discard, isOverlay])

  useEffect(() => {
    if (initialUrl) void openTab(initialUrl)
  }, [initialUrl, openTab])

  const currentUrl = current?.url
  useEffect(() => setAddress(currentUrl ?? ""), [currentUrl])
  useEffect(() => {
    if (!active && tabs.length) setActive(tabs[0].id)
  }, [active, tabs])

  useEffect(() => {
    setSnapshot("")
    if (!isOverlay || !active || !overlay.current) return
    const element = overlay.current
    let handle = 0
    let stopped = false
    let lastFrame = ""
    let wasVisible = false
    let busy = false
    const update = () => {
      const frame = viewportFrame(element)
      const key = JSON.stringify(frame)
      if (key !== lastFrame && !busy) {
        lastFrame = key
        busy = true
        void (async () => {
          if (!stopped) await shellRequest(host, "frame", active, { ...frame })
          if (!frame.visible && wasVisible && host.description.operations.includes("snapshot")) {
            const still = await shellRequest<{ dataUrl: string }>(host, "snapshot", active).catch(() => null)
            if (!stopped && still && /^data:image\/(png|jpeg);base64,/.test(still.dataUrl)) {
              setSnapshot(still.dataUrl)
            }
          }
          if (!stopped) {
            wasVisible = frame.visible
            if (frame.visible) setSnapshot("")
          }
        })()
          .catch(fail)
          .finally(() => {
            busy = false
          })
      }
      handle = requestAnimationFrame(update)
    }
    update()
    return () => {
      stopped = true
      cancelAnimationFrame(handle)
      void shellRequest(host, "frame", active, { x: 0, y: 0, w: 0, h: 0, visible: false }).catch(() => {})
    }
  }, [host, active, isOverlay, fail])

  const operations = host.description.operations
  const run = async (op: string, id = active) => {
    if (!id) return
    setError("")
    try {
      await shellRequest(host, op, id)
      if (op === "close") discard(id)
    } catch (cause) {
      fail(cause)
    }
  }

  const selectTab = (id: string) => {
    setActive(id)
    if (!isOverlay && operations.includes("focus")) void run("focus", id)
  }

  const navigate = async (url: string, newTab = false) => {
    if (!url.trim()) return
    setError("")
    try {
      const address = url.trim()
      const target = address.includes("://")
        ? address
        : address.includes(".") && !/\s/.test(address)
          ? `https://${address}`
          : (await api.get<{ url: string }>(`resolve?q=${encodeURIComponent(address)}`)).url
      if (!live.current) return
      const parsed = new URL(target)
      if (!["http:", "https:"].includes(parsed.protocol) || parsed.username || parsed.password) {
        throw new Error("Enter an HTTP or HTTPS address without credentials")
      }
      const preferred = helperPreference(parsed.href, "auto", chromiumOrigins, false)
      if (preferred === "chromium" && host.description.kind !== preferred) {
        if (!host.description.handoff.includes(preferred)) {
          throw new Error("This site is set to use Chromium. Open it in the Chromium helper.")
        }
        await shellRequest(host, "handoff", undefined, { kind: preferred, url: parsed.href })
      } else if (!active || newTab) {
        await openTab(parsed.href)
      } else {
        await shellRequest(host, "navigate", active, { url: parsed.href })
      }
    } catch (cause) {
      fail(cause)
    }
  }

  const submit = (event: FormEvent) => {
    event.preventDefault()
    void navigate(address)
  }

  return (
    <div className="flex h-full min-h-0 flex-col">
      <fieldset
        className="flex min-w-0 shrink-0 items-center gap-1 overflow-auto border-b border-border px-1.5 py-1"
        aria-label="Browser tabs"
      >
        {tabs.map((tab) => (
          <div className="flex shrink-0" key={tab.id}>
            <Button
              size="xs"
              variant={tab.id === active ? "secondary" : "ghost"}
              aria-pressed={tab.id === active}
              onClick={() => selectTab(tab.id)}
            >
              {tab.title || tab.url}
            </Button>
            <Button
              size="icon-xs"
              variant="ghost"
              aria-label={`Close ${tab.title || tab.url}`}
              onClick={() => void run("close", tab.id)}
            >
              <X />
            </Button>
          </div>
        ))}
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Open address in a new tab"
          disabled={!address.trim()}
          onClick={() => void navigate(address, true)}
        >
          <Plus />
        </Button>
        <Button size="xs" variant="ghost" className="ml-auto" onClick={leave}>
          Use web view
        </Button>
      </fieldset>
      <ViewHeader
        compact
        breadcrumbs={
          <form aria-label="Browser address" className="flex min-w-0 items-center gap-0.5" onSubmit={submit}>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Back"
              type="button"
              disabled={!current?.back || !operations.includes("back")}
              onClick={() => void run("back")}
            >
              <ArrowLeft />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Forward"
              type="button"
              disabled={!current?.forward || !operations.includes("forward")}
              onClick={() => void run("forward")}
            >
              <ArrowRight />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              aria-label="Reload"
              type="button"
              disabled={!current || !operations.includes("reload")}
              onClick={() => void run("reload")}
            >
              <RotateCw />
            </Button>
            <Input
              className="mx-1 min-w-0 flex-1"
              aria-label="Address"
              placeholder="Search or enter an address"
              value={address}
              onChange={(event) => setAddress(event.target.value)}
              onFocus={() => operations.includes("blur") && void run("blur")}
            />
            <Button size="icon-sm" variant="ghost" type="submit" aria-label="Open address" disabled={!address.trim()}>
              <CornerDownLeft />
            </Button>
            <Button
              size="icon-sm"
              variant="ghost"
              type="button"
              aria-label="Open in the system browser"
              disabled={!current || !operations.includes("external")}
              onClick={() => void run("external")}
            >
              <ExternalLink />
            </Button>
          </form>
        }
      />
      {error && (
        <p role="alert" className="px-3 py-2">
          {error}
        </p>
      )}
      {isOverlay ? (
        <div ref={overlay} className="min-h-0 flex-1">
          {snapshot && <img className="size-full object-contain" src={snapshot} alt="Preview of the covered tab" />}
        </div>
      ) : (
        <p className="px-3 py-2">
          {current ? "This tab is open in its own window." : "Enter an address to open a tab."}
        </p>
      )}
    </div>
  )
}
