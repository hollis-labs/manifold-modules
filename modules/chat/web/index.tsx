/**
 * Agent chat: the seats a seat host runs, their sessions, and a chat with each.
 *
 * Left: seats. A continuity seat has one session (click the seat); a concurrent seat lists its
 * sessions and offers a new one. Right: the selected session's chat on the agent/chat wire
 * (packages/chat), with its state, stop/restart/reset and logs.
 *
 * The composer never blocks: text sent while the agent is working queues and goes when the
 * run ends. Interrupting is the explicit stop button.
 *
 * The thread is the conversation: tool calls and reasoning fold into one activity line above
 * the composer (activity.tsx). A chat draws its latest messages at once and reads older ones
 * as you scroll up; search finds anything in it. The roster puts pinned seats first, then the
 * ones that answered recently (roster.ts). Approvals from every seat queue in one modal
 * (approvals.tsx), and anything the page can name can be forwarded to a seat (forward.ts).
 */
import {
  type ConversationStore,
  createConversationStore,
  type SearchHit,
  useChat,
  useChatBusy,
  useChatIds,
  useChatItem,
  useStickToBottom,
} from "@hollis-labs/surface-chat"
import {
  ChatItemView,
  type Desk,
  handleComposerSmallPieceShortcut,
  Icon,
  type ModuleAPI,
  type ModuleWeb,
  ObjectActionsMenu,
  setSetting,
  useCurrentSmallPiece,
  useSetting,
  type ViewProps,
} from "@hollis-labs/surface-page/sdk"
import { type DragEvent, type FormEvent, memo, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
  ConversationViewport,
} from "@/components/ui/conversation"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { MessageNotice } from "@/components/ui/message"
import { PromptInput, PromptInputSubmit, PromptInputTextarea } from "@/components/ui/prompt-input"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Spinner } from "@/components/ui/spinner"
import { ActivityLine, isFolded } from "./activity"
import { ApprovalsOverlay } from "./approvals"
import { LOCAL_PREFIX, LOCAL_SEATS, localSeats, setForwardSeats } from "./forward"
import {
  AskToggle,
  fetchPatch,
  RenameField,
  SeatDetails,
  SeatMenu,
  SessionActions,
  SessionMenu,
  UsageMeter,
} from "./manage"
import {
  agencyOf,
  KINDS,
  type Kind,
  KindFilter,
  kindOf,
  OrgManager,
  type Scope,
  ScopePicker,
  scopeMembers,
  useOrg,
} from "./org"
import { movePin, orderRoster, parsePins } from "./roster"

type State = "stopped" | "starting" | "idle" | "running" | "stalled" | "waiting" | "crashed"

interface Session {
  id: string
  seat: string
  title?: string
  created_at: string
  conversation_id?: string
  state: State
  last_error?: string
  last_event_at?: string
  active_run?: string
  ask?: boolean
}

interface Seat {
  seat: string
  name: string
  summary?: string
  shape: "continuity" | "concurrent"
  max_sessions: number
  adapter: string
  model?: string
  effort?: string
  version?: string
  error?: string
  lock?: { repo_sha?: string; [k: string]: unknown }
  mcp_servers?: string[]
  surface_tools?: string[]
  dir?: string
  archived?: number
  /** One of the app's own seats (a Nanite agent in this app), not the seat host's. */
  local?: boolean
  local_id?: string
  /** Where its conversation wire is (local seats: the app's /api/agent). */
  wire_base?: string
  /** The owner's name for the seat as its host has it (kept in step with chat.seat_names). */
  display_name?: string
  /** The seat's own name when the owner renamed it here (chat.seat_names). */
  defined_name?: string
  /** The part it plays (lead, specialist, orchestrator, reviewer, worker), from its definition. */
  kind?: string
  sessions: Session[]
}

/** Tell the seat's host (the seat host, or this app for its own seats) the owner's name for it. */
async function pushSeatName(api: ModuleAPI, seat: string, name: string) {
  const local = seat.startsWith(LOCAL_PREFIX)
  const url = local
    ? `${LOCAL_SEATS}/${encodeURIComponent(seat.slice(LOCAL_PREFIX.length))}`
    : api.url(`h/seats/${encodeURIComponent(seat)}`)
  await fetch(url, {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ display_name: name }),
  }).catch(() => undefined)
}

interface SeatsReply {
  host: string
  seats: Seat[]
}

const WIRE_BASE = "/api/m/chat/h/chat/v1"
const POLL_MS = 4000
/** Narrower than this (CSS pixels of the window, not the screen), the chat shows one pane. */
const SLIM_PX = 560

// A state's colour comes from the theme, and means the same here as everywhere else: green is
// ready, cyan is the agent working, magenta is the agent waiting on the owner, yellow needs a
// look, red is broken.
const stateTone: Record<State, string> = {
  stopped: "bg-muted-foreground/50",
  starting: "bg-warning animate-pulse motion-reduce:animate-none",
  idle: "bg-success",
  running: "bg-chart-2 animate-pulse motion-reduce:animate-none",
  stalled: "bg-warning",
  waiting: "bg-chart-3",
  crashed: "bg-destructive",
}
const stateText: Record<State, string> = {
  stopped: "text-muted-foreground",
  starting: "text-warning",
  idle: "text-success",
  running: "text-chart-2",
  stalled: "text-warning",
  waiting: "text-chart-3",
  crashed: "text-destructive",
}
const stateSays: Record<State, string> = {
  stopped: "Stopped",
  starting: "Starting",
  idle: "Idle: ready for a message",
  running: "Working",
  stalled: "Stalled: no output for a while",
  waiting: "Waiting for you",
  crashed: "Crashed",
}

function StateDot({ state }: { state: State }) {
  return (
    <span
      role="img"
      aria-label={stateSays[state] ?? state}
      title={stateSays[state] ?? state}
      className={`inline-block size-2 shrink-0 rounded-full ${stateTone[state] ?? ""}`}
    />
  )
}

/** The state said once, as a word with its dot (the session header). */
function StateBadge({ state }: { state: State }) {
  return (
    <Badge
      variant="outline"
      title={stateSays[state] ?? state}
      className={`h-5 shrink-0 gap-1.5 border-current/25 bg-current/5 px-1.5 font-mono text-[10.5px] ${stateText[state] ?? ""}`}
    >
      <span aria-hidden className={`size-1.5 rounded-full ${stateTone[state] ?? ""}`} />
      {state}
    </Badge>
  )
}

/** How long ago, in the fewest characters: now, 4m, 3h, 2d. */
function since(iso: string | undefined, now: number): string {
  const at = iso ? Date.parse(iso) : Number.NaN
  if (!Number.isFinite(at)) return ""
  const m = Math.max(0, Math.round((now - at) / 60_000))
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`
}

function useSeats(api: ModuleAPI) {
  const [reply, setReply] = useState<SeatsReply | null>(null)
  const [error, setError] = useState("")
  const load = useCallback(async () => {
    // The seat host's seats and the app's own, in one roster.
    const [remote, local] = await Promise.all([
      api.get<SeatsReply>("h/seats").then(
        (r) => ({ ok: true as const, r }),
        (err: unknown) => ({ ok: false as const, err }),
      ),
      localSeats<Seat>(),
    ])
    if (remote.ok) {
      setReply({ ...remote.r, seats: [...remote.r.seats, ...local] })
      setError("")
    } else {
      setReply({ host: "this app", seats: local })
      setError(
        local.length ? "" : remote.err instanceof Error ? remote.err.message : "The seat host could not be reached.",
      )
    }
  }, [api])
  useEffect(() => {
    void load()
    const t = setInterval(() => void load(), POLL_MS)
    return () => clearInterval(t)
  }, [load])
  return { reply, error, reload: load }
}

function ChatView({ win, desk, api }: ViewProps) {
  const { reply, error, reload } = useSeats(api)
  const selected = (win.args?.session as string | undefined) ?? ""
  const [busy, setBusy] = useState("")
  // A dev copy of the app names its own MCP endpoint, so new sessions' cards come here.
  const surfaceMCP = (useSetting<string>("chat.surface_mcp_url") ?? "").trim()

  // Below this width the window shows the roster or the chat, not both.
  const rootRef = useRef<HTMLDivElement>(null)
  const [slim, setSlim] = useState(false)
  const [showRoster, setShowRoster] = useState(false)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => entry && setSlim(entry.contentRect.width < SLIM_PX))
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const select = useCallback(
    (id: string) => {
      setShowRoster(false)
      void desk.setArgs(win.id, { ...(win.args ?? {}), session: id })
    },
    [desk, win.id, win.args],
  )

  const open = useCallback(
    async (seat: string) => {
      setBusy(seat)
      try {
        const local = seat.startsWith(LOCAL_PREFIX)
        const s = local
          ? await fetch(`${LOCAL_SEATS}/${encodeURIComponent(seat.slice(LOCAL_PREFIX.length))}/sessions`, {
              method: "POST",
              credentials: "same-origin",
            }).then(async (r) => {
              if (!r.ok)
                throw new Error(((await r.json().catch(() => ({}))) as { message?: string }).message ?? `${r.status}`)
              return (await r.json()) as Session
            })
          : await api.post<Session>(
              `h/seats/${encodeURIComponent(seat)}/sessions`,
              surfaceMCP ? { surface_mcp: surfaceMCP } : undefined,
            )
        select(s.id)
        await reload()
      } catch (err) {
        await desk.confirm({
          title: "Could not open a session",
          message: err instanceof Error ? err.message : String(err),
          confirmLabel: "OK",
        })
      } finally {
        setBusy("")
      }
    },
    [api, desk, reload, select, surfaceMCP],
  )

  // Display names the owner gave seats here; the seat's definition keeps its own.
  const names = (useSetting<Record<string, string>>("chat.seat_names") ?? {}) as Record<string, string>
  const every = useMemo(
    () =>
      (reply?.seats ?? []).map((s) =>
        names[s.seat] ? { ...s, name: names[s.seat] as string, defined_name: s.name } : s,
      ),
    [reply, names],
  )
  const renameSeat = (seat: string, name: string) => {
    const next = { ...names }
    if (name.trim()) next[seat] = name.trim()
    else delete next[seat]
    void setSetting("chat.seat_names", next)
    void pushSeatName(api, seat, name.trim())
  }
  // The agent's host learns the owner's name for it too (cards and the agent use it): pushed
  // on rename, and on load wherever the host's copy differs.
  useEffect(() => {
    for (const s of reply?.seats ?? []) {
      const want = names[s.seat] ?? ""
      if ((s.display_name ?? "") !== want) void pushSeatName(api, s.seat, want)
    }
  }, [reply, names, api])
  useEffect(() => setForwardSeats(every.map((s) => ({ seat: s.seat, name: s.name }))), [every])
  const hidden = parsePins(useSetting<string>("chat.hidden_seats"))
  const [showHidden, setShowHidden] = useState(false)
  const shown = showHidden ? every : every.filter((s) => !hidden.includes(s.seat))

  // Which agency, division or cell this window's roster shows. The choice is the window's (two
  // chat windows can show two cells); the last one picked is where a new window starts.
  const { agencies, supported: orgSupported, reload: reloadOrg } = useOrg(api)
  const lastScope = (useSetting<string>("chat.roster_scope") || "all") as Scope
  const scope = ((win.args?.scope as string | undefined) || lastScope) as Scope
  const pickScope = (next: Scope) => {
    void desk.setArgs(win.id, { ...(win.args ?? {}), scope: next })
    void setSetting("chat.roster_scope", next)
  }
  const [managing, setManaging] = useState(false)
  const members = scopeMembers(
    scope,
    agencies,
    every.map((s) => s.seat),
  )
  const inScope = members.ids ? shown.filter((s) => members.ids?.has(s.seat)) : shown

  // Which kinds show. A kind that is off is counted and can be shown for this window; an agent
  // that is waiting on the owner always shows, whatever its kind: hiding never hides a question.
  const kindsOff = parsePins(useSetting<string>("chat.hidden_kinds") ?? "worker").filter((k): k is Kind =>
    KINDS.some((x) => x.id === k),
  )
  const [revealed, setRevealed] = useState(false)
  const toggleKind = (kind: Kind) =>
    void setSetting(
      "chat.hidden_kinds",
      (kindsOff.includes(kind) ? kindsOff.filter((k) => k !== kind) : [...kindsOff, kind]).join(","),
    )
  const waitsOnOwner = (s: Seat) => s.sessions.some((x) => x.state === "waiting")
  const kindCounts = Object.fromEntries(
    KINDS.map((k) => [k.id, inScope.filter((s) => kindOf(s.kind) === k.id).length]),
  ) as Record<Kind, number>
  const offNow = inScope.filter((s) => kindsOff.includes(kindOf(s.kind)) && !waitsOnOwner(s))
  const all = revealed ? inScope : inScope.filter((s) => !offNow.includes(s))
  const toggleHide = (seat: string) =>
    void setSetting(
      "chat.hidden_seats",
      (hidden.includes(seat) ? hidden.filter((h) => h !== seat) : [...hidden, seat]).join(","),
    )
  const [details, setDetails] = useState<Seat | null>(null)
  // Read once: the panel takes its width when it mounts, and the drag keeps it from then on.
  const savedRosterWidth = Number(useSetting<number>("chat.roster_width"))
  const [rosterWidth] = useState(() =>
    Number.isFinite(savedRosterWidth) && savedRosterWidth >= 176 ? Math.min(savedRosterWidth, 480) : 256,
  )
  const pins = parsePins(useSetting<string>("chat.pinned_seats"))
  const recentMin = useSetting<number>("chat.recent_minutes") ?? 15
  const now = Date.now()
  const ordered = orderRoster(all, pins, recentMin * 60_000, now)
  // In a cell the lead comes first, whatever was active last.
  const leadFirst = (list: Seat[]) =>
    members.lead
      ? [...list.filter((s) => s.seat === members.lead), ...list.filter((s) => s.seat !== members.lead)]
      : list
  const roster = { ...ordered, rest: leadFirst(ordered.rest) }
  const savePins = (next: string[]) => void setSetting("chat.pinned_seats", next.join(","))
  const togglePin = (seat: string) => savePins(pins.includes(seat) ? pins.filter((p) => p !== seat) : [...pins, seat])
  const [dragging, setDragging] = useState("")
  const dropOn = (before: string | null) => {
    if (dragging) savePins(movePin(pins, dragging, before))
    setDragging("")
  }
  const session = useMemo(() => every.flatMap((s) => s.sessions).find((s) => s.id === selected), [every, selected])
  const seat = useMemo(() => every.find((s) => s.seat === session?.seat), [every, session])
  const rowProps = (s: Seat) => ({
    api,
    seat: s,
    selected,
    busy: busy === s.seat,
    onOpen: open,
    onSelect: select,
    onPin: togglePin,
    onHide: () => toggleHide(s.seat),
    onDetails: () => setDetails(s),
    tag: members.lead === s.seat ? "Lead" : undefined,
    onRename: (name: string) => renameSeat(s.seat, name),
    onChanged: reload,
    pinned: pins.includes(s.seat),
    hidden: hidden.includes(s.seat),
    now,
  })

  useEffect(() => {
    desk.report(win.id, { kind: "chat", ref: selected ? `chat:${selected}` : "chat:seats" })
    void desk.setTitle(win.id, seat && session ? `Chat · ${seat.name}` : "Agent chat")
  }, [desk, win.id, selected, seat, session])

  const rosterEl = (
    <aside className="flex size-full min-h-0 flex-col">
      {/* The same height and rule as the session header beside it, so one line runs across the window. */}
      <div
        className={`flex h-10 shrink-0 items-center gap-1 border-b border-border pr-1.5 ${orgSupported ? "pl-1.5" : "pl-3"}`}
      >
        {orgSupported ? (
          <>
            <ScopePicker
              scope={scope}
              agencies={agencies}
              host={reply?.host ?? ""}
              onPick={pickScope}
              onManage={() => setManaging(true)}
            />
            <KindFilter hidden={kindsOff} counts={kindCounts} onToggle={toggleKind} />
          </>
        ) : (
          <>
            <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-chart-2 uppercase">
              Seats
            </span>
            <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground">
              {reply ? reply.host : ""}
            </span>
          </>
        )}
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          className="size-6 text-muted-foreground"
          title="Refresh"
          aria-label="Refresh the roster"
          onClick={() => void reload()}
        >
          <Icon name="refresh-cw" size={12} />
        </Button>
      </div>
      <div className="flex min-h-0 flex-1 flex-col gap-px overflow-y-auto p-1.5">
        {error && (
          <MessageNotice tone="error" className="px-2 py-1">
            {error}
          </MessageNotice>
        )}
        {roster.pinned.length > 0 && (
          <div
            className="flex flex-col gap-px"
            onDragOver={(e: DragEvent) => dragging && e.preventDefault()}
            onDrop={() => dropOn(null)}
          >
            <RosterLabel>Pinned</RosterLabel>
            {roster.pinned.map((s) => (
              <div
                key={s.seat}
                draggable
                onDragStart={() => setDragging(s.seat)}
                onDragEnd={() => setDragging("")}
                onDragOver={(e: DragEvent) => dragging && e.preventDefault()}
                onDrop={(e: DragEvent) => {
                  e.stopPropagation()
                  dropOn(s.seat)
                }}
                className={dragging === s.seat ? "opacity-50" : ""}
              >
                <SeatRow {...rowProps(s)} />
              </div>
            ))}
            {roster.rest.length > 0 && <RosterLabel>All seats</RosterLabel>}
          </div>
        )}
        {roster.rest.map((s) => (
          <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
        ))}
        {reply && every.length === 0 && (
          <p className="px-2 py-1 text-xs text-muted-foreground">No seats on this host.</p>
        )}
        {reply && every.length > 0 && inScope.length === 0 && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No agents here</EmptyTitle>
              <EmptyDescription>
                {scope === "unassigned" ? "Every agent has a place in an agency." : "Nothing is assigned here yet."}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={() => setManaging(true)}>
                Manage divisions and cells
              </Button>
            </EmptyContent>
          </Empty>
        )}
        {offNow.length > 0 && (
          <Button variant="ghost" size="xs" className="mt-1 justify-start" onClick={() => setRevealed((v) => !v)}>
            <Icon name={revealed ? "eye-off" : "eye"} />
            {revealed ? "Hide them again" : hiddenLine(offNow)}
          </Button>
        )}
        {hidden.length > 0 && (
          <Button
            variant="ghost"
            size="xs"
            className="mt-1 h-7 justify-start gap-2 px-2 font-normal text-muted-foreground"
            onClick={() => setShowHidden((v) => !v)}
          >
            <span className="grid size-4 place-items-center">
              <Icon name={showHidden ? "eye-off" : "eye"} size={12} />
            </span>
            {showHidden ? "Hide hidden seats" : `${hidden.length} hidden ${hidden.length === 1 ? "seat" : "seats"}`}
          </Button>
        )}
      </div>
      <SeatDetails
        api={api}
        seat={details}
        open={!!details}
        onOpenChange={(o) => !o && setDetails(null)}
        onChanged={reload}
        onSelect={select}
      />
    </aside>
  )
  // The owner can fold the roster away to give the conversation the whole window.
  const [rosterCollapsed, setRosterCollapsed] = useState(false)
  const threadEl = (
    <main className="flex size-full min-w-0 flex-col">
      {managing ? (
        <OrgManager
          api={api}
          agencies={agencies}
          agents={every.map((s) => ({ seat: s.seat, name: s.name, kind: kindOf(s.kind) }))}
          start={agencyOf(scope, agencies)?.id}
          onChanged={reloadOrg}
          onClose={() => setManaging(false)}
          onShow={(next) => {
            pickScope(next)
            setManaging(false)
          }}
        />
      ) : session && seat ? (
        <SessionPane
          key={`${session.id}:${session.conversation_id ?? ""}`}
          api={api}
          desk={desk}
          seat={seat}
          session={session}
          rosterCollapsed={rosterCollapsed}
          onToggleRoster={() => setRosterCollapsed((v) => !v)}
          onChanged={reload}
          onSelect={select}
          onBack={slim ? () => setShowRoster(true) : undefined}
        />
      ) : (
        <ConversationEmptyState
          icon={<Icon name="messages-square" size={28} />}
          title="Pick a seat"
          description="A continuity seat keeps one long-running session; a concurrent seat can run several."
        />
      )}
    </main>
  )

  // A slim window (a phone, a narrow tile) has room for one of them: the roster, or the chat
  // with a way back to the roster.
  if (slim) {
    return (
      <div ref={rootRef} className="h-full min-h-0 text-sm">
        {session && seat && !showRoster ? threadEl : rosterEl}
      </div>
    )
  }
  return (
    <div ref={rootRef} className="h-full min-h-0 text-sm">
      <ResizablePanelGroup orientation="horizontal" className="h-full min-h-0">
        {/* The roster's width is the owner's: drag the divider (or focus it and use the arrow keys);
            it is kept as the live setting chat.roster_width. */}
        {!rosterCollapsed && (
          <ResizablePanel
            id="roster"
            defaultSize={rosterWidth}
            minSize={176}
            maxSize={480}
            groupResizeBehavior="preserve-pixel-size"
            onResize={(size) => keepRosterWidth(Math.round(size.inPixels))}
          >
            {rosterEl}
          </ResizablePanel>
        )}
        {!rosterCollapsed && <ResizableHandle aria-label="Resize the roster" />}
        <ResizablePanel id="thread" minSize={320}>
          {threadEl}
        </ResizablePanel>
      </ResizablePanelGroup>
    </div>
  )
}

/** The roster's width is a live setting: a drag is kept once it stops. */
let rosterTimer: ReturnType<typeof setTimeout> | undefined
function keepRosterWidth(px: number) {
  clearTimeout(rosterTimer)
  rosterTimer = setTimeout(() => {
    if (px > 0) void setSetting("chat.roster_width", px).catch(() => {})
  }, 400)
}

/** A group's label in the roster. */
/** "6 workers hidden · 2 running": what the kinds that are off are doing, in one line. */
function hiddenLine(off: Seat[]): string {
  const kinds = KINDS.filter((k) => off.some((s) => kindOf(s.kind) === k.id))
  const what =
    kinds.length === 1
      ? `${off.length} ${(off.length === 1 ? kinds[0]?.one : kinds[0]?.many)?.toLowerCase()}`
      : `${off.length} agents`
  const running = off.filter((s) => s.sessions.some((x) => x.state === "running" || x.state === "starting")).length
  return `${what} hidden${running ? ` · ${running} running` : ""}`
}

function RosterLabel({ children }: { children: string }) {
  return (
    <span className="px-2 pt-2 pb-1 font-mono text-[10px] tracking-[0.08em] text-muted-foreground uppercase first:pt-1">
      {children}
    </span>
  )
}

// One row shape for a seat and for a session: a 16px lead (the state, or the seat's icon), the
// name, and on the right when it last said something. The row's actions take the time's place
// while the pointer or the keyboard is in the row, so nothing moves.
const rowBase =
  "h-7 w-full justify-start gap-2 rounded-sm px-2 text-left font-normal hover:bg-accent/70 aria-[current=true]:bg-accent aria-[current=true]:shadow-[inset_2px_0_0_var(--color-primary)]"
const rowTime =
  "pointer-events-none absolute right-2 font-mono text-[10.5px] group-hover/row:opacity-0 group-focus-within/row:opacity-0 group-has-[[data-popup-open]]/row:opacity-0"
const rowActs =
  "absolute right-1 flex items-center opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100"

function SeatRow({
  api,
  seat,
  selected,
  busy,
  onOpen,
  onSelect,
  pinned = false,
  hidden = false,
  recent = false,
  tag,
  now,
  onPin,
  onHide,
  onDetails,
  onRename,
  onChanged,
}: {
  api: ModuleAPI
  seat: Seat
  selected: string
  busy: boolean
  onOpen: (seat: string) => void
  onSelect: (id: string) => void
  pinned?: boolean
  hidden?: boolean
  recent?: boolean
  /** A word shown beside the name: "Lead" in a cell's roster. */
  tag?: string
  now: number
  onPin: (seat: string) => void
  onHide: () => void
  onDetails: () => void
  onRename: (name: string) => void
  onChanged: () => Promise<void>
}) {
  const [renamingSeat, setRenamingSeat] = useState(false)
  const continuity = seat.shape === "continuity"
  const only = continuity ? seat.sessions[0] : undefined
  const active = only ? only.id === selected : false
  const [renaming, setRenaming] = useState("")
  const rename = async (id: string, title: string) => {
    setRenaming("")
    await fetchPatch(api, id, { title }).catch(() => {})
    await onChanged()
  }
  const archive = async (id: string) => {
    await api.del(`h/sessions/${encodeURIComponent(id)}`).catch(() => {})
    if (id === selected) onSelect("")
    await onChanged()
  }
  const canAdd = !continuity && !seat.error && seat.sessions.length < seat.max_sessions
  // A seat with several sessions opens the one that spoke last; with none, a new one.
  const latest = continuity
    ? undefined
    : [...seat.sessions].sort((a, b) =>
        (b.last_event_at ?? b.created_at).localeCompare(a.last_event_at ?? a.created_at),
      )[0]
  const openSeat = () => {
    if (only) onSelect(only.id)
    else if (latest) onSelect(latest.id)
    else onOpen(seat.seat)
  }
  const lead = seat.error ? (
    <Icon name="triangle-exclamation-point" size={13} className="text-destructive" />
  ) : only ? (
    <StateDot state={only.state} />
  ) : (
    <Icon name={continuity ? "user-round" : "users-round"} size={13} className="text-muted-foreground" />
  )
  return (
    <div className={`flex flex-col gap-px ${hidden ? "opacity-60" : ""}`}>
      {renamingSeat ? (
        <div className="flex h-7 items-center gap-2 px-2">
          <span className="grid size-4 shrink-0 place-items-center">{lead}</span>
          <RenameField
            value={seat.name}
            onSave={(name) => {
              setRenamingSeat(false)
              onRename(name)
            }}
            onCancel={() => setRenamingSeat(false)}
          />
        </div>
      ) : (
        <div className="group/row relative flex items-center">
          <Button
            variant="ghost"
            size="xs"
            type="button"
            disabled={!!seat.error || busy}
            aria-current={active}
            onClick={openSeat}
            className={`${rowBase} ${continuity ? "pr-9" : "pr-14"} text-[13px]`}
            title={seat.error || seat.summary}
          >
            <span className="grid size-4 shrink-0 place-items-center">{lead}</span>
            <span className="min-w-0 flex-1 truncate font-medium">{seat.name}</span>
            {tag && <Badge variant="outline">{tag}</Badge>}
          </Button>
          {only && (
            <span className={`${rowTime} ${recent ? "text-chart-2" : "text-muted-foreground"}`}>
              {since(only.last_event_at, now)}
            </span>
          )}
          <div className={`${rowActs} ${canAdd ? "!opacity-100" : ""}`}>
            {canAdd && (
              <Button
                variant="ghost"
                size="icon-xs"
                type="button"
                disabled={busy}
                className="size-6 text-muted-foreground"
                title={`New session with ${seat.name}`}
                aria-label={`New session with ${seat.name}`}
                onClick={() => onOpen(seat.seat)}
              >
                {busy ? <Spinner className="size-3" /> : <Icon name="plus" size={13} />}
              </Button>
            )}
            <span
              className={
                canAdd
                  ? "opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100"
                  : ""
              }
            >
              <SeatMenu
                seat={seat}
                pinned={pinned}
                hidden={hidden}
                onPin={() => onPin(seat.seat)}
                onHide={onHide}
                onDetails={onDetails}
                onRename={() => setRenamingSeat(true)}
              />
            </span>
          </div>
        </div>
      )}
      {seat.error && (
        <p className="truncate pr-2 pb-1 pl-8 text-[11px] leading-tight text-destructive" title={seat.error}>
          {seat.error}
        </p>
      )}
      {!continuity && seat.sessions.length > 0 && (
        // The sessions hang from a guide line under the seat's icon.
        <div className="ml-[15px] flex flex-col gap-px border-l border-border pl-1.5">
          {seat.sessions.map((s) =>
            renaming === s.id ? (
              <div key={s.id} className="flex h-[26px] items-center gap-2 px-2">
                <span className="grid size-4 shrink-0 place-items-center">
                  <StateDot state={s.state} />
                </span>
                <RenameField
                  value={s.title ?? ""}
                  onSave={(t) => void rename(s.id, t)}
                  onCancel={() => setRenaming("")}
                />
              </div>
            ) : (
              <div key={s.id} className="group/row relative flex items-center">
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  aria-current={s.id === selected}
                  onClick={() => onSelect(s.id)}
                  onDoubleClick={() => setRenaming(s.id)}
                  className={`${rowBase} h-[26px] pr-9 text-xs`}
                >
                  <span className="grid size-4 shrink-0 place-items-center">
                    <StateDot state={s.state} />
                  </span>
                  <span className={`min-w-0 flex-1 truncate ${s.title ? "" : "text-muted-foreground"}`}>
                    {s.title || "Untitled session"}
                  </span>
                </Button>
                <span className={`${rowTime} text-muted-foreground`}>{since(s.last_event_at, now)}</span>
                <div className={rowActs}>
                  <SessionMenu canArchive onRename={() => setRenaming(s.id)} onArchive={() => void archive(s.id)} />
                </div>
              </div>
            ),
          )}
        </div>
      )}
    </div>
  )
}

function SessionPane({
  api,
  desk,
  seat,
  session,
  rosterCollapsed,
  onToggleRoster,
  onChanged,
  onSelect,
  onBack,
}: {
  api: ModuleAPI
  desk: Desk
  seat: Seat
  session: Session
  rosterCollapsed: boolean
  onToggleRoster: () => void
  onChanged: () => Promise<void>
  onSelect: (id: string) => void
  /** Set in a slim window: back to the roster. */
  onBack?: () => void
}) {
  const [store, setStore] = useState<ConversationStore | null>(null)
  const messages = useSetting<number>("chat.history_messages") ?? 25
  const runs = Math.max(1, Math.ceil(messages / 2))
  // biome-ignore lint/correctness/useExhaustiveDependencies: a changed window size applies to the next chat opened
  useEffect(() => {
    const s = createConversationStore({ base: seat.wire_base ?? WIRE_BASE, agent: session.id, historyRuns: runs })
    setStore(s)
    void s.start()
    return () => s.dispose()
  }, [session.id])
  const [searching, setSearching] = useState(false)
  const [focus, setFocus] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [turnsDone, setTurnsDone] = useState(0)
  useEffect(() => store?.onRunEnd(() => setTurnsDone((n) => n + 1)), [store])

  const [logs, setLogs] = useState<string[] | null>(null)
  const [acting, setActing] = useState("")
  const act = useCallback(
    async (verb: "stop" | "restart" | "reset" | "start" | "archive") => {
      setActing(verb)
      try {
        if (verb === "archive") {
          await api.del(`h/sessions/${encodeURIComponent(session.id)}`)
          onSelect("")
        } else {
          await api.post(
            `h/sessions/${encodeURIComponent(session.id)}/${verb}`,
            verb === "reset" ? { attachment: store?.attachment() ?? "" } : {},
          )
        }
      } catch {
        // The state pill and last error say what happened.
      } finally {
        setActing("")
        await onChanged()
      }
    },
    [api, session.id, store, onChanged, onSelect],
  )
  const stopped = session.state === "stopped" || session.state === "crashed"
  const titled = seat.shape !== "continuity" || !!session.title || renaming
  const showLogs = useCallback(async () => {
    if (logs) return setLogs(null)
    const r = await api
      .get<{ lines: string[] }>(`h/sessions/${encodeURIComponent(session.id)}/logs?lines=200`)
      .catch(() => ({ lines: ["(could not read the log)"] }))
    setLogs(r.lines)
  }, [api, session.id, logs])

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* One line: who and which session, the state said once, then what the session costs, how
          it asks, and its actions. What is done rarely (its own window, restart, reset, the log)
          is in the menu. */}
      <header className="@container/head flex h-10 shrink-0 items-center gap-1.5 border-b border-border px-1.5">
        {/* One leading slot, the same size either way, so the name never moves: back to the
            seats in a slim window, fold or unfold the roster in a wide one. */}
        {onBack ? (
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-6 shrink-0"
            aria-label="Back to the seats"
            title="Back to the seats"
            onClick={onBack}
          >
            <Icon name="chevron-left" size={15} />
          </Button>
        ) : (
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-6 shrink-0 text-muted-foreground"
            aria-pressed={!rosterCollapsed}
            aria-label={rosterCollapsed ? "Show the seats" : "Hide the seats"}
            title={rosterCollapsed ? "Show the seats" : "Hide the seats"}
            onClick={onToggleRoster}
          >
            <Icon name={rosterCollapsed ? "panel-left-open" : "panel-left-close"} size={14} />
          </Button>
        )}
        {/* The name leads, so it sits in the same place for every session. The state follows it:
            a badge whose width changes with its word would otherwise push the name around. */}
        <div className="flex min-w-0 flex-1 items-center gap-1.5">
          <span className="max-w-[60%] shrink-0 truncate text-[13px] font-semibold">{seat.name}</span>
          {/* A continuity seat has one session: its title is said only once it has one. */}
          {titled && (
            <span aria-hidden className="hidden shrink-0 text-muted-foreground/60 @md/head:inline">
              /
            </span>
          )}
          {!titled ? null : renaming ? (
            <RenameField
              value={session.title ?? ""}
              onSave={(title) => {
                setRenaming(false)
                void fetchPatch(api, session.id, { title }).finally(() => void onChanged())
              }}
              onCancel={() => setRenaming(false)}
            />
          ) : (
            <Button
              variant="ghost"
              size="xs"
              className="hidden h-6 min-w-12 shrink-[20] justify-start px-1 text-[13px] font-normal text-muted-foreground hover:text-foreground @md/head:inline-flex"
              title="Rename this session"
              onClick={() => setRenaming(true)}
            >
              <span className="truncate">{session.title || "Untitled session"}</span>
            </Button>
          )}
          <StateBadge state={session.state} />
          {/* What to do about a stopped agent sits beside the word that says it stopped. */}
          {!seat.local && stopped && (
            <Button
              size="xs"
              variant="outline"
              className="h-6 shrink-0 gap-1.5"
              disabled={!!acting}
              onClick={() => void act("start")}
            >
              <Icon name="play" size={12} /> Start
            </Button>
          )}
        </div>
        <span
          className="hidden shrink-0 font-mono text-[10.5px] text-muted-foreground @2xl/head:inline"
          title={`Runs on ${[seat.adapter, seat.model, seat.effort].filter(Boolean).join(" · ")}`}
        >
          {[seat.model || seat.adapter, seat.effort].filter(Boolean).join(" · ")}
        </span>
        {/* The app's own seats run in the app: no process to start, stop or read logs of. */}
        {!seat.local && (
          <UsageMeter
            api={api}
            session={session.id}
            seat={seat.seat}
            refresh={turnsDone}
            className="hidden @lg/head:inline-flex"
          />
        )}
        {!seat.local && <AskToggle api={api} session={session.id} ask={!!session.ask} onChanged={onChanged} />}
        <Button
          size="icon-xs"
          variant="ghost"
          className="size-6"
          aria-pressed={searching}
          aria-label="Search this chat"
          title="Search this chat"
          onClick={() => setSearching((v) => !v)}
        >
          <Icon name="search" size={14} />
        </Button>
        <SessionActions
          local={!!seat.local}
          running={!stopped}
          continuity={seat.shape === "continuity"}
          disabled={!!acting}
          onAct={(verb) => void act(verb)}
          onRename={() => setRenaming(true)}
          onLogs={() => void showLogs()}
          onPopOut={() => void desk.open("chat", { key: session.id, args: { session: session.id } })}
        />
      </header>
      {session.last_error && (
        <div className="flex items-center gap-2 border-b border-destructive/25 bg-destructive/10 px-3 py-1 text-xs text-destructive">
          <Icon name="triangle-exclamation-point" size={12} />
          <span className="min-w-0 flex-1 truncate" title={session.last_error}>
            {session.last_error}
          </span>
        </div>
      )}
      {logs && (
        <div className="flex max-h-56 flex-col border-b border-border bg-muted/60">
          <div className="flex h-7 shrink-0 items-center gap-2 pr-1 pl-3">
            <span className="font-mono text-[10.5px] font-semibold tracking-[0.08em] text-chart-2 uppercase">
              Agent log
            </span>
            <span className="flex-1 font-mono text-[10.5px] text-muted-foreground">last {logs.length} lines</span>
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-6"
              title="Close the log"
              aria-label="Close the log"
              onClick={() => setLogs(null)}
            >
              <Icon name="x" size={12} />
            </Button>
          </div>
          <pre className="min-h-0 overflow-auto px-3 pb-2 font-mono text-[11px] leading-snug text-foreground/85">
            {logs.join("\n") || "(empty)"}
          </pre>
        </div>
      )}
      {store && searching && <SearchBar store={store} onJump={setFocus} onClose={() => setSearching(false)} />}
      {store && <Thread store={store} session={session.id} seatName={seat.name} focus={focus} />}
      {store && <ActivityLine store={store} />}
      {store && <Composer store={store} session={session.id} seatName={seat.name} />}
    </div>
  )
}

const Thread = memo(function Thread({
  store,
  session,
  seatName,
  focus,
}: {
  store: ConversationStore
  session: string
  seatName: string
  focus: string
}) {
  const ids = useChatIds(store)
  const error = useChat(store, (s) => s.error)
  const loaded = useChat(store, (s) => s.loaded)
  const more = useChat(store, (s) => s.older?.more ?? false)
  const loadingOlder = useChat(store, (s) => s.older?.loading ?? false)
  const { viewportRef, contentRef, atBottom, scrollToBottom } = useStickToBottom()
  const top = useRef<HTMLDivElement>(null)

  // Older messages load as the top comes into view; the reading position is kept.
  const older = useCallback(async () => {
    const view = viewportRef.current
    if (!view) return
    const height = view.scrollHeight
    const at = view.scrollTop
    await store.loadOlder()
    requestAnimationFrame(() => {
      view.scrollTop = at + (view.scrollHeight - height)
    })
  }, [store, viewportRef])
  useEffect(() => {
    const el = top.current
    const view = viewportRef.current
    if (!el || !view || !more) return
    const io = new IntersectionObserver((e) => e[0]?.isIntersecting && void older(), {
      root: view,
      rootMargin: "200px 0px 0px 0px",
    })
    io.observe(el)
    return () => io.disconnect()
  }, [more, older, viewportRef])

  // A search hit: bring its message into view and mark it for a moment.
  useEffect(() => {
    if (!focus) return
    const el = viewportRef.current?.querySelector(`[data-item="${CSS.escape(focus.split("#")[0] ?? "")}"]`)
    if (!el) return
    el.scrollIntoView({ block: "center" })
    el.classList.add("ring-1", "ring-[var(--color-primary)]")
    const t = setTimeout(() => el.classList.remove("ring-1", "ring-[var(--color-primary)]"), 2000)
    return () => clearTimeout(t)
  }, [focus, viewportRef])

  // The viewport is always drawn (the stick-to-bottom hook attaches to it once, on mount);
  // until the history window is in, it holds a spinner.
  return (
    <Conversation className="min-h-0 flex-1">
      <ConversationViewport ref={viewportRef}>
        {/* One column at a readable measure, centred in a wide window. */}
        <ConversationContent ref={contentRef} className="mx-auto w-full max-w-[58rem] gap-2 px-5 py-4">
          {!loaded && (
            <div className="grid flex-1 place-items-center py-16">
              <Spinner />
            </div>
          )}
          <div ref={top} />
          {more && (
            <div className="flex justify-center">
              <Button size="xs" variant="ghost" disabled={loadingOlder} onClick={() => void older()}>
                {loadingOlder ? <Spinner className="size-3" /> : <Icon name="chevrons-up" size={12} />} Older messages
              </Button>
            </div>
          )}
          {loaded && ids.length === 0 && (
            <ConversationEmptyState
              icon={<Icon name="message-circle" size={24} />}
              title="Say hello"
              description="The seat's agent answers here."
            />
          )}
          {ids.map((id, idx) => (
            <Row
              key={id}
              store={store}
              id={id}
              session={session}
              seatName={seatName}
              isLatest={idx === ids.length - 1}
              onSendReply={(text) => void store.send(text)}
            />
          ))}
          {error && (
            <MessageNotice tone="error">
              {error}
              {/Take over/.test(error) && (
                <Button size="xs" variant="outline" className="ml-2" onClick={() => void store.takeover()}>
                  Take over
                </Button>
              )}
            </MessageNotice>
          )}
        </ConversationContent>
      </ConversationViewport>
      {!atBottom && <ConversationScrollButton onClick={scrollToBottom} />}
    </Conversation>
  )
})

const Row = memo(function Row({
  store,
  id,
  session,
  seatName,
  isLatest = false,
  onSendReply,
}: {
  store: ConversationStore
  id: string
  session: string
  seatName: string
  isLatest?: boolean
  onSendReply?: (text: string) => void
}) {
  const item = useChatItem(store, id)
  if (!item || isFolded(item)) return null
  const text = item.kind === "user" ? item.text : item.kind === "text" ? item.text : ""
  // The agent's turns are flat here. Its name heads what it says; a second piece of text
  // straight after the first carries on under the same name.
  const side =
    item.kind === "user"
      ? item.auto
        ? "note"
        : "user"
      : item.kind === "text"
        ? "agent"
        : item.kind === "notice"
          ? "note"
          : "part"
  return (
    <div
      data-item={id}
      data-row={side}
      className="group/msg relative rounded data-[row=user]:mt-4 data-[row=user]:first:mt-0 [[data-row=agent]+&_[data-slot=message-head]]:hidden data-[row=note]:px-0.5"
    >
      <ChatItemView
        item={item}
        name={seatName}
        variant="flat"
        copyButton={false}
        isLatest={isLatest}
        onSendReply={onSendReply}
      />
      {text && !(item.kind === "text" && item.streaming) && (
        <div className="absolute top-0 right-0 opacity-0 transition-opacity group-hover/msg:opacity-100">
          <ObjectActionsMenu
            obj={{
              kind: "chat.message",
              id: `${session}/${id}`,
              title: `${item.kind === "user" ? "You" : seatName}: ${text.split("\n")[0]?.slice(0, 80) ?? ""}`,
              body: text,
            }}
            align="end"
          />
        </div>
      )}
    </div>
  )
})

/** A hit as one line: the text around the first match, without the Markdown marks. */
function excerpt(snippet: string, q: string): { before: string; hit: string; after: string } {
  const flat = snippet
    .replace(/```[a-z]*|[`*_>#|]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
  const needle = q.trim().toLowerCase()
  const at = needle ? flat.toLowerCase().indexOf(needle) : -1
  if (at < 0) return { before: flat.slice(0, 180), hit: "", after: "" }
  const start = Math.max(0, at - 48)
  return {
    before: (start > 0 ? "…" : "") + flat.slice(start, at),
    hit: flat.slice(at, at + needle.length),
    after: flat.slice(at + needle.length, at + needle.length + 140),
  }
}

/** Search the whole chat; a hit is read back to and scrolled to. */
function SearchBar({
  store,
  onJump,
  onClose,
}: {
  store: ConversationStore
  onJump: (id: string) => void
  onClose: () => void
}) {
  const [q, setQ] = useState("")
  const [asked, setAsked] = useState("")
  const [hits, setHits] = useState<SearchHit[] | null>(null)
  const [busy, setBusy] = useState(false)
  const run = async (e: FormEvent) => {
    e.preventDefault()
    if (!q.trim()) return
    setBusy(true)
    try {
      setHits(await store.search(q))
    } catch {
      setHits([])
    } finally {
      setAsked(q)
      setBusy(false)
    }
  }
  const jump = async (h: SearchHit) => {
    const id = await store.jumpTo(h)
    if (id) onJump(`${id}#${Date.now()}`)
  }
  return (
    <div className="border-b border-border px-5 py-2">
      {/* In the thread's column, like the composer. */}
      <div className="mx-auto flex w-full max-w-[58rem] flex-col gap-1.5">
        <form className="flex items-center gap-1.5" onSubmit={(e) => void run(e)}>
          <div className="relative min-w-0 flex-1">
            <Icon
              name="search"
              size={13}
              className="pointer-events-none absolute top-1/2 left-2 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && onClose()}
              placeholder="Search this chat…"
              aria-label="Search this chat"
              className="h-7 pl-7 text-xs"
            />
          </div>
          {hits && (
            <span className="shrink-0 font-mono text-[10.5px] text-muted-foreground" aria-live="polite">
              {hits.length === 0 ? "no matches" : hits.length === 1 ? "1 match" : `${hits.length} matches`}
            </span>
          )}
          <Button size="xs" variant="outline" type="submit" className="h-7" disabled={busy || !q.trim()}>
            {busy ? <Spinner className="size-3" /> : "Search"}
          </Button>
          <Button
            size="icon-xs"
            variant="ghost"
            type="button"
            className="size-6"
            title="Close search (Esc)"
            aria-label="Close search"
            onClick={onClose}
          >
            <Icon name="x" size={12} />
          </Button>
        </form>
        {hits && hits.length > 0 && (
          <div className="flex max-h-44 flex-col gap-px overflow-y-auto">
            {hits.map((h) => {
              const x = excerpt(h.snippet, asked)
              return (
                <Button
                  key={`${h.seq}`}
                  variant="ghost"
                  size="xs"
                  type="button"
                  className="h-7 w-full shrink-0 justify-start px-2 text-left font-sans text-[12.5px] font-normal"
                  onClick={() => void jump(h)}
                >
                  <span className="truncate text-muted-foreground">
                    {x.before}
                    {x.hit && <mark className="rounded-xs bg-primary/25 px-0.5 text-foreground">{x.hit}</mark>}
                    {x.after}
                  </span>
                </Button>
              )
            })}
          </div>
        )}
      </div>
    </div>
  )
}

/** Unsent text per session, kept across switching chats and reloads (this browser). */
const draftKey = (session: string) => `chat.draft.${session}`
const readDraft = (session: string) => {
  try {
    return localStorage.getItem(draftKey(session)) ?? ""
  } catch {
    return ""
  }
}
const writeDraft = (session: string, text: string) => {
  try {
    if (text) localStorage.setItem(draftKey(session), text)
    else localStorage.removeItem(draftKey(session))
  } catch {
    // storage off or full: the draft lives as long as the page
  }
}

function Composer({ store, session, seatName }: { store: ConversationStore; session: string; seatName: string }) {
  const busy = useChatBusy(store)
  const approval = useChat(store, (s) => s.approval)
  const waitingPiece = useCurrentSmallPiece()
  const [draft, setDraftState] = useState(() => readDraft(session))
  const setDraft = (text: string) => {
    setDraftState(text)
    writeDraft(session, text)
  }
  const [queue, setQueue] = useState<{ id: number; text: string }[]>([])
  const nextId = useRef(0)
  const queueRef = useRef(queue)
  queueRef.current = queue

  // When a run ends, send the next queued message.
  useEffect(
    () =>
      store.onRunEnd(() => {
        const [next, ...rest] = queueRef.current
        if (next === undefined) return
        setQueue(rest)
        // The store clears its run on the same event; send once it has.
        setTimeout(() => void store.send(next.text), 0)
      }),
    [store],
  )

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const text = draft.trim()
    if (!text) return
    setDraft("")
    if (busy || queueRef.current.length > 0) setQueue((q) => [...q, { id: nextId.current++, text }])
    else void store.send(text)
  }

  return (
    // A reference dragged from anywhere on the desk drops into the message as its reference.
    <div
      className="border-t border-border px-5 py-2.5"
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("application/x-surface-cite")) {
          e.preventDefault()
          e.dataTransfer.dropEffect = "copy"
        }
      }}
      onDrop={(e) => {
        const raw = e.dataTransfer.getData("application/x-surface-cite")
        if (!raw) return
        e.preventDefault()
        try {
          const parsed = JSON.parse(raw) as { ref?: string }
          if (parsed.ref) {
            setDraft(draft ? `${draft} ${parsed.ref}` : parsed.ref)
          }
        } catch {
          // ignore malformed drag payload
        }
      }}
    >
      <div className="@container/composer mx-auto flex w-full max-w-[58rem] flex-col gap-2">
        {waitingPiece && (
          <div
            data-slot="composer-waiting-piece"
            className="flex items-center gap-1.5 px-0.5 font-mono text-[10.5px] text-muted-foreground"
          >
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-chart-3" />
            <span className="min-w-0 truncate">
              Waiting on you: <strong className="font-semibold text-chart-3">{waitingPiece.label}</strong>
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <kbd className="rounded-xs border border-border bg-muted px-1 py-0.5 text-[9px]">⌥1–⌥9</kbd>
              <kbd className="rounded-xs border border-border bg-muted px-1 py-0.5 text-[9px]">⌥⏎</kbd>
              <span className="hidden @md/composer:inline">answer from here</span>
            </span>
          </div>
        )}
        {approval && (
          <div className="flex items-center gap-2 rounded-sm border border-chart-3/35 bg-chart-3/10 px-2.5 py-1.5 text-xs">
            <Icon name="shield-question-mark" size={13} className="shrink-0 text-chart-3" />
            <span className="min-w-0 flex-1 truncate">
              Approve <b>{approval.tool || "tool call"}</b>
              {approval.description ? `: ${approval.description}` : ""}
            </span>
            <Button size="sm" onClick={() => void store.answer("once")}>
              Allow
            </Button>
            {approval.standing && (
              <Button size="sm" variant="outline" onClick={() => void store.answer("session")}>
                Allow for session
              </Button>
            )}
            <Button size="sm" variant="ghost" onClick={() => void store.answer("deny")}>
              Deny
            </Button>
          </div>
        )}
        {queue.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {queue.map((q) => (
              <Badge key={q.id} variant="secondary" className="max-w-full gap-1 text-xs">
                <Icon name="clock" size={10} />
                <span className="max-w-64 truncate">{q.text}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  title="Remove"
                  onClick={() => setQueue((all) => all.filter((x) => x.id !== q.id))}
                >
                  <Icon name="x" size={10} />
                </Button>
              </Badge>
            ))}
            <span className="text-xs text-muted-foreground">
              queued: sent when the agent finishes, or stop it to send now
            </span>
          </div>
        )}
        <PromptInput onSubmit={submit}>
          <PromptInputTextarea
            value={draft}
            aria-label="Message"
            placeholder={busy ? `${seatName} is working. Type to queue the next message…` : `Message ${seatName}…`}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              handleComposerSmallPieceShortcut(e)
            }}
          />
          <PromptInputSubmit
            status={busy && !draft.trim() ? "streaming" : "ready"}
            onStop={store.stop}
            disabled={!busy && !draft.trim()}
          />
        </PromptInput>
      </div>
    </div>
  )
}

export default { views: { "chat/main": ChatView }, overlay: ApprovalsOverlay } satisfies ModuleWeb
