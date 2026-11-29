/**
 * The agent's work, out of the thread. Tool calls (but a card_ask, which the owner answers)
 * and reasoning are folded: the thread keeps the conversation, and one activity line, pinned
 * above the composer, says what the agent is doing now. Clicking it opens the timeline: every
 * step, turn by turn, with each tool call's input and output and the reasoning.
 */
import { type ChatItem, type ChatState, type ConversationStore, useChat, useChatItem } from "@hollis-labs/surface-chat"
import { baseToolName, ChatItemView, describeToolCall, Icon } from "@hollis-labs/surface-page/sdk"
import { memo, useEffect, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Spinner } from "@/components/ui/spinner"

/** Folded out of the thread: reasoning, and every tool call but a question for the owner. */
export function isFolded(item: ChatItem | undefined): boolean {
  if (!item) return false
  if (item.kind === "thinking") return true
  return item.kind === "tool" && baseToolName(item.name) !== "card_ask"
}

/** One line for a step. */
export function describeStep(item: ChatItem): { icon: string; text: string } {
  if (item.kind === "thinking") {
    const first = item.text.trim().split("\n")[0] ?? ""
    return { icon: "brain", text: first ? `Thinking: ${first}` : "Thinking…" }
  }
  if (item.kind === "tool") {
    const d = describeToolCall(baseToolName(item.name), item.input)
    const summary = d.summary || item.name
    return { icon: d.icon || "wrench", text: d.detail ? `${summary} · ${d.detail}` : summary }
  }
  return { icon: "dot", text: "" }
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

/** The pinned line: what the agent is doing now, or what it did last turn. */
export const ActivityLine = memo(function ActivityLine({ store }: { store: ConversationStore }) {
  const key = useChat(store, currentSteps)
  const [running, count, lastId] = key.split("|") as [string, string, string]
  const last = useChatItem(store, lastId)
  const [open, setOpen] = useState(false)
  if (count === "0" && running === "0") return null
  const step = last ? describeStep(last) : { icon: "activity", text: "Working…" }
  const busy = running === "1"
  return (
    <>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="h-7 w-full justify-start gap-2 rounded-none border-t border-border px-5 font-mono text-[11px] font-normal text-muted-foreground"
        title="Open the activity timeline"
        onClick={() => setOpen(true)}
      >
        {/* In the thread's column, so the line starts where the messages do. */}
        <span className="mx-auto flex w-full max-w-[58rem] min-w-0 items-center gap-2">
          {busy ? <Spinner className="size-3 shrink-0 text-chart-2" /> : <Icon name="activity" size={12} />}
          <Icon name={step.icon} size={12} />
          <span className={`min-w-0 flex-1 truncate text-left ${busy ? "text-foreground/85" : ""}`}>{step.text}</span>
          <span className="shrink-0">{count === "1" ? "1 step" : `${count} steps`}</span>
          <Icon name="chevron-up" size={12} />
        </span>
      </Button>
      <ActivityDialog store={store} open={open} onOpenChange={setOpen} />
    </>
  )
})

interface Turn {
  title: string
  steps: string[]
}

/** Groups the folded steps by the owner's message that started each turn. */
function turnsOf(s: ChatState): Turn[] {
  const out: Turn[] = []
  let cur: Turn = { title: "Earlier", steps: [] }
  for (const id of s.ids) {
    const it = s.items[id]
    if (it?.kind === "user" && !it.auto) {
      if (cur.steps.length) out.push(cur)
      cur = { title: it.text.split("\n")[0] ?? "", steps: [] }
    } else if (isFolded(it)) cur.steps.push(id)
  }
  if (cur.steps.length) out.push(cur)
  return out
}

function ActivityDialog({
  store,
  open,
  onOpenChange,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="flex max-h-[85vh] w-[min(56rem,95vw)] max-w-none flex-col gap-3 sm:max-w-none">
        <DialogHeader>
          <DialogTitle>Activity</DialogTitle>
          <DialogDescription>
            Each turn's steps in order: tool calls with their input and output, and the reasoning.
          </DialogDescription>
        </DialogHeader>
        {open && <Timeline store={store} />}
      </DialogContent>
    </Dialog>
  )
}

function Timeline({ store }: { store: ConversationStore }) {
  const state = useChat(store, (s) => s)
  const turns = turnsOf(state)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" })
  }, [])
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto pr-1">
      {turns.length === 0 && <p className="text-xs text-muted-foreground">No activity yet.</p>}
      {turns.map((t, i) => (
        <section key={t.steps[0]} className="flex flex-col gap-1.5">
          {/* A turn: its number, what the owner asked, how many steps it took. */}
          <h3 className="flex items-baseline gap-2 text-xs">
            <span className="font-mono text-[10.5px] font-semibold text-chart-2">{String(i + 1).padStart(2, "0")}</span>
            <span className="min-w-0 flex-1 truncate font-medium">{t.title || "Turn"}</span>
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground">
              {t.steps.length === 1 ? "1 step" : `${t.steps.length} steps`}
            </span>
          </h3>
          {/* Its steps hang from a line, in the order they ran. */}
          <div className="ml-[7px] flex flex-col gap-1.5 border-l border-border pl-3.5">
            {t.steps.map((id) => {
              const it = state.items[id]
              if (!it) return null
              if (it.kind === "thinking") return <Thinking key={id} text={it.text} streaming={it.streaming} />
              return <ChatItemView key={id} item={it} />
            })}
          </div>
        </section>
      ))}
      <div ref={end} />
    </div>
  )
}

function Thinking({ text, streaming }: { text: string; streaming: boolean }) {
  return (
    <Collapsible>
      <CollapsibleTrigger className="flex w-full items-center gap-2 rounded-sm px-2.5 py-1 text-left text-xs text-muted-foreground hover:bg-accent/70">
        {streaming ? <Spinner className="size-3" /> : <Icon name="brain" size={12} />}
        <span className="min-w-0 flex-1 truncate">Thinking{text ? `: ${text.trim().split("\n")[0]}` : "…"}</span>
        <Icon name="chevron-down" size={12} />
      </CollapsibleTrigger>
      <CollapsibleContent>
        <pre className="max-h-80 overflow-auto rounded-sm bg-muted p-2.5 font-mono text-[11px] leading-snug whitespace-pre-wrap">
          {text || "(no text)"}
        </pre>
      </CollapsibleContent>
    </Collapsible>
  )
}
