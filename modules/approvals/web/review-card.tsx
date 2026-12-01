/**
 * Approvals: the review card (kind approvals.review). A Gatecrasher review batch: each item is
 * approved or rejected on its own, and an approved item may go with edited fields. Every item
 * must be decided before the answer is sent; Approve all / Reject all decide the rest at once.
 *
 * The answer is `{status: "submitted", data: {items: [{id, outcome, edits?, note?}]}}`, with
 * only the edits that differ from the proposed values. The module checks it against what it
 * kept from Gatecrasher before anything is sent (cards.go).
 */
import { type CardProps, Icon } from "@hollis-labs/surface-page/sdk"
import { useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardFoot, CardFrame, type CardState, useCardRespond } from "@/components/ui/card-frame"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { KeyValueStrip } from "@/components/ui/key-value-strip"
import { RiskBadge } from "@/components/ui/risk-badge"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import {
  allFlags,
  assembleReview,
  countDecisions,
  type DecisionFilter,
  type FieldValue,
  fieldKind,
  filterItems,
  type ItemOutcome,
  type ItemState,
  itemEdits,
  type ReviewItem,
  rawOf,
  readItems,
  receiptText,
  setAll,
} from "./review"

const str = (v: unknown) => (typeof v === "string" ? v : "")
/** Filters show from this many items on. */
const FILTER_FROM = 6
const KNOWN_STATES: CardState[] = ["pending", "submitted", "canceled", "expired", "abandoned", "superseded", "failed"]
const clock = new Intl.DateTimeFormat(undefined, { hour: "2-digit", minute: "2-digit" })

function cardState(status?: string): CardState {
  if (!status) return "open"
  return KNOWN_STATES.includes(status as CardState) ? (status as CardState) : "unrecognized"
}

function show(v: FieldValue): string {
  if (Array.isArray(v)) return v.join(", ") || "(none)"
  if (v === null) return "(none)"
  return String(v)
}

function FieldEditor({
  item,
  state,
  disabled,
  onRaw,
  onNote,
}: {
  item: ReviewItem
  state: ItemState | undefined
  disabled: boolean
  onRaw: (key: string, raw: string | boolean) => void
  onNote: (note: string) => void
}) {
  const { invalid } = itemEdits(item, state)
  return (
    <div className="flex flex-col gap-2 rounded-md border border-border/70 bg-muted/25 p-2">
      {state?.outcome !== "approved" && (
        <p className="type-meta text-muted-foreground">Edits count only when the item is approved.</p>
      )}
      {Object.entries(item.fields).map(([key, proposed]) => {
        const raw = state?.raw?.[key] ?? rawOf(proposed)
        const kind = fieldKind(proposed)
        const id = `review-${item.id}-${key}`
        if (kind === "boolean") {
          return (
            <label key={key} htmlFor={id} className="flex items-center gap-2 type-chrome">
              <Checkbox
                id={id}
                checked={raw === true}
                disabled={disabled}
                onCheckedChange={(checked) => onRaw(key, checked === true)}
              />
              <span>{key}</span>
              <span className="type-meta text-muted-foreground">proposed {show(proposed)}</span>
            </label>
          )
        }
        return (
          <label key={key} htmlFor={id} className="flex flex-col gap-1 type-chrome">
            <span className="flex flex-wrap items-baseline gap-2">
              <span>{key}</span>
              <span className="type-meta text-muted-foreground">
                proposed {show(proposed)}
                {kind === "list" ? " · comma-separated" : ""}
              </span>
            </span>
            <Input
              id={id}
              controlSize="xs"
              type={kind === "number" ? "number" : "text"}
              value={typeof raw === "string" ? raw : String(raw)}
              disabled={disabled}
              aria-invalid={invalid.includes(key) || undefined}
              onChange={(e) => onRaw(key, e.target.value)}
            />
          </label>
        )
      })}
      <label htmlFor={`review-${item.id}-note`} className="flex flex-col gap-1 type-chrome">
        <span>Note (optional)</span>
        <Input
          id={`review-${item.id}-note`}
          controlSize="xs"
          value={state?.note ?? ""}
          maxLength={2000}
          disabled={disabled}
          onChange={(e) => onNote(e.target.value)}
        />
      </label>
    </div>
  )
}

function ItemRow({
  item,
  state,
  open,
  disabled,
  decided,
  onOutcome,
  onRaw,
  onNote,
}: {
  item: ReviewItem
  state: ItemState | undefined
  open: boolean
  disabled: boolean
  /** The outcome it was answered with, once the card is closed. */
  decided?: { outcome?: string; edited: boolean }
  onOutcome: (o: ItemOutcome | undefined) => void
  onRaw: (key: string, raw: string | boolean) => void
  onNote: (note: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [details, setDetails] = useState(false)
  const edited = Object.keys(itemEdits(item, state).edits).length > 0
  const hasFields = Object.keys(item.fields).length > 0
  const hasDetails = item.summary !== "" || item.facts.length > 0
  return (
    <li className="flex flex-col gap-1 border-b border-border/50 py-1.5 last:border-b-0" data-item={item.id}>
      <div className="flex items-center gap-1.5">
        <span className="flex min-w-0 flex-1 items-center gap-1">
          {hasDetails ? (
            <Button
              variant="ghost"
              size="icon-xs"
              aria-expanded={details}
              aria-label={details ? `Hide the details of ${item.title}` : `Show the details of ${item.title}`}
              onClick={() => setDetails((v) => !v)}
            >
              <Icon name={details ? "chevron-down" : "chevron-right"} />
            </Button>
          ) : null}
          <span className="min-w-0 truncate type-chrome text-foreground" title={item.title}>
            {item.title}
          </span>
        </span>
        {open && hasFields && (
          <Button variant="ghost" size="xs" aria-expanded={editing} onClick={() => setEditing((v) => !v)}>
            {editing ? "Done" : "Edit"}
          </Button>
        )}
        {open && (
          <ToggleGroup
            size="sm"
            variant="outline"
            spacing={0}
            value={state?.outcome ? [state.outcome] : []}
            disabled={disabled}
            onValueChange={(v: string[]) => onOutcome((v[v.length - 1] as ItemOutcome | undefined) ?? undefined)}
            aria-label={`Decision on ${item.title}`}
          >
            <ToggleGroupItem value="approved">Approve</ToggleGroupItem>
            <ToggleGroupItem value="denied">Reject</ToggleGroupItem>
          </ToggleGroup>
        )}
      </div>
      {(item.flags.length > 0 || (open ? state?.outcome : decided?.outcome)) && (
        <span className={`flex flex-wrap items-center gap-1 ${hasDetails ? "pl-7" : ""}`}>
          {open && state?.outcome && (
            <Badge size="xs" tone={state.outcome === "approved" ? "success" : "destructive"}>
              {state.outcome === "approved" ? (edited ? "approve, edited" : "approve") : "reject"}
            </Badge>
          )}
          {!open && decided?.outcome && (
            <Badge size="xs" tone={decided.outcome === "approved" ? "success" : "destructive"}>
              {decided.outcome === "approved" ? (decided.edited ? "approved, edited" : "approved") : "rejected"}
            </Badge>
          )}
          {item.flags.map((f) => (
            <Badge key={f} size="xs" tone="warning">
              {f}
            </Badge>
          ))}
        </span>
      )}
      {details && (
        <div className="flex flex-col gap-1 pl-7">
          {item.summary && <span className="type-meta text-muted-foreground">{item.summary}</span>}
          {item.facts.length > 0 && (
            <KeyValueStrip
              density="compact"
              items={item.facts.map((f, i) => ({ id: `${i}`, label: f.label, value: f.value }))}
            />
          )}
        </div>
      )}
      {open && editing && hasFields && (
        <FieldEditor item={item} state={state} disabled={disabled} onRaw={onRaw} onNote={onNote} />
      )}
    </li>
  )
}

export function ReviewCard({ card, respond }: CardProps) {
  const p = card.payload ?? {}
  const items = useMemo(() => readItems(card.payload), [card.payload])
  const flags = useMemo(() => allFlags(items), [items])
  const [states, setStates] = useState<Record<string, ItemState>>({})
  const [flag, setFlag] = useState("")
  const [decidedFilter, setDecidedFilter] = useState<DecisionFilter>("all")
  // The filters fold away by default, so a batch opens on its items.
  const [filtering, setFiltering] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [typed, setTyped] = useState("")
  const state = cardState(card.status)
  const open = state === "open" || state === "pending"
  const { disabled, working, respond: send, error, retry } = useCardRespond({ state, onRespond: (o) => respond(o) })

  const level: "low" | "medium" | "high" = card.risk === "high" || card.risk === "medium" ? card.risk : "low"
  const phrase = str(p.phrase)
  const tier = str(p.tier) || str((p.gate as Record<string, unknown> | undefined)?.tier)
  const expiresAt = Date.parse(str(p.expires) || card.expires_at || "")
  const assembled = assembleReview(items, states)
  const decidedCount = items.filter((i) => states[i.id]?.outcome).length
  const anyApproved = assembled.ok && assembled.items.some((d) => d.outcome === "approved")
  const typedOk = !phrase || typed.trim().toLowerCase() === phrase.toLowerCase()
  const shown = items.length >= FILTER_FROM ? filterItems(items, states, flag, decidedFilter) : items

  // What it was answered with, from the card's outcome.
  const answered = useMemo(() => {
    const list = (card.outcome?.data as { items?: unknown } | undefined)?.items
    const out: Record<string, { outcome?: string; edited: boolean }> = {}
    if (Array.isArray(list))
      for (const d of list as { id?: unknown; outcome?: unknown; edits?: unknown }[]) {
        if (typeof d?.id === "string")
          out[d.id] = {
            outcome: typeof d.outcome === "string" ? d.outcome : undefined,
            edited: Boolean(d.edits && typeof d.edits === "object" && Object.keys(d.edits).length > 0),
          }
      }
    return out
  }, [card.outcome])
  const counts = countDecisions(card.outcome?.data)

  const update = (id: string, f: (s: ItemState) => ItemState) =>
    setStates((prev) => ({ ...prev, [id]: f(prev[id] ?? {}) }))
  const submit = () => {
    if (!assembled.ok) return
    void send({ status: "submitted", data: { items: assembled.items } })
  }
  const invalidCount = assembled.ok ? 0 : assembled.invalid.length
  const invalidNote = invalidCount
    ? ` · fix ${invalidCount === 1 ? "an edit" : `${invalidCount} edits`} not of the field's type`
    : ""

  return (
    <CardFrame
      title={card.title || "Review"}
      tone={open ? (level === "high" ? "danger" : level === "medium" ? "warning" : "default") : "default"}
      meta={<RiskBadge size="xs" level={level} />}
      data-slot="card-approvals-review"
      footer={
        <CardFoot
          state={state}
          busy={working}
          error={error}
          onRetry={retry}
          allowOther={false}
          onRespond={(o) => respond(o)}
          expires={open && Number.isFinite(expiresAt) ? `at ${clock.format(expiresAt)}` : undefined}
          receipt={counts ? receiptText(counts) : undefined}
        >
          {confirming ? (
            <div
              className="flex w-full flex-col gap-2 rounded-md border border-destructive/40 bg-destructive/5 p-2"
              role="alertdialog"
              aria-label="Confirm a high-risk review"
            >
              <p className="type-chrome text-foreground">
                <span className="text-destructive">High risk.</span> This cannot be taken back from here.{" "}
                {assembled.ok ? receiptText(assembled.counts) : ""}?
              </p>
              {phrase && (
                <label htmlFor={`${card.id}-phrase`} className="flex flex-col gap-1 type-chrome text-muted-foreground">
                  <span>
                    Type <span className="text-foreground">{phrase}</span> to confirm.
                  </span>
                  <Input
                    id={`${card.id}-phrase`}
                    value={typed}
                    disabled={disabled}
                    autoComplete="off"
                    onChange={(e) => setTyped(e.target.value)}
                  />
                </label>
              )}
              <div className="flex justify-end gap-2">
                <Button variant="ghost" size="sm" disabled={disabled} onClick={() => setConfirming(false)}>
                  Back
                </Button>
                <Button
                  variant="destructive"
                  size="sm"
                  disabled={disabled || !typedOk || !assembled.ok}
                  onClick={submit}
                >
                  Confirm decisions
                </Button>
              </div>
            </div>
          ) : (
            <>
              <span className="mr-auto type-meta text-muted-foreground">
                {decidedCount} of {items.length} decided{invalidNote}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => setStates((s) => setAll(items, s, "approved"))}
              >
                Approve all
              </Button>
              <Button
                variant="outline"
                size="sm"
                disabled={disabled}
                onClick={() => setStates((s) => setAll(items, s, "denied"))}
              >
                Reject all
              </Button>
              <Button
                size="sm"
                variant={level === "high" && anyApproved ? "destructive" : "default"}
                disabled={disabled || !assembled.ok}
                onClick={() => (level === "high" && anyApproved ? setConfirming(true) : submit())}
              >
                {assembled.ok ? `Submit: ${receiptText(assembled.counts)}` : "Submit decisions"}
                {level === "high" && anyApproved ? "…" : ""}
              </Button>
            </>
          )}
        </CardFoot>
      }
    >
      <div className="flex flex-col gap-2 type-body">
        {str(p.summary) && <p>{str(p.summary)}</p>}
        <KeyValueStrip
          density="compact"
          items={[
            { id: "items", label: "Items", value: String(items.length) },
            ...(tier ? [{ id: "tier", label: "Tier", value: tier }] : []),
            { id: "source", label: "Source", value: str(p.source) || "?" },
            { id: "kind", label: "Kind", value: str(p.kind) || "?" },
            { id: "by", label: "Requested by", value: str(p.requested_by) || "?" },
          ]}
        />
        {open && items.length >= FILTER_FROM && (
          <div className="flex items-center justify-between gap-2">
            <span className="type-meta text-muted-foreground">
              {shown.length === items.length ? `${items.length} items` : `${shown.length} of ${items.length} shown`}
            </span>
            <Button variant="ghost" size="xs" aria-expanded={filtering} onClick={() => setFiltering((v) => !v)}>
              <Icon name="list-filter" />
              {filtering ? "Hide filters" : "Filter"}
            </Button>
          </div>
        )}
        {open && filtering && items.length >= FILTER_FROM && (
          <div className="flex flex-col gap-1.5" data-slot="review-filters">
            <ToggleGroup
              size="sm"
              spacing={0}
              value={[decidedFilter]}
              onValueChange={(v: string[]) =>
                setDecidedFilter((v[v.length - 1] as DecisionFilter | undefined) ?? "all")
              }
              aria-label="Show items by decision"
            >
              <ToggleGroupItem value="all">All</ToggleGroupItem>
              <ToggleGroupItem value="undecided">Undecided</ToggleGroupItem>
              <ToggleGroupItem value="approved">Approved</ToggleGroupItem>
              <ToggleGroupItem value="edited">Edited</ToggleGroupItem>
              <ToggleGroupItem value="denied">Rejected</ToggleGroupItem>
            </ToggleGroup>
            {flags.length > 0 && (
              <fieldset className="flex flex-wrap items-center gap-1" aria-label="Show items by flag">
                <Button size="xs" variant={flag === "" ? "secondary" : "ghost"} onClick={() => setFlag("")}>
                  Any flag
                </Button>
                {flags.map((f) => (
                  <Button key={f} size="xs" variant={flag === f ? "secondary" : "ghost"} onClick={() => setFlag(f)}>
                    {f}
                  </Button>
                ))}
              </fieldset>
            )}
          </div>
        )}
        <ul className="flex flex-col" aria-label="Items">
          {shown.map((item) => (
            <ItemRow
              key={item.id}
              item={item}
              state={states[item.id]}
              open={open}
              disabled={disabled}
              decided={answered[item.id]}
              onOutcome={(o) => update(item.id, (s) => ({ ...s, outcome: o }))}
              onRaw={(key, raw) => update(item.id, (s) => ({ ...s, raw: { ...s.raw, [key]: raw } }))}
              onNote={(note) => update(item.id, (s) => ({ ...s, note }))}
            />
          ))}
          {shown.length === 0 && <li className="py-2 type-meta text-muted-foreground">No item matches the filter.</li>}
        </ul>
      </div>
    </CardFrame>
  )
}
