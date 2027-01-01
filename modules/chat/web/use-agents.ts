import { type ModuleAPI, useEvent } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { agentsAt, directory, local, type Seat, type SourceState } from "./sources"

const pollMs = 4000

// Publish results independently. A slow or unavailable machine must never
// delay the local roster or keep live controls on a failed connection.
export function useAgents(api: ModuleAPI, interval = pollMs) {
  const [sources, setSources] = useState<SourceState[]>([])
  const [fleet, setFleet] = useState(false)
  const [mailbox, setMailbox] = useState(false)
  const [canManage, setCanManage] = useState(false)
  const [error, setError] = useState("")
  const [rows, setRows] = useState<Record<string, Seat[]>>({})
  const current = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    current.current?.abort()
    const ctrl = new AbortController()
    current.current = ctrl
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(3500)])
    const connected = await directory(api, signal).catch(() => null)
    if (ctrl.signal.aborted) return
    setFleet(connected?.fleet ?? false)
    setMailbox(connected?.mailbox ?? false)
    setCanManage(connected?.canManage ?? false)
    setError(connected ? "" : "Could not load connections.")
    const next = !connected ? [] : connected.fleet ? connected.sources : [local, ...connected.sources]
    setSources((prev) =>
      next.map((s) => ({ ...s, status: prev.find((old) => old.id === s.id)?.status ?? "connecting" })),
    )
    setRows((prev) => Object.fromEntries(next.map((s) => [s.id, prev[s.id] ?? []])))
    await Promise.all(
      next.map(async (source) => {
        const timeout = AbortSignal.any([ctrl.signal, AbortSignal.timeout(3000)])
        const agents = await agentsAt(api, source, timeout).catch(() => null)
        if (ctrl.signal.aborted) return
        setRows((prev) => ({ ...prev, [source.id]: agents ?? [] }))
        setSources((prev) =>
          prev.map((s) => (s.id === source.id ? { ...s, status: agents ? "online" : "offline" } : s)),
        )
      }),
    )
    if (current.current === ctrl) current.current = null
  }, [api])
  useEffect(() => {
    void reload()
    const timer = setInterval(() => {
      if (!current.current) void reload()
    }, interval)
    return () => {
      clearInterval(timer)
      current.current?.abort()
    }
  }, [reload, interval])
  useEvent("chat.sources.changed", () => void reload())
  useEvent("config.changed", (ev) => {
    const key = (ev.data as { key: string }).key
    if (key === "chat.url" || key === "chat.key_file") void reload()
  })
  const agents = useMemo(() => sources.flatMap((s) => rows[s.id] ?? []), [sources, rows])
  return { sources, fleet, canManage, agents, error, reload, mailbox }
}
