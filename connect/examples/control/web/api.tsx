import { useCallback, useEffect, useRef, useState } from "react"

export type Provider = "torque" | "reporting" | "cerberus"
export const labels = { torque: "Torque", reporting: "Reporting", cerberus: "Cerberus" }
export type Config = { fixture: boolean; persistent: boolean; enabled: Partial<Record<Provider, boolean>> }
export type Task = { id: string; title: string; priority: number; status: string }
export type Resource = {
  id: string
  name: string
  type: string
  project: string
  connector: string
  status: string | null
  mode: string | null
  supervisor: string | null
  operator_stopped: boolean | null
}
export type Cost = {
  day: string | null
  cost_usd: number | null
  events: number | null
  provider: string | null
  model: string | null
}
type Page<T> = {
  editable: boolean
  revision: string
  ttl: string
  data: { rows: T[] | null; as_of: string; state: string; truncated: boolean; next_cursor?: string }
}
const errors: Record<string, string> = {
  denied: "Access denied. Check the provider key.",
  changed: "The record or settings changed. Reload before editing.",
  settings: "Could not save connection settings.",
  schema: "The provider returned unexpected data.",
  invalid: "Check the selected operation or value.",
  timeout: "The provider timed out.",
  provider: "Could not complete the provider request.",
}

export async function request<T>(path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(
    path,
    body === undefined
      ? { signal }
      : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal },
  )
  if (!res.ok) {
    const info = await res.json().catch(() => ({}))
    throw new Error(errors[info.error] ?? "Connection unavailable.")
  }
  return res.json()
}

export function usePanel<T>(name: Provider, enabled: boolean) {
  const [page, setPage] = useState<Page<T>>()
  const [error, setError] = useState("")
  const [loading, setLoading] = useState(enabled)
  const [history, setHistory] = useState([""])
  const pending = useRef<AbortController | null>(null)
  const load = useCallback(
    async (refresh = false) => {
      if (!enabled) return
      pending.current?.abort()
      const controller = new AbortController()
      pending.current = controller
      setLoading(true)
      setError("")
      const query = new URLSearchParams({ cursor: history.at(-1) ?? "", refresh: refresh ? "1" : "0" })
      try {
        const result = await request<Page<T>>(`/api/data/${name}?${query}`, undefined, controller.signal)
        if (!controller.signal.aborted) setPage(result)
      } catch (e) {
        if (!controller.signal.aborted) {
          setPage(undefined)
          setError((e as Error).message)
        }
      } finally {
        if (!controller.signal.aborted) setLoading(false)
      }
    },
    [enabled, name, history],
  )
  useEffect(() => {
    void load()
    return () => pending.current?.abort()
  }, [load])
  const next = page?.data.next_cursor
  function move(back: boolean) {
    if (loading) return
    if (back && history.length > 1) setHistory(history.slice(0, -1))
    else if (!back && next && !history.includes(next)) setHistory([...history, next])
    else return
    setPage(undefined)
  }
  return {
    name,
    enabled,
    page,
    error,
    loading,
    load,
    rows: page?.data.rows ?? [],
    move,
    back: history.length > 1,
    next: !!next && !history.includes(next),
    number: history.length,
  }
}
export type Panel<T> = ReturnType<typeof usePanel<T>>
export function useRecord<T>(name: Provider, id: string) {
  const [record, setRecord] = useState<T>()
  const [error, setError] = useState("")
  const [nonce, setNonce] = useState(0)
  useEffect(() => {
    const controller = new AbortController()
    setError("")
    setRecord(undefined)
    request<Page<T>>(`/api/data/${name}?refresh=1&id=${encodeURIComponent(id)}`, undefined, controller.signal)
      .then((p) => {
        if (p.data.state === "stale")
          throw new Error("Could not verify the current record. Retry when the provider is available.")
        if (!p.data.rows?.[0]) throw new Error("Record unavailable.")
        if (!controller.signal.aborted) setRecord(p.data.rows[0])
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message)
      })
    return () => controller.abort()
  }, [name, id, nonce])
  return { record, error, reload: () => setNonce((v) => v + 1) }
}
