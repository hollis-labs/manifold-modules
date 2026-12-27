import { type ModuleAPI, useEvent } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { issueDirectoryRound } from "./forward"
import { agentsAt, directory, local, type Seat, type SourceState, settleRound } from "./sources"

/**
 * One completed round of reads: the connection list and every connection's seats, all read in
 * the same round. Who owns a session is decided only over a completed round (sessionOwner): never
 * over one connection's new answer and another's old one. listed is false when the connection list
 * itself could not be read, so the connections are not known.
 */
export interface SettledAgents {
  sources: SourceState[]
  agents: Seat[]
  listed: boolean
  /** When the round's reads were issued (issueDirectoryRound): newer rounds are larger. */
  round: number
}

const pollMs = 4000

// Publish results independently. A slow or unavailable machine must never
// delay the local roster or keep live controls on a failed connection.
export function useAgents(api: ModuleAPI, interval = pollMs) {
  const [sources, setSources] = useState<SourceState[]>([])
  const [mailbox, setMailbox] = useState(false)
  const [canManage, setCanManage] = useState(false)
  const [error, setError] = useState("")
  const [rows, setRows] = useState<Record<string, Seat[]>>({})
  const [settled, setSettled] = useState<SettledAgents | null>(null)
  const current = useRef<AbortController | null>(null)
  const reload = useCallback(async () => {
    current.current?.abort()
    const ctrl = new AbortController()
    current.current = ctrl
    // Numbered as it is issued, from the sequence every reader shares (forward.ts).
    const issued = issueDirectoryRound()
    const signal = AbortSignal.any([ctrl.signal, AbortSignal.timeout(3500)])
    const connected = await directory(api, signal).catch(() => null)
    if (ctrl.signal.aborted) return
    setMailbox(connected?.mailbox ?? false)
    setCanManage(connected?.canManage ?? false)
    setError(connected ? "" : "Could not load connections.")
    const next = [local, ...(connected?.sources ?? [])]
    setSources((prev) =>
      next.map((s) => ({ ...s, status: prev.find((old) => old.id === s.id)?.status ?? "connecting" })),
    )
    setRows((prev) => Object.fromEntries(next.map((s) => [s.id, prev[s.id] ?? []])))
    // This round's answers: published one by one for the roster, settled together for ownership.
    const round = await Promise.all(
      next.map(async (source) => {
        const timeout = AbortSignal.any([ctrl.signal, AbortSignal.timeout(3000)])
        const agents = await agentsAt(api, source, timeout).catch(() => null)
        if (ctrl.signal.aborted) return null
        setRows((prev) => ({ ...prev, [source.id]: agents ?? [] }))
        setSources((prev) =>
          prev.map((s) => (s.id === source.id ? { ...s, status: agents ? "online" : "offline" } : s)),
        )
        return { source, agents }
      }),
    )
    const done = ctrl.signal.aborted ? null : settleRound(round, Boolean(connected))
    if (done) setSettled({ ...done, round: issued })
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
  return { sources, canManage, agents, error, reload, mailbox, settled }
}
