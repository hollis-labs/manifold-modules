import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useEffect, useId, useState } from "react"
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
import { Input } from "@/components/ui/input"
import { MessageNotice } from "@/components/ui/message"
import { SectionLabel } from "@/components/ui/section-label"
import { localAgents } from "./sources"

interface Options {
  models: { model: string; label: string }[]
  restart: boolean
}

export function LocalSetup({ api }: { api: ModuleAPI }) {
  const field = useId()
  const [options, setOptions] = useState<Options>()
  const [open, setOpen] = useState(false)
  const [name, setName] = useState("")
  const [model, setModel] = useState("")
  const [busy, setBusy] = useState(false)
  const [installed, setInstalled] = useState(false)
  const [note, setNote] = useState("")
  const [error, setError] = useState("")
  useEffect(() => {
    const controller = new AbortController()
    void api
      .get<Options>("local", { signal: controller.signal })
      .then((o) => {
        if (o.models.length && !controller.signal.aborted) {
          setOptions(o)
          setModel(o.models[0].model)
        }
      })
      .catch(() => {})
    return () => controller.abort()
  }, [api])
  if (!options) return null
  const { restart, models } = options
  const create = async () => {
    setError("")
    setBusy(true)
    setNote("Checking the model with a short test message. A cold start can take up to 90 seconds.")
    try {
      const result = await api.post<{ id: string; restart: boolean }>("local", { name: name.trim(), model, restart })
      setInstalled(true)
      if (!result.restart) {
        setNote("Installed. Close and reopen this app to start chatting.")
        return
      }
      setNote("Installed. Waiting for the app to restart…")
      for (let i = 0; i < 35; i++) {
        await new Promise((resolve) => setTimeout(resolve, 1000))
        try {
          const r = await fetch(localAgents, {
            credentials: "same-origin",
            cache: "no-store",
            signal: AbortSignal.timeout(2000),
          })
          if (!r.ok) continue
          const data = (await r.json()) as { seats: { seat: string; sessions?: unknown[] }[] }
          if (data.seats.some((s) => s.seat === result.id && s.sessions?.length)) {
            window.location.reload()
            return
          }
        } catch {
          /* The service is restarting. */
        }
      }
      setNote("Saved. The new agent has not started yet. Refresh to check again.")
    } catch (err) {
      setNote("")
      setError(
        err instanceof Error && "status" in err
          ? err.message
          : "Could not confirm installation. Refresh before retrying.",
      )
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="flex flex-col gap-2 px-2 py-1">
      <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
        <Icon name="plus" />
        {installed ? "Installation status" : "Create local agent"}
      </Button>
      <Dialog
        open={open}
        onOpenChange={(v) => {
          if (!busy) setOpen(v)
        }}
      >
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Create a local agent</DialogTitle>
            <DialogDescription>
              The agent runs on the machine hosting this app. It stays local unless you choose to share it.
            </DialogDescription>
          </DialogHeader>
          <Field>
            <FieldLabel htmlFor={field}>Agent name</FieldLabel>
            <Input
              id={field}
              placeholder="Scout"
              maxLength={40}
              value={name}
              onChange={(e) => setName(e.target.value)}
              disabled={busy || installed}
            />
            <p className="type-meta text-muted-foreground">
              Start with a letter. Use letters, numbers, underscores or hyphens.
            </p>
          </Field>
          <SectionLabel>Model for this app and its first agent</SectionLabel>
          <div className="flex flex-wrap gap-2">
            {models.map((m) => (
              <Button
                key={m.model}
                size="sm"
                aria-pressed={model === m.model}
                variant={model === m.model ? "default" : "outline"}
                disabled={busy || installed}
                onClick={() => setModel(m.model)}
              >
                {m.label}
              </Button>
            ))}
          </div>
          <p className="type-body">
            The assistant uses this app’s tools and approval rules. Setup sends a test prompt to the selected model.{" "}
            {restart ? "The app will restart briefly. Save any open work first." : "Reopen the app after installation."}
          </p>
          {note && <MessageNotice tone="quiet">{note}</MessageNotice>}
          {error && <MessageNotice tone="error">{error}</MessageNotice>}
          <DialogFooter>
            <Button variant="outline" disabled={busy} onClick={() => setOpen(false)}>
              {installed ? "Close" : "Cancel"}
            </Button>
            {!installed && (
              <Button
                disabled={busy || !model || !/^[a-zA-Z][a-zA-Z0-9_-]{0,39}$/.test(name.trim())}
                onClick={() => void create()}
              >
                {restart ? "Create and restart" : "Create agent"}
              </Button>
            )}
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  )
}
