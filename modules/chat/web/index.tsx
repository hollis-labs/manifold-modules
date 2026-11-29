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
import { Input } from "@/components/ui/input"
import { MessageNotice } from "@/components/ui/message"
import { PromptInput, PromptInputSubmit, PromptInputTextarea } from "@/components/ui/prompt-input"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"
import { Spinner } from "@/components/ui/spinner"
import { ActivityLine, isFolded } from "./activity"
import { ApprovalsOverlay } from "./approvals"
import { LOCAL_PREFIX, LOCAL_SEATS, localSeats, setForwardSeats } from "./forward"
import { AskSwitch, fetchPatch, RenameField, SeatDetails, SeatMenu, SessionMenu, UsageStrip } from "./manage"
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

const stateTone: Record<State, string> = {
  stopped: "bg-[var(--color-muted-foreground)]",
  starting: "bg-amber-500",
  idle: "bg-emerald-500",
  running: "bg-sky-500 animate-pulse",
  stalled: "bg-orange-500",
  waiting: "bg-violet-500",
  crashed: "bg-red-500",
}

function StateDot({ state }: { state: State }) {
  return <span title={state} className={`inline-block size-2 shrink-0 rounded-full ${stateTone[state] ?? ""}`} />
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

  const select = useCallback(
    (id: string) => void desk.setArgs(win.id, { ...(win.args ?? {}), session: id }),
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
  const all = showHidden ? every : every.filter((s) => !hidden.includes(s.seat))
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
  const roster = orderRoster(all, pins, recentMin * 60_000, Date.now())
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
    onRename: (name: string) => renameSeat(s.seat, name),
    onChanged: reload,
    pinned: pins.includes(s.seat),
    hidden: hidden.includes(s.seat),
  })

  const [rosterCollapsed, setRosterCollapsed] = useState(false)

  useEffect(() => {
    desk.report(win.id, { kind: "chat", ref: selected ? `chat:${selected}` : "chat:seats" })
    void desk.setTitle(win.id, seat && session ? `Chat · ${seat.name}` : "Agent chat")
  }, [desk, win.id, selected, seat, session])

  return (
    <ResizablePanelGroup orientation="horizontal" className="h-full min-h-0 text-sm">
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
          <aside className="flex size-full min-h-0 flex-col gap-1 overflow-y-auto p-2">
            <div className="flex items-center justify-between px-1 pb-1 text-xs text-[var(--color-muted-foreground)]">
              <span>{reply ? `Seats on ${reply.host}` : "Seats"}</span>
              <Button type="button" variant="ghost" size="icon-xs" title="Refresh" onClick={() => void reload()}>
                <Icon name="refresh-cw" size={12} />
              </Button>
            </div>
            {error && <MessageNotice tone="error">{error}</MessageNotice>}
            {roster.pinned.length > 0 && (
              <div
                className="flex flex-col"
                onDragOver={(e: DragEvent) => dragging && e.preventDefault()}
                onDrop={() => dropOn(null)}
              >
                <span className="px-1 pt-1 text-[10px] uppercase tracking-wide text-[var(--color-muted-foreground)]">
                  Pinned
                </span>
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
                <div className="my-1 border-b border-[var(--color-border)]" />
              </div>
            )}
            {roster.rest.map((s) => (
              <SeatRow key={s.seat} {...rowProps(s)} recent={roster.recent.has(s.seat)} />
            ))}
            {reply && every.length === 0 && (
              <p className="px-1 text-xs text-[var(--color-muted-foreground)]">No seats on this host.</p>
            )}
            {hidden.length > 0 && (
              <Button
                variant="ghost"
                size="xs"
                className="mt-1 justify-start text-[var(--color-muted-foreground)]"
                onClick={() => setShowHidden((v) => !v)}
              >
                <Icon name={showHidden ? "eye-off" : "eye"} size={12} />
                {showHidden ? "Hide hidden seats" : `${hidden.length} hidden ${hidden.length === 1 ? "seat" : "seats"}`}
              </Button>
            )}
            <SeatDetails
              api={api}
              seat={details}
              open={!!details}
              onOpenChange={(o) => !o && setDetails(null)}
              onChanged={reload}
              onSelect={select}
            />
          </aside>
        </ResizablePanel>
      )}
      {!rosterCollapsed && <ResizableHandle aria-label="Resize the roster" />}
      <ResizablePanel id="thread" minSize={320}>
        <main className="flex size-full min-w-0 flex-col">
          {session && seat ? (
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
            />
          ) : (
            <ConversationEmptyState
              icon={<Icon name="messages-square" size={28} />}
              title="Pick a seat"
              description="A continuity seat keeps one long-running session; a concurrent seat can run several."
            />
          )}
        </main>
      </ResizablePanel>
    </ResizablePanelGroup>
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
  return (
    <div className={`group/seat relative flex flex-col ${hidden ? "opacity-60" : ""}`}>
      <div
        className={`absolute top-1 right-1 z-10 ${pinned ? "" : "opacity-0 group-hover/seat:opacity-100 has-[[data-popup-open]]:opacity-100"}`}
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
      </div>
      {renamingSeat ? (
        <div className="flex items-center gap-2 px-2 py-1 pr-7">
          <Icon name={continuity ? "user-round" : "users-round"} size={12} />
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
        <Button
          variant="ghost"
          size="xs"
          type="button"
          disabled={!!seat.error || busy}
          onClick={() => (only ? onSelect(only.id) : continuity ? onOpen(seat.seat) : undefined)}
          className={`h-auto w-full justify-start flex items-center gap-2 rounded px-2 py-1.5 text-left hover:bg-[var(--color-accent)] ${active ? "bg-[var(--color-accent)]" : ""}`}
          title={seat.error || seat.summary}
        >
          {only ? <StateDot state={only.state} /> : <Icon name={continuity ? "user-round" : "users-round"} size={12} />}
          <span className="min-w-0 flex-1 truncate font-medium">{seat.name}</span>
          {recent && <span title="Recently active" className="mr-5 size-1.5 shrink-0 rounded-full bg-sky-500" />}
        </Button>
      )}
      {seat.error && <p className="px-2 text-xs text-red-500">{seat.error}</p>}
      {!continuity && (
        <div className="ml-4 flex flex-col">
          {seat.sessions.map((s) =>
            renaming === s.id ? (
              <div key={s.id} className="flex items-center gap-2 px-2 py-0.5">
                <StateDot state={s.state} />
                <RenameField
                  value={s.title ?? ""}
                  onSave={(t) => void rename(s.id, t)}
                  onCancel={() => setRenaming("")}
                />
              </div>
            ) : (
              <div key={s.id} className="group/sess relative flex items-center">
                <Button
                  variant="ghost"
                  size="xs"
                  type="button"
                  onClick={() => onSelect(s.id)}
                  onDoubleClick={() => setRenaming(s.id)}
                  className={`h-auto w-full justify-start flex items-center gap-2 rounded px-2 py-1 pr-7 text-left text-xs hover:bg-[var(--color-accent)] ${s.id === selected ? "bg-[var(--color-accent)]" : ""}`}
                >
                  <StateDot state={s.state} />
                  <span className="min-w-0 flex-1 truncate">{s.title || "New session"}</span>
                </Button>
                <div className="absolute right-1 opacity-0 group-hover/sess:opacity-100 has-[[data-popup-open]]:opacity-100">
                  <SessionMenu canArchive onRename={() => setRenaming(s.id)} onArchive={() => void archive(s.id)} />
                </div>
              </div>
            ),
          )}
          {seat.sessions.length < seat.max_sessions && (
            <Button
              variant="ghost"
              size="xs"
              type="button"
              disabled={busy}
              onClick={() => onOpen(seat.seat)}
              className="h-auto w-full justify-start flex items-center gap-2 rounded px-2 py-1 text-left text-xs text-[var(--color-muted-foreground)] hover:bg-[var(--color-accent)]"
            >
              <Icon name="plus" size={12} /> New session
            </Button>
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
}: {
  api: ModuleAPI
  desk: Desk
  seat: Seat
  session: Session
  rosterCollapsed: boolean
  onToggleRoster: () => void
  onChanged: () => Promise<void>
  onSelect: (id: string) => void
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
  const showLogs = useCallback(async () => {
    if (logs) return setLogs(null)
    const r = await api
      .get<{ lines: string[] }>(`h/sessions/${encodeURIComponent(session.id)}/logs?lines=200`)
      .catch(() => ({ lines: ["(could not read the log)"] }))
    setLogs(r.lines)
  }, [api, session.id, logs])

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex items-center gap-2 border-b border-[var(--color-border)] px-3 py-2">
        <Button
          size="icon-xs"
          variant="ghost"
          title={rosterCollapsed ? "Show seats roster" : "Hide seats roster"}
          aria-label={rosterCollapsed ? "Show seats roster" : "Hide seats roster"}
          onClick={onToggleRoster}
        >
          <Icon name={rosterCollapsed ? "panel-left-open" : "panel-left-close"} size={14} />
        </Button>
        <StateDot state={session.state} />
        <div className="min-w-0 flex-1">
          {renaming ? (
            <div className="flex items-center gap-1 font-medium">
              {seat.name} ·
              <RenameField
                value={session.title ?? ""}
                onSave={(title) => {
                  setRenaming(false)
                  void fetchPatch(api, session.id, { title }).finally(() => void onChanged())
                }}
                onCancel={() => setRenaming(false)}
              />
            </div>
          ) : (
            <Button
              variant="ghost"
              size="xs"
              className="h-auto max-w-full justify-start truncate p-0 font-medium hover:bg-transparent"
              title="Rename this session"
              onClick={() => setRenaming(true)}
            >
              {seat.name}
              <span className="font-normal text-[var(--color-muted-foreground)]">
                {" "}
                · {session.title || "Untitled session"}
              </span>
            </Button>
          )}
          <div className="truncate text-xs text-[var(--color-muted-foreground)]">
            {session.state} · {seat.adapter}
            {seat.model ? ` · ${seat.model}` : ""}
            {seat.effort ? ` · ${seat.effort}` : ""}
            {session.last_error ? ` · ${session.last_error}` : ""}
          </div>
          {!seat.local && <UsageStrip api={api} session={session.id} seat={seat.seat} refresh={turnsDone} />}
        </div>
        {/* The app's own seats run in the app: no process to start, stop or read logs of. */}
        {!seat.local && <AskSwitch api={api} session={session.id} ask={!!session.ask} onChanged={onChanged} />}
        {seat.local ? null : session.state === "stopped" || session.state === "crashed" ? (
          <Button size="sm" variant="outline" disabled={!!acting} onClick={() => void act("start")}>
            Start
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={!!acting}
            onClick={() => void act("stop")}
            title="Stop the agent process (the session stays resumable)"
          >
            Stop
          </Button>
        )}
        {!seat.local && (
          <Button
            size="sm"
            variant="ghost"
            disabled={!!acting}
            onClick={() => void act("restart")}
            title="Stop and resume the agent"
          >
            Restart
          </Button>
        )}
        {seat.local ? null : seat.shape === "continuity" ? (
          <Button
            size="sm"
            variant="ghost"
            disabled={!!acting}
            onClick={() => void act("reset")}
            title="A fresh session that continues from the seat's progress and worklist"
          >
            Reset
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            disabled={!!acting}
            onClick={() => void act("archive")}
            title="Stop and archive this session"
          >
            Close
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => setSearching((v) => !v)} title="Search this chat">
          <Icon name="search" size={14} />
        </Button>
        {!seat.local && (
          <Button size="sm" variant="ghost" onClick={() => void showLogs()} title="Agent log">
            <Icon name="scroll-text" size={14} />
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          title="Pop out session into its own window"
          aria-label="Pop out session"
          onClick={() => void desk.open("chat", { key: session.id, args: { session: session.id } })}
        >
          <Icon name="external-link" size={14} />
        </Button>
      </header>
      {logs && (
        <pre className="max-h-48 overflow-auto border-b border-[var(--color-border)] bg-[var(--color-muted)] p-2 text-[11px] leading-tight">
          {logs.join("\n") || "(empty)"}
        </pre>
      )}
      {store && searching && <SearchBar store={store} onJump={setFocus} onClose={() => setSearching(false)} />}
      {store && <Thread store={store} session={session.id} seatName={seat.name} focus={focus} />}
      {store && <ActivityLine store={store} />}
      {store && <Composer store={store} session={session.id} />}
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
        <ConversationContent ref={contentRef} className="gap-2.5 p-3">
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
  return (
    <div data-item={id} className="group/msg relative rounded">
      <ChatItemView item={item} isLatest={isLatest} onSendReply={onSendReply} />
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
      setBusy(false)
    }
  }
  const jump = async (h: SearchHit) => {
    const id = await store.jumpTo(h)
    if (id) onJump(`${id}#${Date.now()}`)
  }
  return (
    <div className="flex flex-col gap-1 border-b border-[var(--color-border)] p-2">
      <form className="flex items-center gap-1.5" onSubmit={(e) => void run(e)}>
        <Input
          autoFocus
          value={q}
          onChange={(e) => setQ(e.target.value)}
          placeholder="Search this chat…"
          aria-label="Search this chat"
          className="h-7 text-xs"
        />
        <Button size="xs" type="submit" disabled={busy || !q.trim()}>
          {busy ? <Spinner className="size-3" /> : "Search"}
        </Button>
        <Button size="icon-xs" variant="ghost" type="button" title="Close search" onClick={onClose}>
          <Icon name="x" size={12} />
        </Button>
      </form>
      {hits && (
        <div className="flex max-h-48 flex-col overflow-y-auto">
          {hits.length === 0 && <p className="px-1 text-xs text-[var(--color-muted-foreground)]">No matches.</p>}
          {hits.map((h) => (
            <Button
              key={`${h.seq}`}
              variant="ghost"
              size="xs"
              type="button"
              className="h-auto justify-start whitespace-normal px-1 py-1 text-left text-xs"
              onClick={() => void jump(h)}
            >
              {h.snippet}
            </Button>
          ))}
        </div>
      )}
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

function Composer({ store, session }: { store: ConversationStore; session: string }) {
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
    <div
      className="flex flex-col gap-2 border-t border-[var(--color-border)] p-2"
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
      {waitingPiece && (
        <div
          data-slot="composer-waiting-piece"
          className="flex items-center justify-between gap-2 font-mono text-[10px] text-[var(--color-muted-foreground)]"
        >
          <span className="truncate">
            Waiting on you: <strong className="text-[var(--color-chart-3)]">{waitingPiece.label}</strong> ·{" "}
            <kbd className="rounded-xs border border-[var(--color-border)] bg-[var(--color-muted)] px-1 py-0.5 text-[9px]">
              ⌥1–⌥9
            </kbd>{" "}
            /{" "}
            <kbd className="rounded-xs border border-[var(--color-border)] bg-[var(--color-muted)] px-1 py-0.5 text-[9px]">
              ⌥⏎
            </kbd>{" "}
            answer without leaving this box
          </span>
        </div>
      )}
      {approval && (
        <div className="flex items-center gap-2 rounded border border-violet-500/40 bg-violet-500/10 px-2 py-1.5 text-xs">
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
          <span className="text-xs text-[var(--color-muted-foreground)]">
            queued: sent when the agent finishes, or stop it to send now
          </span>
        </div>
      )}
      <PromptInput onSubmit={submit}>
        <PromptInputTextarea
          value={draft}
          aria-label="Message"
          placeholder={busy ? "The agent is working. Type to queue the next message…" : "Message the seat…"}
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
  )
}

export default { views: { "chat/main": ChatView }, overlay: ApprovalsOverlay } satisfies ModuleWeb
