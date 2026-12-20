/**
 * Topics: what the owner and this agent are working through, beside the conversation. A topic
 * belongs to the agent; one chat at a time manages it. The Topics module keeps them and gives
 * the agent the same list through its tools.
 */
import { ApiError, Icon, type ModuleAPI, moduleApi, useEvent, useSetting } from "@hollis-labs/surface-page/sdk"
import {
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { InlineEdit } from "@/components/ui/inline-edit"
import { Input } from "@/components/ui/input"
import { Markdown } from "@/components/ui/markdown"
import {
  OverlayPanel,
  OverlayPanelBody,
  OverlayPanelContent,
  OverlayPanelFooter,
  OverlayPanelHeader,
  OverlayPanelTitle,
} from "@/components/ui/overlay-panel"
import { SectionLabel } from "@/components/ui/section-label"
import { focusOf, moved, openCount, sortItems, sortTopics, type Topic, type TopicContext } from "./topics-model"

const enc = encodeURIComponent

export interface TopicsState {
  topics: Topic[]
  error: string
  /** Make one change, then show what was saved. */
  run: (change: (api: ModuleAPI) => Promise<unknown>) => Promise<boolean>
}

/** The agent's active topics, kept current; undefined when this app has no Topics module. */
export function useTopics(seat: string, available: boolean): TopicsState | undefined {
  const on = useSetting<boolean>("topics.in_chat") === true && available
  const [topics, setTopics] = useState<Topic[]>([])
  const [error, setError] = useState("")
  const latest = useRef(0)
  const load = useCallback(async () => {
    if (!on) return
    const mine = ++latest.current
    try {
      const r = await moduleApi("topics").get<{ topics: Topic[] }>(`topics?seat=${enc(seat)}`)
      if (mine !== latest.current) return
      setTopics(r.topics)
      setError("")
    } catch {
      if (mine === latest.current) setError("Topics could not be loaded.")
    }
  }, [on, seat])
  useEffect(() => void load(), [load])
  useEvent<{ seat?: string }>("topics.changed", (ev) => {
    if (ev.data?.seat === seat) void load()
  })
  const run = useCallback<TopicsState["run"]>(
    async (change) => {
      try {
        await change(moduleApi("topics"))
        await load()
        return true
      } catch (e) {
        await load()
        setError(e instanceof ApiError ? e.message : "That change was not saved.")
        return false
      }
    },
    [load],
  )
  return useMemo(() => (on ? { topics, error, run } : undefined), [on, topics, error, run])
}

/** The button beside Activity: what this chat is on now, or how many topics are open. */
export function TopicsChip({
  state,
  session,
  open,
  onOpenChange,
}: {
  state: TopicsState
  session: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  const now = focusOf(state.topics, session)
  const count = state.topics.length
  return (
    <div
      data-slot="topics-chip"
      className="order-1 inline-flex min-w-0 max-w-full items-center rounded-sm border border-border bg-muted/50"
    >
      <Button
        type="button"
        variant="ghost"
        size="xs"
        className="min-w-0 justify-start gap-1.5"
        aria-expanded={open}
        title="Open the topics list"
        onClick={() => onOpenChange(!open)}
      >
        <Icon name="list-todo" size={12} />
        <span className="min-w-0 truncate text-left">{now ? now.item.title : "Topics"}</span>
        {count > 0 && (
          <span className="shrink-0 text-muted-foreground tabular-nums">
            · {now ? `${openCount(now.topic)} open` : count}
          </span>
        )}
        <Icon name={open ? "chevron-down" : "chevron-right"} size={12} />
      </Button>
    </div>
  )
}

export function TopicsOverlay({
  state,
  seat,
  seatName,
  session,
  open,
  onOpenChange,
}: {
  state: TopicsState
  seat: string
  seatName: string
  session: string
  open: boolean
  onOpenChange: (open: boolean) => void
}) {
  return (
    <OverlayPanel open={open} onOpenChange={onOpenChange}>
      <OverlayPanelContent side="right" width="md" fullHeight>
        <OverlayPanelHeader>
          <OverlayPanelTitle>
            <span>Topics</span>
            <span className="ml-2 type-label text-muted-foreground">with {seatName}</span>
          </OverlayPanelTitle>
        </OverlayPanelHeader>
        {open && <TopicsBody state={state} seat={seat} session={session} />}
      </OverlayPanelContent>
    </OverlayPanel>
  )
}

function TopicsBody({ state, seat, session }: { state: TopicsState; seat: string; session: string }) {
  const { topics, error, run } = state
  // Undefined follows the default: what this chat manages is open, the rest are closed.
  const [shown, setShown] = useState<Record<string, boolean>>({})
  const [settled, setSettled] = useState<Topic[] | null>(null)
  const ids = topics.map((t) => t.id)
  const drag = useReorder("application/x-chat-topic", ids, (next) =>
    run((api) => api.post("order", { seat, ids: next })),
  )
  const loadSettled = async () => {
    const r = await moduleApi("topics")
      .get<{ topics: Topic[] }>(`topics?seat=${enc(seat)}&settled=1`)
      .catch(() => ({ topics: [] }))
    setSettled(r.topics)
  }
  const reopen = async (id: string) => {
    if (await run((api) => api.post(`topics/${id}/reopen`))) await loadSettled()
  }
  return (
    <>
      <OverlayPanelBody>
        {error && (
          <p role="alert" className="type-label text-destructive">
            {error}
          </p>
        )}
        {settled ? (
          <section className="flex flex-col gap-2">
            <SectionLabel>Settled</SectionLabel>
            {settled.length === 0 && <p className="type-label text-muted-foreground">Nothing settled yet.</p>}
            {settled.map((t) => (
              <div key={t.id} className="flex items-center gap-2 rounded-md border border-border px-2.5 py-2">
                <div className="min-w-0 flex-1">
                  <p className="type-body text-foreground">{t.title}</p>
                  <p className="type-label text-muted-foreground">{progress(t)}</p>
                </div>
                <Button size="xs" variant="outline" onClick={() => void reopen(t.id)}>
                  Reopen
                </Button>
              </div>
            ))}
          </section>
        ) : (
          <>
            {topics.length === 0 && !error && (
              <p className="type-label text-muted-foreground">No topics yet. Add one here, or ask the agent to.</p>
            )}
            {sortTopics(topics, session).map((t) => (
              <TopicCard
                key={t.id}
                topic={t}
                session={session}
                open={shown[t.id] ?? t.session === session}
                onOpenChange={(v) => setShown((s) => ({ ...s, [t.id]: v }))}
                run={run}
                drag={drag}
              />
            ))}
            <AddLine label="New topic" onAdd={(title) => run((api) => api.post("topics", { seat, title }))} />
          </>
        )}
      </OverlayPanelBody>
      <OverlayPanelFooter>
        <span className="type-label text-muted-foreground">
          {settled ? "Settling a topic never checks off its items." : "Drag to set the order."}
        </span>
        <Button size="xs" variant="ghost" onClick={() => (settled ? setSettled(null) : void loadSettled())}>
          {settled ? "Back to active" : "Show settled"}
        </Button>
      </OverlayPanelFooter>
    </>
  )
}

const progress = (t: Topic) =>
  t.items.length === 0 ? "No items" : `${t.items.length - openCount(t)} of ${t.items.length} done`

function TopicCard({
  topic: t,
  session,
  open,
  onOpenChange,
  run,
  drag,
}: {
  topic: Topic
  session: string
  open: boolean
  onOpenChange: (open: boolean) => void
  run: TopicsState["run"]
  drag: Reorder
}) {
  const here = t.session === session
  const path = `topics/${t.id}`
  const items = (change: object) => run((api) => api.post(`${path}/items`, change))
  const itemDrag = useReorder(
    `application/x-chat-topic-item-${t.id}`,
    t.items.map((i) => i.id),
    (order) => items({ order }),
  )
  return (
    <Collapsible open={open} onOpenChange={onOpenChange}>
      <section
        data-slot="topic"
        aria-label={t.title}
        className={`relative rounded-md border bg-card ${here ? "border-primary/40" : "border-border"}`}
        {...drag.target(t.id)}
      >
        <DropLine at={drag.over(t.id)} />
        <div className="flex items-center gap-1 px-1.5 py-1.5">
          <Grip label={`Drag ${t.title}`} {...drag.handle(t.id)} />
          <CollapsibleTrigger
            render={
              <IconButton
                size="icon-xs"
                label={open ? `Close ${t.title}` : `Open ${t.title}`}
                icon={<Icon name={open ? "chevron-down" : "chevron-right"} size={12} />}
              />
            }
          />
          <div className="min-w-0 flex-1">
            <InlineEdit
              value={t.title}
              label="topic title"
              variant="chrome"
              onSave={(title) => title && void run((api) => api.post(path, { title }))}
            />
          </div>
          {t.session && (
            <Badge size="xs" tone={here ? "primary" : "neutral"} title={`Managed by ${t.session}`}>
              {here ? "This chat" : "Another chat"}
            </Badge>
          )}
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <IconButton size="icon-xs" label={`Actions for ${t.title}`} icon={<Icon name="ellipsis" size={12} />} />
              }
            />
            <DropdownMenuContent align="end">
              {!here && (
                <DropdownMenuItem onClick={() => void run((api) => api.post(`${path}/claim`, { session }))}>
                  <Icon name="log-in" size={13} /> {t.session ? "Move to this chat" : "Work on it in this chat"}
                </DropdownMenuItem>
              )}
              {t.session && (
                <DropdownMenuItem onClick={() => void run((api) => api.post(`${path}/claim`, { session: "" }))}>
                  <Icon name="log-out" size={13} /> Release
                </DropdownMenuItem>
              )}
              <MoveItems {...drag.steps(t.id)} />
              <DropdownMenuSeparator />
              <DropdownMenuItem
                title="Takes it off the active list. Open items stay open."
                onClick={() => void run((api) => api.post(`${path}/settle`))}
              >
                <Icon name="archive" size={13} /> Settle &amp; archive
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>
        {!open && <p className="px-3 pb-2 type-label text-muted-foreground">{progress(t)}</p>}
        <CollapsibleContent>
          <div className="flex flex-col gap-1 px-2 pb-2">
            {t.summary && <p className="px-1 pb-1 type-label text-muted-foreground">{t.summary}</p>}
            <ul className="flex flex-col">
              {sortItems(t).map((i) => {
                const focused = i.id === t.focus && !i.done
                return (
                  <li
                    key={i.id}
                    data-slot="topic-item"
                    aria-current={focused ? "step" : undefined}
                    className={`group relative flex items-start gap-1.5 rounded-sm px-1 py-1 ${focused ? "bg-primary/10" : "hover:bg-accent/50"}`}
                    {...itemDrag.target(i.id)}
                  >
                    <DropLine at={itemDrag.over(i.id)} />
                    <Grip label={`Drag ${i.title}`} {...itemDrag.handle(i.id)} />
                    <Checkbox
                      className="mt-0.5"
                      aria-label={i.title}
                      checked={i.done}
                      onCheckedChange={(done) => void items({ update: [{ id: i.id, done: done === true }] })}
                    />
                    <div className="min-w-0 flex-1">
                      <p className={`type-body ${i.done ? "text-muted-foreground line-through" : "text-foreground"}`}>
                        {i.title}
                      </p>
                      {i.note && <p className="whitespace-pre-wrap type-label text-muted-foreground">{i.note}</p>}
                    </div>
                    {focused && (
                      <Badge size="xs" tone="primary">
                        Now
                      </Badge>
                    )}
                    <DropdownMenu>
                      <DropdownMenuTrigger
                        render={
                          <IconButton
                            size="icon-xs"
                            label={`Actions for ${i.title}`}
                            icon={<Icon name="ellipsis" size={12} />}
                          />
                        }
                      />
                      <DropdownMenuContent align="end">
                        {!i.done && (
                          <DropdownMenuItem onClick={() => void items({ focus: focused ? "" : i.id })}>
                            <Icon name="target" size={13} /> {focused ? "Clear focus" : "Focus on this"}
                          </DropdownMenuItem>
                        )}
                        <MoveItems {...itemDrag.steps(i.id)} />
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          variant="destructive"
                          onClick={() => void run((api) => api.del(`${path}/items/${i.id}`))}
                        >
                          <Icon name="trash-2" size={13} /> Remove
                        </DropdownMenuItem>
                      </DropdownMenuContent>
                    </DropdownMenu>
                  </li>
                )
              })}
            </ul>
            <AddLine
              label={`New item in ${t.title}`}
              placeholder="Add an item"
              onAdd={(title) => items({ add: [{ title }] })}
            />
            {t.context && <Story context={t.context} />}
          </div>
        </CollapsibleContent>
      </section>
    </Collapsible>
  )
}

/** What the agent has written down for its next session. */
function Story({ context: c }: { context: TopicContext }) {
  const [more, setMore] = useState(false)
  const rest = c.narrative || c.practices || c.related?.length
  return (
    <div className="mt-1 flex flex-col gap-2 border-t border-border px-1 pt-2">
      <SectionLabel>Where we left off</SectionLabel>
      {c.left_off ? (
        <Markdown>{c.left_off}</Markdown>
      ) : (
        <p className="type-label text-muted-foreground">The agent has not written this yet.</p>
      )}
      {more && (
        <>
          {c.narrative && (
            <div>
              <SectionLabel>How we got here</SectionLabel>
              <Markdown>{c.narrative}</Markdown>
            </div>
          )}
          {c.practices && (
            <div>
              <SectionLabel>How we work on this</SectionLabel>
              <Markdown>{c.practices}</Markdown>
            </div>
          )}
          {!!c.related?.length && (
            <div>
              <SectionLabel>Related</SectionLabel>
              <ul className="flex flex-col gap-1">
                {c.related.map((r) => (
                  <li key={`${r.kind}:${r.ref}`} className="min-w-0 break-words type-label text-muted-foreground">
                    {r.kind} · <RelatedRef item={r} />
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
      {rest ? (
        <div>
          <Button size="xs" variant="ghost" aria-expanded={more} onClick={() => setMore(!more)}>
            {more ? "Less" : "Full story"}
          </Button>
        </div>
      ) : null}
    </div>
  )
}

function RelatedRef({ item: r }: { item: { ref: string; title?: string } }): ReactNode {
  const text = r.title ? `${r.title} (${r.ref})` : r.ref
  if (!/^https?:\/\//i.test(r.ref)) return <span className="text-foreground">{text}</span>
  return (
    <a href={r.ref} target="_blank" rel="noreferrer" className="text-foreground underline">
      {r.title || r.ref}
    </a>
  )
}

function AddLine({
  label,
  placeholder = label,
  onAdd,
}: {
  label: string
  placeholder?: string
  onAdd: (title: string) => Promise<boolean>
}) {
  const [text, setText] = useState("")
  const submit = async (e: FormEvent) => {
    e.preventDefault()
    const title = text.trim()
    if (title && (await onAdd(title))) setText("")
  }
  return (
    <form onSubmit={(e) => void submit(e)} className="flex items-center gap-1.5">
      <Input aria-label={label} placeholder={placeholder} value={text} onChange={(e) => setText(e.target.value)} />
      <Button type="submit" size="xs" variant="outline" disabled={!text.trim()}>
        Add
      </Button>
    </form>
  )
}

// ---- Order, by drag and by menu ----

interface Reorder {
  handle: (id: string) => { draggable: true; onDragStart: (e: DragEvent) => void; onDragEnd: () => void }
  target: (id: string) => {
    onDragOver: (e: DragEvent<HTMLElement>) => void
    onDragLeave: (e: DragEvent<HTMLElement>) => void
    onDrop: (e: DragEvent<HTMLElement>) => void
  }
  over: (id: string) => "before" | "after" | undefined
  steps: (id: string) => { up?: () => void; down?: () => void }
}

function useReorder(type: string, ids: string[], save: (ids: string[]) => Promise<boolean>): Reorder {
  const dragged = useRef("")
  const [line, setLine] = useState<{ id: string; after: boolean } | null>(null)
  const put = (id: string, target: string, after: boolean) => {
    const next = moved(ids, id, target, after)
    if (next.join() !== ids.join()) void save(next)
  }
  const lower = (e: DragEvent<HTMLElement>) => {
    const box = e.currentTarget.getBoundingClientRect()
    return e.clientY > box.top + box.height / 2
  }
  return {
    handle: (id) => ({
      draggable: true,
      onDragStart: (e) => {
        dragged.current = id
        e.stopPropagation()
        e.dataTransfer.setData(type, id)
        e.dataTransfer.effectAllowed = "move"
      },
      onDragEnd: () => {
        dragged.current = ""
        setLine(null)
      },
    }),
    target: (id) => ({
      onDragOver: (e) => {
        if (!dragged.current || !e.dataTransfer.types.includes(type)) return
        e.preventDefault()
        const after = lower(e)
        if (line?.id !== id || line.after !== after) setLine({ id, after })
      },
      onDragLeave: (e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setLine(null)
      },
      onDrop: (e) => {
        if (!dragged.current || !e.dataTransfer.types.includes(type)) return
        e.preventDefault()
        e.stopPropagation()
        put(dragged.current, id, lower(e))
        setLine(null)
      },
    }),
    over: (id) => (line?.id === id && dragged.current !== id ? (line.after ? "after" : "before") : undefined),
    steps: (id) => {
      const at = ids.indexOf(id)
      return {
        up: at > 0 ? () => put(id, ids[at - 1], false) : undefined,
        down: at >= 0 && at < ids.length - 1 ? () => put(id, ids[at + 1], true) : undefined,
      }
    },
  }
}

function MoveItems({ up, down }: { up?: () => void; down?: () => void }) {
  return (
    <>
      <DropdownMenuItem disabled={!up} onClick={up}>
        <Icon name="arrow-up" size={13} /> Move up
      </DropdownMenuItem>
      <DropdownMenuItem disabled={!down} onClick={down}>
        <Icon name="arrow-down" size={13} /> Move down
      </DropdownMenuItem>
    </>
  )
}

/** Drag only; the menu's Move up and Move down do the same from the keyboard. */
function Grip({ label, ...drag }: { label: string } & ReturnType<Reorder["handle"]>) {
  return (
    <span aria-hidden="true" title={label} className="mt-0.5 shrink-0 cursor-grab text-muted-foreground" {...drag}>
      <Icon name="grip-vertical" size={12} />
    </span>
  )
}

function DropLine({ at }: { at?: "before" | "after" }) {
  if (!at) return null
  return (
    <span
      aria-hidden="true"
      className={`pointer-events-none absolute inset-x-0 h-0.5 bg-primary ${at === "before" ? "top-0" : "bottom-0"}`}
    />
  )
}
