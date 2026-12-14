/**
 * The Operations board (06-operations-board design):
 * Four active lanes (Planned, Queued with ordinal launch order, In flight, Landing) + quiet
 * "N off the board" summary (Parked / Complete / Dropped), Board | List toggle, Filter menu,
 * single primary "+ New workstream", resizable right-hand Peek sidebar on desktop (G7) and
 * narrow LaneTabs + inline card peek below 860px (G16/G17).
 * Preserves all Ops sub-views (Activity, Fleet, Agents, Usage, Follow-ups, Seed) via the menu.
 */
import {
  Icon,
  isOwnerTyping,
  useEvent,
  useSidebarState,
  type ViewProps,
  WindowBreadcrumbs,
  type WindowCrumb,
} from "@hollis-labs/surface-page/sdk"
import { type DragEvent, useCallback, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { LaneTab, LaneTabs } from "@/components/ui/lane-tabs"
import { MessageNotice } from "@/components/ui/message"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { SidebarLayout } from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ViewHeader } from "@/components/ui/view-header"
import { OverlayRegion } from "@/components/ui/window-scope"
import { WorkstreamActions } from "./actions"
import { BoardActivity } from "./activity"
import { BoardAgents } from "./agents"
import { type BoardData, type Card, message, opsClient, STAGES, type Stage, stageLabel } from "./api"
import { BoardCard, isLandingReady } from "./board-card"
import { WorkstreamPeek } from "./board-peek"
import { Fleet } from "./fleet"
import { FollowupsView } from "./followups"
import { DRAG_TYPE } from "./parts"
import { SeedView } from "./seed"
import { Usage } from "./usage"
import { WorkstreamView } from "./workstream"

type ActiveLane = "planned" | "queued" | "in_flight" | "landing"
type FilterMode = "all" | "held" | "no_agent" | "stuck" | "unowned" | `owner:${string}`

const ACTIVE_LANES: { id: ActiveLane; label: string }[] = [
  { id: "planned", label: "Planned" },
  { id: "queued", label: "Queued" },
  { id: "in_flight", label: "In flight" },
  { id: "landing", label: "Landing" },
]

// The board mounts after the first fetch and remounts when the peek opens.
function usePaneWidth() {
  const [width, setWidth] = useState(1280)
  const ref = useCallback((element: HTMLDivElement | null) => {
    if (!element) return
    const measure = () => setWidth(element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  return [ref, width] as const
}

const LAYOUT_LABEL: Record<string, string> = {
  fleet: "Fleet",
  usage: "Usage",
  agents: "Agents",
  followups: "Follow-ups",
}

export function Board({ win, desk, api }: ViewProps) {
  const ops = useMemo(() => opsClient(api), [api])
  const parent = typeof win.args.parent === "string" ? win.args.parent : ""
  const activeWorkstream = typeof win.args.view_workstream === "string" ? win.args.view_workstream : ""
  const isWorkstreamPage = win.args.workstream_page === true
  const workstreamTrail = useMemo(
    () => (Array.isArray(win.args.workstream_trail) ? (win.args.workstream_trail as string[]) : []),
    [win.args.workstream_trail],
  )
  const activeSeed = win.args.seed === true
  const legacyActivity = win.args.layout === "activity" || win.args.layout === "timeline"
  const showActivity = legacyActivity || win.args.activity_stream === true
  const layout =
    win.args.layout === "fleet"
      ? "fleet"
      : win.args.layout === "usage"
        ? "usage"
        : win.args.layout === "agents"
          ? "agents"
          : win.args.layout === "followups"
            ? "followups"
            : win.args.layout === "cards" || win.args.layout === "list"
              ? "list"
              : "board"

  const showOffBoard =
    win.args.show_done === true || win.args.show_settled === true || win.args.dropped === true || showActivity

  const [data, setData] = useState<BoardData | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState<string | null>(null)
  const [making, setMaking] = useState(false)
  const [filter, setFilter] = useState<FilterMode>("all")
  const [activeLane, setActiveLane] = useState<ActiveLane>("in_flight")
  const [offBoardExpanded, setOffBoardExpanded] = useState(false)

  const peekSidebar = useSidebarState("ops.peek", { open: true, sizePx: 360 })
  const [containerRef, windowWidth] = usePaneWidth()
  const [boardPaneRef, boardWidth] = usePaneWidth()

  const isNarrowWindow = windowWidth < 860
  const useLaneTabs = isNarrowWindow || boardWidth < 886

  const load = useCallback(
    async (force = false) => {
      try {
        if (force) setBusy(true)
        // The collapsed off-board summary counts settled records too.
        const d = await ops.board(force, layout === "board" || layout === "list" || showOffBoard)
        setData(d)
        setError(d.error ?? "")
      } catch (e) {
        setError(message(e))
      } finally {
        setBusy(false)
      }
    },
    [ops, showOffBoard, layout],
  )
  useEffect(() => {
    void load()
  }, [load])
  useEvent("ops.changed", () => void load())
  useEvent("ops.activity", () => void load())

  const go = useCallback(
    (set: Record<string, unknown>) => {
      const next = { ...win.args, ...set }
      for (const [k, v] of Object.entries(next)) if (v === undefined) delete next[k]
      void desk.setArgs(win.id, next)
    },
    [desk, win.args, win.id],
  )

  useEffect(() => {
    desk.report(win.id, {
      kind: "data",
      ref:
        parent && !showActivity && layout !== "fleet" && layout !== "usage" && layout !== "agents"
          ? `ops:${parent}`
          : "ops",
    })
  }, [desk, win.id, parent, layout, showActivity])

  const byID = useMemo(() => new Map((data?.workstreams ?? []).map((w) => [w.id, w])), [data])
  const childrenByParent = useMemo(() => {
    const m = new Map<string, Card[]>()
    for (const w of data?.workstreams ?? []) {
      const p = w.parent ?? ""
      const list = m.get(p) ?? []
      list.push(w)
      m.set(p, list)
    }
    return m
  }, [data])

  const level = useMemo(() => (data?.workstreams ?? []).filter((w) => (w.parent ?? "") === parent), [data, parent])
  const matchesFilter = useCallback(
    (w: Card) => {
      if (filter.startsWith("owner:")) return w.owner === filter.slice(6)
      if (filter === "stuck") return Boolean(w.held || w.no_live_agent?.length)
      if (filter === "held") return Boolean(w.held)
      if (filter === "no_agent") return (w.no_live_agent?.length ?? 0) > 0
      if (filter === "unowned") return !w.owner
      return true
    },
    [filter],
  )

  const queued = useMemo(
    () => (data?.queue ?? []).map((id) => byID.get(id)).filter((w): w is Card => !!w && (w.parent ?? "") === parent),
    [data, byID, parent],
  )

  const inLane = useCallback(
    (s: Stage) => {
      if (s === "queued") return queued.filter(matchesFilter)
      return level
        .filter((w) => w.stage === s && matchesFilter(w))
        .sort((a, b) => {
          // Held and warning cards surface first in In flight, then alphabetical.
          const pa = a.held ? 0 : (a.no_live_agent?.length ?? 0) > 0 ? 1 : 2
          const pb = b.held ? 0 : (b.no_live_agent?.length ?? 0) > 0 ? 1 : 2
          if (pa !== pb) return pa - pb
          return a.title.localeCompare(b.title)
        })
    },
    [level, queued, matchesFilter],
  )

  const offBoard = useMemo(() => {
    const parked = level.filter((w) => w.stage === "parked")
    const complete = level.filter((w) => w.stage === "complete")
    const dropped = level.filter((w) => w.stage === "dropped")
    return { parked, complete, dropped, total: parked.length + complete.length + dropped.length }
  }, [level])

  const path = useMemo(() => {
    const out: Card[] = []
    for (let p = byID.get(parent); p && out.length < 8; p = p.parent ? byID.get(p.parent) : undefined) out.unshift(p)
    return out
  }, [byID, parent])

  const open = useCallback(
    (id: string, newWindow = false, asPage = false) => {
      if (newWindow) {
        void desk.run("ops.open", { id })
        return
      }
      // Clicking the already-selected card on narrow toggles its inline peek closed.
      if (!asPage && isNarrowWindow && activeWorkstream === id && !isWorkstreamPage) {
        go({ view_workstream: undefined, workstream_page: undefined, workstream_trail: undefined })
        return
      }
      const nextTrail =
        activeWorkstream && activeWorkstream !== id
          ? [...workstreamTrail.filter((t) => t !== activeWorkstream && t !== id), activeWorkstream]
          : workstreamTrail
      go({
        view_workstream: id,
        workstream_page: asPage || isWorkstreamPage ? true : undefined,
        workstream_trail: nextTrail.length > 0 ? nextTrail : undefined,
        seed: undefined,
      })
    },
    [activeWorkstream, desk, go, isNarrowWindow, isWorkstreamPage, workstreamTrail],
  )

  const closeWorkstreamPane = useCallback(() => {
    go({
      view_workstream: undefined,
      workstream_page: undefined,
      workstream_trail: undefined,
    })
  }, [go])

  const stepBackWorkstream = useCallback(() => {
    if (workstreamTrail.length > 0) {
      const prev = workstreamTrail[workstreamTrail.length - 1]
      const rest = workstreamTrail.slice(0, -1)
      go({
        view_workstream: prev,
        workstream_trail: rest.length > 0 ? rest : undefined,
      })
      return
    }
    if (isWorkstreamPage && activeWorkstream) {
      go({ workstream_page: undefined })
      return
    }
    closeWorkstreamPane()
  }, [activeWorkstream, closeWorkstreamPane, go, isWorkstreamPage, workstreamTrail])

  const orderedWorkstreams = useMemo(() => ACTIVE_LANES.flatMap((l) => inLane(l.id)), [inLane])

  const isBoardView = layout === "board" || layout === "list"

  useEffect(() => {
    if (showActivity || isWorkstreamPage || activeSeed || !isBoardView || orderedWorkstreams.length === 0) return
    const onKey = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.altKey ||
        isOwnerTyping(e) ||
        (e.target instanceof Element && e.target.closest('[role="menu"], [role="dialog"]'))
      )
        return
      if (e.key === "j" || e.key === "ArrowDown") {
        e.preventDefault()
        const idx = activeWorkstream ? orderedWorkstreams.findIndex((w) => w.id === activeWorkstream) : -1
        const next = orderedWorkstreams[Math.min(idx + 1, orderedWorkstreams.length - 1)]
        if (next) open(next.id, false, isWorkstreamPage)
      } else if (e.key === "k" || e.key === "ArrowUp") {
        e.preventDefault()
        const idx = activeWorkstream ? orderedWorkstreams.findIndex((w) => w.id === activeWorkstream) : 1
        const prev = orderedWorkstreams[Math.max(idx - 1, 0)]
        if (prev) open(prev.id, false, isWorkstreamPage)
      } else if (e.key === "Escape" && activeWorkstream) {
        e.preventDefault()
        stepBackWorkstream()
      } else if (e.key === "Enter" && activeWorkstream && !isWorkstreamPage) {
        const t = e.target instanceof Element ? e.target : null
        if (t?.closest("input, textarea, select, button, a, [role='menuitem']")) return
        e.preventDefault()
        go({ workstream_page: true })
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [
    showActivity,
    activeSeed,
    activeWorkstream,
    go,
    isBoardView,
    isWorkstreamPage,
    open,
    orderedWorkstreams,
    stepBackWorkstream,
  ])

  if (activeSeed) {
    return <SeedView win={win} desk={desk} api={api} onBack={() => go({ seed: undefined, plan: undefined })} />
  }

  const act = async (fn: () => Promise<unknown>) => {
    try {
      await fn()
      setError("")
    } catch (e) {
      setError(message(e))
    }
    void load()
  }

  const move = (id: string, stage: Stage) => {
    const w = byID.get(id)
    if (!w || w.stage === stage) return
    void act(() => ops.move(id, stage, "moved on the board"))
  }

  const dropOnLane = (e: DragEvent, stage: Stage) => {
    e.preventDefault()
    setOver(null)
    const id = e.dataTransfer.getData(DRAG_TYPE)
    if (id) move(id, stage)
  }

  const dropInQueue = (e: DragEvent, before?: string) => {
    e.preventDefault()
    e.stopPropagation()
    setOver(null)
    const id = e.dataTransfer.getData(DRAG_TYPE)
    const w = byID.get(id)
    if (!w || id === before) return
    if (w.stage !== "queued") return move(id, "queued")
    if (before) void act(() => ops.reorder(id, { before }))
    else {
      const last = queued[queued.length - 1]
      if (last && last.id !== id) void act(() => ops.reorder(id, { after: last.id }))
    }
  }

  const laneDropProps = (key: string, onDrop: (e: DragEvent) => void) => ({
    "data-over": over === key ? "true" : undefined,
    onDragOver: (e: DragEvent) => {
      e.preventDefault()
      if (over !== key) setOver(key)
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null)
    },
    onDrop,
  })

  // Summary counts (matches 06-operations-board header: "4 in flight · • 1 held · • 1 without an agent · 3 queued")
  const inFlightList = level.filter((w) => w.stage === "in_flight")
  const heldCount = level.filter((w) => Boolean(w.held) && w.stage !== "complete" && w.stage !== "dropped").length
  const noAgentCount = level.filter(
    (w) => (w.no_live_agent?.length ?? 0) > 0 && w.stage !== "complete" && w.stage !== "dropped",
  ).length
  const queuedCount = queued.length
  const landingList = inLane("landing")
  const landingReadyCount = landingList.filter((w) => isLandingReady(w)).length

  const summaryNode = isBoardView ? (
    <span className="inline-flex flex-wrap items-center gap-x-2 gap-y-0.5 type-label text-muted-foreground tabular-nums">
      <span>{inFlightList.length} in flight</span>
      {heldCount > 0 && (
        <>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1 text-foreground">
            <Badge bare size="xs" tone="attention" aria-hidden="true" />
            <span>{heldCount} held</span>
          </span>
        </>
      )}
      {noAgentCount > 0 && (
        <>
          <span aria-hidden="true">·</span>
          <span className="inline-flex items-center gap-1 text-foreground">
            <Badge bare size="xs" tone="warning" aria-hidden="true" />
            <span>{noAgentCount} without an agent</span>
          </span>
        </>
      )}
      <span aria-hidden="true">·</span>
      <span>{queuedCount} queued</span>
    </span>
  ) : null

  const headerCrumbs: WindowCrumb[] = [
    {
      id: "root",
      label: "Operations",
      onSelect: () => {
        if (activeWorkstream) closeWorkstreamPane()
        else if (parent) go({ parent: "" })
        else if (!isBoardView) go({ layout: "board" })
      },
    },
    ...path.map((p) => ({
      id: `parent:${p.id}`,
      label: p.title,
      onSelect: () => go({ parent: p.id, view_workstream: undefined, workstream_page: undefined }),
    })),
  ]

  const activeCard = activeWorkstream ? byID.get(activeWorkstream) : undefined

  const renderPeek = (w: Card, inline: boolean) => (
    <WorkstreamPeek
      w={w}
      childWorkstreams={childrenByParent.get(w.id) ?? []}
      ops={ops}
      inline={inline}
      onOpenFullPage={() => go({ workstream_page: true })}
      onOpenNewWindow={() => void desk.run("ops.open", { id: w.id })}
      onClose={closeWorkstreamPane}
      onMove={move}
      onRefresh={() => void load()}
      sendAction={<WorkstreamActions w={w} ops={ops} refresh={() => void load()} sendLabel="Send to orchestration" />}
    />
  )

  const renderCard = (w: Card, ordinal?: number, listMode = false) => {
    const selected = activeWorkstream === w.id
    return (
      <BoardCard
        key={w.id}
        w={w}
        childWorkstreams={childrenByParent.get(w.id) ?? []}
        selected={selected}
        ordinal={ordinal}
        listMode={listMode}
        narrow={isNarrowWindow}
        exceptionSendAction={
          isNarrowWindow && w.no_live_agent?.length ? (
            <WorkstreamActions w={w} ops={ops} refresh={() => void load()} sendLabel="Send to orchestration" />
          ) : undefined
        }
        onSelect={(id, newWin) => open(id, newWin)}
        onMove={move}
        onReorder={ordinal !== undefined ? (dir) => void act(() => ops.reorder(w.id, { dir })) : undefined}
        canMoveUp={ordinal !== undefined && ordinal > 1}
        canMoveDown={ordinal !== undefined && ordinal < queued.length}
        onRequestStatus={(id) => void act(() => ops.activity(id, true))}
        sendAction={<WorkstreamActions w={w} ops={ops} refresh={() => void load()} />}
        inlinePeek={isNarrowWindow && selected ? renderPeek(w, true) : undefined}
        onDragOverItem={ordinal !== undefined ? (e) => e.preventDefault() : undefined}
        onDropItem={ordinal !== undefined ? (e) => dropInQueue(e, w.id) : undefined}
      />
    )
  }

  const offBoardSection = offBoard.total > 0 && (
    <div className="mt-2 flex flex-col gap-1">
      <Button
        variant="ghost"
        size="sm"
        className="w-full justify-start"
        aria-expanded={offBoardExpanded}
        onClick={() => setOffBoardExpanded((v) => !v)}
      >
        <span>{offBoard.total} off the board</span>
        <Icon name={offBoardExpanded ? "chevron-down" : "chevron-right"} size={12} />
      </Button>
      <span className="px-2 type-label text-muted-foreground tabular-nums">
        {offBoard.parked.length} parked · {offBoard.complete.length} complete
        {offBoard.dropped.length > 0 ? ` · ${offBoard.dropped.length} dropped` : ""}
      </span>
      {offBoardExpanded && (
        <div className="mt-1 flex flex-col gap-2">
          {[...offBoard.parked, ...offBoard.complete, ...offBoard.dropped].map((w) => renderCard(w))}
        </div>
      )}
    </div>
  )

  const showingWorkstream = Boolean(activeWorkstream && isWorkstreamPage)
  const closeDialog = () => {
    if (showingWorkstream) go({ workstream_page: undefined })
    else go({ activity_stream: undefined, ...(legacyActivity ? { layout: "board" } : {}) })
  }

  const owners = [
    ...new Set(level.flatMap((w) => (w.owner && ACTIVE_LANES.some((lane) => lane.id === w.stage) ? [w.owner] : []))),
  ].sort()
  const filterLabel = filter.startsWith("owner:")
    ? filter.slice(6)
    : filter === "stuck"
      ? "Stuck"
      : filter === "held"
        ? "Held"
        : filter === "no_agent"
          ? "No agent"
          : filter === "unowned"
            ? "Unowned"
            : "Filter"

  const boardContent = (
    <div ref={boardPaneRef} className="@container flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
      {making && (
        <NewForm
          parent={parent}
          done={() => setMaking(false)}
          create={async (w) => {
            try {
              await ops.create(w)
              setMaking(false)
              setError("")
              await load()
            } catch (e) {
              setError(message(e))
            }
          }}
        />
      )}

      {/* Narrow lane tabs (when < 886px in Board mode, G17) */}
      {layout === "board" && useLaneTabs && (
        <LaneTabs label="Workstream lanes">
          {ACTIVE_LANES.map((lane) => {
            const list = inLane(lane.id)
            const laneTone =
              lane.id === "in_flight" && list.some((w) => w.held)
                ? "attention"
                : lane.id === "in_flight" && list.some((w) => (w.no_live_agent?.length ?? 0) > 0)
                  ? "warning"
                  : lane.id === "landing" && list.some((w) => isLandingReady(w))
                    ? "success"
                    : undefined
            return (
              <LaneTab
                key={lane.id}
                active={activeLane === lane.id}
                count={list.length}
                tone={laneTone}
                onClick={() => setActiveLane(lane.id)}
              >
                {lane.label}
              </LaneTab>
            )
          })}
        </LaneTabs>
      )}

      {level.length === 0 ? (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>{parent ? "Nothing inside yet" : "No workstreams yet"}</EmptyTitle>
            <EmptyDescription>
              Create a workstream with New workstream, or seed the board from the tracker.
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : layout === "list" ? (
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-4">
          {ACTIVE_LANES.map((lane) => {
            const list = inLane(lane.id)
            if (list.length === 0 && filter !== "all") return null
            return (
              <section key={lane.id} aria-label={lane.label} className="pt-3">
                <div className="flex items-baseline gap-2 border-b border-border pb-1.5">
                  <h2 className="type-chrome font-medium text-foreground">{lane.label}</h2>
                  <span className="type-label text-muted-foreground tabular-nums">{list.length}</span>
                </div>
                <div className="flex flex-col">
                  {list.map((w) => renderCard(w, lane.id === "queued" ? queued.indexOf(w) + 1 : undefined, true))}
                </div>
              </section>
            )
          })}
          {offBoardSection}
        </div>
      ) : (
        <div
          className={
            useLaneTabs
              ? "min-h-0 flex-1 overflow-y-auto px-3 pb-4"
              : "grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.22fr)_minmax(0,1fr)] gap-3 overflow-x-auto px-3"
          }
        >
          {ACTIVE_LANES.filter((l) => !useLaneTabs || l.id === activeLane).map((lane) => {
            const list = inLane(lane.id)
            const laneHeld = list.filter((w) => w.held).length
            const laneNoAgent = list.filter((w) => (w.no_live_agent?.length ?? 0) > 0).length
            const dropHandlers =
              lane.id === "queued"
                ? laneDropProps("queued", (e) => dropInQueue(e))
                : laneDropProps(lane.id, (e) => dropOnLane(e, lane.id))

            return (
              <section
                key={lane.id}
                aria-label={lane.label}
                className="flex min-h-0 min-w-0 flex-col data-[over=true]:bg-accent/30"
                {...dropHandlers}
              >
                <div className="flex shrink-0 items-baseline gap-1.5 px-0.5 pt-3 pb-2">
                  {!useLaneTabs && (
                    <>
                      <h2 className="type-chrome font-medium text-foreground">{lane.label}</h2>
                      <span className="type-label text-muted-foreground tabular-nums">{list.length}</span>
                    </>
                  )}
                  {lane.id === "queued" && (
                    <span className="ml-auto type-label text-muted-foreground">starts top first</span>
                  )}
                  {lane.id === "in_flight" && (laneHeld > 0 || laneNoAgent > 0) && (
                    <span
                      className={`${useLaneTabs ? "" : "ml-auto"} inline-flex items-center gap-2 type-label text-muted-foreground tabular-nums`}
                    >
                      {laneHeld > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <Badge bare size="xs" tone="attention" aria-hidden="true" />
                          <span>{laneHeld} held</span>
                        </span>
                      )}
                      {laneNoAgent > 0 && (
                        <span className="inline-flex items-center gap-1">
                          <Badge bare size="xs" tone="warning" aria-hidden="true" />
                          <span>{laneNoAgent} no agent</span>
                        </span>
                      )}
                    </span>
                  )}
                  {lane.id === "landing" && landingReadyCount > 0 && (
                    <span className="ml-auto inline-flex items-center gap-1 type-label text-muted-foreground tabular-nums">
                      <Badge bare size="xs" tone="success" aria-hidden="true" />
                      <span>{landingReadyCount} ready</span>
                    </span>
                  )}
                </div>

                <div className="flex min-h-0 flex-1 flex-col gap-2.5 overflow-y-auto pb-4">
                  {list.length === 0 ? (
                    <div className="rounded-lg border border-dashed border-border p-3 type-label text-muted-foreground">
                      {lane.id === "queued"
                        ? "Drag a workstream here to queue it."
                        : `No ${lane.label.toLowerCase()} workstreams.`}
                    </div>
                  ) : (
                    list.map((w) => renderCard(w, lane.id === "queued" ? queued.indexOf(w) + 1 : undefined))
                  )}
                  {lane.id === "landing" && !useLaneTabs && offBoardSection}
                  {useLaneTabs && lane.id !== "queued" && queued[0] && (
                    <Button
                      variant="ghost"
                      size="sm"
                      className="mt-1 w-full justify-between"
                      onClick={() => setActiveLane("queued")}
                    >
                      <span className="truncate type-label text-muted-foreground">
                        Starts next: <span className="text-foreground">{queued[0].title}</span>
                      </span>
                      <Icon name="chevron-right" size={12} />
                    </Button>
                  )}
                  {useLaneTabs && offBoardSection}
                </div>
              </section>
            )
          })}
        </div>
      )}
    </div>
  )

  return (
    <div ref={containerRef} className="flex h-full min-h-0 flex-col bg-background">
      <ViewHeader
        compact
        narrowSummaryRow={isBoardView}
        title={isBoardView ? "Operations" : `Operations · ${LAYOUT_LABEL[layout] ?? layout}`}
        breadcrumbs={headerCrumbs.length > 1 ? <WindowBreadcrumbs crumbs={headerCrumbs} /> : undefined}
        summary={summaryNode}
        viewSwitch={
          isBoardView ? (
            <ToggleGroup
              size="sm"
              spacing={0}
              value={[layout]}
              onValueChange={(v: string[]) => v[0] && go({ layout: v[0] })}
              aria-label="Board display"
            >
              <ToggleGroupItem value="board">
                <Icon name="columns-3" size={13} />
                Board
              </ToggleGroupItem>
              <ToggleGroupItem value="list">
                <Icon name="list" size={13} />
                List
              </ToggleGroupItem>
            </ToggleGroup>
          ) : (
            <Button size="xs" variant="outline" onClick={() => go({ layout: "board" })}>
              <Icon name="columns-3" size={13} />
              Back to Board
            </Button>
          )
        }
        primaryAction={
          isBoardView
            ? {
                id: "new-workstream",
                label: "New workstream",
                icon: <Icon name="plus" size={13} />,
                onSelect: () => {
                  setMaking((v) => !v)
                  setActiveLane("planned")
                },
              }
            : undefined
        }
        trailing={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <IconButton
                  variant="chrome-icon"
                  size="icon-sm"
                  label="Operations menu"
                  icon={<Icon name="ellipsis" size={14} />}
                />
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuItem disabled={busy} onClick={() => void load(true)}>
                <Icon name="refresh-cw" size={13} />
                Refresh operations
              </DropdownMenuItem>
              <DropdownMenuItem onClick={() => go({ seed: true })}>
                <Icon name="sprout" size={13} />
                Seed from tracker
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuLabel>Operations views</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => go({ layout: "board", view_workstream: undefined })}>
                  Board
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => go({ activity_stream: true })}>Activity stream</DropdownMenuItem>
                <DropdownMenuItem onClick={() => go({ layout: "fleet", view_workstream: undefined })}>
                  Fleet telemetry
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => go({ layout: "agents", view_workstream: undefined })}>
                  Agents & sessions
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => go({ layout: "usage", view_workstream: undefined })}>
                  Provider usage
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => go({ layout: "followups", view_workstream: undefined })}>
                  Follow-ups{(data?.followups.length ?? 0) > 0 ? ` (${data?.followups.length})` : ""}
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      >
        {isBoardView && (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button size="sm" variant={filter === "all" ? "outline" : "secondary"}>
                  <Icon name="list-filter" size={13} />
                  {filterLabel}
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuGroup>
                <DropdownMenuLabel>Filter workstreams</DropdownMenuLabel>
                <DropdownMenuItem onClick={() => setFilter("all")}>All workstreams</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setFilter("stuck")}>Stuck: held or no agent</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setFilter("held")}>Held ({heldCount})</DropdownMenuItem>
                <DropdownMenuItem onClick={() => setFilter("no_agent")}>
                  Without an agent ({noAgentCount})
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setFilter("unowned")}>Unowned</DropdownMenuItem>
              </DropdownMenuGroup>
              {owners.length > 0 && <DropdownMenuSeparator />}
              <DropdownMenuGroup>
                {owners.length > 0 && <DropdownMenuLabel>Owner</DropdownMenuLabel>}
                {owners.map((owner) => (
                  <DropdownMenuItem key={owner} onClick={() => setFilter(`owner:${owner}`)}>
                    {owner}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </ViewHeader>

      {error && layout !== "agents" && (
        <div className="flex shrink-0 items-center justify-between border-b bg-destructive/10 px-3 py-1.5">
          <MessageNotice tone="error">{error}</MessageNotice>
          <Button size="xs" variant="outline" onClick={() => void load(true)}>
            Retry
          </Button>
        </div>
      )}

      <OverlayRegion className="flex min-h-0 flex-1 flex-col">
        {layout === "fleet" ? (
          <Fleet win={win} desk={desk} api={api} />
        ) : layout === "usage" ? (
          <Usage win={win} desk={desk} api={api} />
        ) : layout === "agents" ? (
          <BoardAgents win={win} desk={desk} api={api} />
        ) : !data ? (
          <div className="flex flex-1 items-center justify-center">
            <Spinner />
          </div>
        ) : layout === "followups" ? (
          <FollowupsView
            followups={data.followups}
            workstreams={data.workstreams}
            ops={ops}
            onOpenWorkstream={(wsId, newWin) => open(wsId, newWin)}
            onRefresh={() => void load()}
          />
        ) : activeCard && !isNarrowWindow ? (
          <SidebarLayout
            side="right"
            width="peek"
            open={true}
            onOpenChange={(next) => {
              if (!next) closeWorkstreamPane()
            }}
            sizePx={peekSidebar.sizePx}
            onSizeChange={peekSidebar.setSizePx}
            narrow="overlay"
            narrowBelow={640}
            sidebarTitle={activeCard.title}
            collapsedHandle={false}
            sidebar={renderPeek(activeCard, false)}
          >
            {boardContent}
          </SidebarLayout>
        ) : (
          boardContent
        )}
      </OverlayRegion>
      {(showingWorkstream || showActivity) && (
        <Dialog
          scope="window"
          open
          onOpenChange={(next) => {
            if (!next) closeDialog()
          }}
        >
          <DialogContent width="workspace">
            <DialogHeader className="flex-row items-center gap-2">
              {showingWorkstream && workstreamTrail.length > 0 && (
                <IconButton
                  label="Previous workstream"
                  icon={<Icon name="arrow-left" size={14} />}
                  onClick={stepBackWorkstream}
                />
              )}
              <DialogTitle>{showingWorkstream ? "Workstream details" : "Activity stream"}</DialogTitle>
            </DialogHeader>
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
              {showingWorkstream ? (
                <WorkstreamView
                  key={activeWorkstream}
                  win={{ ...win, args: { ...win.args, id: activeWorkstream } }}
                  desk={desk}
                  api={api}
                  onBack={stepBackWorkstream}
                  onOpenWorkstream={(id, newWindow) => open(id, newWindow, true)}
                />
              ) : data ? (
                <BoardActivity
                  win={win}
                  desk={desk}
                  api={api}
                  workstreams={data.workstreams}
                  onOpenWorkstream={(id, newWindow) => open(id, newWindow, true)}
                />
              ) : error ? (
                <MessageNotice tone="error">{error}</MessageNotice>
              ) : (
                <Spinner />
              )}
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  )
}

function NewForm({
  parent,
  create,
  done,
}: {
  parent: string
  create: (w: { id: string; title: string; stage: Stage; owner?: string; parent?: string }) => Promise<void>
  done: () => void
}) {
  const [title, setTitle] = useState("")
  const [id, setID] = useState("")
  const [owner, setOwner] = useState("")
  const [stage, setStage] = useState<Stage>("planned")
  const slug =
    id ||
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48)
  return (
    <form
      className="flex shrink-0 flex-wrap items-end gap-2 border-b border-border bg-card/40 px-3 py-2.5"
      onSubmit={(e) => {
        e.preventDefault()
        if (title.trim())
          void create({
            id: slug,
            title: title.trim(),
            stage,
            owner: owner.trim() || undefined,
            parent: parent || undefined,
          })
      }}
    >
      <Label className="flex flex-col items-start gap-1">
        Title
        <Input value={title} onChange={(e) => setTitle(e.target.value)} className="w-72" autoFocus />
      </Label>
      <Label className="flex flex-col items-start gap-1">
        Slug
        <Input value={slug} onChange={(e) => setID(e.target.value)} className="w-52" />
      </Label>
      <Label className="flex flex-col items-start gap-1">
        Owner
        <Input value={owner} onChange={(e) => setOwner(e.target.value)} className="w-40" />
      </Label>
      <Select value={stage} onValueChange={(v) => setStage(String(v) as Stage)}>
        <SelectTrigger size="sm" aria-label="Stage">
          <SelectValue>{(v: string) => stageLabel(v)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {STAGES.map((s) => (
            <SelectItem key={s} value={s}>
              {stageLabel(s)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      <Button size="sm" type="submit" disabled={!title.trim()}>
        Create{parent ? " inside" : ""}
      </Button>
      <Button size="sm" variant="ghost" type="button" onClick={done}>
        Cancel
      </Button>
    </form>
  )
}
