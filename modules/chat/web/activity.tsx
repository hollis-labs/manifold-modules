/**
 * The agent's work, out of the thread (01-agent-chat design, G15).
 * Tool calls (except card_ask, which the owner answers) and reasoning fold into one quiet
 * Activity chip pinned above the composer (beside any attached context chips). Clicking it
 * opens a floating OverlayPanel anchored to the chat pane's OverlayRegion (content-height,
 * raised edge, no scrim, bottom sheet <480px) drawn with the shared Timeline spine and
 * full-row clickable CardWell detail blocks.
 */
import {
  type ChatItem,
  type ChatState,
  type ConversationStore,
  formatClock,
  useChat,
  useChatItem,
} from "@hollis-labs/surface-chat"
import { baseToolName, describeToolCall, Icon } from "@hollis-labs/surface-page/sdk"
import { type DragEvent, memo, type ReactNode, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CodeOutput } from "@/components/ui/code-output"
import { IconButton } from "@/components/ui/icon-button"
import { Markdown } from "@/components/ui/markdown"
import {
  OverlayPanel,
  OverlayPanelBody,
  OverlayPanelContent,
  OverlayPanelHeader,
  OverlayPanelTitle,
} from "@/components/ui/overlay-panel"
import { Spinner } from "@/components/ui/spinner"
import { Timeline, TimelineGroup, TimelineItem } from "@/components/ui/timeline"

export interface ContextChip {
  id: string
  kind: string
  kindLabel: string
  label: string
  ref: string
  icon: string
}

/** Folded out of the thread: reasoning, and every tool call but a question for the owner. */
export function isFolded(item: ChatItem | undefined): boolean {
  if (!item) return false
  if (item.kind === "thinking") return true
  return item.kind === "tool" && baseToolName(item.name) !== "card_ask"
}

function asRecord(v: unknown): Record<string, unknown> {
  if (!v || typeof v !== "object" || Array.isArray(v)) return {}
  const obj = v as Record<string, unknown>
  if (obj.input && typeof obj.input === "object" && !Array.isArray(obj.input)) {
    return obj.input as Record<string, unknown>
  }
  return obj
}

function strOf(obj: Record<string, unknown>, ...keys: string[]): string {
  for (const k of keys) {
    const v = obj[k]
    if (typeof v === "string" && v.trim()) return v.trim()
  }
  return ""
}

function basename(path: string): string {
  const clean = path.replace(/\/+$/, "")
  const parts = clean.split("/")
  return parts[parts.length - 1] || clean
}

function prettifyNoteName(path: string): string {
  const base = basename(path).replace(/\.(md|txt|mdx)$/i, "")
  if (!base) return path
  const spaced = base.replace(/[-_]+/g, " ").trim()
  return spaced ? spaced[0].toUpperCase() + spaced.slice(1) : base
}

/** One line for a step (plain text, used for the compact Activity trigger chip). */
export function describeStep(item: ChatItem): { icon: string; text: string } {
  if (item.kind === "thinking") {
    const first = item.text.trim().split("\n")[0] ?? ""
    return { icon: "brain", text: first ? `Thinking: ${first}` : "Thinking…" }
  }
  if (item.kind === "tool") {
    const base = baseToolName(item.name).toLowerCase()
    const input = asRecord(item.input)
    if (
      base.includes("exec") ||
      base === "bash" ||
      base === "shell" ||
      base === "run_command" ||
      base.includes("bash") ||
      base.includes("shell")
    ) {
      return { icon: "terminal", text: "Ran shell" }
    }
    if (base.includes("read")) {
      const path = strOf(input, "path", "file", "target", "note")
      const isNote = base.includes("note") || /(?:^|\/)notes?\//i.test(path)
      return {
        icon: "file-text",
        text: path ? `Read ${isNote ? prettifyNoteName(path) : basename(path)}` : isNote ? "Read note" : "Read file",
      }
    }
    if (base.includes("grep") || base.includes("search") || base.includes("find")) {
      const q = strOf(input, "query", "pattern", "q", "text")
      return { icon: "search", text: q ? `Searched for ${q}` : "Searched repo" }
    }
    if (base.includes("edit") || base.includes("write") || base.includes("replace")) {
      const path = strOf(input, "path", "file", "target")
      return { icon: "pencil", text: path ? `Edited ${basename(path)}` : "Edited file" }
    }
    const d = describeToolCall(baseToolName(item.name), input)
    const summary = d.summary || item.name
    return { icon: d.icon || "wrench", text: d.detail ? `${summary} · ${d.detail}` : summary }
  }
  return { icon: "dot", text: "" }
}

/** Rich step sentence matching 01-agent-chat: inline ref chips, code spans, diff stats, and error facts. */
function describeRichStep(item: Extract<ChatItem, { kind: "tool" }>): {
  icon: string
  sentence: ReactNode
  exitLabel?: string
} {
  const base = baseToolName(item.name).toLowerCase()
  const input = asRecord(item.input)
  const result = item.result ?? ""
  const isError = item.status === "error"

  // Read file / read note
  if (base.includes("read")) {
    const path = strOf(input, "path", "file", "target", "note")
    const isNote = base.includes("note") || /(?:^|\/)notes?\//i.test(path)
    const label = path ? (isNote ? prettifyNoteName(path) : basename(path)) : ""
    return {
      icon: "file-text",
      sentence: (
        <>
          <span>{isNote ? "Read the note" : "Read the file"}</span>
          {label && (
            <span
              data-slot="step-ref-chip"
              className="inline-flex items-center gap-1 rounded-sm border border-border bg-muted/50 px-1 type-label text-foreground"
            >
              <Icon name="file-text" size={11} className="shrink-0 text-muted-foreground" />
              <span>{label}</span>
            </span>
          )}
        </>
      ),
    }
  }

  // Search / grep
  if (base.includes("grep") || base.includes("search") || base.includes("find")) {
    const query = strOf(input, "query", "pattern", "q", "text")
    const matchCount = result.match(/(\d+\s+match(?:es)?)/i)?.[1]
    return {
      icon: "search",
      sentence: (
        <>
          <span className="line-clamp-2">
            {query ? (
              <>
                Searched for <code className="type-identifier text-foreground">{query}</code>
              </>
            ) : (
              describeStep(item).text
            )}
          </span>
          {matchCount && (
            <span className="basis-full type-label text-muted-foreground @[340px]/timeline:basis-auto">
              <span aria-hidden="true" className="hidden @[340px]/timeline:inline">
                ·{" "}
              </span>
              {matchCount}
            </span>
          )}
        </>
      ),
    }
  }

  // Edit / write
  if (base.includes("edit") || base.includes("write") || base.includes("replace")) {
    const path = strOf(input, "path", "file", "target")
    const file = path ? basename(path) : ""
    const moreMatch = result.match(/\band\s+(\d+\s+more\s+files?)/i)?.[1]
    const diffMatch = result.match(/\(\+(\d+)\s+[-−](\d+)\)/) ?? result.match(/\+(\d+)\s+[-−](\d+)/)
    return {
      icon: "pencil",
      sentence: (
        <>
          <span>
            {file ? (
              <>
                Edited <code className="type-identifier text-foreground">{file}</code>
              </>
            ) : (
              describeStep(item).text
            )}
            {moreMatch ? ` and ${moreMatch}` : ""}
          </span>
          {diffMatch && (
            <span className="inline-flex basis-full items-baseline gap-1 type-identifier type-label tabular-nums @[340px]/timeline:basis-auto">
              <span aria-hidden="true" className="hidden text-muted-foreground @[340px]/timeline:inline">
                ·
              </span>
              <span className="text-success">+{diffMatch[1]}</span>
              <span className="text-destructive">−{diffMatch[2]}</span>
            </span>
          )}
        </>
      ),
    }
  }

  // Shell / command
  if (
    base === "bash" ||
    base === "shell" ||
    base === "run_command" ||
    base.includes("bash") ||
    base.includes("shell") ||
    base.includes("exec")
  ) {
    const cmd = strOf(input, "command", "cmd")
    const failCount = result.match(/(\d+\s+failed)/i)?.[1]
    const exitMatch = result.match(/exit(?:\s+code)?\s+(\d+)/i)?.[1]
    return {
      icon: "terminal",
      sentence: (
        <>
          <span className="line-clamp-2">
            {cmd ? (
              <>
                Ran <code className="type-identifier text-foreground">{cmd}</code>
              </>
            ) : (
              describeStep(item).text
            )}
          </span>
          {isError && (
            <span className="basis-full type-label text-destructive @[340px]/timeline:basis-auto">
              <span aria-hidden="true" className="hidden @[340px]/timeline:inline">
                ·{" "}
              </span>
              {failCount || "failed"}
            </span>
          )}
        </>
      ),
      exitLabel: isError ? (exitMatch ? `exit ${exitMatch}` : "failed") : undefined,
    }
  }

  const d = describeToolCall(baseToolName(item.name), input)
  return {
    icon: d.icon || "wrench",
    sentence: (
      <>
        <span className={isError ? "text-destructive" : "text-foreground"}>{d.summary || item.name}</span>
        {d.detail && <span className="type-label text-muted-foreground">· {d.detail}</span>}
      </>
    ),
    exitLabel: isError ? "failed" : undefined,
  }
}

/** Bound the inline preview, preserving the original output for inspection and copying. */
function StepDetail({ text, label, markdown = false }: { text: string; label: string; markdown?: boolean }) {
  const [expanded, setExpanded] = useState(false)
  const lines = text.split("\n", 7)
  const preview = lines.slice(0, 6).join("\n").slice(0, 640)
  const long = preview.length < text.length
  const shown = long && !expanded ? preview + "…" : text
  return (
    <>
      {markdown ? (
        <Markdown>{shown}</Markdown>
      ) : (
        <CodeOutput label={label} density="compact" fullText={text}>
          {shown}
        </CodeOutput>
      )}
      {long && (
        <Button size="xs" variant="ghost" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? "View less" : "View more"}
        </Button>
      )}
    </>
  )
}

function StepOutputDetail({ item }: { item: Extract<ChatItem, { kind: "tool" }> }) {
  const result = item.result?.trim()
  if (result) {
    const markdown = /^(?: {0,3}(?:`{3,}|~{3,}|#{1,6} )|\*\*[^*\n]+\*\*)/m.test(result)
    return <StepDetail text={result} label="Step output" markdown={markdown} />
  }
  if (item.input == null) return null
  const text = typeof item.input === "string" ? item.input : JSON.stringify(item.input, null, 2)
  return (
    <>
      <span className="type-label text-muted-foreground">Input</span>
      <StepDetail text={text} label="Step input" />
    </>
  )
}

/** The steps since the last message of the owner: "running|count|last id". */
function currentSteps(s: ChatState): string {
  let count = 0
  let last = ""
  for (let i = s.ids.length - 1; i >= 0; i--) {
    const id = s.ids[i] as string
    const it = s.items[id]
    if (it?.kind === "user" && !it.auto) break
    if (isFolded(it)) {
      count++
      if (!last) last = id
    }
  }
  return `${s.run ? 1 : 0}|${count}|${last}`
}

function CopyLogButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false)
  return (
    <Button
      type="button"
      variant="ghost"
      size="xs"
      onClick={() => {
        void navigator.clipboard?.writeText(text).then(() => {
          setCopied(true)
          window.setTimeout(() => setCopied(false), 1400)
        })
      }}
    >
      <Icon name={copied ? "check" : "copy"} size={11} />
      {copied ? "Copied" : "Copy log"}
    </Button>
  )
}

/** The pinned dock row above the composer: compact Activity chip + attached context chips + flush-right Stop. */
export const ActivityLine = memo(function ActivityLine({
  store,
  open,
  onOpenChange,
  onStop,
  topics,
  contextChips = [],
  onRemoveContext,
  onDragOver,
  onDrop,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
  onStop?: () => void
  /** The Topics button, when the app keeps topics. */
  topics?: ReactNode
  contextChips?: ContextChip[]
  onRemoveContext?: (id: string) => void
  onDragOver?: (e: DragEvent) => void
  onDrop?: (e: DragEvent) => void
}) {
  const key = useChat(store, currentSteps)
  const [running, count, lastId] = key.split("|") as [string, string, string]
  const last = useChatItem(store, lastId)
  const hasActivity = count !== "0" || running === "1"
  if (!hasActivity && !topics && contextChips.length === 0) return null
  const step = last ? describeStep(last) : { icon: "activity", text: "Working…" }
  const busy = running === "1"
  return (
    <div
      data-slot="chat-dock-bar"
      className="flex min-h-7 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1.5 pt-1 @md/chat:flex-nowrap"
      onDragOver={onDragOver}
      onDrop={onDrop}
    >
      {hasActivity && (
        <div
          data-slot="activity-chip"
          className="order-1 inline-flex min-w-0 max-w-full items-center rounded-sm border border-border bg-muted/50"
        >
          <Button
            type="button"
            variant="ghost"
            size="xs"
            className="min-w-0 justify-start gap-1.5"
            aria-expanded={open}
            title="Open the activity timeline"
            onClick={() => onOpenChange(!open)}
          >
            {busy ? (
              <Badge
                bare
                size="xs"
                tone="info"
                className="animate-pulse motion-reduce:animate-none"
                aria-hidden="true"
              />
            ) : (
              <Icon name={step.icon} size={12} />
            )}
            <span className={`min-w-0 truncate text-left ${busy ? "text-foreground" : ""}`}>{step.text}</span>
            <span className="shrink-0 text-muted-foreground tabular-nums">
              · {count === "1" ? "1 step" : `${count} steps`}
            </span>
            <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
          </Button>
        </div>
      )}
      {topics}
      {busy && onStop && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          data-slot="chat-stop-button"
          className="order-2 ml-auto shrink-0 @md/chat:order-3"
          onClick={onStop}
          title="Stop this turn"
        >
          <Icon name="square" size={11} />
          Stop
        </Button>
      )}
      {contextChips.length > 0 && (
        <div
          data-slot="chat-context-chips"
          className="order-3 flex w-full flex-wrap items-center gap-1.5 @md/chat:order-2 @md/chat:w-auto"
        >
          {contextChips.map((chip) => (
            <span
              key={chip.id}
              data-slot="chat-context-chip"
              className="inline-flex min-h-6 max-w-56 items-center gap-1 rounded-sm border border-border bg-muted/60 pr-0.5 pl-1.5 type-label text-foreground"
            >
              <Icon name={chip.icon} size={12} className="shrink-0 text-muted-foreground" />
              <span className="shrink-0 text-muted-foreground">{chip.kindLabel}</span>
              <span className="min-w-0 truncate">{chip.label}</span>
              {onRemoveContext && (
                <IconButton
                  type="button"
                  variant="chrome-icon"
                  size="icon-xs"
                  label={`Remove ${chip.label} from context`}
                  onClick={() => onRemoveContext(chip.id)}
                  icon={<Icon name="x" size={11} />}
                />
              )}
            </span>
          ))}
        </div>
      )}
    </div>
  )
})

interface Turn {
  title: string
  steps: string[]
  running: boolean
}

/** Groups the folded steps by the owner's message that started each turn. */
function turnsOf(s: ChatState): Turn[] {
  const out: Turn[] = []
  let cur: Turn = { title: "Earlier", steps: [], running: false }
  for (const id of s.ids) {
    const it = s.items[id]
    if (it?.kind === "user" && !it.auto) {
      if (cur.steps.length) out.push(cur)
      cur = { title: it.text.split("\n")[0] ?? "", steps: [], running: false }
    } else if (isFolded(it)) {
      cur.steps.push(id)
      if ((it?.kind === "tool" && it.status === "running") || (it?.kind === "thinking" && it.streaming)) {
        cur.running = true
      }
    }
  }
  if (cur.steps.length) out.push(cur)
  if (s.run && out.length > 0) {
    const last = out[out.length - 1]
    if (last) last.running = true
  }
  return out
}

export function ActivityOverlay({
  store,
  open,
  onOpenChange,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const turnCount = useChat(store, (s) => turnsOf(s).length)
  const stepCount = useChat(store, (s) => turnsOf(s).reduce((acc, t) => acc + t.steps.length, 0))
  return (
    <OverlayPanel open={open} onOpenChange={onOpenChange}>
      <OverlayPanelContent side="right" width="md">
        <OverlayPanelHeader>
          <OverlayPanelTitle>
            <span>Activity</span>
            {stepCount > 0 && (
              <span className="ml-2 type-label text-muted-foreground tabular-nums">
                {turnCount} {turnCount === 1 ? "turn" : "turns"} · {stepCount} {stepCount === 1 ? "step" : "steps"}
              </span>
            )}
          </OverlayPanelTitle>
        </OverlayPanelHeader>
        <OverlayPanelBody>{open && <ActivityTimelineBody store={store} />}</OverlayPanelBody>
      </OverlayPanelContent>
    </OverlayPanel>
  )
}

function ActivityTimelineBody({ store }: { store: ConversationStore }) {
  const state = useChat(store, (s) => s)
  const turns = turnsOf(state).reverse()
  // Undefined follows incoming turns. Null records an explicitly closed inspector group.
  const [chosenTurn, setChosenTurn] = useState<string | null>()
  const openTurn = chosenTurn === undefined ? turns[0]?.steps[0] : chosenTurn
  return (
    <Timeline>
      {turns.length === 0 && <p className="type-label text-muted-foreground">No activity yet.</p>}
      {turns.map((t, i) => (
        <TimelineGroup
          key={t.steps[0]}
          divided
          collapsible
          open={openTurn === t.steps[0]}
          onOpenChange={(open) => setChosenTurn(open ? t.steps[0] : null)}
          index={String(turns.length - i).padStart(2, "0")}
          title={t.title || "Turn"}
          meta={
            <>
              <span>· {t.steps.length === 1 ? "1 step" : `${t.steps.length} steps`}</span>
              {t.running && (
                <>
                  <span>·</span>
                  <span className="text-info">running</span>
                </>
              )}
            </>
          }
        >
          <TurnSteps turn={t} state={state} newest={i === 0} />
        </TimelineGroup>
      ))}
    </Timeline>
  )
}

const STEP_PREVIEW_COUNT = 5

function TurnSteps({ turn, state, newest }: { turn: Turn; state: ChatState; newest: boolean }) {
  const [showAll, setShowAll] = useState(false)
  const hidden = Math.max(0, turn.steps.length - STEP_PREVIEW_COUNT)
  const visible = (showAll ? turn.steps.slice() : turn.steps.slice(-STEP_PREVIEW_COUNT)).reverse()
  return (
    <>
      {visible.map((id, idx) => {
        const latest = newest && idx === 0
        const it = state.items[id]
        if (!it) return null
        if (it.kind === "thinking") {
          return (
            <TimelineItem
              key={id}
              followOpen={latest}
              time={formatClock(it.time) || undefined}
              icon={it.streaming ? <Spinner className="size-3" /> : <Icon name="brain" size={12} />}
              detail={it.text ? <StepDetail label="Reasoning" text={it.text} markdown /> : undefined}
            >
              <span className="truncate text-muted-foreground">
                {it.text ? `Thinking: ${it.text.trim().split("\n")[0]}` : "Thinking…"}
              </span>
            </TimelineItem>
          )
        }
        if (it.kind !== "tool") return null
        const rich = describeRichStep(it)
        const isError = it.status === "error"
        const isRunning = it.status === "running"
        const hasDetail = Boolean(it.result?.trim() || it.input != null)
        const copyText = it.result?.trim() || (typeof it.input === "string" ? it.input : "")
        return (
          <TimelineItem
            key={id}
            active={idx === 0 && isRunning}
            tone={isError ? "destructive" : isRunning ? "info" : "neutral"}
            time={formatClock(it.time) || undefined}
            icon={<Icon name={rich.icon} size={12} />}
            followOpen={latest}
            detail={hasDetail ? <StepOutputDetail item={it} /> : undefined}
            detailFooter={
              rich.exitLabel ? (
                <>
                  {copyText && <CopyLogButton text={copyText} />}
                  <span className="ml-auto type-identifier type-label text-muted-foreground tabular-nums">
                    {rich.exitLabel}
                  </span>
                </>
              ) : undefined
            }
          >
            {rich.sentence}
          </TimelineItem>
        )
      })}
      {hidden > 0 && (
        <li>
          <Button type="button" size="xs" variant="ghost" aria-expanded={showAll} onClick={() => setShowAll(!showAll)}>
            {showAll ? "View less" : `View more · ${hidden} older ${hidden === 1 ? "step" : "steps"}`}
          </Button>
        </li>
      )}
    </>
  )
}
