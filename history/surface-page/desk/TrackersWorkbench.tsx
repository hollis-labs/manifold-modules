/**
 * Native Trackers Workbench (`web/src/desk/TrackersWorkbench.tsx`).
 *
 * Categorized native tracker for related groups of tasks, topics, initiatives, and checklists
 * that the user and agent work through together:
 * - Supports taxonomy tags and categories to group items as needed.
 * - Each item has a clear lifecycle/status field (`todo`, `in_progress`, `blocked`, `review`,
 *   `done`, `parked`) so progress is visible at a glance.
 * - Supports arbitrary `metadata` and `extras` JSON objects for the agent to attach and read
 *   structured context on any tracker or item, tucked behind a clean inspector toggle.
 */
import {
  BracesIcon,
  CheckCircle2Icon,
  CircleDashedIcon,
  CircleDotIcon,
  FolderKanbanIcon,
  ListChecksIcon,
  PauseCircleIcon,
  PlusIcon,
  RefreshCwIcon,
  SearchIcon,
  TagIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Input } from "@/components/ui/input"
import { Item, ItemGroup } from "@/components/ui/item"
import { MessageNotice } from "@/components/ui/message"
import { Progress } from "@/components/ui/progress"
import { SectionLabel } from "@/components/ui/section-label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Spinner } from "@/components/ui/spinner"
import { Textarea } from "@/components/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ViewHeader } from "@/components/ui/view-header"
import { CiteText } from "../cite/ui"
import { ObjectActionsMenu, useEvent, type ViewProps } from "../sdk"
import { call } from "../sdk/runtime"

export type TrackerLifecycle = "active" | "paused" | "completed" | "archived"
export type TrackerItemStatus = "todo" | "in_progress" | "blocked" | "review" | "done" | "parked"

export interface TrackerItem {
  id: string
  tracker_id: string
  title: string
  summary?: string
  lifecycle: TrackerItemStatus
  category: string
  tags: string[]
  position: number
  assignee?: string
  metadata: Record<string, unknown>
  extras: Record<string, unknown>
  updated_at: string
}

export interface TrackerList {
  id: string
  slug: string
  title: string
  summary: string
  category: string
  tags: string[]
  lifecycle: TrackerLifecycle
  metadata: Record<string, unknown>
  extras: Record<string, unknown>
  updated_at: string
}

const SEED_TRACKERS: TrackerList[] = [
  {
    id: "trk-surface-ade",
    slug: "surface-ade-evolution",
    title: "Surface ADE & Visual Workflows Evolution",
    summary: "Tracking collaborative visual planning, entity cards, change approval diffs, and module polish.",
    category: "Engineering",
    tags: ["surface", "frontend", "genui", "cards"],
    lifecycle: "active",
    metadata: { repo: "hollis-labs/surface", torque_project: "PRJ-20261118-0001" },
    extras: { agent_seat: "surface-lead", parallel_branch: "feat/surface-backend-next" },
    updated_at: "2026-11-22T21:20:00Z",
  },
  {
    id: "trk-basalisk-personal",
    slug: "basalisk-macos-migration",
    title: "Personal macOS App & Basalisk OS Integration",
    summary: "Migrating hand-rolled macOS integration patterns and agent history from local Basalisk to Surface.",
    category: "Personal App",
    tags: ["basalisk", "macos", "agent-history", "webkit"],
    lifecycle: "active",
    metadata: {
      snapshot_path: "example-host:/srv/data/backups/laptop-basalisk-snapshot-20261122",
      messages_captured: 3953,
    },
    extras: { source_commit: "0e24fcc", target_framework: "substrate+surface" },
    updated_at: "2026-11-22T21:15:00Z",
  },
  {
    id: "trk-agent-onboarding",
    slug: "agent-setup-playbooks",
    title: "Agent Setup, Standing Prompts & Reflexes",
    summary: "Patterns learned from Basalisk usage history for configuring new autonomous agents and seats.",
    category: "Agent Ops",
    tags: ["agents", "prompts", "reflexes", "tether"],
    lifecycle: "active",
    metadata: { catalog: "/var/lib/fabric/tether/catalog" },
    extras: { reference_db: "agent.db", runs_analyzed: 469 },
    updated_at: "2026-11-22T21:10:00Z",
  },
]

const SEED_ITEMS: TrackerItem[] = [
  {
    id: "ti-101",
    tracker_id: "trk-surface-ade",
    title: "Module Entity Cards in Chatstream & Cards Window",
    summary: "Render Ops Kanban, Agent session, Fleet host, Registry record, and Tracker cards via card_show/card_ask.",
    lifecycle: "done",
    category: "Cards & GenUI",
    tags: ["cards", "ops", "registry"],
    position: 1,
    assignee: "agent:frontend",
    metadata: { torque_task: "CW-20261122-0008", component: "web/src/cards/EntityCard.tsx" },
    extras: { supports_answerable: true, live_cite_hydration: true },
    updated_at: "2026-11-22T21:22:00Z",
  },
  {
    id: "ti-102",
    tracker_id: "trk-surface-ade",
    title: "Visual Planning: Architecture Flow, Bucket Triage & Phased Timeline",
    summary: "Interactive proposal canvas so human and agent align visually before execution begins.",
    lifecycle: "done",
    category: "Visual Alignment",
    tags: ["architecture", "triage", "timeline"],
    position: 2,
    assignee: "agent:frontend",
    metadata: { torque_task: "CW-20261122-0009", view: "surface.align" },
    extras: { modes: ["architecture", "triage", "timeline", "droppad"] },
    updated_at: "2026-11-22T21:24:00Z",
  },
  {
    id: "ti-103",
    tracker_id: "trk-surface-ade",
    title: "Drop Pad for Collections & File Copy/Move Staging",
    summary: "Drag-and-drop pad to bundle files/refs into shareable collections or stage file operations.",
    lifecycle: "done",
    category: "Visual Alignment",
    tags: ["droppad", "files", "collections"],
    position: 3,
    assignee: "agent:frontend",
    metadata: { view: "surface.align?mode=droppad" },
    extras: { clipboard_context_export: true },
    updated_at: "2026-11-22T21:25:00Z",
  },
  {
    id: "ti-104",
    tracker_id: "trk-surface-ade",
    title: "Visual Change Approvals with Now vs After Diff & Callouts",
    summary: "Highlight setting/config/architecture changes side-by-side with concern, warning, and info callouts.",
    lifecycle: "done",
    category: "Approvals",
    tags: ["approvals", "diff", "callouts"],
    position: 4,
    assignee: "agent:frontend",
    metadata: { torque_task: "CW-20261122-0010", registry_item: "card-approval" },
    extras: { view_modes: ["diff", "side-by-side", "architecture"] },
    updated_at: "2026-11-22T21:26:00Z",
  },
  {
    id: "ti-105",
    tracker_id: "trk-surface-ade",
    title: "Merge Parallel Backend Worktree (feat/surface-backend-next)",
    summary:
      "Pull Go SQLite stores and MCP tools from the parallel backend agent once CW-20261122-0008..0011 complete.",
    lifecycle: "in_progress",
    category: "Backend Integration",
    tags: ["surface-next-be", "go", "merge"],
    position: 5,
    assignee: "agent:backend",
    metadata: { worktree: "/workspace/example/hollis-labs/worktrees/surface-backend-next" },
    extras: { tasks: ["CW-20261122-0008", "CW-20261122-0009", "CW-20261122-0010", "CW-20261122-0011"] },
    updated_at: "2026-11-22T21:27:00Z",
  },
  {
    id: "ti-201",
    tracker_id: "trk-basalisk-personal",
    title: "Snapshot Local Basalisk Code & SQLite History to example-host",
    summary: "Checkpoint agent.db (3,953 messages, 469 runs) and source code to /srv/data/backups.",
    lifecycle: "done",
    category: "Data Migration",
    tags: ["snapshot", "sqlite", "example-host"],
    position: 1,
    assignee: "agent:frontend",
    metadata: { path: "example-host:/srv/data/backups/laptop-basalisk-snapshot-20261122" },
    extras: { size_mb: 27 },
    updated_at: "2026-11-22T17:51:00Z",
  },
  {
    id: "ti-202",
    tracker_id: "trk-basalisk-personal",
    title: "Review Local Basalisk Standing Instructions & Slot Prompts",
    summary: "Extract effective standing instructions, roster definitions, and reflex patterns from agent.db.",
    lifecycle: "todo",
    category: "Agent Learning",
    tags: ["standing-md", "roster", "prompts"],
    position: 2,
    assignee: "user:chrispian",
    metadata: { tables: ["standing", "prompts", "roster", "reflexes"] },
    extras: {},
    updated_at: "2026-11-22T21:15:00Z",
  },
  {
    id: "ti-203",
    tracker_id: "trk-basalisk-personal",
    title: "Design macOS Native Shell Bridge on Surface Pattern",
    summary:
      "Bring macOS-specific window/hotkey/companion capabilities onto the Substrate + Surface module architecture.",
    lifecycle: "todo",
    category: "OS Integration",
    tags: ["macos", "shell", "companion"],
    position: 3,
    assignee: "user:chrispian",
    metadata: { source_dir: "code/basalisk-main/cmd/basalisk-mac" },
    extras: {},
    updated_at: "2026-11-22T21:15:00Z",
  },
]

function cleanTrackerArg(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw
    .trim()
    .replace(/^tracker\.list:/, "")
    .replace(/^tracker:/, "")
}

function cleanItemArg(raw: unknown): string {
  if (typeof raw !== "string") return ""
  return raw
    .trim()
    .replace(/^tracker\.item:/, "")
    .replace(/^tracker:/, "")
}

const ITEM_STATUSES: TrackerItemStatus[] = ["todo", "in_progress", "blocked", "review", "done", "parked"]

function statusMeta(s: TrackerItemStatus) {
  switch (s) {
    case "done":
      return {
        label: "Done",
        badge: "border-success/40 bg-success/15 text-success",
        dot: "bg-success",
      }
    case "in_progress":
      return {
        label: "In Progress",
        badge: "border-primary/40 bg-primary/15 text-primary",
        dot: "bg-primary shadow-[0_0_6px_var(--color-primary)]",
      }
    case "review":
      return {
        label: "In Review",
        badge: "border-chart-2/40 bg-chart-2/15 text-chart-2",
        dot: "bg-chart-2",
      }
    case "blocked":
      return {
        label: "Blocked",
        badge: "border-destructive/40 bg-destructive/15 text-destructive",
        dot: "bg-destructive",
      }
    case "parked":
      return {
        label: "Parked",
        badge: "border-border bg-muted/40 text-muted-foreground",
        dot: "bg-muted-foreground",
      }
    default:
      return {
        label: "To Do",
        badge: "border-border text-muted-foreground",
        dot: "bg-muted-foreground/70",
      }
  }
}

export function TrackersWorkbench(props: Partial<ViewProps> = {}) {
  const isLive = Boolean(props.win || props.api)
  const [lists, setLists] = useState<TrackerList[]>(() => (isLive ? [] : SEED_TRACKERS))
  const [items, setItems] = useState<TrackerItem[]>(() => (isLive ? [] : SEED_ITEMS))
  const [loading, setLoading] = useState<boolean>(isLive)
  const [error, setError] = useState<string>("")
  const [selectedTrackerId, setSelectedTrackerId] = useState<string>(
    () => cleanTrackerArg(props.win?.args?.tracker ?? props.win?.args?.id) || (isLive ? "" : SEED_TRACKERS[0].id),
  )
  const [groupBy, setGroupBy] = useState<"category" | "lifecycle" | "tag">("category")
  const [statusFilter, setStatusFilter] = useState<string>("all")
  const [tagFilter, setTagFilter] = useState<string>("all")
  const [search, setSearch] = useState("")

  // New tracker / new item inline inputs
  const [newTrackerTitle, setNewTrackerTitle] = useState("")
  const [newTrackerCat, setNewTrackerCat] = useState("Engineering")
  const [newItemTitle, setNewItemTitle] = useState("")
  const [newItemCat, setNewItemCat] = useState("General")
  const [newItemTags, setNewItemTags] = useState("")

  // Aside inspector for item details, JSON metadata & extras
  const [inspectedItem, setInspectedItem] = useState<TrackerItem | null>(null)
  const [metaDraft, setMetaDraft] = useState("")
  const [extrasDraft, setExtrasDraft] = useState("")
  const [jsonError, setJsonError] = useState("")

  const openInspector = useCallback((it: TrackerItem) => {
    setInspectedItem(it)
    setMetaDraft(JSON.stringify(it.metadata ?? {}, null, 2))
    setExtrasDraft(JSON.stringify(it.extras ?? {}, null, 2))
    setJsonError("")
  }, [])

  const loadData = useCallback(async () => {
    if (!isLive) return
    setError("")
    try {
      const [fetchedLists, fetchedItems] = await Promise.all([
        props.api ? props.api.get<TrackerList[]>("lists") : call<TrackerList[]>("GET", "/api/m/trackers/lists"),
        props.api ? props.api.get<TrackerItem[]>("items") : call<TrackerItem[]>("GET", "/api/m/trackers/items"),
      ])
      const nextLists = Array.isArray(fetchedLists) ? fetchedLists : []
      const nextItems = Array.isArray(fetchedItems) ? fetchedItems : []
      setLists(nextLists)
      setItems(nextItems)
      setSelectedTrackerId((prev) => {
        if (prev && nextLists.some((l) => l.id === prev || l.slug === prev)) {
          return nextLists.find((l) => l.id === prev || l.slug === prev)?.id ?? prev
        }
        return nextLists[0]?.id ?? ""
      })
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to load trackers from server.")
    } finally {
      setLoading(false)
    }
  }, [isLive, props.api])

  useEffect(() => {
    void loadData()
  }, [loadData])

  useEvent("trackers.changed", () => {
    if (isLive) void loadData()
  })

  // Honour window args (tracker/id and item/item_id) when opened or updated.
  const argTracker = cleanTrackerArg(props.win?.args?.tracker ?? props.win?.args?.id)
  const argItem = cleanItemArg(props.win?.args?.item ?? props.win?.args?.item_id)
  useEffect(() => {
    if (argTracker && lists.length > 0) {
      const found = lists.find((l) => l.id === argTracker || l.slug === argTracker)
      if (found) setSelectedTrackerId(found.id)
    }
    if (argItem && items.length > 0) {
      const foundItem = items.find((i) => i.id === argItem)
      if (foundItem) {
        setSelectedTrackerId(foundItem.tracker_id)
        openInspector(foundItem)
      }
    }
  }, [argTracker, argItem, lists, items, openInspector])

  const activeTracker = useMemo(
    () => lists.find((l) => l.id === selectedTrackerId || l.slug === selectedTrackerId) ?? lists[0],
    [lists, selectedTrackerId],
  )

  useEffect(() => {
    if (props.win && props.desk) {
      props.desk.report(props.win.id, {
        kind: "data",
        ref: activeTracker ? `tracker:${activeTracker.id}` : "trackers",
      })
    }
  }, [props.win, props.desk, activeTracker])

  const trackerItems = useMemo(
    () => items.filter((i) => i.tracker_id === activeTracker?.id).sort((a, b) => a.position - b.position),
    [items, activeTracker],
  )

  const allTags = useMemo(() => {
    const s = new Set<string>()
    for (const it of trackerItems) {
      for (const t of it.tags) s.add(t)
    }
    return [...s].sort()
  }, [trackerItems])

  const filteredItems = useMemo(() => {
    const q = search.trim().toLowerCase()
    return trackerItems.filter((it) => {
      if (statusFilter === "open" && (it.lifecycle === "done" || it.lifecycle === "parked")) return false
      if (statusFilter !== "all" && statusFilter !== "open" && it.lifecycle !== statusFilter) return false
      if (tagFilter !== "all" && !it.tags.includes(tagFilter)) return false
      if (q) {
        const hay = `${it.title} ${it.summary ?? ""} ${it.category} ${it.tags.join(" ")}`.toLowerCase()
        if (!hay.includes(q)) return false
      }
      return true
    })
  }, [trackerItems, statusFilter, tagFilter, search])

  const groupedItems = useMemo(() => {
    const map = new Map<string, TrackerItem[]>()
    for (const it of filteredItems) {
      if (groupBy === "lifecycle") {
        const k = statusMeta(it.lifecycle).label
        map.set(k, [...(map.get(k) ?? []), it])
      } else if (groupBy === "tag") {
        const tags = it.tags.length > 0 ? it.tags : ["untagged"]
        for (const t of tags) {
          map.set(`#${t}`, [...(map.get(`#${t}`) ?? []), it])
        }
      } else {
        const k = it.category || "General"
        map.set(k, [...(map.get(k) ?? []), it])
      }
    }
    return [...map.entries()]
  }, [filteredItems, groupBy])

  const updateItem = (id: string, fn: (it: TrackerItem) => TrackerItem) => {
    // The patch is computed here, not inside the updater: React may run that later, and the save
    // below must not be skipped.
    const current = items.find((it) => it.id === id)
    if (!current) return
    const patched = fn(current)
    setItems((prev) => prev.map((it) => (it.id === id ? patched : it)))
    if (inspectedItem?.id === id && patched) {
      setInspectedItem(patched)
    }
    if (isLive && patched) {
      const body = {
        tracker_id: patched.tracker_id,
        title: patched.title,
        summary: patched.summary ?? "",
        lifecycle: patched.lifecycle,
        category: patched.category,
        tags: patched.tags,
        position: patched.position,
        assignee: patched.assignee ?? "",
        metadata: patched.metadata,
        extras: patched.extras,
      }
      void (
        props.api
          ? props.api.put<TrackerItem>(`items/${encodeURIComponent(id)}`, body)
          : call<TrackerItem>("PUT", `/api/m/trackers/items/${encodeURIComponent(id)}`, body)
      ).catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to update tracker item."))
    }
  }

  const createTracker = async () => {
    const title = newTrackerTitle.trim()
    if (!title) return
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, "-")
    const category = newTrackerCat.trim() || "General"
    setNewTrackerTitle("")
    if (!isLive) {
      const trk: TrackerList = {
        id: `trk-${Date.now()}`,
        slug,
        title,
        summary: "Categorized tracker list for user & agent collaboration.",
        category,
        tags: [slug],
        lifecycle: "active",
        metadata: {},
        extras: {},
        updated_at: new Date().toISOString(),
      }
      setLists((prev) => [trk, ...prev])
      setSelectedTrackerId(trk.id)
      return
    }
    try {
      const payload = {
        slug,
        title,
        summary: "Categorized tracker list for user & agent collaboration.",
        category,
        tags: [slug],
        lifecycle: "active",
      }
      const created = props.api
        ? await props.api.post<TrackerList>("lists", payload)
        : await call<TrackerList>("POST", "/api/m/trackers/lists", payload)
      setLists((prev) => [created, ...prev.filter((l) => l.id !== created.id)])
      setSelectedTrackerId(created.id)
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to create tracker.")
    }
  }

  const createItem = async () => {
    if (!activeTracker) return
    const title = newItemTitle.trim()
    if (!title) return
    const tags = newItemTags
      .split(",")
      .map((s) => s.trim().replace(/^#/, ""))
      .filter(Boolean)
    const category = newItemCat.trim() || "General"
    setNewItemTitle("")
    setNewItemTags("")
    if (!isLive) {
      const it: TrackerItem = {
        id: `ti-${Date.now()}`,
        tracker_id: activeTracker.id,
        title,
        lifecycle: "todo",
        category,
        tags,
        position: trackerItems.length + 1,
        assignee: "owner",
        metadata: {},
        extras: {},
        updated_at: new Date().toISOString(),
      }
      setItems((prev) => [...prev, it])
      return
    }
    try {
      const payload = {
        tracker_id: activeTracker.id,
        title,
        lifecycle: "todo",
        category,
        tags,
        position: trackerItems.length + 1,
      }
      const created = props.api
        ? await props.api.post<TrackerItem>("items", payload)
        : await call<TrackerItem>("POST", "/api/m/trackers/items", payload)
      setItems((prev) => [...prev.filter((x) => x.id !== created.id), created])
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to add tracker item.")
    }
  }

  const removeItem = (item: TrackerItem) => {
    void (
      props.desk?.confirm({
        title: `Delete “${item.title}”?`,
        message: "This tracker item will be permanently removed.",
        confirmLabel: "Delete",
        danger: true,
      }) ?? Promise.resolve(true)
    ).then((yes) => {
      if (!yes) return
      setItems((prev) => prev.filter((x) => x.id !== item.id))
      if (inspectedItem?.id === item.id) setInspectedItem(null)
      if (isLive) {
        void (
          props.api
            ? props.api.del(`items/${encodeURIComponent(item.id)}`)
            : call("DELETE", `/api/m/trackers/items/${encodeURIComponent(item.id)}`)
        ).catch((err: unknown) => setError(err instanceof Error ? err.message : "Failed to delete tracker item."))
      }
    })
  }

  const cycleStatus = (it: TrackerItem) => {
    const nextStatus: TrackerItemStatus =
      it.lifecycle === "todo" ? "in_progress" : it.lifecycle === "in_progress" ? "done" : "todo"
    updateItem(it.id, (curr) => ({ ...curr, lifecycle: nextStatus, updated_at: new Date().toISOString() }))
  }

  return (
    <div className="@container/trackers flex h-full min-h-0 min-w-0 flex-col overflow-x-hidden overscroll-x-none bg-background">
      <ViewHeader title="Trackers" icon={<ListChecksIcon />} description={activeTracker?.title}>
        <ToggleGroup
          size="sm"
          value={[groupBy]}
          onValueChange={(values: string[]) => {
            if (values[0]) setGroupBy(values[0] as typeof groupBy)
          }}
          aria-label="Group trackers"
        >
          <ToggleGroupItem value="category">By category</ToggleGroupItem>
          <ToggleGroupItem value="lifecycle">By status</ToggleGroupItem>
          <ToggleGroupItem value="tag">By tag</ToggleGroupItem>
        </ToggleGroup>
      </ViewHeader>

      {/* Main Split View: Left Trackers List + Right Categorized Items */}
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-auto @2xl/trackers:flex-row">
        {/* Left Rail: Tracker Initiatives */}
        <aside className="flex max-h-72 w-full shrink-0 flex-col justify-between border-b border-border/75 bg-card/25 p-2.5 @2xl/trackers:max-h-none @2xl/trackers:w-72 @2xl/trackers:border-r @2xl/trackers:border-b-0">
          <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
            <div className="flex items-center justify-between px-1">
              <div>
                <SectionLabel>Active Trackers ({lists.length})</SectionLabel>
              </div>
            </div>

            <ItemGroup density="dense">
              {lists.map((trk) => {
                const tItems = items.filter((i) => i.tracker_id === trk.id)
                const doneCount = tItems.filter((i) => i.lifecycle === "done").length
                const pct = tItems.length > 0 ? Math.round((doneCount / tItems.length) * 100) : 0
                const active = trk.id === activeTracker?.id

                return (
                  <Item
                    as="button"
                    size="dense"
                    selected={active}
                    key={trk.id}
                    onClick={() => {
                      setSelectedTrackerId(trk.id)
                      setTagFilter("all")
                    }}
                    className="flex-col items-start text-left"
                  >
                    <div className="flex w-full items-center justify-between gap-1.5">
                      <span className="truncate text-foreground type-chrome">{trk.title}</span>
                      <Badge size="xs" variant="outline" className=" shrink-0  ">
                        {doneCount}/{tItems.length}
                      </Badge>
                    </div>
                    <p className="line-clamp-2 type-label text-muted-foreground ">{trk.summary}</p>
                    <div className="flex w-full items-center gap-2 pt-0.5">
                      <Progress
                        value={pct}
                        density="compact"
                        className="flex-1"
                        aria-label={`${trk.title} completion`}
                      />
                      <span className="type-label text-muted-foreground">{trk.category}</span>
                    </div>
                  </Item>
                )
              })}
            </ItemGroup>
          </div>

          {/* Create New Tracker */}
          <div className="flex flex-col gap-1.5 border-t border-border/60 pt-2.5">
            <div>
              <SectionLabel>+ New Tracker Group</SectionLabel>
            </div>
            <Input
              controlSize="xs"
              value={newTrackerTitle}
              onChange={(e) => setNewTrackerTitle(e.target.value)}
              placeholder="Tracker title (e.g. Q4 Launch)…"
            />
            <div className="flex items-center gap-1.5">
              <Input
                controlSize="xs"
                value={newTrackerCat}
                onChange={(e) => setNewTrackerCat(e.target.value)}
                placeholder="Category"
                className=" flex-1 "
              />
              <Button size="xs" disabled={!newTrackerTitle.trim()} onClick={() => void createTracker()}>
                <PlusIcon className="size-3" />
                Create
              </Button>
            </div>
          </div>
        </aside>

        {/* Main Tracker Items Canvas */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto overflow-x-hidden overscroll-x-none p-4">
          {error && (
            <MessageNotice tone="error">
              <div className="flex items-center justify-between gap-2">
                <span>{error}</span>
                <Button size="xs" variant="outline" onClick={() => void loadData()}>
                  <RefreshCwIcon className="size-3" />
                  Retry
                </Button>
              </div>
            </MessageNotice>
          )}
          {loading ? (
            <div className="flex h-full items-center justify-center">
              <Spinner />
            </div>
          ) : !activeTracker ? (
            <Empty className="h-full">
              <EmptyHeader>
                <EmptyTitle>No trackers yet</EmptyTitle>
                <EmptyDescription>Create a tracker in the left rail to start organizing items.</EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <>
              {/* Tracker Summary & Taxonomy Filter Strip */}
              <div className="flex flex-col gap-3 rounded-md border border-border/80 bg-card/80 p-3.5">
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex items-start gap-2.5">
                    <span className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
                      <FolderKanbanIcon className="size-4" />
                    </span>
                    <div>
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 className="type-body text-foreground">{activeTracker.title}</h2>
                        <Badge size="xs" variant="outline">
                          tracker:{activeTracker.slug}
                        </Badge>
                        <Badge size="xs" variant="secondary">
                          {activeTracker.category}
                        </Badge>
                        <ObjectActionsMenu
                          obj={{
                            kind: "tracker.list",
                            id: activeTracker.id,
                            title: activeTracker.title,
                            subtitle: activeTracker.summary,
                          }}
                        />
                      </div>
                      <p className="text-muted-foreground type-chrome">{activeTracker.summary}</p>
                    </div>
                  </div>

                  {/* Lifecycle Filter Pills */}
                  <div className="flex flex-wrap items-center gap-1 rounded-sm border border-border/75 bg-muted/30 p-0.5">
                    {(
                      [
                        { id: "all", label: `All (${trackerItems.length})` },
                        {
                          id: "open",
                          label: `Open (${trackerItems.filter((i) => i.lifecycle !== "done" && i.lifecycle !== "parked").length})`,
                        },
                        {
                          id: "in_progress",
                          label: `In Progress (${trackerItems.filter((i) => i.lifecycle === "in_progress").length})`,
                        },
                        {
                          id: "done",
                          label: `Done (${trackerItems.filter((i) => i.lifecycle === "done").length})`,
                        },
                      ] as const
                    ).map((f) => (
                      <Button
                        key={f.id}
                        size="xs"
                        variant={statusFilter === f.id ? "secondary" : "ghost"}
                        onClick={() => setStatusFilter(f.id)}
                      >
                        {f.label}
                      </Button>
                    ))}
                  </div>
                </div>

                {/* Taxonomy Tag Filter Bar + Quick Search */}
                <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2.5">
                  <div className="flex flex-wrap items-center gap-1">
                    <TagIcon className="mr-1 size-3.5 text-muted-foreground" />
                    <Button
                      size="xs"
                      variant={tagFilter === "all" ? "secondary" : "ghost"}
                      onClick={() => setTagFilter("all")}
                    >
                      All tags
                    </Button>
                    {allTags.map((t) => (
                      <Button
                        key={t}
                        size="xs"
                        variant={tagFilter === t ? "secondary" : "ghost"}
                        onClick={() => setTagFilter(tagFilter === t ? "all" : t)}
                      >
                        #{t}
                      </Button>
                    ))}
                  </div>

                  <div className="relative w-56">
                    <SearchIcon className="absolute top-1.5 left-2 size-3.5 text-muted-foreground" />
                    <Input
                      controlSize="xs"
                      value={search}
                      onChange={(e) => setSearch(e.target.value)}
                      placeholder="Filter items, tags, category…"
                      className=" pl-7 "
                    />
                  </div>
                </div>
              </div>

              {/* Quick Add Tracker Item Bar */}
              <div className="flex flex-wrap items-center gap-2 rounded-md border border-border/75 bg-muted/20 px-3 py-2">
                <Input
                  controlSize="xs"
                  value={newItemTitle}
                  onChange={(e) => setNewItemTitle(e.target.value)}
                  placeholder="Add new task or topic to this tracker…"
                  className=" min-w-56 flex-1 "
                  onKeyDown={(e) => {
                    if (e.key === "Enter" && newItemTitle.trim()) {
                      void createItem()
                    }
                  }}
                />
                <Input
                  controlSize="xs"
                  value={newItemCat}
                  onChange={(e) => setNewItemCat(e.target.value)}
                  placeholder="Category (e.g. Frontend)"
                  className=" w-36 "
                />
                <Input
                  controlSize="xs"
                  value={newItemTags}
                  onChange={(e) => setNewItemTags(e.target.value)}
                  placeholder="Tags (comma-separated)"
                  className=" w-44 "
                />
                <Button size="xs" disabled={!newItemTitle.trim()} onClick={() => void createItem()}>
                  <PlusIcon className="size-3" />
                  Add Item
                </Button>
              </div>

              {/* Categorized / Grouped Items List */}
              {groupedItems.length === 0 ? (
                <Empty className="py-12">
                  <EmptyHeader>
                    <EmptyTitle>No items in this tracker</EmptyTitle>
                    <EmptyDescription>Add an item above or adjust your active filters.</EmptyDescription>
                  </EmptyHeader>
                </Empty>
              ) : (
                <div className="flex flex-col gap-4">
                  {groupedItems.map(([groupName, groupList]) => (
                    <div key={groupName} className="flex flex-col gap-2">
                      <div className="flex items-center justify-between border-b border-border/60 px-1 pb-1">
                        <div>
                          <SectionLabel>{groupName}</SectionLabel>
                        </div>
                        <Badge size="xs" variant="secondary">
                          {groupList.length}
                        </Badge>
                      </div>

                      <div className="flex flex-col gap-1.5">
                        {groupList.map((item) => {
                          const sm = statusMeta(item.lifecycle)
                          const isDone = item.lifecycle === "done"
                          const hasMetaOrExtras =
                            Object.keys(item.metadata ?? {}).length > 0 || Object.keys(item.extras ?? {}).length > 0
                          const selected = inspectedItem?.id === item.id

                          return (
                            <div
                              key={item.id}
                              onClick={() => openInspector(item)}
                              className={`flex cursor-pointer flex-wrap items-center justify-between gap-3 rounded-md border px-3 py-2.5 transition-all ${
                                selected
                                  ? "border-primary/60 bg-primary/10"
                                  : isDone
                                    ? "border-border/50 bg-card/35 opacity-75"
                                    : "border-border/80 bg-card/80 hover:border-primary/40"
                              }`}
                            >
                              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                                <Button
                                  size="icon-xs"
                                  variant="ghost"
                                  className="mt-0.5 size-5 shrink-0"
                                  onClick={(e) => {
                                    e.stopPropagation()
                                    cycleStatus(item)
                                  }}
                                  title={`Status: ${sm.label} (click to cycle todo → in_progress → done)`}
                                >
                                  {isDone ? (
                                    <CheckCircle2Icon className="size-4 text-success" />
                                  ) : item.lifecycle === "in_progress" ? (
                                    <CircleDotIcon className="size-4 text-primary" />
                                  ) : item.lifecycle === "parked" ? (
                                    <PauseCircleIcon className="size-4 text-muted-foreground" />
                                  ) : (
                                    <CircleDashedIcon className="size-4 text-muted-foreground" />
                                  )}
                                </Button>

                                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                                  <div className="flex flex-wrap items-center gap-1.5">
                                    <span
                                      className={`type-chrome ${
                                        isDone ? "text-muted-foreground line-through" : "text-foreground"
                                      }`}
                                    >
                                      {item.title}
                                    </span>
                                    <Badge size="xs" variant="outline">
                                      {item.category}
                                    </Badge>
                                    {item.tags.map((t) => (
                                      <Badge size="xs" key={t} variant="secondary">
                                        #{t}
                                      </Badge>
                                    ))}
                                  </div>
                                  {item.summary && (
                                    <p className="type-label text-muted-foreground">
                                      <CiteText text={item.summary} />
                                    </p>
                                  )}
                                </div>
                              </div>

                              <div className="flex shrink-0 items-center gap-1.5" onClick={(e) => e.stopPropagation()}>
                                <Select
                                  value={item.lifecycle}
                                  onValueChange={(v) =>
                                    v &&
                                    updateItem(item.id, (curr) => ({
                                      ...curr,
                                      lifecycle: v as TrackerItemStatus,
                                      updated_at: new Date().toISOString(),
                                    }))
                                  }
                                >
                                  <SelectTrigger
                                    size="sm"
                                    className={`h-6 w-28 ${sm.badge}`}
                                    aria-label="Lifecycle status"
                                  >
                                    <SelectValue />
                                  </SelectTrigger>
                                  <SelectContent>
                                    {ITEM_STATUSES.map((st) => (
                                      <SelectItem key={st} value={st}>
                                        {st}
                                      </SelectItem>
                                    ))}
                                  </SelectContent>
                                </Select>

                                <IconButton
                                  size="icon-xs"
                                  variant="bar"
                                  data-on={hasMetaOrExtras || selected || undefined}
                                  onClick={() => openInspector(item)}
                                  title="Inspect item in aside"
                                  label="Inspect item in aside"
                                  icon={<BracesIcon className="size-3.5" />}
                                />

                                <ObjectActionsMenu
                                  obj={{
                                    kind: "tracker.item",
                                    id: item.id,
                                    title: item.title,
                                    subtitle: item.summary,
                                  }}
                                />

                                <IconButton
                                  size="icon-xs"
                                  variant="chrome-icon"
                                  onClick={() => removeItem(item)}
                                  title="Delete item"
                                  label="Delete item"
                                  icon={<Trash2Icon className="size-3.5" />}
                                />
                              </div>
                            </div>
                          )
                        })}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </>
          )}
        </div>

        {/* Aside Inspector for the selected tracker item */}
        {inspectedItem && (
          <aside className="flex w-96 shrink-0 flex-col gap-3 overflow-y-auto border-l border-border/80 bg-card/40 p-3.5">
            <div className="flex items-start justify-between gap-2 border-b border-border/60 pb-2.5">
              <div className="flex min-w-0 flex-col gap-0.5">
                <div className="flex items-center gap-1.5">
                  <Badge size="xs" variant="outline" className="text-primary">
                    TRACKER ITEM
                  </Badge>
                  <Identifier className="type-identifier truncate type-label text-muted-foreground">
                    tracker.item:{inspectedItem.id}
                  </Identifier>
                </div>
                <h3 className="text-foreground type-body">{inspectedItem.title}</h3>
              </div>
              <div className="flex items-center gap-1">
                <ObjectActionsMenu
                  obj={{
                    kind: "tracker.item",
                    id: inspectedItem.id,
                    title: inspectedItem.title,
                    subtitle: inspectedItem.summary,
                  }}
                />
                <IconButton
                  size="icon-xs"
                  variant="chrome-icon"
                  onClick={() => setInspectedItem(null)}
                  label="Close inspector"
                  icon={<XIcon className="size-3.5" />}
                />
              </div>
            </div>

            {inspectedItem.summary && (
              <p className="text-muted-foreground type-chrome">
                <CiteText text={inspectedItem.summary} />
              </p>
            )}

            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1">
                <div>
                  <SectionLabel>metadata (JSON Object)</SectionLabel>
                </div>
                <Textarea
                  value={metaDraft}
                  onChange={(e) => setMetaDraft(e.target.value)}
                  rows={7}
                  className="type-chrome"
                />
              </div>
              <div className="flex flex-col gap-1">
                <div>
                  <SectionLabel>extras (Agent Extras JSON Object)</SectionLabel>
                </div>
                <Textarea
                  value={extrasDraft}
                  onChange={(e) => setExtrasDraft(e.target.value)}
                  rows={7}
                  className="type-chrome"
                />
              </div>
            </div>

            {jsonError && <p className="text-destructive type-chrome">{jsonError}</p>}

            <div className="flex justify-end gap-2 pt-1">
              <Button size="xs" variant="ghost" onClick={() => setInspectedItem(null)}>
                Close
              </Button>
              <Button
                size="xs"
                onClick={() => {
                  try {
                    const parsedMeta = JSON.parse(metaDraft || "{}") as Record<string, unknown>
                    const parsedExtras = JSON.parse(extrasDraft || "{}") as Record<string, unknown>
                    updateItem(inspectedItem.id, (curr) => ({
                      ...curr,
                      metadata: parsedMeta,
                      extras: parsedExtras,
                      updated_at: new Date().toISOString(),
                    }))
                    setJsonError("")
                  } catch (err) {
                    setJsonError((err as Error).message)
                  }
                }}
              >
                Save JSON Objects
              </Button>
            </div>
          </aside>
        )}
      </div>
    </div>
  )
}
