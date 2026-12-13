import {
  type Desk,
  formatObjectRef,
  Icon,
  ObjectActionsMenu,
  type ObjectRef,
  showObjectActionToast,
  useObjectActions,
} from "@hollis-labs/surface-page/sdk"
import { useLayoutEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Toggle } from "@/components/ui/toggle"

export const noteRef = (id: string, title: string): ObjectRef => ({ kind: "notes.note", id, title })

/** Match a Cite chip. A text hit, selection or unsaved body never belongs in a transfer. */
export function dragNote(data: DataTransfer, note: ObjectRef) {
  const raw = formatObjectRef(note)
  data.clearData()
  data.effectAllowed = "copy"
  data.setData(
    "application/x-surface-cite",
    JSON.stringify({ kind: note.kind, canonical: note.id, raw, label: note.title }),
  )
  data.setData("text/plain", raw)
}

// Only actions that take a reference and never send a message. Drop Pad registers itself
// while mounted. A desk without it still has Copy id and the agent's context tray.
const targets = [
  { id: "builtin.send-droppad", label: "Drop Pad" },
  { id: "builtin.add-to-context", label: "Agent context" },
  { id: "builtin.copy-ref", label: "Clipboard" },
]
function useTargets(note: ObjectRef) {
  const actions = useObjectActions(note)
  return targets.flatMap(({ id, label }) => {
    const action = actions.find((a) => a.id === id)
    return action?.run ? [{ ...action, label, run: action.run }] : []
  })
}

export interface Route {
  note: ObjectRef
  from: HTMLElement
  target?: string
}

/** Occupy space over neighbouring rows only for the duration of this row's drag. */
export function DropTargets({
  note,
  above,
  onDrop,
}: {
  note: ObjectRef
  above: boolean
  onDrop: (id: string) => void
}) {
  const [over, setOver] = useState("")
  const options = useTargets(note)
  return (
    <div
      className={`absolute inset-x-0 z-10 flex flex-col gap-1 rounded-md border border-border bg-popover p-1 shadow-surface-popover ${above ? "bottom-full" : "top-full"}`}
    >
      {options.map(({ id, label, icon }) => (
        <Button
          key={id}
          tabIndex={-1}
          variant={over === id ? "default" : "outline"}
          onDragOver={(event) => {
            event.preventDefault()
            event.dataTransfer.dropEffect = "copy"
            setOver(id)
          }}
          onDragLeave={() => setOver("")}
          onDrop={(event) => {
            event.preventDefault()
            event.stopPropagation()
            onDrop(id)
          }}
        >
          {icon && <Icon name={icon} />}
          {label}
        </Button>
      ))}
    </div>
  )
}

export function RoutePreview({ route, desk, onClose }: { route: Route; desk: Desk; onClose: () => void }) {
  const { note } = route
  const options = useTargets(note)
  const [choice, setChoice] = useState(route.target)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const target = options.find((option) => option.id === choice)
  // Losing a focused destination (or disabling the submit button on a failed
  // request) can leave the browser focused on body, outside the dialog's Escape handler.
  const cancel = useRef<HTMLButtonElement>(null)
  const unavailable = !!choice && !target
  useLayoutEffect(() => {
    if ((unavailable || error) && document.activeElement === document.body) cancel.current?.focus()
  }, [unavailable, error])
  const confirm = async () => {
    if (!target || busy) return
    setBusy(true)
    try {
      await target.run(note, {
        notify: showObjectActionToast,
        openView: desk.open,
        runCommand: desk.run,
        askAgent: async () => {
          throw new Error("Routing a note cannot send a message.")
        },
      })
      onClose()
    } catch (e) {
      setError((e as Error).message)
      setBusy(false)
    }
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !busy) onClose()
      }}
    >
      <DialogContent width="sm" showCloseButton={false}>
        <DialogHeader>
          <DialogTitle>Route note</DialogTitle>
          <DialogDescription>Only the reference goes to the destination. Unsaved words stay here.</DialogDescription>
        </DialogHeader>
        <div className="min-w-0 wrap-anywhere">
          <div className="type-title">{note.title}</div>
          <div className="type-identifier text-muted-foreground">{formatObjectRef(note)}</div>
        </div>
        <div className="flex flex-col gap-1">
          {options.map(({ id, label, icon }) => (
            <Toggle
              key={id}
              disabled={busy}
              pressed={choice === id}
              onPressedChange={() => {
                setChoice(id)
                setError("")
              }}
            >
              {icon && <Icon name={icon} />}
              {label}
              {choice === id && <Icon name="check" />}
            </Toggle>
          ))}
        </div>
        {unavailable && <p role="status">That destination is no longer available.</p>}
        {error && (
          <p role="alert" className="wrap-anywhere text-destructive">
            {error}
          </p>
        )}
        <DialogFooter>
          {!busy && <ObjectActionsMenu object={note} label="More actions" onAction={onClose} />}
          <Button ref={cancel} variant="outline" disabled={busy} onClick={onClose}>
            Cancel
          </Button>
          <Button disabled={!target || busy} onClick={() => void confirm()}>
            {busy ? "Working…" : target?.id === "builtin.copy-ref" ? "Copy ID" : "Route"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
