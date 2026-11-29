/**
 * The Operations board: Planned, Parked, the Queued band, In Flight, Landing and Complete.
 * The Queued band is its own frame in launch order, and is
 * the only place that is ordered: drag a workstream within it, or use its arrows (siblings
 * only). Dragging a card to a lane moves it. The board shows one level at a time: the top
 * concepts by default; "N inside" steps into one. What it shows is in the window's args
 * (parent, layout), so the agent knows the level in front.
 */
import {
  Icon,
  isOwnerTyping,
  useEvent,
  type ViewProps,
  WindowBreadcrumbs,
  type WindowCrumb,
  WindowPaneHeader,
  WindowStage,
} from "@hollis-labs/surface-page/sdk"
import { type DragEvent, type ReactNode, useCallback, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Input } from "@/components/ui/input"
import { Label } from "@/components/ui/label"
import { MessageNotice } from "@/components/ui/message"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { WorkstreamActions } from "./actions"
import { BoardActivity } from "./activity"
import { BoardAgents } from "./agents"
import { type BoardData, type Card, message, opsClient, STAGES, type Stage, stageLabel } from "./api"
import { Fleet } from "./fleet"
import { FollowupsView } from "./followups"
import { DRAG_TYPE, EventBusHeaderMonitor, WorkstreamCard } from "./parts"
import { SeedView } from "./seed"
import { Usage } from "./usage"
import { WorkstreamView } from "./workstream"

const MAIN: Stage[] = ["planned", "parked", "queued", "in_flight", "landing", "complete"]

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
  const layout =
    win.args.layout === "fleet"
      ? "fleet"
      : win.args.layout === "usage"
        ? "usage"
        : win.args.layout === "agents"
          ? "agents"
          : win.args.layout === "followups"
            ? "followups"
            : win.args.layout === "activity" || win.args.layout === "timeline"
              ? "activity"
              : win.args.layout === "cards"
                ? "cards"
                : "kanban"
  // Contract Rule 8: "Show settled" and "Dropped" unified into one "Show done (n)" toggle.
  const showDone =
    win.args.show_done === true || win.args.show_settled === true || win.args.dropped === true || layout === "activity"
  const [data, setData] = useState<BoardData | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [over, setOver] = useState<string | null>(null)
  const [making, setMaking] = useState(false)

  const load = useCallback(
    async (force = false) => {
      try {
        if (force) setBusy(true)
        const d = await ops.board(force, showDone)
        setData(d)
        setError(d.error ?? "")
      } catch (e) {
        setError(message(e))
      } finally {
        setBusy(false)
      }
    },
    [ops, showDone],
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
        parent && layout !== "activity" && layout !== "fleet" && layout !== "usage" && layout !== "agents"
          ? `ops:${parent}`
          : "ops",
    })
  }, [desk, win.id, parent, layout])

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
  const queued = useMemo(
    () => (data?.queue ?? []).map((id) => byID.get(id)).filter((w): w is Card => !!w && (w.parent ?? "") === parent),
    [data, byID, parent],
  )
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
    [activeWorkstream, desk, go, isWorkstreamPage, workstreamTrail],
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
  const enter = useCallback(
    (id: string) =>
      go({
        parent: id,
        view_workstream: undefined,
        workstream_page: undefined,
        workstream_trail: undefined,
        seed: undefined,
      }),
    [go],
  )

  const lanes: Stage[] = useMemo(() => [...MAIN, ...(showDone ? (["dropped"] as Stage[]) : [])], [showDone])
  const inLane = useCallback(
    (s: Stage) => level.filter((w) => w.stage === s).sort((a, b) => a.title.localeCompare(b.title)),
    [level],
  )
  const unknown = useMemo(() => level.filter((w) => !STAGES.some((s) => s === w.stage)), [level])
  const orderedWorkstreams = useMemo(
    () => lanes.flatMap((s) => (s === "queued" ? queued : inLane(s))),
    [lanes, queued, inLane],
  )
  const doneCount = useMemo(
    () => level.filter((w) => w.stage === "complete" || w.stage === "dropped" || Boolean(w.settled_at)).length,
    [level],
  )

  useEffect(() => {
    const isBoard = layout === "kanban" || layout === "cards"
    if (activeSeed || !isBoard || orderedWorkstreams.length === 0) return
    const onKey = (e: KeyboardEvent) => {
      if (isOwnerTyping(e)) return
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
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [activeSeed, activeWorkstream, isWorkstreamPage, layout, open, orderedWorkstreams])

  const layoutLabel =
    layout === "fleet"
      ? "Fleet"
      : layout === "usage"
        ? "Usage"
        : layout === "agents"
          ? "Agents"
          : layout === "followups"
            ? "Follow-ups"
            : layout === "activity"
              ? "Activity"
              : layout === "cards"
                ? "Cards"
                : "Kanban"

  const isBoardView = layout === "kanban" || layout === "cards"
  const inFlightCount = (data?.workstreams ?? []).filter((w) => w.stage === "in_flight").length

  const headerCrumbs = useMemo<WindowCrumb[]>(() => {
    const crumbs: WindowCrumb[] = [
      {
        id: "root",
        label: `Operations · ${layoutLabel}`,
        onSelect: () => {
          if (activeWorkstream) closeWorkstreamPane()
          else if (parent) go({ parent: "" })
          else if (layout === "fleet" && win.args.host) go({ host: undefined, host_page: undefined })
          else if (layout === "agents" && win.args.agent) go({ agent: undefined, agent_page: undefined })
          else if (layout === "usage" && win.args.source) go({ source: undefined, source_page: undefined })
        },
      },
    ]
    if (isBoardView || activeWorkstream) {
      for (const p of path) {
        crumbs.push({
          id: `parent:${p.id}`,
          label: p.title,
          onSelect: () =>
            go({
              parent: p.id,
              view_workstream: undefined,
              workstream_page: undefined,
              workstream_trail: undefined,
            }),
        })
      }
      for (let i = 0; i < workstreamTrail.length; i++) {
        const tid = workstreamTrail[i]
        const tw = byID.get(tid)
        crumbs.push({
          id: `trail:${tid}`,
          label: tw?.title || `ops:${tid}`,
          onSelect: () =>
            go({
              view_workstream: tid,
              workstream_trail: workstreamTrail.slice(0, i),
            }),
        })
      }
      if (activeWorkstream) {
        const aw = byID.get(activeWorkstream)
        crumbs.push({
          id: `ws:${activeWorkstream}`,
          label: aw?.title || `ops:${activeWorkstream}`,
        })
      }
    } else if (layout === "fleet" && typeof win.args.host === "string" && win.args.host) {
      crumbs.push({ id: `host:${win.args.host}`, label: win.args.host })
    } else if (layout === "agents" && typeof win.args.agent === "string" && win.args.agent) {
      crumbs.push({ id: `agent:${win.args.agent}`, label: win.args.agent })
    } else if (layout === "usage" && typeof win.args.source === "string" && win.args.source) {
      crumbs.push({ id: `source:${win.args.source}`, label: win.args.source })
    }
    return crumbs
  }, [
    layoutLabel,
    isBoardView,
    activeWorkstream,
    closeWorkstreamPane,
    go,
    parent,
    layout,
    win.args.host,
    win.args.agent,
    win.args.source,
    path,
    workstreamTrail,
    byID,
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
  // In the band: onto a queued sibling puts it before that one; anywhere else in the band, or
  // from another lane, queues it at the end.
  const dropInBand = (e: DragEvent, before?: string) => {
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
  const laneProps = (key: string, onDrop: (e: DragEvent) => void) => ({
    "data-over": over === key,
    onDragOver: (e: DragEvent) => {
      e.preventDefault()
      if (over !== key) setOver(key)
    },
    onDragLeave: (e: DragEvent) => {
      if (!e.currentTarget.contains(e.relatedTarget as Node)) setOver(null)
    },
    onDrop,
  })

  const card = (w: Card) => (
    <WorkstreamCard
      key={w.id}
      w={w}
      childWorkstreams={childrenByParent.get(w.id) ?? []}
      open={open}
      enter={enter}
      onRequestStatus={(id) => void ops.activity(id, true).then(() => load())}
      actions={<WorkstreamActions w={w} ops={ops} refresh={() => void load()} />}
    />
  )

  const unknownLane = unknown.length > 0 && (
    <section aria-label="Unknown stage" className="flex min-w-72 flex-col gap-2 p-2">
      <h3 className="font-semibold text-sm">Unknown stage</h3>
      {unknown.map(card)}
    </section>
  )

  const band = (
    <section
      aria-label="Queued, in launch order"
      data-ops-band
      className="flex min-w-0 flex-col gap-1.5 rounded-lg border-2 border-primary/40 border-dashed bg-background p-2 data-[over=true]:border-primary"
      {...laneProps("queued", (e) => dropInBand(e))}
    >
      <h3 className="flex items-center gap-1.5 px-1 font-semibold text-sm">
        <Icon name="list" size={14} />
        Queued, in launch order
        <Badge variant="secondary">{queued.length}</Badge>
      </h3>
      <p className="px-1 text-muted-foreground text-xs">Advisory: the order does not drive dispatch.</p>
      {queued.length === 0 && <p className="px-1 text-muted-foreground text-xs">Drag a workstream here to queue it.</p>}
      <ul className="flex flex-col gap-1.5">
        {queued.map((w, i) => (
          <li
            key={w.id}
            className="flex min-w-0 items-start gap-1.5"
            onDragOver={(e) => e.preventDefault()}
            onDrop={(e) => dropInBand(e, w.id)}
          >
            <div className="min-w-0 flex-1">
              <WorkstreamCard
                w={w}
                childWorkstreams={childrenByParent.get(w.id) ?? []}
                open={open}
                enter={enter}
                onRequestStatus={(id) => void ops.activity(id, true).then(() => load())}
                actions={
                  <span className="flex shrink-0">
                    <WorkstreamActions w={w} ops={ops} refresh={() => void load()} />
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move ${w.title} up`}
                      disabled={i === 0}
                      onClick={(e) => {
                        e.stopPropagation()
                        void act(() => ops.reorder(w.id, { dir: "up" }))
                      }}
                    >
                      <Icon name="arrow-up" />
                    </Button>
                    <Button
                      size="icon-xs"
                      variant="ghost"
                      aria-label={`Move ${w.title} down`}
                      disabled={i === queued.length - 1}
                      onClick={(e) => {
                        e.stopPropagation()
                        void act(() => ops.reorder(w.id, { dir: "down" }))
                      }}
                    >
                      <Icon name="arrow-down" />
                    </Button>
                  </span>
                }
              />
            </div>
          </li>
        ))}
      </ul>
    </section>
  )

  const lane = (s: Stage, wide = false): ReactNode => {
    if (s === "queued")
      return (
        <div key={s} className={wide ? "" : "w-72 shrink-0"}>
          {band}
        </div>
      )
    const list = inLane(s)
    return (
      <section
        key={s}
        aria-label={stageLabel(s)}
        className={`flex min-w-0 flex-col gap-1.5 rounded-md bg-muted/40 p-1.5 data-[over=true]:ring-2 data-[over=true]:ring-ring ${wide ? "" : "w-64 shrink-0"}`}
        {...laneProps(s, (e) => dropOnLane(e, s))}
      >
        <h3 className="flex items-center gap-1.5 px-1 font-medium text-sm">
          {stageLabel(s)}
          <Badge variant="secondary">{list.length}</Badge>
        </h3>
        <div
          className={wide ? "grid grid-cols-[repeat(auto-fill,minmax(16rem,1fr))] gap-1.5" : "flex flex-col gap-1.5"}
        >
          {list.map(card)}
        </div>
      </section>
    )
  }

  const workstreamsToolbar = (
    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2.5 rounded-md border border-border/80 bg-card/80 px-3.5 py-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="flex size-7 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
          <Icon name={layout === "cards" ? "layout-grid" : "columns-3"} size={14} />
        </span>
        <nav aria-label="Level" className="flex min-w-0 flex-wrap items-center gap-1 text-xs">
          <Button
            size="xs"
            variant={parent ? "ghost" : "secondary"}
            className="h-6 px-2 font-mono text-[11px]"
            onClick={() => go({ parent: "" })}
          >
            All Workstreams
          </Button>
          {path.map((p) => (
            <span key={p.id} className="flex items-center gap-1">
              <Icon name="chevron-right" size={12} className="text-muted-foreground" />
              <Button
                size="xs"
                variant={p.id === parent ? "secondary" : "ghost"}
                className="h-6 px-2 font-mono text-[11px]"
                onClick={() => go({ parent: p.id })}
              >
                {p.title}
              </Button>
            </span>
          ))}
          {parent && (
            <Button
              size="icon-xs"
              variant="ghost"
              className="size-6"
              onClick={(e) => open(parent, e.metaKey || e.ctrlKey || e.shiftKey)}
              onAuxClick={(e) => {
                if (e.button === 1) {
                  e.preventDefault()
                  open(parent, true)
                }
              }}
              title="Inspect this workstream (⌘-click to open in new window)"
              aria-label="Inspect this workstream"
            >
              <Icon name="panel-right-open" size={12} />
            </Button>
          )}
        </nav>
        <div className="hidden items-center gap-1.5 sm:flex">
          <Badge
            variant="outline"
            className="h-4 border-primary/40 bg-primary/10 px-1.5 font-mono text-[10px] text-primary"
          >
            {inFlightCount} in flight
          </Badge>
          <Badge variant="secondary" className="h-4 px-1.5 font-mono text-[10px]">
            {level.length} shown
          </Badge>
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="xs"
          variant={showDone ? "secondary" : "ghost"}
          className="h-6 gap-1 px-2 font-mono text-[11px]"
          onClick={() =>
            go({
              show_done: !showDone ? true : undefined,
              show_settled: undefined,
              dropped: undefined,
            })
          }
          aria-pressed={showDone}
        >
          <Icon name={showDone ? "eye-off" : "eye"} size={11} />
          Show done{doneCount > 0 ? ` (${doneCount})` : ""}
        </Button>
        <div className="h-4 w-px bg-border/70" />
        <Button
          size="xs"
          variant={making ? "secondary" : "outline"}
          className="h-6 gap-1 px-2 font-mono text-[11px]"
          onClick={() => setMaking((v) => !v)}
        >
          <Icon name="plus" size={12} />
          New
        </Button>
        <Button
          size="xs"
          variant="outline"
          className="h-6 gap-1 px-2 font-mono text-[11px]"
          onClick={(e) => {
            if (e.metaKey || e.ctrlKey || e.shiftKey) void desk.run("ops.seed")
            else go({ seed: true })
          }}
          title="Seed Operations from the tracker (⌘-click for new window)"
        >
          <Icon name="sprout" size={12} />
          Seed
        </Button>
      </div>
    </div>
  )

  const workstreamDetailPane = activeWorkstream ? (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <WindowPaneHeader
        title={byID.get(activeWorkstream)?.title || `ops:${activeWorkstream}`}
        icon="radar"
        onBack={isWorkstreamPage || workstreamTrail.length > 0 ? stepBackWorkstream : undefined}
        onExpand={!isWorkstreamPage ? () => go({ workstream_page: true }) : undefined}
        onPopOut={() => void desk.run("ops.open", { id: activeWorkstream })}
        popOutTitle="Pop out workstream into its own window"
        onClose={closeWorkstreamPane}
      />
      <div className="min-h-0 flex-1 overflow-hidden">
        <WorkstreamView
          win={{ ...win, args: { ...win.args, id: activeWorkstream } }}
          desk={desk}
          api={api}
          onBack={stepBackWorkstream}
          onOpenWorkstream={(nextId, newWin) => open(nextId, newWin)}
        />
      </div>
    </div>
  ) : null

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      {/* Invariant Top Subnav Bar — fixed layout across all views so tabs never jump */}
      <div className="flex h-11 shrink-0 items-center justify-between gap-2 border-b bg-card/30 px-3">
        <div className="flex min-w-0 items-center gap-2">
          <Icon name="radar" className="size-4 shrink-0 text-primary" />
          {headerCrumbs.length > 1 ? (
            <WindowBreadcrumbs crumbs={headerCrumbs} />
          ) : (
            <>
              <span className="font-semibold text-sm tracking-tight">Operations</span>
              <span className="text-border">/</span>
              <Badge variant="outline" className="h-5 px-2 font-mono text-[11px] text-muted-foreground">
                {layoutLabel}
              </Badge>
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          <EventBusHeaderMonitor activeCount={inFlightCount} />
          <ToggleGroup
            size="sm"
            spacing={0}
            value={[layout]}
            onValueChange={(v: string[]) =>
              v[0] &&
              go({
                layout: v[0],
                view_workstream: undefined,
                workstream_page: undefined,
                workstream_trail: undefined,
              })
            }
            aria-label="Layout"
          >
            <ToggleGroupItem value="kanban" aria-label="Kanban" title="Kanban Board" className="size-7 p-0">
              <Icon name="columns-3" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem value="cards" aria-label="Cards" title="Cards Grid" className="size-7 p-0">
              <Icon name="layout-grid" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem value="activity" aria-label="Activity" title="Activity Stream" className="size-7 p-0">
              <Icon name="activity" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem value="fleet" aria-label="Fleet" title="Fleet Telemetry" className="size-7 p-0">
              <Icon name="server" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem value="agents" aria-label="Agents" title="Agents & Sessions" className="size-7 p-0">
              <Icon name="bot" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem value="usage" aria-label="Usage" title="Provider Usage & Quotas" className="size-7 p-0">
              <Icon name="gauge" size={14} />
            </ToggleGroupItem>
            <ToggleGroupItem
              value="followups"
              aria-label="Follow-ups"
              title={`Follow-ups${(data?.followups.length ?? 0) > 0 ? ` (${data?.followups.length})` : ""}`}
              className="relative size-7 p-0"
            >
              <Icon name="bookmark-check" size={14} />
              {(data?.followups.length ?? 0) > 0 && (
                <span className="absolute top-1 right-1 size-1.5 rounded-full bg-primary" />
              )}
            </ToggleGroupItem>
          </ToggleGroup>
          <Button
            size="icon-xs"
            variant="ghost"
            className="size-7"
            aria-label="Refresh"
            title="Refresh"
            onClick={() => void load(true)}
            disabled={busy}
          >
            {busy ? <Spinner /> : <Icon name="refresh-cw" size={14} />}
          </Button>
        </div>
      </div>
      {error && layout !== "agents" && (
        <div className="flex shrink-0 items-center justify-between border-b bg-destructive/10 px-3 py-1.5">
          <MessageNotice tone="error">{error}</MessageNotice>
          <Button size="xs" variant="outline" onClick={() => void load(true)}>
            Retry
          </Button>
        </div>
      )}
      {making && isBoardView && (
        <NewForm
          parent={parent}
          done={() => setMaking(false)}
          create={(w) => act(() => ops.create(w)).then(() => setMaking(false))}
        />
      )}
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
      ) : layout === "activity" ? (
        <WindowStage
          list={
            <BoardActivity
              win={win}
              desk={desk}
              api={api}
              workstreams={data.workstreams}
              onOpenWorkstream={(wsId, newWin) => open(wsId, newWin)}
            />
          }
          listWidthClass="md:w-[48%] lg:w-[50%]"
          aside={!isWorkstreamPage ? workstreamDetailPane : undefined}
          page={isWorkstreamPage ? workstreamDetailPane : undefined}
          onEscape={() => {
            if (activeWorkstream) {
              stepBackWorkstream()
              return true
            }
            return false
          }}
          onEnter={() => {
            if (activeWorkstream && !isWorkstreamPage) {
              go({ workstream_page: true })
              return true
            }
            return false
          }}
        />
      ) : (
        <WindowStage
          list={
            <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden p-3">
              {workstreamsToolbar}
              {level.length === 0 ? (
                <Empty className="flex-1">
                  <EmptyHeader>
                    <EmptyTitle>{parent ? "Nothing inside yet" : "No workstreams yet"}</EmptyTitle>
                    <EmptyDescription>
                      Add one with New, ask the agent, or seed the board from the tracker (a preview first; nothing is
                      written until you apply it).
                    </EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : layout === "kanban" ? (
                <div className="flex min-h-0 flex-1 items-start gap-2 overflow-auto">
                  {lanes.map((s) => lane(s))}
                  {unknownLane}
                </div>
              ) : (
                <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto">
                  {lanes.map((s) => lane(s, true))}
                  {unknownLane}
                </div>
              )}
            </div>
          }
          listWidthClass="md:w-[50%] lg:w-[54%]"
          aside={!isWorkstreamPage ? workstreamDetailPane : undefined}
          page={isWorkstreamPage ? workstreamDetailPane : undefined}
          onEscape={() => {
            if (activeWorkstream) {
              stepBackWorkstream()
              return true
            }
            if (parent) {
              const parentCard = byID.get(parent)
              go({ parent: parentCard?.parent ?? "" })
              return true
            }
            return false
          }}
          onEnter={() => {
            if (activeWorkstream && !isWorkstreamPage) {
              go({ workstream_page: true })
              return true
            }
            return false
          }}
        />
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
      className="flex shrink-0 flex-wrap items-end gap-2 border-b px-3 py-2"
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
      <Label className="flex flex-col items-start gap-1 text-xs">
        Title
        <Input value={title} onChange={(e) => setTitle(e.target.value)} className="w-72" autoFocus />
      </Label>
      <Label className="flex flex-col items-start gap-1 text-xs">
        Id (never changes)
        <Input value={slug} onChange={(e) => setID(e.target.value)} className="w-56 font-mono" />
      </Label>
      <Label className="flex flex-col items-start gap-1 text-xs">
        Owner
        <Input value={owner} onChange={(e) => setOwner(e.target.value)} className="w-40" />
      </Label>
      <Select value={stage} onValueChange={(v) => setStage(String(v) as Stage)}>
        <SelectTrigger size="sm" aria-label="Stage">
          <SelectValue>{(v: string) => stageLabel(v)}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          {MAIN.map((s) => (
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
