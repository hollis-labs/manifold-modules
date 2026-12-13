import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { MessageNotice } from "@/components/ui/message"
import { SidebarToggle } from "@/components/ui/sidebar"
import { Textarea } from "@/components/ui/textarea"
import { ViewHeader } from "@/components/ui/view-header"
import { ref, type Seat, type SourceState } from "./sources"

interface Contact {
  id: string
  principal: string
  name: string
  address: string
  summary?: string
  host?: string
  runtime?: string
  presence: "online" | "stale" | "offline"
}
interface Directory {
  address: string
  contacts: Contact[]
}

export function useMailbox(api: ModuleAPI, enabled: boolean, selected: boolean) {
  const [result, setResult] = useState<Directory>()
  const [status, setStatus] = useState<SourceState["status"]>("connecting")
  const current = useRef<AbortController | null>(null)
  const discover = useCallback(async () => {
    if (!enabled) return
    current.current?.abort()
    const ctrl = new AbortController()
    current.current = ctrl
    try {
      const view = await api.get<Directory>("mail/contacts", { signal: ctrl.signal })
      if (!ctrl.signal.aborted) {
        setResult(view)
        setStatus("online")
      }
    } catch {
      if (!ctrl.signal.aborted) {
        setResult(undefined)
        setStatus("offline")
      }
    }
  }, [api, enabled])
  useEffect(() => {
    if (!enabled) {
      setResult(undefined)
      setStatus("connecting")
    } else if (selected) void discover()
    return () => current.current?.abort()
  }, [discover, enabled, selected])
  const source = useMemo<SourceState>(() => ({ id: "mail", kind: "mail", name: "Registry", status }), [status])
  const contacts = useMemo<Seat[]>(
    () =>
      enabled && result
        ? result.contacts.map((c) => ({
            source,
            seat: ref(source, c.id),
            agentID: c.id,
            local: false,
            name: c.name,
            shape: "continuity",
            max_sessions: 1,
            adapter: "Messaging",
            address: c.address,
            summary: [c.runtime, c.host, c.presence === "stale" ? "Last seen earlier" : c.presence, c.summary]
              .filter(Boolean)
              .join(" · "),
            sessions: [{ id: c.id, seat: c.id, created_at: "", state: "idle" }],
          }))
        : [],
    [source, result, enabled],
  )
  return { source, contacts, discover, sender: result?.address }
}

type Item = {
  id: string
  from: string
  to: string
  kind?: string
  text: string
  status: string
  reason?: string
  receipt_at?: string
  replied_at?: string
  reply_to?: string
  created_at: string
}
type Draft = { id: string; text: string; sent: string; reply?: string }

function stateOf(item: Item) {
  if (item.replied_at) return "Answered"
  if (item.receipt_at) return "Acknowledged"
  const status: Record<string, string> = {
    delivered: "Delivered",
    queued: "Queued",
    held: "Held",
    refused: "Refused",
    expired: "Expired",
    unknown: "Delivery uncertain",
    cancelled: "Cancelled",
  }
  return [status[item.status] ?? "Unconfirmed", item.reason?.replaceAll("_", " ")].filter(Boolean).join(" · ")
}

export function MailThread({ api, agent, sender }: { api: ModuleAPI; agent: Seat; sender: string }) {
  const path = `mail/threads/${agent.agentID}`
  const [items, setItems] = useState<Item[]>([])
  const [text, setText] = useState("")
  const [error, setError] = useState("")
  const [failure, setFailure] = useState("")
  const [notice, setNotice] = useState("")
  const [reply, setReply] = useState<Item>()
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<Draft>()
  const last = useRef<HTMLDivElement>(null)
  const generation = useRef(0)
  const refresh = useCallback(async () => {
    const n = ++generation.current
    try {
      const data = await api.get<{ messages: Item[] }>(path)
      if (n !== generation.current) return
      setItems(data.messages)
      setFailure("")
    } catch {
      if (n === generation.current) {
        setItems([])
        setFailure("Cannot read this mailbox. Refresh the roster to check access.")
      }
    }
  }, [api, path])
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
  const newest = items.at(-1)?.id
  useEffect(() => {
    if (newest) last.current?.scrollIntoView({ block: "nearest" })
  }, [newest])
  const collect = async () => {
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const data = await api.post<{ collected: number }>("mail/collect", {})
      setNotice(`Collected ${data.collected} across this mailbox.`)
      await refresh()
    } catch {
      setError("Could not collect mail. Check the connection.")
    } finally {
      setBusy(false)
    }
  }
  const submit = async () => {
    if (!text.trim() || busy) return
    const draft = pending ?? {
      text: text.trim(),
      sent: new Date().toISOString(),
      id: crypto.randomUUID(),
      reply: reply?.id,
    }
    setBusy(true)
    setError("")
    setNotice("")
    try {
      const result = await api.post<{ status: string; reason?: string }>(path, draft)
      setPending(undefined)
      if (result.status === "refused") {
        setError(`Refused · ${result.reason?.replaceAll("_", " ") ?? "check the address"}`)
      } else {
        setText("")
        setReply(undefined)
      }
      await refresh()
    } catch (e) {
      setPending(draft)
      setError(e instanceof Error ? e.message : "Delivery unconfirmed. Check the thread before retrying.")
    } finally {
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
          <Button
            size="xs"
            variant="outline"
            disabled={busy}
            title="Collect waiting messages for the entire mailbox"
            onClick={() => void collect()}
          >
            Collect mail
          </Button>
        }
      />
      <div className="flex min-h-0 flex-1 flex-col gap-2 px-3 py-2">
        <div className="break-all type-chrome text-muted-foreground">
          {agent.address} · {agent.summary}
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto" aria-live="polite">
          {!failure && items.length === 0 && (
            <p className="type-body text-muted-foreground">
              Send a request. Agents that check in periodically may answer later.
            </p>
          )}
          {items.map((item) => {
            const mine = item.from === sender
            return (
              <div className="flex flex-col gap-1" key={item.id}>
                <div className="flex flex-wrap items-center gap-2 type-chrome text-muted-foreground">
                  <span className="text-foreground">{mine ? "You" : agent.name}</span>
                  {new Date(item.created_at).toLocaleString()} · {stateOf(item)}
                  {!mine && (
                    <Button size="xs" variant="ghost" disabled={busy || !!pending} onClick={() => setReply(item)}>
                      Reply
                    </Button>
                  )}
                </div>
                {item.reply_to && (
                  <p className="truncate type-chrome text-muted-foreground">
                    In reply to {items.find((m) => m.id === item.reply_to)?.text ?? "an earlier message"}
                  </p>
                )}
                <p className="whitespace-pre-wrap break-words type-body">{item.text}</p>
              </div>
            )
          })}
          <div ref={last} />
        </div>
        {failure && <MessageNotice tone="error">{failure}</MessageNotice>}
        {error && <MessageNotice tone="error">{error}</MessageNotice>}
        {notice && <MessageNotice tone="quiet">{notice}</MessageNotice>}
        {reply && (
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate type-chrome">Replying to {reply.text}</span>
            <Button size="xs" variant="ghost" disabled={busy || !!pending} onClick={() => setReply(undefined)}>
              Cancel reply
            </Button>
          </div>
        )}
        <Textarea
          aria-label="Mailbox message"
          placeholder={reply ? "Write your reply" : "Ask for a reply…"}
          value={text}
          disabled={busy || !!pending}
          onChange={(e) => setText(e.target.value)}
        />
        <div className="flex flex-wrap items-center gap-2">
          <span className="min-w-0 flex-1 break-all type-chrome text-muted-foreground">From {sender}</span>
          {pending && (
            <Button
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                setPending(undefined)
                setText("")
                setReply(undefined)
                setError("")
              }}
            >
              Discard draft
            </Button>
          )}
          <Button size="sm" disabled={!text.trim() || busy || !!failure} onClick={() => void submit()}>
            {pending ? "Retry same message" : reply ? "Send reply" : "Send request"}
          </Button>
        </div>
      </div>
    </>
  )
}
