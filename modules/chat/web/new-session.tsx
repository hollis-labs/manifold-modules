/** The choice beside a seat's "+": the provider, model and effort a new session starts with. */
import { Icon } from "@hollis-labs/surface-page/sdk"
import { useId, useState } from "react"
import { Button } from "@/components/ui/button"
import { Field, FieldLabel } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { type Choice, defaults, effortsOf, type Runtime } from "./runtime-choice"

export function NewSessionOptions({
  name,
  runtimes,
  disabled,
  onOpen,
}: {
  name: string
  runtimes: Runtime[]
  disabled: boolean
  onOpen: (choice: Choice) => void
}) {
  const [open, setOpen] = useState(false)
  const [choice, setChoice] = useState(() => defaults(runtimes[0]))
  const active = runtimes.find((r) => r.id === choice.runtime) ?? runtimes[0]
  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        if (next) setChoice(defaults(runtimes[0]))
        setOpen(next)
      }}
    >
      <PopoverTrigger
        render={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            disabled={disabled}
            label={`Choose the model for a new session with ${name}`}
            icon={<Icon name="chevron-down" size={12} />}
          />
        }
      />
      <PopoverContent align="end" className="flex w-64 flex-col gap-3">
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
        <Button
          size="sm"
          disabled={disabled}
          onClick={() => {
            setOpen(false)
            onOpen(choice)
          }}
        >
          New session
        </Button>
      </PopoverContent>
    </Popover>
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
