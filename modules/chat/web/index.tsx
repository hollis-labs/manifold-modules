/**
 * Agent chat: the seats a seat host runs, their sessions, and a chat with each.
 *
 * Left: seats. A continuity seat has one session (click the seat); a concurrent seat lists its
 * sessions and offers a new one. Right: the selected session's chat on the agent/chat wire
 * (packages/chat), with its state, stop/restart/reset and logs.
 *
 * The composer never blocks: text sent while the agent is working queues and goes when the
 * run ends; where the host offers it, Send now (Cmd/Ctrl+Enter) puts it into the running run
 * without stopping it. Interrupting is the explicit stop button. A run ends at the agent's
 * reply; what it goes on doing in the background is one quiet line above the composer, and a
 * turn it takes by itself is drawn as its own, saying why.
 *
 * The thread is the conversation: tool calls and reasoning fold into one activity line above
 * the composer (activity.tsx). A chat draws its latest messages at once and reads older ones
 * as you scroll up; search finds anything in it. The roster puts pinned seats first, then the
 * ones that answered recently (roster.ts). Approvals from every seat queue in one modal
 * (approvals.tsx), and anything the page can name can be forwarded to a seat (forward.ts).
 */
import {
  type AgentStart,
  type BackgroundTask,
  type ConversationStore,
  createConversationStore,
  localQueueStorage,
  type QueuedSession,
  queuedSessions,
  type SearchHit,
  sessionDraft,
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
import {
  type ComponentProps,
  type DragEvent,
  type FormEvent,
  memo,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Conversation,
  ConversationContent,
  ConversationEmptyState,
  ConversationScrollButton,
  ConversationViewport,
} from "@/components/ui/conversation"
import { FootLine, FootLineActions, FootLineCounts } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { InputGroup, InputGroupAddon, InputGroupInput } from "@/components/ui/input-group"
import { Item } from "@/components/ui/item"
import { Kbd } from "@/components/ui/kbd"
import { MessageNotice } from "@/components/ui/message"
import { MetaLine } from "@/components/ui/meta-line"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { PromptInput, PromptInputFooter, PromptInputSubmit, PromptInputTextarea } from "@/components/ui/prompt-input"
import { SectionLabel } from "@/components/ui/section-label"
import {
  Sidebar,
  SidebarBody,
  SidebarFooter,
  SidebarGroup,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarLayout,
  SidebarSubgroupLabel,
  SidebarToggle,
} from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ViewHeader } from "@/components/ui/view-header"
import { OverlayRegion } from "@/components/ui/window-scope"
import { ActivityLine, ActivityOverlay, type ContextChip, isFolded } from "./activity"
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
import { kindOf, OrgManager, RosterOrgNotes, RosterScopeControls, refreshAll, useRosterOrg, useWindowArgs } from "./org"
import { seatApprovalRequests } from "./requests"
import { movePin, orderRoster, parsePins } from "./roster"
import { rosterStartWidth } from "./roster-split"
import { createSessionQueue, createSessionRuntimeRegistry, type QueueRefusal, type SessionQueue } from "./session-queue"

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
/** Narrower than this (CSS pixels of the window), the roster opens as an OverlayPanel drawer (G7/G17). */
const SLIM_PX = 640

// Routine healthy states stay neutral (G10); state colours mark active work, waiting, or trouble.
const stateTone: Record<State, string> = {
  stopped: "border border-muted-foreground/60 bg-transparent",
  starting: "bg-warning animate-pulse motion-reduce:animate-none",
  idle: "bg-muted-foreground/55",
  running: "bg-info animate-pulse motion-reduce:animate-none",
  stalled: "bg-warning",
  waiting: "bg-attention",
  crashed: "bg-destructive",
}
const stateBadgeTone = {
  stopped: "neutral",
  starting: "warning",
  idle: "neutral",
  running: "info",
  stalled: "warning",
  waiting: "attention",
  crashed: "destructive",
} as const
const stateLabel: Record<State, string> = {
  stopped: "Stopped",
  starting: "Starting",
  idle: "Idle",
  running: "Running",
  stalled: "Stalled",
  waiting: "Waiting",
  crashed: "Crashed",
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

const stateTextTone: Record<State, string> = {
  stopped: "text-muted-foreground",
  starting: "text-warning",
  idle: "text-muted-foreground",
  running: "text-info",
  stalled: "text-warning",
  waiting: "text-attention",
  crashed: "text-destructive",
}

/** The state said once inline as a quiet dot + word (01-agent-chat header, G10). */
function StateBadge({ state }: { state: State }) {
  const tone = stateBadgeTone[state]
  return (
    <span
      title={stateSays[state] ?? state}
      className={`inline-flex shrink-0 items-center gap-1.5 type-label ${stateTextTone[state] ?? "text-muted-foreground"}`}
    >
      <Badge bare size="xs" tone={tone} aria-hidden="true" />
      <span>{stateLabel[state] ?? state}</span>
    </span>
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

type SessionRuntime = { sessionId: string; store: ConversationStore; queue: SessionQueue }
// A session with a queued message keeps its conversation open after its last chat window
// goes (another window in front, a closed window), so the message still goes when the run ends.
const sessionRuntimes = createSessionRuntimeRegistry<SessionRuntime>(
  (entry) => {
    entry.queue.dispose()
    entry.store.dispose()
  },
  (entry) => entry.queue.get().length > 0,
)
const runtimeKey = (at: QueuedSession) => `${at.base}:${at.session}`

/** Hold the session's runtime (its conversation and its queue), opening it if it is not open. */
function acquireRuntime(at: QueuedSession): SessionRuntime {
  const key = runtimeKey(at)
  return sessionRuntimes.acquire(key, () => {
    const store = createConversationStore({ base: at.base, agent: at.session, historyRuns: at.historyRuns })
    const queue = createSessionQueue(
      {
        send: (text) => store.trySend(text, { queued: true }),
        sendNow: (text) => store.trySend(text, { queued: true, now: true }),
        onRunEnd: store.onRunEnd,
        inputElsewhere: () => {
          const holder = store.get().holder
          return !!holder && holder !== store.attachment()
        },
      },
      localQueueStorage(at),
    )
    // Once nothing is queued, a runtime no window holds can go.
    queue.subscribe(() => {
      if (!queue.get().length) queueMicrotask(() => sessionRuntimes.settle(key))
    })
    // A queue kept from before a reload goes as soon as the agent is free.
    void store.start().then(() => {
      if (queue.get().length && !store.get().run) void queue.flush()
    })
    return { sessionId: at.session, store, queue }
  })
}

/** After a reload: send what was queued in this browser, with or without a chat window. */
function resumeQueuedSessions() {
  for (const at of queuedSessions()) {
    if (sessionRuntimes.has(runtimeKey(at))) continue
    acquireRuntime(at)
    sessionRuntimes.release(runtimeKey(at))
  }
}

function ChatOverlay(props: ComponentProps<typeof ApprovalsOverlay>) {
  useEffect(resumeQueuedSessions, [])
  return <ApprovalsOverlay {...props} />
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
  const restoreComposer = useRef(false)
  // The window's args (its session and roster scope) are written through one writer.
  const writeArgs = useWindowArgs(desk, win)
  const wasRoster = useRef(false)
  const [showRoster, setShowRoster] = useState(false)
  useEffect(() => {
    const el = rootRef.current
    if (!el) return
    const ro = new ResizeObserver(([entry]) => {
      if (!entry) return
      restoreComposer.current = Boolean(
        rootRef.current?.contains(document.activeElement) &&
          document.activeElement?.matches('textarea[aria-label="Message"]'),
      )
      setSlim(entry.contentRect.width < SLIM_PX)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const select = useCallback(
    (id: string) => {
      restoreComposer.current = true
      setShowRoster(false)
      writeArgs({ session: id })
    },
    [writeArgs],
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

  // Agency, division or cell, and kinds: the window's own view of the roster (org.tsx).
  const org = useRosterOrg(api, writeArgs, win, every, shown)
  const all = org.listed
  // The manager takes the conversation's place, in a slim window too, with or without a session;
  // closing it goes back to where it was opened from. The session's runtime stays with the window.
  const openManager = () => {
    org.openManager(slim ? "roster" : "thread")
    setShowRoster(false)
  }
  const closeManager = () => {
    setShowRoster(org.closeManager() === "roster")
    // Focus goes back to the roster's picker unless the roster or composer took it.
    requestAnimationFrame(() => {
      if (!rootRef.current?.contains(document.activeElement))
        rootRef.current?.querySelector<HTMLElement>("[data-scope-picker]")?.focus()
    })
  }
  const toggleHide = (seat: string) =>
    void setSetting(
      "chat.hidden_seats",
      (hidden.includes(seat) ? hidden.filter((h) => h !== seat) : [...hidden, seat]).join(","),
    )
  const [details, setDetails] = useState<Seat | null>(null)
  // Read once: the panel takes its width when it mounts, and the owner's drag keeps it from then on.
  const savedRosterWidth = useSetting<number>("chat.roster_width")
  const [rosterWidth] = useState(() => rosterStartWidth(savedRosterWidth))
  const pins = parsePins(useSetting<string>("chat.pinned_seats"))
  const recentMin = useSetting<number>("chat.recent_minutes") ?? 15
  const now = Date.now()
  // In a cell the lead comes first, ahead of pins; pins and recency order the rest.
  const roster = org.leadFirst(orderRoster(all, pins, recentMin * 60_000, now))
  const savePins = (next: string[]) => void setSetting("chat.pinned_seats", next.join(","))
  const togglePin = (seat: string) => savePins(pins.includes(seat) ? pins.filter((p) => p !== seat) : [...pins, seat])
  const [dragging, setDragging] = useState("")
  const dropOn = (before: string | null) => {
    if (dragging) savePins(movePin(pins, dragging, before))
    setDragging("")
  }
  const session = useMemo(() => every.flatMap((s) => s.sessions).find((s) => s.id === selected), [every, selected])
  const seat = useMemo(() => every.find((s) => s.seat === session?.seat), [every, session])
  // Session state belongs above both responsive layouts and survives roster navigation.
  const runtimes = useRef(new Map<string, SessionRuntime>())
  const [runtime, setRuntime] = useState<SessionRuntime | null>(null)
  const historyMessages = useSetting<number>("chat.history_messages") ?? 25
  const wireBase = seat?.wire_base ?? WIRE_BASE
  useEffect(() => {
    if (!selected || !session || !seat) {
      setRuntime(null)
      return
    }
    const at = { base: wireBase, session: selected, historyRuns: Math.max(1, Math.ceil(historyMessages / 2)) }
    const key = runtimeKey(at)
    let current = runtimes.current.get(key)
    if (!current) {
      current = acquireRuntime(at)
      runtimes.current.set(key, current)
    }
    setRuntime(current)
  }, [selected, session, seat, wireBase, historyMessages])
  useEffect(() => {
    const owned = runtimes.current
    return () => {
      for (const key of owned.keys()) sessionRuntimes.release(key)
      owned.clear()
    }
  }, [])

  useEffect(() => {
    if (slim && showRoster) {
      rootRef.current?.querySelector<HTMLElement>('aside [aria-current="true"]')?.focus()
    } else if (runtime && (restoreComposer.current || wasRoster.current)) {
      const composer = rootRef.current?.querySelector<HTMLElement>('textarea[aria-label="Message"]')
      if (composer) {
        composer.focus()
        restoreComposer.current = false
      }
    }
    wasRoster.current = showRoster
  }, [slim, showRoster, runtime])

  const rowProps = (s: Seat, leadTag?: boolean) => ({
    api,
    seat: s,
    selected,
    busy: busy === s.seat,
    onOpen: open,
    onSelect: select,
    onPin: togglePin,
    onHide: () => toggleHide(s.seat),
    onDetails: () => setDetails(s),
    tag: leadTag || org.lead === s.seat || s.kind === "lead" ? "Lead" : undefined,
    onRename: (name: string) => renameSeat(s.seat, name),
    onChanged: reload,
    pinned: pins.includes(s.seat),
    hidden: hidden.includes(s.seat),
    now,
  })

  useEffect(() => {
    desk.report(win.id, { kind: "chat", ref: selected ? `chat:${selected}` : "chat:seats" })
    void desk.setTitle(win.id, "Agents")
  }, [desk, win.id, selected])

  // The owner can fold the roster away on desktop, or open it as an overlay drawer when narrow.
  const [rosterOpen, setRosterOpen] = useState(true)
  const [collapsedDivs, setCollapsedDivs] = useState<Record<string, boolean>>({})
  const toggleDiv = (id: string) => setCollapsedDivs((prev) => ({ ...prev, [id]: !prev[id] }))
  const runningCount = useMemo(
    () => every.filter((s) => s.sessions.some((sess) => sess.state === "running")).length,
    [every],
  )
  const waitingCount = useMemo(
    () => every.filter((s) => s.sessions.some((sess) => sess.state === "waiting")).length,
    [every],
  )

  // Agency -> Division (with count) -> Cell -> Agents grouping when org structure is available.
  const hierarchy = useMemo(() => {
    if (!org.supported || org.agencies.length === 0) return null
    if (org.scope === "unassigned" || org.scope.startsWith("cell:")) return null
    const bySeat = new Map(roster.rest.map((s) => [s.seat, s]))
    const placed = new Set<string>()
    for (const a of org.agencies) {
      for (const d of a.divisions) {
        for (const m of d.members ?? []) placed.add(m)
        for (const c of d.cells ?? []) {
          for (const m of c.members ?? []) placed.add(m)
        }
      }
    }
    const unassigned = roster.rest.filter((s) => !placed.has(s.seat))
    const filterAgencyId = org.scope.startsWith("agency:") ? org.scope.slice("agency:".length) : ""
    const filterDivId = org.scope.startsWith("division:") ? org.scope.slice("division:".length) : ""
    const agenciesToShow = filterAgencyId
      ? org.agencies.filter((a) => a.id === filterAgencyId)
      : filterDivId
        ? org.agencies.filter((a) => a.divisions.some((d) => d.id === filterDivId))
        : org.agencies
    const foldUnassignedIntoSingle = org.scope === "all" && agenciesToShow.length === 1

    const groups = agenciesToShow
      .map((agency) => {
        const directSeats = foldUnassignedIntoSingle ? unassigned : []
        const divisions = agency.divisions
          .filter((d) => !filterDivId || d.id === filterDivId)
          .map((d) => {
            const seen = new Set<string>()
            const direct: Seat[] = []
            for (const id of d.members ?? []) {
              const s = bySeat.get(id)
              if (s && !seen.has(id)) {
                seen.add(id)
                direct.push(s)
              }
            }
            const cells = (d.cells ?? [])
              .map((c) => {
                const members: Seat[] = []
                const ordered = c.lead ? [c.lead, ...(c.members ?? []).filter((m) => m !== c.lead)] : (c.members ?? [])
                for (const id of ordered) {
                  const s = bySeat.get(id)
                  if (s && !seen.has(id)) {
                    seen.add(id)
                    members.push(s)
                  }
                }
                return { id: c.id, name: c.name, lead: c.lead, members }
              })
              .filter((c) => c.members.length > 0)
            const count = direct.length + cells.reduce((sum, c) => sum + c.members.length, 0)
            return { id: d.id, name: d.name, direct, cells, count }
          })
          .filter((d) => d.count > 0)
        const count = directSeats.length + divisions.reduce((sum, d) => sum + d.count, 0)
        return { id: agency.id, name: agency.name, showHeader: !filterDivId, directSeats, divisions, count }
      })
      .filter((a) => a.count > 0)

    const leftover = foldUnassignedIntoSingle ? [] : org.scope === "all" ? unassigned : []
    return { groups, leftover }
  }, [org.supported, org.agencies, org.scope, roster.rest])

  const rosterEl = (
    <Sidebar label="Agent seats">
      {/* Same 40px height and hairline as ViewHeader compact beside it so one line runs across. */}
      <SidebarHeader>
        {org.supported ? (
          <RosterScopeControls org={org} host={reply?.host ?? ""} onManage={openManager} />
        ) : (
          <>
            <SectionLabel>Seats</SectionLabel>
            <span className="min-w-0 flex-1 truncate type-label text-muted-foreground">{reply ? reply.host : ""}</span>
          </>
        )}
        <div className="ml-auto flex shrink-0 items-center gap-1">
          {waitingCount > 0 && (
            <Badge size="xs" tone="attention" dot>
              {waitingCount} need you
            </Badge>
          )}
          <IconButton
            type="button"
            variant="chrome-icon"
            size="icon-xs"
            title="Refresh"
            onClick={() => void refreshAll(reload, org.reload)}
            label="Refresh the roster"
            icon={<Icon name="refresh-cw" size={12} />}
          />
        </div>
      </SidebarHeader>
      <SidebarBody>
        {error && (
          <MessageNotice tone="error" className="px-2 py-1">
            {error}
          </MessageNotice>
        )}
        {roster.lead && <SeatRow {...rowProps(roster.lead, true)} recent={roster.recent.has(roster.lead.seat)} />}
        {roster.pinned.length > 0 && (
          <SidebarGroup onDragOver={(e: DragEvent) => dragging && e.preventDefault()} onDrop={() => dropOn(null)}>
            <SidebarGroupLabel>Pinned</SidebarGroupLabel>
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
          </SidebarGroup>
        )}
        {hierarchy ? (
          <>
            {hierarchy.groups.map((agency) => (
              <div key={agency.id} data-slot="roster-agency" className="flex flex-col">
                {agency.showHeader && (
                  <div className="flex min-h-6 items-center justify-between gap-2 px-1.5">
                    <span className="min-w-0 flex-1 truncate type-chrome text-foreground">{agency.name}</span>
                    <span className="shrink-0 type-label text-muted-foreground tabular-nums">
                      {agency.count} {agency.count === 1 ? "agent" : "agents"}
                    </span>
                  </div>
                )}
                {agency.directSeats.map((s) => (
                  <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
                ))}
                {agency.divisions.map((div) => {
                  const expanded = !collapsedDivs[div.id]
                  return (
                    <SidebarGroup key={div.id} data-slot="roster-division">
                      <SidebarGroupLabel
                        collapsible
                        expanded={expanded}
                        onToggle={() => toggleDiv(div.id)}
                        count={div.count}
                      >
                        {div.name}
                      </SidebarGroupLabel>
                      {expanded && (
                        <>
                          {div.direct.map((s) => (
                            <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
                          ))}
                          {div.cells.map((cell) => (
                            <div key={cell.id} data-slot="roster-cell" className="flex flex-col gap-0.5">
                              <SidebarSubgroupLabel>{cell.name}</SidebarSubgroupLabel>
                              {cell.members.map((s) => (
                                <SeatRow
                                  key={s.seat}
                                  {...rowProps(s, cell.lead === s.seat)}
                                  recent={roster.recent.has(s.seat)}
                                />
                              ))}
                            </div>
                          ))}
                        </>
                      )}
                    </SidebarGroup>
                  )
                })}
              </div>
            ))}
            {hierarchy.leftover.length > 0 && (
              <SidebarGroup>
                <SidebarGroupLabel count={hierarchy.leftover.length}>Unassigned</SidebarGroupLabel>
                {hierarchy.leftover.map((s) => (
                  <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
                ))}
              </SidebarGroup>
            )}
          </>
        ) : (
          roster.rest.length > 0 && (
            <SidebarGroup>
              {roster.pinned.length > 0 && <SidebarGroupLabel>All seats</SidebarGroupLabel>}
              {roster.rest.map((s) => (
                <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
              ))}
            </SidebarGroup>
          )
        )}
        {reply && every.length === 0 && (
          <p className="px-2 py-1 type-chrome text-muted-foreground">No seats on this host.</p>
        )}
        <RosterOrgNotes org={org} hasSeats={!!reply && every.length > 0} onManage={openManager} />
      </SidebarBody>
      <SidebarFooter>
        <FootLine variant="pane">
          <FootLineCounts>
            <span>
              {hidden.length > 0
                ? `${hidden.length} hidden${runningCount > 0 ? ` · ${runningCount} running` : ""}`
                : runningCount > 0
                  ? `${every.length} seats · ${runningCount} running`
                  : `${every.length} ${every.length === 1 ? "seat" : "seats"}`}
            </span>
          </FootLineCounts>
          {hidden.length > 0 && (
            <FootLineActions>
              <Button variant="ghost" size="xs" onClick={() => setShowHidden((v) => !v)}>
                {showHidden ? "Hide" : "Show"}
              </Button>
            </FootLineActions>
          )}
        </FootLine>
      </SidebarFooter>
      <SeatDetails
        api={api}
        seat={details}
        open={!!details}
        onOpenChange={(o) => !o && setDetails(null)}
        onChanged={reload}
        onSelect={select}
      />
    </Sidebar>
  )

  const threadEl = (
    <main className="flex size-full min-w-0 flex-col bg-background">
      {org.managing ? (
        <OrgManager
          api={api}
          desk={desk}
          agencies={org.agencies}
          status={org.status}
          error={org.error}
          agents={every.map((s) => ({ seat: s.seat, name: s.name, kind: kindOf(s.kind) }))}
          state={org.manager}
          setState={org.setManager}
          onChanged={org.reload}
          onClose={closeManager}
          onShow={(next) => {
            org.pickScope(next)
            closeManager()
          }}
        />
      ) : session && seat && runtime?.sessionId === selected ? (
        <SessionPane
          key={`${session.id}:${session.conversation_id ?? ""}`}
          store={runtime.store}
          queue={runtime.queue}
          api={api}
          desk={desk}
          seat={seat}
          session={session}
          onChanged={reload}
          onSelect={select}
          scopeNote={org.outside(seat.seat)}
          attentionCount={waitingCount}
          showAttentionCount={slim || !rosterOpen}
          narrow={slim}
        />
      ) : (
        <div className="flex h-full min-h-0 flex-col">
          <ViewHeader compact leading={<SidebarToggle />} title="Agent chat" />
          <ConversationEmptyState
            icon={<Icon name="messages-square" size={28} />}
            title="Pick a seat"
            description="A continuity seat keeps one long-running session; a concurrent seat can run several."
          />
        </div>
      )}
    </main>
  )

  return (
    <div ref={rootRef} className="h-full min-h-0 type-body">
      <SidebarLayout
        side="left"
        width="md"
        open={slim ? showRoster : rosterOpen}
        onOpenChange={(next) => {
          if (slim) setShowRoster(next)
          else setRosterOpen(next)
        }}
        sizePx={rosterWidth}
        onSizeChange={(px) => void setSetting("chat.roster_width", px).catch(() => {})}
        narrow="overlay"
        narrowBelow={SLIM_PX}
        sidebarTitle="Agent seats"
        shortcut
        collapsedHandle={false}
        sidebar={rosterEl}
        className="h-full"
      >
        {threadEl}
      </SidebarLayout>
    </div>
  )
}

// One row shape for a seat and for a session: a 16px lead (the state, or the seat's icon), the
// name, and on the right when it last said something. The row's actions take the time's place
// while the pointer or the keyboard is in the row, so nothing moves.
const rowBase = "flex-nowrap"
const rowTime =
  "pointer-events-none absolute right-2.5 type-label group-hover/row:opacity-0 group-focus-within/row:opacity-0 group-has-[[data-popup-open]]/row:opacity-0"
const rowActs =
  "absolute right-1 flex items-center opacity-0 group-hover/row:opacity-100 group-focus-within/row:opacity-100 has-[[data-popup-open]]:opacity-100"

const statePriority: State[] = ["running", "waiting", "crashed", "stalled", "starting", "idle", "stopped"]

function aggregateSeatState(sessions: Session[]): State | undefined {
  for (const st of statePriority) {
    if (sessions.some((s) => s.state === st)) return st
  }
  return undefined
}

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
    else if (continuity || canAdd) onOpen(seat.seat)
  }
  const aggState = !continuity && seat.sessions.length > 0 ? aggregateSeatState(seat.sessions) : undefined
  const rowState: State | undefined = seat.error ? "crashed" : (only?.state ?? aggState)
  const lead = seat.error ? (
    <StateDot state="crashed" />
  ) : rowState ? (
    <StateDot state={rowState} />
  ) : (
    <Icon name={continuity ? "user-round" : "users-round"} size={13} className="text-muted-foreground" />
  )
  const exceptionState: State | undefined = seat.error
    ? "crashed"
    : only && (only.state === "crashed" || only.state === "stalled" || only.state === "waiting")
      ? only.state
      : undefined
  const exceptionLabel =
    exceptionState === "waiting" ? "Waiting on you" : exceptionState ? stateLabel[exceptionState] : ""
  const exceptionReason = seat.error || only?.last_error || ""
  const rowAge = only
    ? only.state === "stopped" && since(only.last_event_at, now)
      ? `stopped · ${since(only.last_event_at, now)}`
      : since(only.last_event_at, now)
    : latest
      ? since(latest.last_event_at, now)
      : ""
  return (
    <div className={`flex flex-col ${hidden ? "opacity-60" : ""}`}>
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
          <Item
            as="button"
            size="dense"
            type="button"
            disabled={busy}
            selected={active}
            aria-current={active}
            onClick={() => {
              if (busy) return
              if (seat.error) onDetails()
              else openSeat()
            }}
            className={`${rowBase} ${exceptionState ? "items-start py-1" : ""} ${continuity ? "pr-11" : "pr-14"}`}
            title={seat.error || seat.summary}
          >
            <span className={`grid size-4 shrink-0 place-items-center ${exceptionState ? "mt-0.5" : ""}`}>{lead}</span>
            <span className="flex min-w-0 flex-1 flex-col">
              <span className="flex min-w-0 items-baseline gap-1.5">
                <span className="min-w-0 truncate">{seat.name}</span>
                {tag && <span className="shrink-0 type-label text-muted-foreground">{tag.toLowerCase()}</span>}
              </span>
              {exceptionState && (
                <span className="line-clamp-2 type-label text-muted-foreground">
                  <span className={stateTextTone[exceptionState]}>{exceptionLabel}</span>
                  {exceptionReason ? ` · ${exceptionReason}` : ""}
                </span>
              )}
            </span>
          </Item>
          {rowAge && (
            <span
              className={`${rowTime} tabular-nums ${exceptionState ? "top-1.5" : ""} ${recent ? "text-foreground" : "text-muted-foreground"}`}
            >
              {rowAge}
            </span>
          )}
          <div className={`${rowActs} ${exceptionState ? "top-1" : ""}`}>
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
            <SeatMenu
              seat={seat}
              pinned={pinned}
              hidden={hidden}
              onPin={() => onPin(seat.seat)}
              onHide={onHide}
              onDetails={onDetails}
              onRename={() => setRenamingSeat(true)}
            />
          </div>
        </div>
      )}
      {!continuity && seat.sessions.length > 0 && (
        // The sessions hang from a guide line under the seat's state dot (01-agent-chat).
        <div className="mb-0.5 ml-3 flex flex-col gap-0.5 border-l border-border-raised pl-2">
          {seat.sessions.map((s) => {
            const age = since(s.last_event_at, now)
            return renaming === s.id ? (
              <div key={s.id} className="flex h-7 items-center gap-2 px-1.5">
                <RenameField
                  value={s.title ?? ""}
                  onSave={(t) => void rename(s.id, t)}
                  onCancel={() => setRenaming("")}
                />
              </div>
            ) : (
              <div key={s.id} className="group/row relative flex items-center">
                <Item
                  as="button"
                  size="dense"
                  type="button"
                  selected={s.id === selected}
                  aria-current={s.id === selected}
                  onClick={() => onSelect(s.id)}
                  onDoubleClick={() => setRenaming(s.id)}
                  className={`${rowBase} pr-24`}
                >
                  <span className={`min-w-0 flex-1 truncate ${s.title ? "" : "text-muted-foreground"}`}>
                    {s.title || "Untitled session"}
                  </span>
                </Item>
                <span className={`${rowTime} inline-flex items-center gap-1 text-muted-foreground tabular-nums`}>
                  {s.state === "running" && <Badge bare size="xs" tone="info" aria-hidden="true" />}
                  <span>{age ? `${s.state} · ${age}` : "new"}</span>
                </span>
                <div className={rowActs}>
                  <SessionMenu canArchive onRename={() => setRenaming(s.id)} onArchive={() => void archive(s.id)} />
                </div>
              </div>
            )
          })}
        </div>
      )}
    </div>
  )
}

function SessionPane({
  store,
  queue,
  api,
  desk,
  seat,
  session,
  onChanged,
  onSelect,
  scopeNote,
  attentionCount = 0,
  showAttentionCount = false,
  narrow = false,
}: {
  store: ConversationStore
  queue: SessionQueue
  api: ModuleAPI
  desk: Desk
  seat: Seat
  session: Session
  onChanged: () => Promise<void>
  onSelect: (id: string) => void
  /** "Outside Build cell": the roster's scope leaves this agent out. */
  scopeNote?: string
  attentionCount?: number
  showAttentionCount?: boolean
  narrow?: boolean
}) {
  const [searching, setSearching] = useState(false)
  const [activityOpen, setActivityOpen] = useState(false)
  const [contextChips, setContextChips] = useState<ContextChip[]>([])
  const [focus, setFocus] = useState("")
  const [renaming, setRenaming] = useState(false)
  const [turnsDone, setTurnsDone] = useState(0)
  useEffect(() => store?.onRunEnd(() => setTurnsDone((n) => n + 1)), [store])

  const attachContext = useCallback((chip: Omit<ContextChip, "id">) => {
    const id = `${chip.kind}:${chip.ref}`
    setContextChips((prev) => (prev.some((c) => c.id === id) ? prev : [...prev, { ...chip, id }]))
  }, [])
  const removeContext = useCallback((id: string) => {
    setContextChips((prev) => prev.filter((c) => c.id !== id))
  }, [])
  const clearContext = useCallback(() => setContextChips([]), [])

  const handleCiteDragOver = useCallback((e: DragEvent) => {
    if (e.dataTransfer.types.includes("application/x-surface-cite")) {
      e.preventDefault()
      e.dataTransfer.dropEffect = "copy"
    }
  }, [])

  const handleCiteDrop = useCallback(
    (e: DragEvent) => {
      const raw = e.dataTransfer.getData("application/x-surface-cite")
      if (!raw) return
      e.preventDefault()
      try {
        const parsed = JSON.parse(raw) as {
          kind?: string
          canonical?: string
          raw?: string
          ref?: string
          label?: string
        }
        const ref = parsed.ref || parsed.raw || parsed.canonical || ""
        if (!ref) return
        const kind = parsed.kind || "ref"
        const chip = makeContextChip(kind, ref, parsed.label)
        attachContext(chip)
      } catch {
        // ignore malformed drag payload
      }
    },
    [attachContext],
  )

  useEffect(() => {
    const onAttach = (e: Event) => {
      const detail = (e as CustomEvent<{ kind?: string; ref?: string; canonical?: string; label?: string }>).detail
      const ref = detail?.ref || detail?.canonical || ""
      if (!ref) return
      attachContext(makeContextChip(detail?.kind || "ref", ref, detail?.label))
    }
    window.addEventListener("surface:chat-attach-context", onAttach)
    return () => window.removeEventListener("surface:chat-attach-context", onAttach)
  }, [attachContext])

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

  const modelSummary = [seat.model || seat.adapter, seat.effort].filter(Boolean).join(" · ")

  return (
    <div className="@container/chat flex h-full min-h-0 flex-col bg-background">
      <div className="@container/head shrink-0">
        <ViewHeader
          compact
          leading={
            <div className="flex items-center gap-0.5">
              <SidebarToggle />
              {showAttentionCount && attentionCount > 0 && (
                <span
                  data-slot="roster-attention-count"
                  className="type-identifier type-label text-attention tabular-nums"
                  title={`${attentionCount} need you`}
                >
                  {attentionCount}
                  <span className="sr-only"> need you</span>
                </span>
              )}
            </div>
          }
          title={seat.name}
          summary={
            <span className="inline-flex min-w-0 max-w-full items-center gap-2">
              {titled && (
                <span className="min-w-0 truncate" title={session.title || "Untitled session"}>
                  {session.title || "Untitled session"}
                </span>
              )}
              <StateBadge state={session.state} />
            </span>
          }
          trailing={
            <>
              <IconButton
                size="icon-xs"
                variant="chrome-icon"
                label="Search this chat"
                icon={<Icon name="search" size={13} />}
                aria-pressed={searching}
                onClick={() => setSearching((v) => !v)}
              />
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
            </>
          }
        >
          {!seat.local && stopped && (
            <Button size="xs" variant="outline" disabled={!!acting} onClick={() => void act("start")}>
              <Icon name="play" size={12} />
              Start
            </Button>
          )}
          {modelSummary && (
            <span className="inline-flex shrink-0 items-center gap-1 type-label text-muted-foreground">
              <Icon name="cpu" size={12} />
              <span className="type-identifier">{modelSummary}</span>
            </span>
          )}
          {scopeNote && <MetaLine items={[scopeNote]} />}
          {!seat.local && <UsageMeter api={api} session={session.id} seat={seat.seat} refresh={turnsDone} />}
          {!seat.local && <AskToggle api={api} session={session.id} ask={!!session.ask} onChanged={onChanged} />}
        </ViewHeader>
        {renaming && (
          <div className="px-3 py-2">
            <RenameField
              value={session.title ?? ""}
              onSave={(title) => {
                setRenaming(false)
                void fetchPatch(api, session.id, { title }).finally(() => void onChanged())
              }}
              onCancel={() => setRenaming(false)}
            />
          </div>
        )}
      </div>
      {session.last_error && (
        <div className="flex items-center gap-2 border-b border-destructive/25 bg-destructive/10 px-3 py-1 type-chrome text-destructive">
          <Icon name="triangle-exclamation-point" size={12} />
          <span className="min-w-0 flex-1 truncate" title={session.last_error}>
            {session.last_error}
          </span>
        </div>
      )}
      {logs && (
        <div className="flex max-h-56 flex-col border-b border-border bg-muted/60">
          <div className="flex h-7 shrink-0 items-center gap-2 pr-1 pl-3">
            <div>
              <SectionLabel>Agent log</SectionLabel>
            </div>
            <span className="flex-1 type-label text-muted-foreground">last {logs.length} lines</span>
            <IconButton
              size="icon-xs"
              variant="chrome-icon"
              title="Close the log"
              onClick={() => setLogs(null)}
              label="Close the log"
              icon={<Icon name="x" size={12} />}
            />
          </div>
          <pre className="type-identifier min-h-0 overflow-auto px-3 pb-2 type-body text-foreground/85">
            {logs.join("\n") || "(empty)"}
          </pre>
        </div>
      )}
      {store && searching && <SearchBar store={store} onJump={setFocus} onClose={() => setSearching(false)} />}
      <OverlayRegion className="relative flex min-h-0 flex-1 flex-col">
        {store && (
          <Thread store={store} session={session.id} seatName={seat.name} focus={focus} activityOpen={activityOpen} />
        )}
        {store && <ActivityOverlay store={store} open={activityOpen} onOpenChange={setActivityOpen} narrow={narrow} />}
      </OverlayRegion>
      {store && (
        <ActivityLine
          store={store}
          open={activityOpen}
          onOpenChange={setActivityOpen}
          onStop={store.stop}
          contextChips={contextChips}
          onRemoveContext={removeContext}
          onDragOver={handleCiteDragOver}
          onDrop={handleCiteDrop}
        />
      )}
      {store && (
        <Composer
          store={store}
          queue={queue}
          session={session.id}
          seatName={seat.name}
          contextChips={contextChips}
          onClearContext={clearContext}
          onDragOver={handleCiteDragOver}
          onDrop={handleCiteDrop}
        />
      )}
    </div>
  )
}

const Thread = memo(function Thread({
  store,
  session,
  seatName,
  focus,
  activityOpen = false,
}: {
  store: ConversationStore
  session: string
  seatName: string
  focus: string
  activityOpen?: boolean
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
        {/* Full-width column (G6): prose keeps readable measure, code wells and stubs use full width. */}
        <ConversationContent ref={contentRef} className="mt-auto w-full gap-3 px-6 pt-3 pb-2">
          <div
            data-slot="chat-stream-column"
            className={
              activityOpen
                ? "flex w-full min-w-0 flex-col gap-3 pb-100 @[480px]/chat:pb-0 @[880px]/chat:pr-[412px]"
                : "flex w-full min-w-0 flex-col gap-3"
            }
          >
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
          </div>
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
  // The first text of a run the agent started by itself: its header says who started it and why.
  const started = useChat(store, (s) => {
    const run = item?.kind === "text" ? item.runId : undefined
    const start = run ? s.agentRuns?.[run] : undefined
    return start?.first === id ? start : undefined
  })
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
      data-turn-start={started ? "" : undefined}
      className="group/msg relative rounded data-[row=user]:mt-4 data-[row=user]:first:mt-0 data-turn-start:mt-4 data-turn-start:first:mt-0 [[data-row=agent]+&:not([data-turn-start])_[data-slot=message-head]]:hidden data-[row=note]:px-0.5"
    >
      {started && (
        <div data-slot="turn-started-by">
          <MetaLine items={[startedBy(seatName, started)]} />
        </div>
      )}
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
          <InputGroup controlSize="xs" className="min-w-0 flex-1">
            <InputGroupAddon>
              <Icon name="search" size={13} />
            </InputGroupAddon>
            <InputGroupInput
              autoFocus
              value={q}
              onChange={(e) => setQ(e.target.value)}
              onKeyDown={(e) => e.key === "Escape" && onClose()}
              placeholder="Search this chat…"
              aria-label="Search this chat"
            />
          </InputGroup>
          {hits && (
            <span className="shrink-0 type-label text-muted-foreground" aria-live="polite">
              {hits.length === 0 ? "no matches" : hits.length === 1 ? "1 match" : `${hits.length} matches`}
            </span>
          )}
          <Button size="xs" variant="outline" type="submit" disabled={busy || !q.trim()}>
            {busy ? <Spinner className="size-3" /> : "Search"}
          </Button>
          <IconButton
            size="icon-xs"
            variant="chrome-icon"
            type="button"
            title="Close search (Esc)"
            onClick={onClose}
            label="Close search"
            icon={<Icon name="x" size={12} />}
          />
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
                  className=" w-full shrink-0 justify-start  text-left "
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

/** Who started a turn the agent took by itself, and why. */
function startedBy(seatName: string, start: AgentStart): string {
  const why = start.cause || start.auto
  return why ? `Started by ${seatName}: ${why}` : `Started by ${seatName}`
}

/** The key that sends now while the agent works: ⌘ on a Mac, Ctrl elsewhere. */
const onMac = () =>
  typeof navigator !== "undefined" && /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent)
const sendNowKey = () => (onMac() ? "⌘⏎" : "Ctrl⏎")

/**
 * What the agent runs in the background, as one quiet line: a dot and a count. It never holds
 * up a message. Its labels are a click away, in a popover.
 */
function BackgroundLine({ tasks }: { tasks: readonly BackgroundTask[] }) {
  const paused = tasks.filter((t) => t.state === "paused").length
  const n = tasks.length
  const what = `${n} background ${n === 1 ? "task" : "tasks"}`
  const says =
    paused === 0
      ? `${what} running`
      : paused === n
        ? `${what} paused`
        : `${what}: ${n - paused} running, ${paused} paused`
  return (
    <div data-slot="composer-background" className="flex items-center gap-1.5 px-0.5 type-label text-muted-foreground">
      <Badge size="xs" tone="info" dot aria-hidden />
      <span className="min-w-0 truncate">{says}</span>
      <Popover>
        <PopoverTrigger
          render={
            <IconButton
              type="button"
              size="icon-xs"
              label="Show the background tasks"
              icon={<Icon name="list" size={12} />}
            />
          }
        />
        <PopoverContent align="start" side="top">
          <SectionLabel>Background tasks</SectionLabel>
          <ul data-slot="background-tasks" className="flex flex-col gap-1">
            {tasks.map((t) => (
              <li key={t.id} className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate">{t.label}</span>
                <MetaLine items={[t.state === "paused" ? `${t.kind} · paused` : t.kind]} wrap={false} />
              </li>
            ))}
          </ul>
        </PopoverContent>
      </Popover>
    </div>
  )
}

/** The line beside the queued messages: why they wait, in the person's terms. */
function queueReason(refusal: QueueRefusal | null, seatName: string): string {
  if (!refusal) return `Queued. Goes when ${seatName} finishes.`
  switch (refusal.reason) {
    case "elsewhere":
      return "Not sent. Another window has the input."
    case "busy":
      return `Not sent yet. ${seatName} is still finishing.`
    case "unreachable":
      return "Not sent. The seat host is not answering."
    case "unsupported":
      return `Not sent now. ${seatName} cannot take a message while it works; it goes when it finishes.`
    default:
      return `Not sent. ${refusal.message || "The seat host refused it."}`
  }
}

function makeContextChip(kind: string, ref: string, label?: string): Omit<ContextChip, "id"> {
  const k = kind.toLowerCase()
  const isNote = k.includes("note") || k.includes("document")
  const isFile = k === "path" || k.includes("file")
  const kindLabel = isNote
    ? "Note"
    : isFile
      ? "File"
      : k.includes("task")
        ? "Task"
        : k.includes("workstream")
          ? "Workstream"
          : kind.split(".")[0]?.replace(/^./, (c) => c.toUpperCase()) || "Ref"
  const icon = isNote ? "file-text" : isFile ? "file-code" : k.includes("task") ? "list-checks" : "link-2"
  return { kind, kindLabel, label: label || ref, ref, icon }
}

function appendContextRefs(text: string, chips: ContextChip[]): string {
  const missing = chips.map((c) => c.ref).filter((r) => r && !text.includes(r))
  if (missing.length === 0) return text
  return text ? `${text}\n\n${missing.join(" ")}` : missing.join(" ")
}

function Composer({
  store,
  queue: sessionQueue,
  session,
  seatName,
  contextChips = [],
  onClearContext,
  onDragOver,
  onDrop,
}: {
  store: ConversationStore
  queue: SessionQueue
  session: string
  seatName: string
  contextChips?: ContextChip[]
  onClearContext?: () => void
  onDragOver?: (e: DragEvent) => void
  onDrop?: (e: DragEvent) => void
}) {
  const busy = useChatBusy(store)
  // The host takes a message into the running run: Send now is offered, and only then.
  const steer = useChat(store, (s) => s.steer === true)
  const background = useChat(store, (s) => s.background)
  const approval = useChat(store, (s) => s.approval)
  const waitingPiece = useCurrentSmallPiece()
  // One draft per session, shared by every chat window of it (and other tabs) as it is typed.
  const shared = useMemo(() => sessionDraft(session), [session])
  const draft = useSyncExternalStore(shared.subscribe, shared.get)
  const setDraft = shared.set
  const queue = useSyncExternalStore(sessionQueue.subscribe, sessionQueue.get)
  const refusal = useSyncExternalStore(sessionQueue.subscribe, sessionQueue.refusal)
  const textarea = useRef<HTMLTextAreaElement>(null)
  const chips = useRef<HTMLUListElement>(null)

  const submit = (e: FormEvent) => {
    e.preventDefault()
    const text = appendContextRefs(shared.get().trim(), contextChips)
    if (!text) return
    setDraft("")
    onClearContext?.()
    sessionQueue.enqueue(text)
    // Read the store, not this render: a send accepted a moment ago already made the agent busy.
    if (!store.get().run) void sessionQueue.flush()
  }

  /** While the agent works: into its run now, without stopping it. Held in the queue until the host takes it. */
  const sendNow = () => {
    const text = appendContextRefs(shared.get().trim(), contextChips)
    if (!text) return
    setDraft("")
    onClearContext?.()
    void sessionQueue.sendNow(sessionQueue.enqueue(text))
  }
  const offerNow = busy && steer

  /** Out of the queue and into the composer, before any draft, with the caret at the end. */
  const edit = (id: string) => {
    const text = sessionQueue.take(id)
    if (text === undefined) return
    const current = shared.get()
    const next = current.trim() ? `${text}\n\n${current}` : text
    setDraft(next)
    // After the chip (and a menu opened on it) has gone, so nothing hands the focus back elsewhere.
    requestAnimationFrame(() => {
      const t = textarea.current
      if (!t) return
      t.focus()
      t.setSelectionRange(next.length, next.length)
    })
  }
  /** Out of the queue; the keyboard's place moves to the next queued item, or to the message. */
  const removeChip = (id: string, index: number) => {
    sessionQueue.remove(id)
    requestAnimationFrame(() => {
      const left = chips.current?.querySelectorAll<HTMLElement>('[data-slot="queued-message"] button')
      const next = left?.[Math.min(index, left.length - 1)]
      ;(next ?? textarea.current)?.focus()
    })
  }

  return (
    // A reference dragged from anywhere on the desk attaches as a context chip above the composer.
    // Dock sits in the same column as the stream with no separate frame (01-agent-chat).
    <div className="shrink-0 px-6 pt-1.5 pb-3" onDragOver={onDragOver} onDrop={onDrop}>
      <div className="@container/composer flex w-full flex-col gap-2">
        {background && background.length > 0 && <BackgroundLine tasks={background} />}
        {waitingPiece && (
          <div
            data-slot="composer-waiting-piece"
            className="flex items-center gap-1.5 px-0.5 type-label text-muted-foreground"
          >
            <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-attention" />
            <span className="min-w-0 truncate">
              Waiting on you: <strong className="font-semibold text-attention">{waitingPiece.label}</strong>
            </span>
            <span className="ml-auto flex shrink-0 items-center gap-1">
              <Kbd size="xs">⌥1–⌥9</Kbd>
              <Kbd size="xs">⌥⏎</Kbd>
              <span className="hidden @md/composer:inline">answer from here</span>
            </span>
          </div>
        )}
        {approval && (
          <div className="flex items-center gap-2 rounded-md border border-attention/35 bg-attention/10 px-2.5 py-1.5 type-chrome">
            <Icon name="shield-question-mark" size={13} className="shrink-0 text-attention" />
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
          <div data-slot="composer-queue" className="flex flex-col gap-1 py-0.5">
            <ul ref={chips} aria-label="Queued messages" className="flex flex-col gap-1">
              {queue.map((q, index) => (
                <li key={q.id} data-slot="queued-message" className="flex min-w-0 items-start gap-2">
                  <span className="grid size-4 shrink-0 place-items-center pt-0.5 text-muted-foreground">
                    <Icon name="clock" size={13} />
                  </span>
                  <div className="flex min-w-0 flex-1 flex-col">
                    <Tooltip>
                      <TooltipTrigger
                        render={
                          <span className="line-clamp-2 max-w-[72ch] type-body text-foreground wrap-anywhere">
                            {q.text}
                          </span>
                        }
                      />
                      <TooltipContent className="whitespace-pre-wrap wrap-break-word">{q.text}</TooltipContent>
                    </Tooltip>
                    {index === queue.length - 1 && (
                      <span
                        data-slot="composer-queue-reason"
                        role="status"
                        className="type-label text-muted-foreground"
                      >
                        {queueReason(refusal, seatName)}
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0 items-center gap-0.5">
                    {steer && (
                      <Button type="button" size="xs" variant="ghost" onClick={() => void sessionQueue.sendNow(q.id)}>
                        Send now
                      </Button>
                    )}
                    <Button type="button" size="xs" variant="ghost" onClick={() => edit(q.id)}>
                      Edit
                    </Button>
                    <Button type="button" size="xs" variant="ghost" onClick={() => removeChip(q.id, index)}>
                      Remove
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
            {refusal?.reason === "elsewhere" ? (
              <div className="pl-6">
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  onClick={async () => {
                    if (await store.takeover()) await sessionQueue.flush()
                  }}
                >
                  Take over
                </Button>
              </div>
            ) : (
              refusal &&
              refusal.reason !== "unsupported" && (
                <div className="pl-6">
                  <Button type="button" size="xs" variant="outline" onClick={() => void sessionQueue.flush()}>
                    Retry
                  </Button>
                </div>
              )
            )}
          </div>
        )}
        <PromptInput onSubmit={submit}>
          <PromptInputTextarea
            ref={textarea}
            value={draft}
            aria-label="Message"
            placeholder={
              !busy
                ? `Message ${seatName}…`
                : steer
                  ? `Steer ${seatName}…`
                  : `${seatName} is working. Enter queues your message.`
            }
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (offerNow && e.key === "Enter" && (e.metaKey || e.ctrlKey) && !e.nativeEvent.isComposing) {
                e.preventDefault()
                sendNow()
                return
              }
              handleComposerSmallPieceShortcut(e)
            }}
          />
          <PromptInputFooter>
            <div className="flex items-center gap-0.5">
              {offerNow && draft.trim() && (
                <Button type="button" size="xs" variant="ghost" onClick={sendNow}>
                  <Icon name="send-horizontal" size={12} />
                  Send now
                  <Kbd size="xs">{sendNowKey()}</Kbd>
                </Button>
              )}
            </div>
            <PromptInputSubmit
              status={busy && !draft.trim() ? "streaming" : "ready"}
              queueCount={queue.length}
              onStop={store.stop}
              disabled={!busy && !draft.trim()}
            />
          </PromptInputFooter>
        </PromptInput>
      </div>
    </div>
  )
}

export default {
  requestSources: [seatApprovalRequests],
  views: { "chat/main": ChatView },
  overlay: ChatOverlay,
} satisfies ModuleWeb
