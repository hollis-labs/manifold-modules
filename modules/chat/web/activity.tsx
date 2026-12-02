/**
 * The agent's work, out of the thread (01-agent-chat design, G15).
 * Tool calls (except card_ask, which the owner answers) and reasoning fold into one quiet
 * Activity line pinned above the composer. Clicking it opens a floating OverlayPanel anchored
 * to the chat pane's OverlayRegion (content-height, raised edge, no scrim, bottom sheet <480px)
 * drawn with the shared Timeline spine and collapsible CardWell detail blocks.
 */
import { type ChatItem, type ChatState, type ConversationStore, useChat, useChatItem } from "@hollis-labs/surface-chat"
import { baseToolName, ChatItemView, describeToolCall, Icon } from "@hollis-labs/surface-page/sdk"
import { memo, useEffect, useRef } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardWell } from "@/components/ui/card"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  OverlayPanel,
  OverlayPanelBody,
  OverlayPanelContent,
  OverlayPanelHeader,
  OverlayPanelTitle,
} from "@/components/ui/overlay-panel"
import { Spinner } from "@/components/ui/spinner"
import { Timeline, TimelineGroup, TimelineItem } from "@/components/ui/timeline"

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
export const ActivityLine = memo(function ActivityLine({
  store,
  open,
  onOpenChange,
  onStop,
}: {
  store: ConversationStore
  open: boolean
  onOpenChange: (open: boolean) => void
  onStop?: () => void
}) {
  const key = useChat(store, currentSteps)
  const [running, count, lastId] = key.split("|") as [string, string, string]
  const last = useChatItem(store, lastId)
  if (count === "0" && running === "0") return null
  const step = last ? describeStep(last) : { icon: "activity", text: "Working…" }
  const busy = running === "1"
  return (
    <div className="flex min-h-7 shrink-0 items-center gap-2 px-6 pt-1">
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="min-w-0 justify-start gap-2"
        aria-expanded={open}
        title="Open the activity timeline"
        onClick={() => onOpenChange(!open)}
      >
        {busy ? (
          <Badge bare size="xs" tone="info" className="animate-pulse motion-reduce:animate-none" aria-hidden="true" />
        ) : (
          <Icon name={step.icon} size={12} />
        )}
        <span className={`min-w-0 truncate text-left ${busy ? "text-foreground" : ""}`}>{step.text}</span>
        <span className="shrink-0 text-muted-foreground tabular-nums">
          · {count === "1" ? "1 step" : `${count} steps`}
        </span>
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
      </Button>
      {busy && onStop && (
        <Button
          type="button"
          variant="ghost"
          size="xs"
          className="ml-auto shrink-0"
          onClick={onStop}
          title="Stop this turn"
        >
          <Icon name="square" size={11} />
          Stop
        </Button>
      )}
    </div>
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
  const turns = turnsOf(state)
  const end = useRef<HTMLDivElement>(null)
  useEffect(() => {
    end.current?.scrollIntoView({ block: "end" })
  }, [])
  return (
    <div className="flex flex-col gap-3">
      {turns.length === 0 && <p className="type-label text-muted-foreground">No activity yet.</p>}
      {turns.map((t, i) => (
        <div key={t.steps[0]} className="border-t border-border pt-2 first:border-t-0 first:pt-0">
          <Collapsible defaultOpen={i === turns.length - 1}>
            <CollapsibleTrigger
              render={
                <Button variant="ghost" size="sm" className="w-full justify-start gap-2">
                  <span className="w-5 shrink-0 text-center type-label text-muted-foreground tabular-nums">
                    {String(i + 1).padStart(2, "0")}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-left type-chrome text-foreground">
                    {t.title || "Turn"}
                  </span>
                  <span className="shrink-0 type-label text-muted-foreground tabular-nums">
                    {t.steps.length === 1 ? "1 step" : `${t.steps.length} steps`}
                  </span>
                  <Icon name="chevron-down" size={12} className="shrink-0 text-muted-foreground" />
                </Button>
              }
            />
            <CollapsibleContent className="pt-1 pl-1">
              <Timeline>
                <TimelineGroup>
                  {t.steps.map((id, idx) => {
                    const it = state.items[id]
                    if (!it) return null
                    if (it.kind === "thinking") {
                      return (
                        <TimelineItem
                          key={id}
                          icon={it.streaming ? <Spinner className="size-3" /> : <Icon name="brain" size={12} />}
                          detail={
                            it.text ? (
                              <pre className="type-identifier max-h-60 overflow-auto type-label whitespace-pre-wrap">
                                {it.text}
                              </pre>
                            ) : undefined
                          }
                          detailLabel="Reasoning"
                        >
                          <span className="truncate text-muted-foreground">
                            {it.text ? `Thinking: ${it.text.trim().split("\n")[0]}` : "Thinking…"}
                          </span>
                        </TimelineItem>
                      )
                    }
                    const step = describeStep(it)
                    const isError = it.kind === "tool" && it.status === "error"
                    const isRunning = it.kind === "tool" && it.status === "running"
                    return (
                      <TimelineItem
                        key={id}
                        active={idx === t.steps.length - 1 && isRunning}
                        tone={isError ? "destructive" : isRunning ? "info" : "neutral"}
                        icon={<Icon name={step.icon} size={12} />}
                        detail={
                          <CardWell tone={isError ? "destructive" : undefined}>
                            <ChatItemView item={it} />
                          </CardWell>
                        }
                        detailLabel="Detail"
                      >
                        <span className={isError ? "text-destructive" : "text-foreground"}>{step.text}</span>
                      </TimelineItem>
                    )
                  })}
                </TimelineGroup>
              </Timeline>
            </CollapsibleContent>
          </Collapsible>
        </div>
      ))}
      <div ref={end} />
    </div>
  )
}
