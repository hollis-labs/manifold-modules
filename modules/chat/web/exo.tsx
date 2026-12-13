import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { MessageNotice } from "@/components/ui/message"
import { SidebarToggle } from "@/components/ui/sidebar"
import { Textarea } from "@/components/ui/textarea"
import { ViewHeader } from "@/components/ui/view-header"
import { route, type Seat } from "./sources"

type Run = { id: string; attempt: number; outcome?: string; summary?: string }
type Thread = {
  task: { title: string; status: string; active_run?: string; summary?: string }
  runs: Run[]
  run: Run
  messages: { at: string; who: string; text: string; status?: string }[]
  canSend: boolean
  truncated: boolean
}

export function TaskThread({ api, agent }: { api: ModuleAPI; agent: Seat }) {
  const path = `${route(agent.source)}/tasks/${encodeURIComponent(agent.agentID)}`
  const [thread, setThread] = useState<Thread>()
  const [attempt, setAttempt] = useState("")
  const [draft, setDraft] = useState({ text: "", run: "" })
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [failure, setFailure] = useState(false)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const n = ++generation.current
    try {
      const result = await api.get<Thread>(attempt ? `${path}?run=${encodeURIComponent(attempt)}` : path)
      if (generation.current === n) {
        setThread(result)
        setFailure(false)
      }
    } catch {
      if (generation.current === n) {
        setThread(undefined)
        setFailure(true)
      }
    }
  }, [api, path, attempt])
  useEffect(() => {
    void refresh()
    const timer = setInterval(() => {
      if (document.visibilityState === "visible") void refresh()
    }, 10000)
    return () => {
      clearInterval(timer)
      generation.current++
    }
  }, [refresh])
  const moved = Boolean(draft.text && draft.run !== thread?.run.id)
  const send = async () => {
    if (!thread?.canSend || moved || busy || !draft.text.trim()) return
    setBusy(true)
    setError("")
    try {
      await api.post(path, draft)
      setDraft({ text: "", run: "" })
    } catch (e) {
      setError(e instanceof Error ? e.message : "Check the Exo inbox before retrying.")
    } finally {
      await refresh()
      setBusy(false)
    }
  }
  return (
    <>
      <ViewHeader
        compact
        leading={<SidebarToggle />}
        title={agent.name}
        trailing={
          <Button variant="outline" size="xs" disabled={busy} onClick={() => void refresh()}>
            Refresh task
          </Button>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-3 px-3 py-2">
        <div className="type-chrome text-muted-foreground">
          {agent.source.name} · {agent.agentID} · {thread?.task.status ?? (failure ? "Unavailable" : "Loading…")}
        </div>
        {failure && <MessageNotice tone="error">Could not load the task. Check the connection and key.</MessageNotice>}
        {thread && (
          <>
            <div className="flex flex-wrap gap-2">
              {thread.runs.map((run) => (
                <Button
                  size="xs"
                  key={run.id}
                  aria-pressed={run.id === thread.run.id}
                  variant={run.id === thread.run.id ? "default" : "outline"}
                  disabled={busy}
                  onClick={() => {
                    setAttempt(run.id === thread.task.active_run ? "" : run.id)
                    setThread(undefined)
                    setError("")
                  }}
                >
                  Attempt {run.attempt} · {run.id === thread.task.active_run ? "active" : run.outcome || "ended"}
                </Button>
              ))}
            </div>
            <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto" aria-live="polite">
              {thread.messages.length === 0 && (
                <p className="text-muted-foreground text-sm">
                  {thread.run.id ? "No messages in this attempt yet." : "Waiting for Exo to assign a worker."}
                </p>
              )}
              {thread.messages.map((line, i) => (
                <div className="flex flex-col gap-1" key={line.at + line.who + String(i)}>
                  <div className="flex gap-2 type-chrome text-muted-foreground">
                    <span className="text-foreground">{line.who}</span>
                    {new Date(line.at).toLocaleString()}
                    {line.status && ` · ${line.status}`}
                  </div>
                  <p className="whitespace-pre-wrap break-words text-sm">{line.text}</p>
                </div>
              ))}
              {(thread.run.summary || (!attempt && thread.task.summary)) && (
                <div>
                  <div className="type-chrome text-muted-foreground">Summary</div>
                  <p className="whitespace-pre-wrap break-words text-sm">{thread.run.summary || thread.task.summary}</p>
                </div>
              )}
              {thread.truncated && (
                <p className="type-chrome text-muted-foreground">
                  Partial history. See Exo for the complete activity log.
                </p>
              )}
            </div>
            {error && <MessageNotice tone="error">{error}</MessageNotice>}
            {moved && (
              <div className="flex flex-wrap items-center gap-2 type-chrome">
                This draft belongs to another attempt.
                {thread.canSend && (
                  <Button size="xs" variant="outline" onClick={() => setDraft({ ...draft, run: thread.run.id })}>
                    Use draft for attempt {thread.run.attempt}
                  </Button>
                )}
                <Button size="xs" variant="ghost" onClick={() => setDraft({ text: "", run: "" })}>
                  Discard draft
                </Button>
              </div>
            )}
            {(thread.canSend || !!draft.text) && (
              <Textarea
                aria-label="Message for worker"
                placeholder="Queue a message for the next pause…"
                disabled={busy}
                readOnly={moved || !thread.canSend}
                value={draft.text}
                onChange={(e) => setDraft({ text: e.target.value, run: thread.run.id })}
              />
            )}
            <div className="flex items-center justify-between gap-2 type-chrome text-muted-foreground">
              {agent.source.kind === "exo"
                ? "Read-only connection"
                : thread.canSend
                  ? "Exo delivers at the worker’s next pause."
                  : "Only the active worker can receive a message."}
              {thread.canSend && (
                <Button size="sm" onClick={() => void send()} disabled={busy || moved || !draft.text.trim()}>
                  Queue message
                </Button>
              )}
            </div>
          </>
        )}
      </div>
    </>
  )
}
