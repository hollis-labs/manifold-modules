/**
 * Small interactions in chat: compact inline patterns, 1-line receipts, module stubs,
 * reply chips, and Alt+1..9 / Alt+Enter keyboard answering from the composer (P10).
 *
 * Confirmed Round 2 contract (`chat_small_interactions_receipts_stubs_20261128`):
 * - Small pieces stay in the stream if they can be answered in one gesture or one line:
 *   1. Quick confirm (`confirm`: yes/no on one line, with risk badge and optional detail)
 *   2. Pick one (`choice` with <=5 options and `multiple !== true`)
 *   3. Checklist (`choice` with `multiple === true` and <=6 options)
 *   4. One field (`prompt` with `multiline !== true`)
 *   5. Action buttons (`actions` payload list of <=3 actions)
 *   6. Reference tray (`tray` / `refs` payload list of references + applicable contributed actions)
 *   7. Status line (`progress` card inline pill)
 * - Answered small pieces fold to a 1-line receipt (`✓ <label> · <choice> · just now · Change`).
 * - Too-large interactions (diff approvals, multi-field forms, large choices, Align proposals,
 *   Drafts) render as a compact stub with live status and one `"Open in Requests"` (or module)
 *   button; nothing opens by itself.
 * - Reply chips: up to 3 suggested next replies under the latest assistant message only.
 * - Composer keyboard answering: `Alt+1`..`Alt+9` and `Alt+Enter` answer the oldest unanswered
 *   small piece without leaving the composer input.
 */
import { type RefObject, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardFrame } from "@/components/ui/card-frame"
import { Checkbox } from "@/components/ui/checkbox"
import { Input } from "@/components/ui/input"
import { Kbd } from "@/components/ui/kbd"
import { RiskBadge } from "@/components/ui/risk-badge"
import { SectionLabel } from "@/components/ui/section-label"
import { Spinner } from "@/components/ui/spinner"
import { describeOutcome } from "../cards/renderers"
import { isLive, respond, type ServerCard, setOpenedFromChat } from "../cards/store"
import { CiteText } from "../cite/ui"
import { showObjectActionToast } from "../desk/ObjectActionsMenu"
import { desk } from "../desk/store"
import { Icon } from "../sdk/icon"
import { createObjectActionContext, type ObjectRef, useObjectActions } from "../sdk/objectActions"

export type SmallPieceKind = "confirm" | "pick" | "check" | "field" | "actions" | "tray" | "status" | "stub"

export interface ActiveSmallPieceHandler {
  id: string
  label: string
  triggerPrimary: () => void
  triggerOption: (index1Based: number) => void
  /** Where the piece is drawn: a composer only answers pieces in its own window (or, outside any
   * window, the agent panel's). */
  el?: () => Element | null
  /** A dangerous confirm: ⌥⏎ does not answer it. */
  danger?: boolean
}

/** The desk window an element is in (null: outside any window, the agent panel). */
function scopeOf(el: Element | null | undefined): Element | null {
  return el?.closest("[data-window]") ?? null
}

/** The piece a composer's shortcut answers: the first live one drawn in the same window. */
function handlerFor(target: EventTarget | null): ActiveSmallPieceHandler | null {
  const scope = target instanceof Element ? scopeOf(target) : null
  for (const h of activeHandlers.values()) {
    const el = h.el?.()
    if (el && scopeOf(el) === scope) return h
  }
  return null
}

/** Whether Alt+digit was meant as the shortcut: the key gives the digit, or a symbol outside
 * ASCII (macOS US: ⌥1 is ¡). On layouts where Alt+digit types code characters ([ ] { } | …),
 * those are typed, not taken. */
function altDigit(e: { key: string; code?: string }): number | null {
  const m = (e.code ?? "").match(/^Digit([1-9])$/)
  if (/^[1-9]$/.test(e.key)) return Number(e.key)
  if (!m) return null
  const printableAscii = e.key.length === 1 && e.key.charCodeAt(0) >= 0x20 && e.key.charCodeAt(0) < 0x7f
  return printableAscii ? null : Number(m[1])
}

const activeHandlers = new Map<symbol, ActiveSmallPieceHandler>()
let handlerVersion = 0
const handlerSubs = new Set<() => void>()
function emitHandlers() {
  handlerVersion++
  for (const fn of handlerSubs) fn()
}

export function registerSmallPieceHandler(handler: ActiveSmallPieceHandler): () => void {
  const registration = Symbol(handler.id)
  activeHandlers.set(registration, handler)
  emitHandlers()
  return () => {
    if (activeHandlers.delete(registration)) emitHandlers()
  }
}

export function useCurrentSmallPiece(): ActiveSmallPieceHandler | null {
  return useSyncExternalStore(
    (fn) => {
      handlerSubs.add(fn)
      return () => handlerSubs.delete(fn)
    },
    () => {
      void handlerVersion
      const first = activeHandlers.values().next()
      return first.done ? null : first.value
    },
  )
}

/** Handle Alt+Enter and Alt+1..9 inside a chat composer without moving focus. */
export function handleComposerSmallPieceShortcut(e: {
  altKey: boolean
  metaKey: boolean
  ctrlKey: boolean
  key: string
  code?: string
  currentTarget?: EventTarget | null
  target?: EventTarget | null
  preventDefault: () => void
}): boolean {
  if (!e.altKey || e.metaKey || e.ctrlKey) return false
  const cur = handlerFor(e.currentTarget ?? e.target ?? null)
  if (!cur) return false
  if (e.key === "Enter") {
    if (cur.danger) return false
    e.preventDefault()
    cur.triggerPrimary()
    return true
  }
  const n = altDigit(e)
  if (n !== null) {
    if (cur.danger) return false
    e.preventDefault()
    cur.triggerOption(n)
    return true
  }
  return false
}

/** Classify whether a card is a small inline piece or a module stub. */
export function classifyCardPiece(card: ServerCard): SmallPieceKind {
  const p = card.payload ?? {}
  if (card.kind === "progress") return "status"
  if (Array.isArray(p.refs) && p.refs.length > 0 && !p.question && !Array.isArray(p.options)) {
    return "tray"
  }
  if (Array.isArray(p.actions) && p.actions.length > 0 && p.actions.length <= 3 && !p.question) {
    return "actions"
  }
  if (card.kind === "confirm") return "confirm"
  if (card.kind === "prompt" && p.multiline !== true) return "field"
  if (card.kind === "choice") {
    const opts = Array.isArray(p.options) ? p.options : []
    if (p.multiple === true && opts.length > 0 && opts.length <= 6) return "check"
    if (p.multiple !== true && opts.length > 0 && opts.length <= 5) return "pick"
  }
  return "stub"
}

export function pieceLabelFor(kind: SmallPieceKind, cardKind?: string): string {
  switch (kind) {
    case "confirm":
      return "Quick confirm"
    case "pick":
      return "Pick one"
    case "check":
      return "Checklist"
    case "field":
      return "One field"
    case "actions":
      return "Action buttons"
    case "tray":
      return "Reference tray"
    case "status":
      return "Status line"
    default:
      if (cardKind === "align" || cardKind === "proposal" || cardKind === "align.proposal") return "Proposal"
      if (cardKind === "approval" || cardKind === "approvals.secret" || cardKind === "plan") return "Approval"
      return "Request"
  }
}

/**
 * Renders a live or answered card inside the chat stream as either:
 * - A compact small piece (confirm, pick-one, checklist, one field, action buttons, reference tray, status line)
 * - A 1-line receipt once the answer is accepted by the server
 * - A module stub with live status and "Open in Requests" when the interaction is too large for the stream
 */
export function ChatInlineCardPiece({ card }: { card: ServerCard }) {
  // A box-less wrapper: it places the piece in the DOM, so a composer's shortcut answers only
  // pieces in its own window.
  const root = useRef<HTMLDivElement>(null)
  return (
    <div ref={root} className="contents" data-card-piece={card.id}>
      <InlineCardPiece card={card} root={root} />
    </div>
  )
}

/** A reference collection exposes metadata; modules own any inline batch actions. */
function ReferenceTrayActions({ obj }: { obj: ObjectRef }) {
  const actions = useObjectActions(obj, { excludeBuiltins: true })
  return actions
    .filter((action) => action.run)
    .map((action) => (
      <Button
        key={action.id}
        type="button"
        size="xs"
        variant="ghost"
        className=" gap-1  "
        onClick={() => {
          void Promise.resolve()
            .then(() => action.run?.(obj, createObjectActionContext(showObjectActionToast)))
            .catch((error) =>
              showObjectActionToast(error instanceof Error ? error.message : "Could not complete action."),
            )
        }}
      >
        <Icon name={action.icon || "ellipsis"} size={12} />
        {action.label}
      </Button>
    ))
}

function InlineCardPiece({ card, root }: { card: ServerCard; root: RefObject<HTMLDivElement | null> }) {
  const pieceKind = classifyCardPiece(card)
  const label = pieceLabelFor(pieceKind, card.kind)
  const live = isLive(card)
  const p = (card.payload ?? {}) as Record<string, unknown>

  const [localAnswer, setLocalAnswer] = useState<string | null>(null)
  const [localStatus, setLocalStatus] = useState("")
  const [checkedIndices, setCheckedIndices] = useState<number[]>([0])
  const [fieldValue, setFieldValue] = useState<string>(() =>
    typeof p.default_value === "string" ? p.default_value : typeof p.value === "string" ? p.value : "",
  )
  const [busy, setBusy] = useState(false)
  const sending = useRef(false)

  const current = useCurrentSmallPiece()
  const isCurrentWaiting = Boolean(live && !localAnswer && current?.id === card.id)

  const options = Array.isArray(p.options)
    ? (p.options as { id?: string; label?: string }[]).map((o, i) => ({
        id: o.id ?? o.label ?? String(i),
        label: o.label ?? o.id ?? String(i),
      }))
    : []

  const actionsList = Array.isArray(p.actions)
    ? (p.actions as { id?: string; label?: string }[]).map((a, i) => ({
        id: a.id ?? a.label ?? String(i),
        label: a.label ?? a.id ?? String(i),
      }))
    : []

  const submitAnswer = async (displayValue: string, outcome: Parameters<typeof respond>[1]) => {
    if (sending.current) return
    sending.current = true
    setBusy(true)
    try {
      await respond(card.id, outcome)
      setLocalStatus(outcome.status)
      setLocalAnswer(displayValue)
      showObjectActionToast(`Sent to ${card.agent || "agent"} · ${displayValue}`)
    } catch (error) {
      showObjectActionToast(error instanceof Error ? error.message : "Could not send answer. Try again.")
    } finally {
      sending.current = false
      setBusy(false)
    }
  }

  const handlerRef = useRef<ActiveSmallPieceHandler | null>(null)
  handlerRef.current = {
    id: card.id,
    label,
    el: () => root.current,
    danger: pieceKind === "confirm" && p.danger === true,
    triggerPrimary: () => {
      if (pieceKind === "confirm") {
        const yesLabel = typeof p.confirm_label === "string" ? p.confirm_label : "Yes"
        void submitAnswer(yesLabel, {
          status: "submitted",
          answers: [{ questionId: "confirm", value: true }],
        })
      } else if (pieceKind === "pick" && options[0]) {
        void submitAnswer(options[0].label, {
          status: "submitted",
          answers: [{ questionId: "choice", value: options[0].id }],
        })
      } else if (pieceKind === "check") {
        const picked = checkedIndices.map((i) => options[i]).filter(Boolean)
        const text = picked.map((o) => o.label).join(", ") || "none"
        void submitAnswer(text, {
          status: "submitted",
          answers: [{ questionId: "choice", value: picked.map((o) => o.id) }],
        })
      } else if (pieceKind === "field") {
        const val = fieldValue.trim()
        if (val) {
          void submitAnswer(val, {
            status: "submitted",
            answers: [{ questionId: "answer", value: val }],
          })
        }
      } else if (pieceKind === "actions" && actionsList[0]) {
        void submitAnswer(actionsList[0].label, {
          status: "submitted",
          answers: [{ questionId: "action", value: actionsList[0].id }],
        })
      }
    },
    triggerOption: (n: number) => {
      if (pieceKind === "confirm") {
        const yesLabel = typeof p.confirm_label === "string" ? p.confirm_label : "Yes"
        const noLabel = typeof p.cancel_label === "string" ? p.cancel_label : "No"
        if (n !== 1 && n !== 2) return
        const isYes = n === 1
        void submitAnswer(isYes ? yesLabel : noLabel, {
          status: isYes ? "submitted" : "canceled",
        })
      } else if (pieceKind === "pick" && options[n - 1]) {
        const opt = options[n - 1]
        void submitAnswer(opt.label, {
          status: "submitted",
          answers: [{ questionId: "choice", value: opt.id }],
        })
      } else if (pieceKind === "check" && options[n - 1]) {
        const idx = n - 1
        setCheckedIndices((prev) => (prev.includes(idx) ? prev.filter((x) => x !== idx) : [...prev, idx].sort()))
      } else if (pieceKind === "actions" && actionsList[n - 1]) {
        const act = actionsList[n - 1]
        void submitAnswer(act.label, {
          status: "submitted",
          answers: [{ questionId: "action", value: act.id }],
        })
      }
    },
  }
  useEffect(() => {
    if (!live || localAnswer || busy || !["confirm", "pick", "check", "field", "actions"].includes(pieceKind)) return
    return registerSmallPieceHandler({
      id: card.id,
      label,
      el: () => root.current,
      danger: pieceKind === "confirm" && p.danger === true,
      triggerPrimary: () => handlerRef.current?.triggerPrimary(),
      triggerOption: (n) => handlerRef.current?.triggerOption(n),
    })
  }, [live, localAnswer, busy, pieceKind, card.id, label, root, p.danger])

  // 1. Status line pill
  if (pieceKind === "status") {
    const isDone = card.status || p.status === "done"
    const value = typeof p.value === "number" ? p.value : undefined
    const max = typeof p.max === "number" ? p.max : undefined
    return (
      <div
        data-slot="chat-status-pill"
        className="my-1 inline-flex items-center gap-2 self-start rounded-xs border border-border/70 bg-muted/60 px-2.5 py-1 type-chrome"
      >
        {isDone ? <span className="text-success">✓</span> : <Spinner className="size-3 text-primary" />}
        <span>
          {card.title || (typeof p.label === "string" ? p.label : "Working")}
          {value !== undefined && max !== undefined ? ` · ${value} of ${max}` : ""}
        </span>
      </div>
    )
  }

  // 2. Reference tray
  if (pieceKind === "tray") {
    const refs = (Array.isArray(p.refs) ? p.refs : []).filter((r): r is string => typeof r === "string")
    return (
      <div
        data-slot="chat-piece-tray"
        className="my-1 flex flex-col gap-1.5 border-l-2 border-border pl-2.5 type-chrome"
      >
        <div>
          <SectionLabel>Reference tray</SectionLabel>
        </div>
        <div className="flex flex-wrap items-center gap-1.5">
          {refs.map((r) => (
            <span key={r} className="inline-flex items-center">
              <CiteText text={r} />
            </span>
          ))}
          <ReferenceTrayActions
            obj={{ kind: "surface.reference-tray", id: card.id, title: card.title || "Reference tray", meta: { refs } }}
          />
        </div>
      </div>
    )
  }

  // 3. Module stub (for large cards: diff approvals, multi-field forms, proposals, plans)
  if (pieceKind === "stub") {
    const isApproval =
      card.kind === "approval" ||
      card.kind === "approvals.secret" ||
      card.kind === "plan" ||
      (card.subject ?? "").startsWith("mcp:")
    const isProposal = card.kind === "align" || card.kind === "proposal" || card.kind === "align.proposal"
    const icon = isProposal ? "git-pull-request-arrow" : isApproval ? "shield-check" : "file-text"
    const toneCls = isProposal
      ? "bg-chart-2/15 text-chart-2"
      : isApproval
        ? "bg-primary/15 text-primary"
        : "bg-chart-3/15 text-chart-3"
    const outcome = !live ? describeOutcome(card) || (card.status === "submitted" ? "Answered" : card.status) : null
    const openTarget = () => {
      setOpenedFromChat(true)
      void desk.open("surface.requests", { args: { from_chat: true, card: card.id } })
    }
    return (
      <div
        data-slot="chat-module-stub"
        className="my-1 flex items-center gap-2.5 rounded-md border border-border bg-background/90 px-2.5 py-2 type-chrome"
      >
        <span className={`grid size-6.5 shrink-0 place-items-center rounded-sm ${toneCls}`}>
          <Icon name={icon} size={14} />
        </span>
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="truncate font-semibold text-foreground">
            {card.title || (typeof p.question === "string" ? p.question : "Request")}
          </span>
          <span className="truncate type-label text-muted-foreground">
            {label}
            {card.risk ? ` · ${card.risk} risk` : ""}
            {typeof p.summary === "string" ? ` · ${p.summary}` : ""}
          </span>
        </div>
        <Badge size="xs" tone={outcome ? (card.status === "submitted" ? "success" : "neutral") : "attention"}>
          {outcome || "waiting on you"}
        </Badge>
        <Button type="button" size="xs" variant="outline" className=" shrink-0" onClick={openTarget}>
          Open in Requests
        </Button>
      </div>
    )
  }

  // 4. Answered small piece -> 1-line receipt (Contract Rule 15)
  const recordedAnswer = localAnswer || (!live ? describeOutcome(card) || card.status || "Answered" : null)
  if (recordedAnswer) {
    const submitted = (localStatus || card.status) === "submitted"
    return (
      <div
        data-slot="chat-piece-receipt"
        className={`my-1 flex min-h-5.5 flex-wrap items-center gap-x-2 gap-y-0.5 border-l-2 pl-2.5 text-muted-foreground type-chrome ${submitted ? "border-success/60" : "border-border"}`}
      >
        <span className={submitted ? "text-success" : "text-muted-foreground"}>{submitted ? "✓" : "—"}</span>
        <span>{label}</span>
        <span>·</span>
        <strong className="font-medium text-foreground">{recordedAnswer}</strong>
      </div>
    )
  }

  // 5. Active small piece in the stream
  const questionText =
    card.title || (typeof p.question === "string" ? p.question : typeof p.body === "string" ? p.body : "")

  return (
    <div
      data-slot="chat-small-piece"
      data-current={isCurrentWaiting || undefined}
      className={`my-1 flex flex-col gap-1.5 border-l-2 pl-2.5 type-chrome ${
        isCurrentWaiting ? "border-chart-3" : "border-border"
      }`}
    >
      <CardFrame density="inline" title={questionText || undefined} tone={isCurrentWaiting ? "warning" : "default"}>
        <div
          className={`flex items-center gap-1.5 type-label uppercase ${
            isCurrentWaiting ? "text-chart-3" : "text-muted-foreground"
          }`}
        >
          <span>{label}</span>
          {isCurrentWaiting && <span>· answer with ⌥ keys</span>}
        </div>

        {pieceKind === "confirm" && (
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button"
              size="xs"
              disabled={busy}
              onClick={() => {
                const yesLabel = typeof p.confirm_label === "string" ? p.confirm_label : "Yes"
                void submitAnswer(yesLabel, {
                  status: "submitted",
                  answers: [{ questionId: "confirm", value: true }],
                })
              }}
            >
              {typeof p.confirm_label === "string" ? p.confirm_label : "Yes"}
              <Kbd size="xs" className="ml-1 ">
                ⌥⏎
              </Kbd>
            </Button>
            <Button
              type="button"
              size="xs"
              variant="outline"
              disabled={busy}
              onClick={() => {
                const noLabel = typeof p.cancel_label === "string" ? p.cancel_label : "No"
                void submitAnswer(noLabel, {
                  status: "canceled",
                })
              }}
            >
              {typeof p.cancel_label === "string" ? p.cancel_label : "No"}
              <Kbd size="xs" className="ml-1 ">
                ⌥2
              </Kbd>
            </Button>
            {card.risk && (
              <RiskBadge size="xs" level={card.risk === "high" ? "high" : card.risk === "medium" ? "medium" : "low"} />
            )}
            {typeof p.detail === "string" && <span className="type-label text-muted-foreground">{p.detail}</span>}
          </div>
        )}

        {pieceKind === "pick" && (
          <div className="flex flex-wrap items-center gap-1.5">
            {options.map((opt, idx) => (
              <Button
                key={opt.id}
                type="button"
                size="xs"
                variant={idx === 0 ? "default" : "outline"}
                disabled={busy}
                onClick={() =>
                  void submitAnswer(opt.label, {
                    status: "submitted",
                    answers: [{ questionId: "choice", value: opt.id }],
                  })
                }
              >
                {opt.label}
                <Kbd size="xs" className="ml-1 ">
                  ⌥{idx + 1}
                </Kbd>
              </Button>
            ))}
          </div>
        )}

        {pieceKind === "check" && (
          <div className="flex flex-col gap-1.5">
            <div className="flex flex-col gap-1">
              {options.map((opt, idx) => {
                const checked = checkedIndices.includes(idx)
                return (
                  <div
                    key={opt.id}
                    className="flex cursor-pointer items-center gap-2 py-0.5 type-chrome"
                    onClick={() =>
                      setCheckedIndices((prev) =>
                        prev.includes(idx) ? prev.filter((x) => x !== idx) : [...prev, idx].sort(),
                      )
                    }
                  >
                    <Checkbox checked={checked} aria-label={opt.label} />
                    <span>{opt.label}</span>
                  </div>
                )
              })}
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                type="button"
                size="xs"
                disabled={busy}
                onClick={() => {
                  const picked = checkedIndices.map((i) => options[i]).filter(Boolean)
                  const text = picked.map((o) => o.label).join(", ") || "none"
                  void submitAnswer(text, {
                    status: "submitted",
                    answers: [{ questionId: "choice", value: picked.map((o) => o.id) }],
                  })
                }}
              >
                Send {checkedIndices.length} of {options.length}
                <Kbd size="xs" className="ml-1 ">
                  ⌥⏎
                </Kbd>
              </Button>
            </div>
          </div>
        )}

        {pieceKind === "field" && (
          <form
            className="flex flex-wrap items-center gap-1.5"
            onSubmit={(e) => {
              e.preventDefault()
              if (!fieldValue.trim()) return
              void submitAnswer(fieldValue.trim(), {
                status: "submitted",
                answers: [{ questionId: "answer", value: fieldValue.trim() }],
              })
            }}
          >
            <Input
              controlSize="xs"
              value={fieldValue}
              onChange={(e) => setFieldValue(e.target.value)}
              placeholder={typeof p.placeholder === "string" ? p.placeholder : "Value…"}
              className=" w-44 "
              aria-label={questionText || "Value"}
            />
            <Button type="submit" size="xs" disabled={busy || !fieldValue.trim()}>
              Send
              <Kbd size="xs" className="ml-1 ">
                ⌥⏎
              </Kbd>
            </Button>
          </form>
        )}

        {pieceKind === "actions" && (
          <div className="flex flex-wrap items-center gap-1.5">
            {actionsList.map((act, idx) => (
              <Button
                key={act.id}
                type="button"
                size="xs"
                variant="outline"
                disabled={busy}
                onClick={() =>
                  void submitAnswer(act.label, {
                    status: "submitted",
                    answers: [{ questionId: "action", value: act.id }],
                  })
                }
              >
                {act.label}
                <Kbd size="xs" className="ml-1 ">
                  ⌥{idx + 1}
                </Kbd>
              </Button>
            ))}
          </div>
        )}
      </CardFrame>
    </div>
  )
}

/**
 * Extracts up to 3 suggested reply chips from an assistant message's trailing `[reply: ...]`
 * directives or a question ending, and strips any `[reply: ...]` directives from the displayed text.
 */
export function extractReplyChips(
  rawText: string,
  isLatestMessage: boolean,
): {
  cleanText: string
  chips: string[]
} {
  const explicitChips: string[] = []
  const cleanText = rawText
    .replace(/\[reply:\s*([^\]]+)\]/gi, (_, label: string) => {
      const trimmed = label.trim()
      if (trimmed && explicitChips.length < 3) explicitChips.push(trimmed)
      return ""
    })
    .trimEnd()

  if (!isLatestMessage) {
    return { cleanText, chips: [] }
  }
  if (explicitChips.length > 0) {
    return { cleanText, chips: explicitChips.slice(0, 3) }
  }
  return { cleanText, chips: [] }
}

/**
 * Renders up to 3 reply chips under the latest assistant message (Contract Rule 15).
 */
export function ReplyChipsRow({ chips, onSelectChip }: { chips: string[]; onSelectChip?: (chip: string) => void }) {
  const [used, setUsed] = useState(false)
  if (used || chips.length === 0 || !onSelectChip) return null
  return (
    <fieldset aria-label="Suggested replies" className="mt-1 flex flex-wrap items-center gap-1.5 border-0 p-0">
      {chips.slice(0, 3).map((chip) => (
        <Button
          key={chip}
          type="button"
          size="xs"
          variant="outline"
          className=" rounded-full  text-muted-foreground hover:border-chart-2/50 hover:text-foreground"
          onClick={() => {
            setUsed(true)
            onSelectChip(chip)
          }}
        >
          {chip}
        </Button>
      ))}
    </fieldset>
  )
}
