/** Asked when a seat offers a choice: the provider, model and effort a new session starts with. */
import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { type Choice, defaults, effortsOf, type Runtime } from "./runtime-choice"

export function NewSessionDialog({
  name,
  runtimes,
  open,
  onOpenChange,
  onStart,
}: {
  name: string
  runtimes: Runtime[]
  open: boolean
  onOpenChange: (open: boolean) => void
  onStart: (choice: Choice) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="sm">
        <DialogHeader>
          <DialogTitle>New session with {name}</DialogTitle>
          <DialogDescription>The session keeps these for as long as it exists.</DialogDescription>
        </DialogHeader>
        {/* Mounted with the dialog, so each opening starts from the agent's defaults. */}
        <ChoiceForm
          runtimes={runtimes}
          onStart={(choice) => {
            onOpenChange(false)
            onStart(choice)
          }}
        />
      </DialogContent>
    </Dialog>
  )
}

function ChoiceForm({ runtimes, onStart }: { runtimes: Runtime[]; onStart: (choice: Choice) => void }) {
  const [choice, setChoice] = useState(() => defaults(runtimes[0]))
  const active = runtimes.find((r) => r.id === choice.runtime) ?? runtimes[0]
  return (
    <div className="flex flex-col gap-3">
      {runtimes.length > 1 && (
        <Field>
          <FieldLabel>Provider</FieldLabel>
          <div className="flex flex-wrap gap-2">
            {runtimes.map((r) => (
              <Button
                key={r.id}
                size="sm"
                variant={r.id === active.id ? "default" : "outline"}
                aria-pressed={r.id === active.id}
                onClick={() => r.id !== active.id && setChoice(defaults(r))}
              >
                {r.label}
              </Button>
            ))}
          </div>
        </Field>
      )}
      <Options
        label="Model"
        value={choice.model}
        options={active.models}
        onChange={(model) => setChoice((c) => ({ ...c, model }))}
      />
      <Options
        label="Effort"
        value={choice.effort}
        options={effortsOf(active)}
        onChange={(effort) => setChoice((c) => ({ ...c, effort }))}
      />
      <Button onClick={() => onStart(choice)}>Start</Button>
    </div>
  )
}

function Options({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value?: string
  options: string[]
  onChange: (value: string) => void
}) {
  const id = useId()
  if (!value || options.length === 0) return null
  return (
    <Field>
      <FieldLabel htmlFor={id}>{label}</FieldLabel>
      <Select value={value} onValueChange={(v) => v && onChange(v)}>
        <SelectTrigger id={id} aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {options.map((v) => (
            <SelectItem key={v} value={v}>
              {v}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </Field>
  )
}
