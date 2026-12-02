import { Icon, WindowModal } from "@hollis-labs/surface-page/sdk"
import { useState } from "react"
import { Button } from "@/components/ui/button"
import { Label } from "@/components/ui/label"
import { MessageNotice } from "@/components/ui/message"
import { Textarea } from "@/components/ui/textarea"
import { message, type OpsClient, type Workstream } from "./api"

export function WorkstreamActions({
  w,
  ops,
  refresh,
  sendLabel,
}: {
  w: Workstream
  ops: OpsClient
  refresh: () => void
  /** When set, renders the Send action as a labelled outline button instead of a compact icon button. */
  sendLabel?: string
}) {
  const [open, setOpen] = useState(false)
  const [note, setNote] = useState("")
  const [requestID, setRequestID] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const pending = w.orchestration_request && !w.orchestration_request.message_id
  const run = async (fn: () => Promise<unknown>) => {
    setBusy(true)
    setError("")
    try {
      await fn()
      setOpen(false)
    } catch (e) {
      setError(message(e))
    } finally {
      setBusy(false)
      refresh()
    }
  }
  const canSend = !w.settled_at && (["planned", "parked", "queued", "in_flight"].includes(w.stage) || pending)
  const alreadySent = !!w.orchestration_request?.message_id
  return (
    <>
      {w.settled_at ? (
        <Button
          size="icon-xs"
          variant="ghost"
          disabled={busy}
          title="Unsettle workstream"
          aria-label={`Unsettle ${w.title}`}
          onClick={(e) => {
            e.stopPropagation()
            void run(() => ops.unsettle(w.id, w.rev))
          }}
        >
          <Icon name="rotate-ccw" size={11} />
        </Button>
      ) : (
        w.stage === "complete" && (
          <Button
            size="icon-xs"
            variant="ghost"
            disabled={busy}
            title="Settle completed workstream"
            aria-label={`Settle ${w.title}`}
            onClick={(e) => {
              e.stopPropagation()
              void run(() => ops.settle(w.id, w.rev))
            }}
          >
            <Icon name="circle-check" size={11} />
          </Button>
        )
      )}
      {canSend &&
        (sendLabel ? (
          <Button
            size="xs"
            variant="outline"
            title={
              alreadySent
                ? "Sent to orchestration (click to send follow-up instructions)"
                : pending
                  ? "Orchestration send pending (click to retry)"
                  : `Send ${w.title} to orchestration`
            }
            onClick={(e) => {
              e.stopPropagation()
              setNote(pending ? (w.orchestration_request?.note ?? "") : "")
              setRequestID(pending ? (w.orchestration_request?.request_id ?? "") : crypto.randomUUID())
              setError("")
              setOpen(true)
            }}
          >
            {alreadySent ? "Sent to orchestration" : pending ? "Retry orchestration" : sendLabel}
          </Button>
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            className={`size-6 ${
              alreadySent
                ? "text-primary hover:text-primary"
                : pending
                  ? "text-warning hover:text-warning"
                  : "text-muted-foreground hover:text-foreground"
            }`}
            title={
              alreadySent
                ? "Sent to orchestration (click to send follow-up instructions)"
                : pending
                  ? "Orchestration send pending (click to retry)"
                  : `Send ${w.title} to orchestration`
            }
            aria-label={`Send ${w.title} to orchestration`}
            onClick={(e) => {
              e.stopPropagation()
              setNote(pending ? (w.orchestration_request?.note ?? "") : "")
              setRequestID(pending ? (w.orchestration_request?.request_id ?? "") : crypto.randomUUID())
              setError("")
              setOpen(true)
            }}
          >
            <Icon name="send" size={11} />
          </Button>
        ))}
      {!open && error && <MessageNotice tone="error">{error}</MessageNotice>}
      <WindowModal
        open={open}
        onOpenChange={(value) => {
          if (!busy) setOpen(value)
        }}
        title="Send to orchestration"
        description={`Ask the Lead Orchestrator to sequence and launch ${w.title} by current priorities, or their judgment, and queue it for execution.`}
        footer={
          <>
            <Button variant="outline" size="xs" disabled={busy} onClick={() => setOpen(false)}>
              Cancel
            </Button>
            <Button size="xs" disabled={busy} onClick={() => void run(() => ops.send(w.id, w.rev, requestID, note))}>
              {busy ? "Sending…" : pending ? "Retry send" : "Send"}
            </Button>
          </>
        }
      >
        <Label htmlFor={`ops-note-${w.id}`}>Optional note</Label>
        <Textarea
          id={`ops-note-${w.id}`}
          value={note}
          maxLength={4096}
          disabled={busy || !!pending}
          onChange={(e) => setNote(e.target.value)}
        />
        {error && <MessageNotice tone="error">{error}</MessageNotice>}
      </WindowModal>
    </>
  )
}
