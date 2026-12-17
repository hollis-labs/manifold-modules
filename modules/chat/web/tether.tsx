import type { ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { MessageNotice } from "@/components/ui/message"
import { Textarea } from "@/components/ui/textarea"
import type { Session } from "./sources"
import { restartState } from "./tether-model"

type Change = "hold" | "release" | "stop" | "resume" | "handoff"

export function TetherControls({
  api,
  agent,
  title,
  session,
  refresh,
}: {
  api: ModuleAPI
  agent: string
  title: string
  session: Session
  refresh: () => Promise<void>
}) {
  const id = useId()
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState("")
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState("")
  const held = !!session.maintenance_hold
  const stopped = session.state === "stopped"
  const idle = session.state === "idle"
  const pending = !!session.pending_handoff
  const tooLong = new TextEncoder().encode(note).length > 8192
  const change = async (action: Change) => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await api.post(`sessions/${encodeURIComponent(session.id)}/lifecycle`, {
        agent,
        conversation_id: session.conversation_id,
        held,
        state: session.state,
        action,
        ...(action === "handoff" ? { note, confirm } : {}),
      })
      setNote("")
    } catch {
      setError(
        action === "resume"
          ? "Tether couldn’t confirm the saved session. Check its status and retry or use a handoff."
          : action === "hold"
            ? "Tether couldn’t pause. Finish any queued work or approvals and try again."
            : "Couldn’t confirm the change. Check the session status before trying again.",
      )
    } finally {
      setConfirm(false)
      try {
        await refresh()
      } catch {
        setError("Status unavailable. Reconnect before trying again.")
      }
      setBusy(false)
    }
  }
  const restart = async () => {
    if (busy) return
    setBusy(true)
    setError("")
    try {
      await api.post(`h/sessions/${encodeURIComponent(session.id)}/restart`, {})
    } catch {
      setError("Tether couldn’t restart the agent. Check the session status before trying again.")
    } finally {
      try {
        await refresh()
      } catch {
        setError("Status unavailable. Reconnect before trying again.")
      }
      setBusy(false)
    }
  }
  const restartable = restartState(session)
  return (
    <>
      <Button variant="outline" size="xs" onClick={() => setOpen(true)}>
        Session controls
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) {
            setOpen(v)
            setConfirm(false)
            setError("")
          }
        }}
      >
        <DialogContent width="md">
          <DialogHeader>
            <DialogTitle>Tether session</DialogTitle>
            <DialogDescription>
              {title} · {session.state} · {held ? "Messages paused" : "Messages enabled"}
            </DialogDescription>
          </DialogHeader>
          <div className="flex flex-col gap-3 type-body">
            {!held ? (
              <>
                <p>
                  Pause new messages before stopping or recovering this session. The agent stays running until you stop
                  it.
                </p>
                {!idle && !stopped && <p>Wait for the agent to finish its work before pausing.</p>}
                <Button disabled={busy || (!idle && !stopped)} onClick={() => void change("hold")}>
                  Pause new messages
                </Button>
                {restartable.offered && (
                  <>
                    <p>Restart the agent: stop its process and resume the saved session. Chat history stays.</p>
                    {restartable.note && <p className="type-chrome text-muted-foreground">{restartable.note}</p>}
                    <Button variant="outline" disabled={busy || !restartable.enabled} onClick={() => void restart()}>
                      Restart the agent
                    </Button>
                  </>
                )}
              </>
            ) : stopped ? (
              <>
                {(session.native_ref || pending) && (
                  <>
                    <p>Resume the saved session. If it can’t be restored, Tether keeps messages paused.</p>
                    <Button disabled={busy || confirm} onClick={() => void change("resume")}>
                      {session.native_ref ? "Resume saved session" : "Retry handoff"}
                    </Button>
                  </>
                )}
                {!pending && (
                  <>
                    <Field>
                      <FieldLabel htmlFor={id}>Handoff note</FieldLabel>
                      <Textarea
                        id={id}
                        placeholder="What should the agent pick up next?"
                        disabled={busy || confirm}
                        value={note}
                        onChange={(e) => setNote(e.target.value)}
                      />
                    </Field>
                    <p className="type-chrome text-muted-foreground">
                      A fresh session replaces the saved runtime. Chat history stays here. Tether adds your note to the
                      next message after you release the pause.
                    </p>
                    {tooLong && <MessageNotice tone="error">Shorten your note to 8,192 bytes.</MessageNotice>}
                    {confirm ? (
                      <div className="flex gap-2">
                        <Button variant="outline" disabled={busy} onClick={() => setConfirm(false)}>
                          Cancel
                        </Button>
                        <Button disabled={busy} onClick={() => void change("handoff")}>
                          Confirm fresh session
                        </Button>
                      </div>
                    ) : (
                      <Button
                        variant="outline"
                        disabled={busy || !note.trim() || tooLong}
                        onClick={() => setConfirm(true)}
                      >
                        Start fresh with handoff
                      </Button>
                    )}
                  </>
                )}
              </>
            ) : (
              <>
                <p>
                  {idle
                    ? "Release the pause to accept new messages, or stop the agent to recover its saved session or prepare a handoff."
                    : "Stop the runtime before attempting recovery."}
                </p>
                <Button
                  variant="outline"
                  disabled={busy || (!idle && session.state !== "crashed")}
                  onClick={() => void change("stop")}
                >
                  Stop runtime
                </Button>
              </>
            )}
            {pending && <p>Handoff ready for the next message.</p>}
            {error && <MessageNotice tone="error">{error}</MessageNotice>}
          </div>
          <DialogFooter>
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                setOpen(false)
                setConfirm(false)
                setError("")
              }}
            >
              Done
            </Button>
            {held && !confirm && (
              <Button disabled={busy} onClick={() => void change("release")}>
                Release pause
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
