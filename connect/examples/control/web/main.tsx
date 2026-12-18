import { applyPalette, SURFACE_DARK, SURFACE_LIGHT } from "@hollis-labs/surface-theme"
import {
  Activity,
  ArrowDownRight,
  ArrowUpRight,
  ChartNoAxesCombined,
  ChevronLeft,
  ChevronRight,
  Circle,
  CircleCheck,
  CircleDashed,
  CirclePause,
  Clock,
  Database,
  Layers,
  LayoutList,
  LoaderCircle,
  type LucideIcon,
  Moon,
  RefreshCw,
  Server,
  Settings2,
  Sun,
  TriangleAlert,
} from "lucide-react"
import { type ReactNode, useEffect, useState } from "react"
import { createRoot } from "react-dom/client"
import { Badge, type BadgeTone } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent } from "@/components/ui/card"
import { Input } from "@/components/ui/input"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import {
  type Config,
  type Cost,
  labels,
  type Panel,
  type Resource,
  request,
  type Task,
  usePanel,
  useRecord,
} from "./api"
import "./styles.css"

type View = { type: "tasks" | "resource"; id: string } | { type: "connections" | "costs" }
type Show = (view: View) => void
const statuses: Record<string, { name: string; tone: BadgeTone; icon: LucideIcon }> = {
  todo: { name: "To do", tone: "neutral", icon: Circle },
  doing: { name: "In progress", tone: "info", icon: Activity },
  review: { name: "In review", tone: "warning", icon: Clock },
  done: { name: "Done", tone: "success", icon: CircleCheck },
  running: { name: "Running", tone: "success", icon: CircleCheck },
  stopped: { name: "Stopped", tone: "warning", icon: CirclePause },
  failed: { name: "Failed", tone: "destructive", icon: TriangleAlert },
  unsupervised: { name: "Unsupervised", tone: "neutral", icon: CircleDashed },
}
const taskStates = ["todo", "doing", "review", "done"]
const money = (value: number) => value.toLocaleString("en-US", { style: "currency", currency: "USD" })
const day = (value: string) =>
  new Date(`${value}T00:00:00Z`).toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
const time = (value: string) =>
  new Date(value).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" })

function Status({ value = "unknown" }: { value?: string }) {
  const s: (typeof statuses)[string] = Object.hasOwn(statuses, value)
    ? statuses[value]
    : { name: value, icon: CircleDashed, tone: "neutral" }
  return (
    <Badge tone={s.tone}>
      <s.icon />
      {s.name}
    </Badge>
  )
}
function Choice({
  label,
  value,
  values,
  change,
}: {
  label: string
  value: string
  values: Record<string, string>
  change: (value: string) => void
}) {
  return (
    <Select value={value} items={values} onValueChange={(v) => v && change(v)}>
      <SelectTrigger aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {Object.entries(values).map(([id, name]) => (
          <SelectItem key={id} value={id}>
            {name}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

function PanelCard<T>({
  panel,
  title,
  icon: Icon,
  children,
}: {
  panel: Panel<T>
  title: string
  icon: LucideIcon
  children: ReactNode
}) {
  const provider = labels[panel.name]
  const data = panel.page?.data
  const stale = data?.state === "stale"
  return (
    <Card className="min-w-0">
      <CardContent>
        <header className="flex items-center gap-2">
          <Icon className="size-5 text-primary" />
          <h2 className="type-title">{title}</h2>
          <span className="ml-auto type-meta text-muted-foreground">{provider}</span>
          <Button
            disabled={panel.loading || !panel.enabled}
            variant="ghost"
            size="icon"
            aria-label={`Refresh ${provider}`}
            onClick={() => panel.load(true)}
          >
            <RefreshCw className={panel.loading ? "animate-spin" : ""} />
          </Button>
        </header>
        {!panel.enabled ? (
          <p className="my-6 text-muted-foreground">No {provider} profile configured.</p>
        ) : panel.error ? (
          <div className="my-6 grid gap-3 justify-items-start">
            <p role="alert" className="text-destructive">
              {panel.error}
            </p>
            <Button variant="outline" onClick={() => panel.load(true)}>
              Retry {provider}
            </Button>
          </div>
        ) : data ? (
          <div className="mt-3">
            {stale && (
              <p className="mb-3 text-warning" role="status">
                Provider unavailable. Showing saved data.
              </p>
            )}
            {children}
            <footer className="mt-3 flex items-center gap-2 type-meta text-muted-foreground">
              <span className="capitalize">{data.state}</span>
              <span>·</span>
              <time dateTime={data.as_of}>{time(data.as_of)}</time>
              {data.truncated && !panel.next && <Badge tone="warning">Partial results</Badge>}
            </footer>
          </div>
        ) : (
          <div role="status" className="flex items-center gap-2 my-8">
            <LoaderCircle className="animate-spin size-4" />
            Connecting to {provider}…
          </div>
        )}
      </CardContent>
    </Card>
  )
}

function TaskPanel({ panel, show }: { panel: Panel<Task>; show: Show }) {
  const [term, setTerm] = useState("")
  const [filter, setFilter] = useState("all")
  const rows = panel.rows.filter(
    (t) =>
      (filter === "all" || t.status === filter) &&
      `${t.id} ${t.title}`.toLowerCase().includes(term.trim().toLowerCase()),
  )
  return (
    <PanelCard panel={panel} title="Task queue" icon={LayoutList}>
      <div className="flex items-center gap-2 mb-3">
        <Input
          type="search"
          aria-label="Search this task page"
          placeholder="Find a task by title or ID"
          value={term}
          onChange={(e) => setTerm(e.target.value)}
        />
        <Choice
          label="Filter status"
          value={filter}
          change={setFilter}
          values={{ all: "All statuses", ...Object.fromEntries(taskStates.map((s) => [s, statuses[s].name])) }}
        />
      </div>
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Task</TableHead>
            <TableHead>Status</TableHead>
            <TableHead className="hidden sm:table-cell">Priority</TableHead>
            <TableHead>
              <span className="sr-only">Open</span>
            </TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((t) => (
            <TableRow key={t.id} className="cursor-pointer" onClick={() => show({ type: "tasks", id: t.id })}>
              <TableCell>
                <div className="my-2 grid max-w-[36vw] gap-0.5 sm:max-w-[45vw] lg:max-w-[27vw]">
                  <span className="type-label truncate" title={t.title}>
                    {t.title}
                  </span>
                  <span className="type-identifier text-muted-foreground">{t.id}</span>
                </div>
              </TableCell>
              <TableCell>
                <Status value={t.status} />
              </TableCell>
              <TableCell className="hidden sm:table-cell">
                <span className="type-identifier text-muted-foreground">P{t.priority}</span>
              </TableCell>
              <TableCell>
                <Button size="icon-sm" variant="ghost" aria-label={`Open ${t.id}`}>
                  <ChevronRight />
                </Button>
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
      {!rows.length && (
        <p className="py-8 text-muted-foreground">
          {panel.rows.length ? "No matching tasks on this page." : "No tasks returned."}
        </p>
      )}
      <div className="flex items-center gap-2 mt-3 type-meta text-muted-foreground">
        <span className="mr-auto">
          {rows.length} of {panel.rows.length} shown{(panel.back || panel.next) && ` · Page ${panel.number}`}
        </span>
        {(panel.next || panel.back) && (
          <>
            <Button
              variant="outline"
              size="sm"
              disabled={!panel.back || panel.loading}
              onClick={() => panel.move(true)}
            >
              <ChevronLeft />
              Previous
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={!panel.next || panel.loading}
              onClick={() => panel.move(false)}
            >
              Next
              <ChevronRight />
            </Button>
          </>
        )}
      </div>
    </PanelCard>
  )
}

function daily(rows: Cost[]) {
  const grouped = new Map<string, number>()
  for (const row of rows)
    if (row.day && typeof row.cost_usd === "number" && Number.isFinite(row.cost_usd))
      grouped.set(row.day, (grouped.get(row.day) ?? 0) + row.cost_usd)
  return [...grouped].sort(([x], [y]) => x.localeCompare(y))
}
function CostPanel({ panel, show }: { panel: Panel<Cost>; show: Show }) {
  const series = daily(panel.rows)
  const total = series.reduce((sum, [, v]) => sum + v, 0)
  const low = Math.min(0, ...series.map(([, v]) => v))
  const high = Math.max(0, ...series.map(([, v]) => v))
  const prev = series.at(-2)?.[1]
  const last = series.at(-1)?.[1]
  const delta = prev && prev > 0 && last != null ? ((last - prev) / prev) * 100 : null
  const partial = panel.page?.data.truncated || panel.rows.some((r) => r.cost_usd == null || !r.day)
  const y = (n: number) => 104 - (96 * (n - low)) / (high - low || 1)
  const width = 400 / Math.max(series.length, 1)
  return (
    <PanelCard panel={panel} title="Model spend" icon={ChartNoAxesCombined}>
      {!series.length ? (
        <p className="my-6 text-muted-foreground">No daily cost values returned.</p>
      ) : (
        <>
          <div className="flex items-end justify-between gap-2">
            <div>
              <div className="type-heading tabular-nums">{money(total)}</div>
              <p className="type-meta text-muted-foreground">
                {partial ? "Subtotal · " : ""}
                {series.length} reported {series.length === 1 ? "day" : "days"}
              </p>
            </div>
            {delta !== null && (
              <div className="text-right">
                <Badge tone={delta > 0 ? "warning" : "success"}>
                  {delta > 0 ? <ArrowUpRight /> : <ArrowDownRight />}
                  {Math.abs(delta).toFixed(1)}%
                </Badge>
                <p className="type-meta text-muted-foreground">Last two days</p>
              </div>
            )}
          </div>
          <svg
            viewBox="0 0 400 112"
            className="w-full my-1"
            role="img"
            aria-label="Daily costs in US dollars. Open breakdown for values."
          >
            {[low, (high + low) / 2, high].map((v, i) => (
              <line key={i} x1="0" y1={y(v)} x2="400" y2={y(v)} stroke="var(--border)" strokeDasharray="4 4" />
            ))}
            {series.map(([d, v], i) => (
              <rect
                key={d}
                x={width * (i + 0.17)}
                width={width * 0.66}
                y={Math.min(y(0), y(v))}
                height={Math.abs(y(0) - y(v))}
                rx={Math.min(5, width / 4)}
                fill="var(--primary)"
                fillOpacity={i === series.length - 1 ? 1 : 0.55}
              >
                <title>
                  {day(d)} · {money(v)}
                </title>
              </rect>
            ))}
          </svg>
          <div className="flex items-center justify-between gap-2 type-meta text-muted-foreground">
            <span>
              {day(series[0][0])}
              {series.length > 1 && ` – ${day(series[series.length - 1][0])}`}
            </span>
            <Button variant="outline" size="sm" onClick={() => show({ type: "costs" })}>
              Breakdown
              <ChevronRight />
            </Button>
          </div>
        </>
      )}
    </PanelCard>
  )
}

function Resources({ panel, show }: { panel: Panel<Resource>; show: Show }) {
  const [query, setQuery] = useState("")
  const rows = panel.rows.filter((r) => `${r.name} ${r.project} ${r.id}`.toLowerCase().includes(query.toLowerCase()))
  return (
    <PanelCard panel={panel} title="Resources" icon={Server}>
      {panel.rows.length > 6 && (
        <Input
          type="search"
          aria-label="Search resources"
          placeholder="Filter by resource or project"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
      <div className="max-h-80 overflow-auto">
        <Table>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={r.id} className="cursor-pointer" onClick={() => show({ type: "resource", id: r.id })}>
                <TableCell>
                  <span className="type-label block max-w-[36vw] lg:max-w-[15vw] truncate">{r.name || r.id}</span>
                </TableCell>
                <TableCell>
                  <Status value={r.status ?? "unknown"} />
                </TableCell>
                <TableCell>
                  <Button variant="ghost" size="icon-sm" aria-label={`Inspect ${r.name}`}>
                    <ChevronRight />
                  </Button>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
        {!rows.length && <p className="py-6 text-muted-foreground">No matching resources.</p>}
      </div>
    </PanelCard>
  )
}

function Drawer({ title, subtitle, children }: { title: string; subtitle: string; children: ReactNode }) {
  return (
    <SheetContent width="md">
      <SheetHeader>
        <SheetTitle>{title}</SheetTitle>
        <SheetDescription>{subtitle}</SheetDescription>
      </SheetHeader>
      <div className="px-4 pb-6 grid gap-5">{children}</div>
    </SheetContent>
  )
}

function TaskDrawer({ panel, id }: { panel: Panel<Task>; id: string }) {
  const { record, error, reload } = useRecord<Task>("torque", id)
  const [busy, setBusy] = useState(false)
  const [feedback, setFeedback] = useState("")
  const [problem, setProblem] = useState("")
  const [title, setTitle] = useState("")
  const [status, setStatus] = useState("")
  useEffect(() => {
    if (record) {
      setTitle(record.title)
      setStatus(record.status)
    }
  }, [record])
  async function save(action: "rename" | "transition") {
    if (!record || busy) return
    setBusy(true)
    setProblem("")
    setFeedback("")
    try {
      await request("/api/tasks", {
        action,
        id,
        revision: panel.page?.revision,
        value: action === "rename" ? title.trim() : status,
        before: action === "rename" ? record.title : record.status,
      })
      setFeedback(action === "rename" ? "Title updated." : "Status updated.")
    } catch (e) {
      setProblem(`${(e as Error).message} Check the current task before retrying.`)
    } finally {
      setBusy(false)
      reload()
      void panel.load(true)
    }
  }
  return (
    <Drawer title="Task details" subtitle={`Torque · ${id}`}>
      {error && (
        <div role="alert">
          {error}{" "}
          <Button size="sm" variant="outline" onClick={reload}>
            Reload
          </Button>
        </div>
      )}
      {problem && (
        <p role="alert" className="text-destructive">
          {problem}
        </p>
      )}
      {feedback && (
        <p role="status" className="text-success">
          {feedback}
        </p>
      )}
      {record ? (
        <>
          <div className="flex items-center justify-between">
            <Status value={record.status ?? "unknown"} />
            <span className="type-label">Priority {record.priority}</span>
          </div>
          {panel.page?.editable ? (
            <>
              <form
                className="grid gap-2"
                onSubmit={(e) => {
                  e.preventDefault()
                  void save("rename")
                }}
              >
                <label htmlFor="task-title" className="type-label">
                  Title
                </label>
                <Input id="task-title" value={title} disabled={busy} onChange={(e) => setTitle(e.target.value)} />
                <Button
                  className="justify-self-start"
                  disabled={busy || title.trim() === "" || title.trim() === record.title}
                  type="submit"
                >
                  Save title
                </Button>
              </form>
              <div className="border-t pt-4 grid gap-2">
                <span className="type-label">Change status</span>
                <Choice
                  label="Task status"
                  value={status}
                  values={Object.fromEntries(taskStates.map((v) => [v, statuses[v].name]))}
                  change={setStatus}
                />
                <Button
                  className="justify-self-start"
                  disabled={busy || !status || status === record.status}
                  onClick={() => save("transition")}
                >
                  Update status
                </Button>
              </div>
            </>
          ) : (
            <>
              <p>{record.title}</p>
              <Badge tone="neutral">Read only</Badge>
            </>
          )}
        </>
      ) : (
        !error && "Loading task…"
      )}
    </Drawer>
  )
}

function ResourceDrawer({ id }: { id: string }) {
  const { record, error, reload } = useRecord<Resource>("cerberus", id)
  return (
    <Drawer title={record?.name || "Resource details"} subtitle={`Cerberus · ${id}`}>
      {error && <p role="alert">{error}</p>}
      {record ? (
        <>
          <Status value={record.status ?? "unknown"} />
          <dl className="grid gap-3">
            {Object.entries({
              Project: record.project,
              Type: record.type,
              Connector: record.connector,
              Mode: record.mode,
              Supervisor: record.supervisor,
              "Stopped by operator": record.operator_stopped ? "Yes" : undefined,
            })
              .filter(([, v]) => v)
              .map(([key, value]) => (
                <div key={key} className="flex justify-between gap-2 border-b pb-2">
                  <dt className="text-muted-foreground">{key}</dt>
                  <dd className="type-label break-all">{value}</dd>
                </div>
              ))}
          </dl>
        </>
      ) : (
        !error && "Checking resource…"
      )}
      <Button variant="outline" onClick={reload}>
        <RefreshCw />
        Check again
      </Button>
    </Drawer>
  )
}

function CostsDrawer({ rows }: { rows: Cost[] }) {
  const days = daily(rows)
  return (
    <Drawer title="Daily spend" subtitle="Reporting · Returned costs in USD">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Day</TableHead>
            <TableHead>Events</TableHead>
            <TableHead>Cost</TableHead>
          </TableRow>
        </TableHeader>
        <TableBody>
          {days.map(([date, amount]) => {
            const entries = rows.filter((r) => r.day === date && r.cost_usd != null)
            return (
              <TableRow key={date}>
                <TableCell>{date}</TableCell>
                <TableCell>
                  {entries.some((r) => r.events == null)
                    ? "—"
                    : entries.reduce((v, r) => v + (r.events ?? 0), 0).toLocaleString()}
                </TableCell>
                <TableCell>{money(amount)}</TableCell>
              </TableRow>
            )
          })}
        </TableBody>
      </Table>
      <span className="type-meta text-muted-foreground">
        Daily totals include returned rows with a reported cost. Missing days are omitted.
      </span>
    </Drawer>
  )
}

function Connection({ panel }: { panel: Panel<unknown> }) {
  const [value, setValue] = useState("")
  const [saving, setSaving] = useState(false)
  const [message, setMessage] = useState("")
  const label = labels[panel.name]
  const page = panel.page
  useEffect(() => {
    setValue(page?.ttl ?? "")
  }, [page?.ttl, page?.revision])
  async function save() {
    if (!page) return
    setSaving(true)
    try {
      await request(`/api/settings/${panel.name}`, { ttl: value, revision: page.revision })
      setMessage("Verified and applied.")
    } catch (e) {
      setMessage((e as Error).message)
    } finally {
      await panel.load()
      setSaving(false)
    }
  }
  return (
    <section className="grid gap-2 border-b pb-4">
      <div className="flex items-center justify-between">
        <h3 className="type-label">{label}</h3>
        <Badge tone={page ? "success" : "neutral"}>
          {!panel.enabled ? "Not configured" : page ? (page.editable ? "Edits enabled" : "Read only") : "Unavailable"}
        </Badge>
      </div>
      {page && (
        <>
          <span className="type-meta text-muted-foreground">
            {page.data.state} · {time(page.data.as_of)} · TTL {page.ttl}
          </span>
          <div className="flex gap-2">
            <Input
              aria-label={`${label} cache TTL`}
              value={value}
              onChange={(e) => {
                setMessage("")
                setValue(e.target.value)
              }}
            />
            <Button variant="outline" disabled={saving || !value || value === page.ttl} onClick={save}>
              {saving ? "Testing…" : "Test & apply"}
            </Button>
          </div>
        </>
      )}
      {panel.enabled && panel.error && (
        <div>
          {panel.error}{" "}
          <Button variant="outline" size="sm" onClick={() => panel.load(true)}>
            Retry
          </Button>
        </div>
      )}
      {message && (
        <span role="status" className="type-meta">
          {message}
        </span>
      )}
    </section>
  )
}

function App({ config }: { config: Config }) {
  const [view, show] = useState<View>()
  const [light, setLight] = useState(localStorage.getItem("appearance") === "light")
  useEffect(() => {
    applyPalette(light ? SURFACE_LIGHT : SURFACE_DARK)
    localStorage.setItem("appearance", light ? "light" : "dark")
  }, [light])
  const task = usePanel<Task>("torque", !!config.enabled.torque)
  const cost = usePanel<Cost>("reporting", !!config.enabled.reporting)
  const resources = usePanel<Resource>("cerberus", !!config.enabled.cerberus)
  const panels = [task, cost, resources]
  const loaded = panels.filter((p) => p.page).length
  const loading = panels.some((p) => p.loading)
  const [refreshing, setRefreshing] = useState(false)
  async function refresh() {
    setRefreshing(true)
    await Promise.all(panels.map((p) => p.load(true)))
    setRefreshing(false)
  }
  return (
    <>
      <header className="bg-card border-b">
        <div className="max-w-7xl mx-auto flex items-center gap-3 px-4 sm:px-8 h-14">
          <Layers className="text-primary size-6" />
          <div className="type-label">
            <span className="hidden sm:inline text-muted-foreground">Manifold / </span>Connect
          </div>
          <div className="ml-auto">
            <Badge tone={config.fixture ? "neutral" : "info"}>
              <Database />
              {config.fixture ? "Sample data" : "Live profiles"}
            </Badge>
          </div>
          <Button
            variant="ghost"
            size="icon"
            aria-label={light ? "Use dark theme" : "Use light theme"}
            onClick={() => setLight(!light)}
          >
            {light ? <Moon /> : <Sun />}
          </Button>
        </div>
      </header>
      <main className="max-w-7xl mx-auto p-4 sm:px-8 sm:py-7">
        <div className="flex gap-3 justify-between items-center flex-wrap mb-5">
          <div className="grid gap-1">
            <h1 className="type-heading">Operations</h1>
            <div role="status" className="type-body text-muted-foreground">
              {loading ? "Checking connections…" : `${loaded} of ${panels.length} providers loaded`}
            </div>
          </div>
          <div className="flex gap-2">
            <Button variant="outline" onClick={() => show({ type: "connections" })}>
              <Settings2 />
              Connections
            </Button>
            <Button disabled={loading || refreshing} onClick={refresh}>
              <RefreshCw className={refreshing ? "animate-spin" : ""} />
              Refresh all
            </Button>
          </div>
        </div>
        <div className="grid gap-4 items-start lg:grid-cols-[minmax(0,1.65fr)_minmax(0,1fr)]">
          <TaskPanel panel={task} show={show} />
          <div className="min-w-0 grid gap-4">
            <CostPanel panel={cost} show={show} />
            <Resources panel={resources} show={show} />
          </div>
        </div>
      </main>
      <Sheet
        open={!!view}
        onOpenChange={(open) => {
          if (!open) show(undefined)
        }}
      >
        {view?.type === "tasks" && <TaskDrawer panel={task} id={view.id} />}
        {view?.type === "resource" && <ResourceDrawer id={view.id} />}
        {view?.type === "costs" && <CostsDrawer rows={cost.rows} />}
        {view?.type === "connections" && (
          <Drawer
            title="Connections"
            subtitle={config.persistent ? "Settings persist across restarts." : "Settings last for this session."}
          >
            <p className="type-body text-muted-foreground">
              Set each cache lifetime with a duration such as 30s or 5m. Use 0s to disable caching.
            </p>
            {panels.map((p) => (
              <Connection key={p.name} panel={p} />
            ))}
          </Drawer>
        )}
      </Sheet>
    </>
  )
}

const mount = document.getElementById("root")
if (!mount) throw new Error("Missing control surface root")
const root = createRoot(mount)
request<Config>("/api/config")
  .then((config) => root.render(<App config={config} />))
  .catch(() => root.render(<p role="alert">Could not load control surface settings. Reload to try again.</p>))
