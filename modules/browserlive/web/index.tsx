import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"
import { type KeyboardEvent, type MouseEvent, useCallback, useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { ViewHeader } from "@/components/ui/view-header"

type Viewport = { width: number; height: number }
type Point = { x: number; y: number }
const keys = [
  "Enter",
  "Tab",
  "Shift+Tab",
  "Escape",
  "ArrowUp",
  "ArrowDown",
  "ArrowLeft",
  "ArrowRight",
  "Home",
  "End",
  "Space",
  "Backspace",
  "Delete",
  "ControlOrMeta+a",
] as const
type Key = (typeof keys)[number]
type InputEvent =
  | ({ type: "click" | "move" } & Point)
  | ({ type: "wheel"; dx: number; dy: number } & Point)
  | { type: "text"; text: string }
  | { type: "key"; key: Key }

const route = "/api/m/browserlive/sessions/"
const requestHeaders = { "X-Requested-With": "XMLHttpRequest" }
const scope = /^[a-z0-9][a-z0-9_-]{0,63}$/
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/

async function check(res: Response) {
  if (res.ok) return
  const fallback = `Live browser request failed (${res.status}).`
  const body = await res.json().catch(() => null)
  throw new Error(typeof body?.error === "string" ? body.error : fallback)
}

function point(event: MouseEvent<HTMLImageElement>, viewport: Viewport): Point | undefined {
  const rect = event.currentTarget.getBoundingClientRect()
  const x = (event.clientX - rect.left) / rect.width
  const y = (event.clientY - rect.top) / rect.height
  if (x >= 0 && x < 1 && y >= 0 && y < 1) {
    return { x: Math.floor(x * viewport.width), y: Math.floor(y * viewport.height) }
  }
}

function remoteKey(event: KeyboardEvent<HTMLImageElement>): InputEvent | undefined {
  if (event.nativeEvent.isComposing || event.altKey) return
  if (event.metaKey || event.ctrlKey) {
    return !event.shiftKey && event.key.toLowerCase() === "a" ? { type: "key", key: "ControlOrMeta+a" } : undefined
  }
  const key = event.key === " " ? "Space" : event.shiftKey && event.key === "Tab" ? "Shift+Tab" : event.key
  if (keys.includes(key as Key)) return { type: "key", key: key as Key }
  if (Array.from(event.key).length === 1) return { type: "text", text: event.key }
}

function LiveSession({ path, disconnect }: { path: string; disconnect: () => void }) {
  const [frame, setFrame] = useState("")
  const [viewport, setViewport] = useState<Viewport>()
  const [status, setStatus] = useState("Connecting…")
  const [controlled, setControlled] = useState(false)
  const [pending, setPending] = useState(false)
  const [text, setText] = useState("")
  const connection = useRef<{ controller: AbortController; lease: string } | null>(null)
  const image = useRef<HTMLImageElement>(null)
  const inputQueue = useRef<Promise<void> | null>(null)
  const queuedCount = useRef(0)
  const controlButton = useRef<HTMLButtonElement>(null)
  const lastMove = useRef(0)

  const close = useCallback((message: string) => {
    connection.current?.controller.abort()
    connection.current = null
    setControlled(false)
    setPending(false)
    setViewport(undefined)
    setFrame("")
    setText("")
    setStatus(message)
  }, [])

  useEffect(() => {
    const controller = new AbortController()
    const current = { controller, lease: "" }
    connection.current = current
    async function stream() {
      try {
        const res = await fetch(`${path}/stream`, { headers: requestHeaders, signal: controller.signal })
        await check(res)
        current.lease = res.headers.get("X-Browser-Viewer") ?? ""
        if (!current.lease || !res.body) throw new Error("The browser stream is unavailable.")
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
        let buffer = ""
        for (;;) {
          const { value, done } = await reader.read()
          if (done) throw new Error("The browser stream ended. Reconnect to continue.")
          buffer += value
          let boundary = buffer.indexOf("\n\n")
          while (boundary >= 0) {
            if (boundary > 8 * 1024 * 1024) throw new Error("The browser sent an oversized frame.")
            const message = buffer.slice(0, boundary)
            buffer = buffer.slice(boundary + 2)
            if (message.startsWith("event: viewport\ndata: ")) {
              const size = JSON.parse(message.slice("event: viewport\ndata: ".length))
              if (
                Number.isSafeInteger(size?.width) &&
                Number.isSafeInteger(size?.height) &&
                size.width > 0 &&
                size.height > 0
              ) {
                setViewport(size)
                setStatus("View only")
              }
            } else if (message.startsWith("event: frame\ndata: ")) {
              setFrame(`data:image/jpeg;base64,${message.slice("event: frame\ndata: ".length)}`)
            }
            boundary = buffer.indexOf("\n\n")
          }
          if (buffer.length > 8 * 1024 * 1024) throw new Error("The browser sent an oversized frame.")
        }
      } catch (error) {
        if (!controller.signal.aborted) close(error instanceof Error ? error.message : "The browser stream ended.")
      }
    }
    void stream()
    const pageHide = () => close("Disconnected. Reconnect to continue.")
    window.addEventListener("pagehide", pageHide)
    return () => {
      window.removeEventListener("pagehide", pageHide)
      controller.abort()
    }
  }, [path, close])

  async function post(operation: "takeover" | "input", body: { enabled: boolean } | InputEvent) {
    const current = connection.current
    if (!current?.lease || current.controller.signal.aborted) return false
    try {
      await check(
        await fetch(`${path}/${operation}`, {
          method: "POST",
          headers: { ...requestHeaders, "Content-Type": "application/json", "X-Browser-Viewer": current.lease },
          body: JSON.stringify(body),
          signal: current.controller.signal,
        }),
      )
      return !current.controller.signal.aborted
    } catch (error) {
      if (!current.controller.signal.aborted) close(error instanceof Error ? error.message : "Browser control ended.")
      return false
    }
  }

  async function toggleControl() {
    const enabled = !controlled
    setPending(true)
    if (!enabled) setControlled(false)
    await inputQueue.current
    if (await post("takeover", { enabled })) {
      setControlled(enabled)
      setStatus(enabled ? "You have control" : "View only")
      setPending(false)
    }
  }

  function send(event: InputEvent) {
    if (!controlled || pending) return
    if (queuedCount.current >= 32 || (event.type === "move" && inputQueue.current)) return
    queuedCount.current++
    const queued = (inputQueue.current ?? Promise.resolve()).then(async () => {
      await post("input", event)
    })
    inputQueue.current = queued
    void queued.then(() => {
      queuedCount.current--
      if (inputQueue.current === queued) inputQueue.current = null
    })
  }

  useEffect(() => {
    if (controlled) image.current?.focus()
  }, [controlled])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader compact title="Live browser" summary={<span role="status">{status}</span>}>
        <Button
          size="sm"
          ref={controlButton}
          onClick={() => void toggleControl()}
          disabled={!viewport || !frame || pending}
        >
          {controlled ? "Release control" : "Take control"}
        </Button>
        <Button size="sm" variant="outline" onClick={disconnect}>
          Disconnect
        </Button>
      </ViewHeader>
      {frame && viewport && (
        <div className="min-h-0 flex-1 overflow-auto">
          {/* The image itself is the remote viewport's keyboard and pointer target. */}
          <img
            ref={image}
            src={frame}
            alt="Live browser viewport"
            role={controlled ? "application" : undefined}
            tabIndex={controlled ? 0 : undefined}
            draggable={false}
            className="h-auto max-w-full"
            width={viewport.width}
            height={viewport.height}
            onClick={(event) => {
              if (!controlled) return
              const position = point(event, viewport)
              if (position) send({ type: "click", ...position })
            }}
            onMouseMove={(event) => {
              if (!controlled || performance.now() - lastMove.current < 60) return
              lastMove.current = performance.now()
              const position = point(event, viewport)
              if (position) send({ type: "move", ...position })
            }}
            onWheel={(event) => {
              if (!controlled) return
              const position = point(event, viewport)
              const factor = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? viewport.height : 1
              const delta = (amount: number) => Math.max(-4000, Math.min(4000, amount * factor))
              if (position) send({ type: "wheel", ...position, dx: delta(event.deltaX), dy: delta(event.deltaY) })
            }}
            onKeyDown={(event) => {
              if (!controlled) return
              if (event.shiftKey && event.key === "Escape") {
                event.preventDefault()
                event.stopPropagation()
                controlButton.current?.focus()
                return
              }
              const input = remoteKey(event)
              if (!input) return
              event.preventDefault()
              event.stopPropagation()
              send(input)
            }}
          />
        </div>
      )}
      {controlled && (
        <form
          className="mt-auto flex items-center gap-2 border-t border-border p-2"
          onSubmit={(event) => {
            event.preventDefault()
            if (text) send({ type: "text", text })
            setText("")
          }}
        >
          <Input
            aria-label="Text to send to the browser"
            value={text}
            maxLength={4096}
            onChange={(event) => setText(event.target.value)}
          />
          <Button type="submit" disabled={!text || pending}>
            Send text
          </Button>
        </form>
      )}
    </div>
  )
}

function LiveBrowser() {
  const fieldID = useId()
  const [agent, setAgent] = useState("")
  const [task, setTask] = useState("")
  const [session, setSession] = useState("")
  const [path, setPath] = useState("")
  const valid = scope.test(agent) && scope.test(task) && uuid.test(session)

  if (path) return <LiveSession path={path} disconnect={() => setPath("")} />
  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader compact title="Live browser" />
      <form
        className="flex w-full max-w-lg flex-col overflow-y-auto items-start gap-3 p-4"
        onSubmit={(event) => {
          event.preventDefault()
          if (valid) setPath(`${route}${agent}/${task}/${session}`)
        }}
      >
        <div className="grid w-full gap-1">
          <Label htmlFor={`${fieldID}-agent`}>Agent</Label>
          <Input
            id={`${fieldID}-agent`}
            value={agent}
            maxLength={64}
            onChange={(event) => setAgent(event.target.value.trim())}
            required
          />
        </div>
        <div className="grid w-full gap-1">
          <Label htmlFor={`${fieldID}-task`}>Task</Label>
          <Input
            id={`${fieldID}-task`}
            value={task}
            maxLength={64}
            onChange={(event) => setTask(event.target.value.trim())}
            required
          />
        </div>
        <div className="grid w-full gap-1">
          <Label htmlFor={`${fieldID}-session`}>Session ID</Label>
          <Input
            id={`${fieldID}-session`}
            value={session}
            maxLength={36}
            onChange={(event) => setSession(event.target.value.trim())}
            required
          />
        </div>
        <Button type="submit" disabled={!valid}>
          Connect to live browser
        </Button>
      </form>
    </div>
  )
}

export default { views: { "browserlive/main": LiveBrowser } } satisfies ModuleWeb
