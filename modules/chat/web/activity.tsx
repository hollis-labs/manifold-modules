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
import { IconButton } from "@/components/ui/icon-button"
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
          <span>Searched the repo for {query && <code className="type-identifier text-foreground">{query}</code>}</span>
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
            Edited {file && <code className="type-identifier text-foreground">{file}</code>}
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
          <span>Ran {cmd && <code className="type-identifier text-foreground">{cmd}</code>}</span>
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
      exitLabel: isError ? `exit ${exitMatch ?? "1"}` : undefined,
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

/** Clean step output rendered directly inside TimelineItem's CardWell (no nested Tool/card chrome). */
function StepOutputDetail({ item }: { item: Extract<ChatItem, { kind: "tool" }> }) {
  const result = item.result?.trim()
  if (result) {
    const lines = result.split("\n")
    return (
      <pre className="type-identifier max-h-60 overflow-auto type-label whitespace-pre-wrap text-foreground">
        {lines.map((line, i) => {
          const key = `${i}:${line.slice(0, 24)}`
          const suffix = i < lines.length - 1 ? "\n" : ""
          const trimmed = line.trimStart()
          if (trimmed.startsWith("✓")) {
            const lead = line.slice(0, line.indexOf("✓"))
            return (
              <span key={key}>
                {lead}
                <span className="text-success">✓</span>
                {line.slice(line.indexOf("✓") + 1)}
                {suffix}
              </span>
            )
          }
          if (trimmed.startsWith("✗") || trimmed.startsWith("×")) {
            const sym = trimmed[0] ?? "✗"
            const at = line.indexOf(sym)
            return (
              <span key={key}>
                {line.slice(0, at)}
                <span className="text-destructive">{sym}</span>
                {line.slice(at + 1)}
                {suffix}
              </span>
            )
          }
          return (
            <span key={key}>
              {line}
              {suffix}
            </span>
          )
        })}
      </pre>
    )
  }
  if (item.input !== undefined) {
    const formatted = typeof item.input === "string" ? item.input : JSON.stringify(item.input, null, 2)
    return (
      <pre className="type-identifier max-h-60 overflow-auto type-label whitespace-pre-wrap text-muted-foreground">
        {formatted}
      </pre>
    )
  }
  return null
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
  contextChips = [],
  onRemoveContext,
  onDragOver,
  onDrop,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
  onStop?: () => void
  contextChips?: ContextChip[]
  onRemoveContext?: (id: string) => void
  onDragOver?: (e: DragEvent) => void
  onDrop?: (e: DragEvent) => void
}) {
  const key = useChat(store, currentSteps)
  const [running, count, lastId] = key.split("|") as [string, string, string]
  const last = useChatItem(store, lastId)
  const hasActivity = count !== "0" || running === "1"
  if (!hasActivity && contextChips.length === 0) return null
  const step = last ? describeStep(last) : { icon: "activity", text: "Working…" }
  const busy = running === "1"
  return (
    <div
      data-slot="chat-dock-bar"
      className="flex min-h-7 shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1.5 px-6 pt-1 @md/chat:flex-nowrap"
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
  narrow = false,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
  narrow?: boolean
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
        <OverlayPanelBody>{open && <ActivityTimelineBody store={store} narrow={narrow} />}</OverlayPanelBody>
      </OverlayPanelContent>
    </OverlayPanel>
  )
}

function ActivityTimelineBody({ store, narrow = false }: { store: ConversationStore; narrow?: boolean }) {
  const state = useChat(store, (s) => s)
  const turns = turnsOf(state)
  const compactSheet = narrow || (typeof window !== "undefined" && window.innerWidth < 720)
  return (
    <Timeline>
      {turns.length === 0 && <p className="type-label text-muted-foreground">No activity yet.</p>}
      {turns.map((t, i) => (
        <TimelineGroup
          key={t.steps[0]}
          divided
          collapsible
          defaultOpen={!compactSheet || i === turns.length - 1}
          index={String(i + 1).padStart(2, "0")}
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
          {t.steps.map((id, idx) => {
            const it = state.items[id]
            if (!it) return null
            if (it.kind === "thinking") {
              return (
                <TimelineItem
                  key={id}
                  time={formatClock(it.time) || undefined}
                  icon={it.streaming ? <Spinner className="size-3" /> : <Icon name="brain" size={12} />}
                  detail={
                    it.text ? (
                      <pre className="type-identifier max-h-60 overflow-auto type-label whitespace-pre-wrap text-foreground">
                        {it.text}
                      </pre>
                    ) : undefined
                  }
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
            const hasDetail = Boolean(it.result?.trim() || it.input !== undefined)
            const copyText = it.result?.trim() || (typeof it.input === "string" ? it.input : "")
            return (
              <TimelineItem
                key={id}
                active={idx === t.steps.length - 1 && isRunning}
                tone={isError ? "destructive" : isRunning ? "info" : "neutral"}
                time={formatClock(it.time) || undefined}
                icon={<Icon name={rich.icon} size={12} />}
                defaultOpen={isError}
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
        </TimelineGroup>
      ))}
    </Timeline>
  )
}
