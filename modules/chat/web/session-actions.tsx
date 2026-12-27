/**
 * A Tether session's card and record (Cite's action slot, Surface Cite 2): Message, which opens a
 * small compose dialog naming the session and sends the owner's words to it only when they choose
 * Send (empty, nothing can be sent; Cancel and Escape send nothing), and Open chat, which opens the
 * chat window on it (the session item kind, through the page's openItem). On a page SDK without
 * the slot, nothing is registered.
 *
 * Where the words go is decided when the dialog opens and kept (session-message.ts): the one seat,
 * on its own connection, that lists the session. A stale or ambiguous recipient sends nothing. The
 * dialog lives in the chat overlay (SessionMessageDialog), not in the card: the card closes when
 * an action is chosen.
 */
import * as sdk from "@hollis-labs/surface-page/sdk"
import { openItem, showObjectActionToast } from "@hollis-labs/surface-page/sdk"
import { ExternalLink, MessageSquare } from "lucide-react"
import { type ReactNode, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Textarea } from "@/components/ui/textarea"
import { getSeatsVersion, offeredSeats, onSeatsChange, sendToSeat, sessionDirectory } from "./forward"
import { CHECKING, createMessageRequests, findRecipient, type MessageState, sendToPinned } from "./session-message.ts"

const SESSION_KIND = "tether.session"

interface ActionContext {
  ref: { kind: string; canonical: string }
  text: string
  close: () => void
}
const slot = sdk as unknown as {
  registerCiteAction?: (action: { id: string; render: (ctx: ActionContext) => ReactNode }) => () => void
}

// The open message request, if any: opened by a card's Message, read by the dialog.
const requests = createMessageRequests()

function Message({ ctx }: { ctx: ActionContext }) {
  useSyncExternalStore(onSeatsChange, getSeatsVersion)
  // Shown when some seat lists the session; an ambiguous one opens to say so, and sends nothing.
  if (findRecipient(sessionDirectory(), offeredSeats(), ctx.ref.canonical).status === "none") return null
  return (
    <Button
      variant="outline"
      size="xs"
      data-slot="cite-session-message"
      onClick={() => {
        ctx.close()
        requests.open(sessionDirectory(), offeredSeats(), ctx.ref.canonical)
      }}
    >
      <MessageSquare />
      Message
    </Button>
  )
}

function OpenChat({ ctx }: { ctx: ActionContext }) {
  return (
    <Button
      variant="outline"
      size="xs"
      data-slot="cite-session-open-chat"
      onClick={() => {
        ctx.close()
        void openItem({ kind: SESSION_KIND, id: ctx.ref.canonical })
      }}
    >
      <ExternalLink />
      Open chat
    </Button>
  )
}

/**
 * Message a session: says who gets it and where, starts empty with the focus in the text, and
 * sends only on Send (or Ctrl/⌘+Enter) with words in it. A failed send keeps the text.
 */
export function SessionMessageDialog() {
  const state = useSyncExternalStore(requests.subscribe, requests.get)
  const req = state?.req ?? null
  // A request still checking is decided as the connections answer.
  const seats = useSyncExternalStore(onSeatsChange, getSeatsVersion)
  useEffect(() => {
    void seats
    requests.refresh(sessionDirectory(), offeredSeats())
  }, [seats])
  const [text, setText] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const field = useRef<HTMLTextAreaElement | null>(null)
  // Every request starts empty, with the focus in the text.
  useEffect(() => {
    setText("")
    setError("")
    setBusy(false)
    if (!req) return
    const frame = requestAnimationFrame(() => field.current?.focus())
    return () => cancelAnimationFrame(frame)
  }, [req])
  const to = state?.to ?? null
  const checking = Boolean(state?.checking)
  const problem = error || state?.problem || ""
  const words = text.trim()
  const send = async (sending: MessageState | null) => {
    const pinned = sending?.to
    if (!sending || !pinned || !words || busy) return
    setBusy(true)
    setError("")
    try {
      await sendToPinned(sessionDirectory(), offeredSeats(), pinned, words, sendToSeat)
      // Only this request's dialog closes: a newer one is left as it is.
      requests.close(sending.req)
      showObjectActionToast(`Sent to ${pinned.label}`)
    } catch (err) {
      const message = err instanceof Error ? err.message : `Could not send to ${pinned.label}`
      if (!requests.isCurrent(sending.req)) {
        showObjectActionToast(message)
        return
      }
      setError(message)
      setBusy(false)
    }
  }
  return (
    <Dialog open={Boolean(state)} onOpenChange={(open) => !open && req && requests.close(req)}>
      <DialogContent className="sm:max-w-md" initialFocus={field}>
        <DialogHeader>
          <DialogTitle>Message {to?.label ?? `session ${req?.sessionID ?? ""}`}</DialogTitle>
          <DialogDescription>Nothing is sent until you choose Send.</DialogDescription>
        </DialogHeader>
        {to ? (
          <dl data-slot="send-plan" className="grid grid-cols-[6rem_minmax(0,1fr)] gap-x-3 gap-y-1.5 type-meta">
            <dt className="text-muted-foreground">To</dt>
            <dd className="wrap-anywhere">{to.label}</dd>
            <dt className="text-muted-foreground">Where</dt>
            <dd className="wrap-anywhere">{to.detail}</dd>
          </dl>
        ) : null}
        <Textarea
          ref={field}
          data-slot="session-message-text"
          aria-label="Message"
          placeholder="Write to this session…"
          rows={3}
          value={text}
          disabled={busy || (!to && !checking)}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void send(state)
            }
          }}
        />
        {checking ? (
          <p data-slot="session-message-checking" className="type-meta text-muted-foreground">
            {CHECKING}
          </p>
        ) : null}
        {problem ? (
          <p role="alert" className="type-meta text-destructive">
            {problem}
          </p>
        ) : null}
        <DialogFooter>
          <Button variant="ghost" size="xs" onClick={() => req && requests.close(req)}>
            Cancel
          </Button>
          <Button size="xs" disabled={!to || !words || busy} onClick={() => void send(state)}>
            {checking ? "Checking…" : "Send"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

/** Message and Open chat on session references' cards and records. Returns their removal. */
export function registerSessionActions(): () => void {
  if (!slot.registerCiteAction) return () => {}
  const offs = [
    slot.registerCiteAction({
      id: "chat.session-message",
      render: (ctx) => (ctx.ref.kind === SESSION_KIND ? <Message ctx={ctx} /> : null),
    }),
    slot.registerCiteAction({
      id: "chat.session-open-chat",
      render: (ctx) => (ctx.ref.kind === SESSION_KIND ? <OpenChat ctx={ctx} /> : null),
    }),
  ]
  return () => {
    for (const off of offs) off()
  }
}
