/**
 * The workstreams in flight: their status entries together, and a drill-in with one workstream's
 * tracker, status, comments and sessions. Interim, until the shared event bus carries this. The
 * open workstream and the filters are window args, so the agent sees the same view.
 */
import { CiteText, Icon, useSidebarState, type ViewProps } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { NavigationRow } from "@/components/ui/item"
import { Markdown } from "@/components/ui/markdown"
import { MessageNotice } from "@/components/ui/message"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sidebar, SidebarBody, SidebarHeader, SidebarLayout, SidebarToggle } from "@/components/ui/sidebar"
import { Spinner } from "@/components/ui/spinner"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ViewHeader } from "@/components/ui/view-header"
import { clockTime, dayLabel } from "./activity-row"
import {
  age,
  message,
  opsClient,
  type Stream,
  type StreamDetail,
  type StreamFeed,
  type StreamRow,
  type StreamTracker,
  time,
} from "./api"

const POLL_MS = 30_000

const SOURCES: Record<StreamRow["source"], { label: string; icon: string }> = {
  status: { label: "Status", icon: "activity" },
  comment: { label: "Comments", icon: "message-square" },
  session: { label: "Sessions", icon: "user" },
}

/** An agent's address without its kind and authority: "agent:agent-system/orchestrator" is "orchestrator". */
const shortActor = (a?: string) =>
  (a ?? "").replace(/^(msg:\/\/[a-z]+\/|[a-z]+:)/, "").replace(/^(agent-system|fleet)\//, "")

const progressText = (p?: Stream["progress"]) =>
  p ? `${p.done} of ${p.total} done${p.blocked ? ` · ${p.blocked} blocked` : ""}` : ""

function stateTone(state?: string): "destructive" | "default" | "secondary" {
  const s = (state ?? "").toLowerCase()
  if (["blocked", "failed", "error", "decision needed", "staffing request"].includes(s)) return "destructive"
  if (["active", "doing", "started", "in_progress", "in_review"].includes(s)) return "default"
  return "secondary"
}

export function StreamsView({ win, desk, api }: ViewProps) {
  const ops = useMemo(() => opsClient(api), [api])
  const id = String(win.args.id ?? "")
  const source = String(win.args.source ?? "")
  const search = String(win.args.q ?? "")
  const sharedOnly = win.args.shared === true
  const sidebar = useSidebarState("ops.streams", { open: true, sizePx: 320 })
  const [feed, setFeed] = useState<StreamFeed | null>(null)
  const [detail, setDetail] = useState<StreamDetail | null>(null)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const [find, setFind] = useState("")
  const request = useRef(0)

  const load = useCallback(
    async (refresh = false) => {
      const seq = ++request.current
      setBusy(true)
      const failed: string[] = []
      const keep = <T,>(p: Promise<T>, set: (v: T) => void) =>
        p.then(
          (v) => {
            if (seq === request.current) set(v)
          },
          (e) => {
            failed.push(message(e))
          },
        )
      await Promise.all([
        keep(ops.streams(refresh), setFeed),
        id ? keep(ops.stream(id, refresh), setDetail) : undefined,
      ])
      if (seq === request.current) {
        setError(failed.join(" "))
        setBusy(false)
      }
    },
    [ops, id],
  )
  useEffect(() => {
    setDetail(null)
    void load()
    const timer = setInterval(() => document.visibilityState === "visible" && void load(), POLL_MS)
    return () => {
      clearInterval(timer)
      request.current++
    }
  }, [load])

  const set = (patch: Record<string, unknown>) => void desk.setArgs(win.id, { ...win.args, ...patch })
  const show = (next: string) => set({ id: next })

  const streams = feed?.streams ?? []
  const byID = useMemo(() => new Map((feed?.streams ?? []).map((s) => [s.id, s])), [feed])
  const listed = streams.filter((s) => `${s.name} ${s.id}`.toLowerCase().includes(find.trim().toLowerCase()))

  const data = id ? detail : feed
  const rows = (data?.rows ?? []).filter(
    (r) =>
      (!id || !source || r.source === source) &&
      (!sharedOnly || r.shared) &&
      (!search ||
        `${r.summary} ${r.body ?? ""} ${r.actor ?? ""} ${r.task ?? ""}`.toLowerCase().includes(search.toLowerCase())),
  )
  const days: { day: string; rows: StreamRow[] }[] = []
  for (const r of rows) {
    const day = dayLabel(r.at)
    if (days[days.length - 1]?.day !== day) days.push({ day, rows: [] })
    days[days.length - 1].rows.push(r)
  }
  const problems = [...new Set([error, ...(data?.errors ?? [])].filter(Boolean))]

  const list = (
    <Sidebar label="Workstreams">
      <SidebarHeader>
        <Input
          controlSize="xs"
          value={find}
          onChange={(e) => setFind(e.target.value)}
          placeholder="Find a workstream"
          aria-label="Find a workstream"
        />
      </SidebarHeader>
      <SidebarBody>
        <NavigationRow
          lead={<Icon name="activity" size={14} />}
          selected={!id}
          meta={feed?.rows.length}
          onClick={() => show("")}
        >
          <span className="truncate">All in flight</span>
        </NavigationRow>
        {listed.map((s) => (
          <NavigationRow
            key={s.id}
            lead={<Icon name="git-branch" size={14} />}
            selected={id === s.id}
            meta={age(s.active_at)}
            detail={progressText(s.progress) || s.last?.summary}
            onClick={() => show(s.id)}
          >
            <span className="truncate">{s.name}</span>
          </NavigationRow>
        ))}
      </SidebarBody>
    </Sidebar>
  )

  return (
    <SidebarLayout
      side="left"
      width="lg"
      open={sidebar.open}
      onOpenChange={sidebar.setOpen}
      sizePx={sidebar.sizePx}
      onSizeChange={sidebar.setSizePx}
      narrow="overlay"
      narrowBelow={720}
      sidebarTitle="Workstreams"
      collapsedHandle={false}
      sidebar={list}
      className="h-full"
    >
      <div className="flex h-full min-h-0 flex-col">
        <ViewHeader
          compact
          leading={<SidebarToggle />}
          title={id ? (detail ? detail.stream.name : (byID.get(id)?.name ?? id)) : "In flight"}
          summary={data ? `${rows.length} shown · read ${age(data.fetched_at)} ago` : undefined}
          trailing={
            <IconButton
              label="Refresh"
              icon={busy ? <Spinner /> : <Icon name="refresh-cw" size={14} />}
              disabled={busy}
              onClick={() => void load(true)}
            />
          }
        />
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-b border-border px-3 py-2">
          {id && (
            <Select value={source || "all"} onValueChange={(v) => set({ source: v === "all" ? "" : String(v) })}>
              <SelectTrigger size="sm" aria-label="Source">
                <SelectValue>
                  {(v: string) => (v === "all" ? "All sources" : SOURCES[v as StreamRow["source"]]?.label)}
                </SelectValue>
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="all">All sources</SelectItem>
                {Object.entries(SOURCES).map(([s, v]) => (
                  <SelectItem key={s} value={s}>
                    {v.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          <ToggleGroup
            size="sm"
            spacing={0}
            value={[sharedOnly ? "shared" : "all"]}
            onValueChange={(v: string[]) => v[0] && set({ shared: v[0] === "shared" })}
            aria-label="Channels"
          >
            <ToggleGroupItem value="all">All channels</ToggleGroupItem>
            <ToggleGroupItem value="shared">Shared channel</ToggleGroupItem>
          </ToggleGroup>
          <Input
            controlSize="xs"
            className="w-48"
            value={search}
            onChange={(e) => set({ q: e.target.value })}
            placeholder="Filter by text, agent or task"
            aria-label="Filter activity"
          />
        </div>
        <div className="flex min-h-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {problems.length > 0 && (
            <MessageNotice tone="error">Some of this could not be read. {problems.join(" ")}</MessageNotice>
          )}
          {!data && busy && <Spinner />}
          {id && detail && <StreamFacts d={detail} />}
          {id && detail?.tracker && <TrackerView t={detail.tracker} />}
          {data && rows.length === 0 && (
            <p className="text-muted-foreground type-body">
              {data.rows.length > 0 ? "No activity matches." : "No activity yet."}
            </p>
          )}
          {days.map((d) => (
            <section key={d.day} className="flex flex-col gap-1">
              <h3 className="text-muted-foreground type-label">{d.day}</h3>
              <ol className="flex flex-col divide-y divide-border">
                {d.rows.map((r, i) => (
                  <Row
                    key={`${r.source}:${r.at}:${r.task ?? ""}:${i}`}
                    r={r}
                    stream={id ? undefined : byID.get(r.stream ?? "")}
                    onStream={show}
                  />
                ))}
              </ol>
            </section>
          ))}
          {data?.truncated && rows.length > 0 && (
            <p className="text-muted-foreground type-label">Older activity is not shown.</p>
          )}
        </div>
      </div>
    </SidebarLayout>
  )
}

/** What the workstream is and who is working on it. */
function StreamFacts({ d }: { d: StreamDetail }) {
  const s = d.stream
  return (
    <section aria-label="Workstream" className="flex flex-col gap-3 border-b border-border pb-4">
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground type-label">
        {s.status && <Badge variant="secondary">{s.status}</Badge>}
        <span className="select-text">
          {s.registered ? `workstream:${s.id}` : "Not matched to a Registry workstream"}
        </span>
        {s.projects?.map((p) => (
          <span key={p}>{p}</span>
        ))}
      </div>
      {s.actors?.length ? (
        <p className="text-muted-foreground type-label">
          {d.sessions.length > 0 && `${d.sessions.length} registered sessions · `}
          {s.actors.map(shortActor).join(", ")}
        </p>
      ) : null}
    </section>
  )
}

/** The tracker: what is open and what blocks it first, finished items folded away. */
function TrackerView({ t }: { t: StreamTracker }) {
  const [done, setDone] = useState(false)
  const items = t.items ?? []
  const finished = items.filter((i) => i.status === "done")
  const rank = ["blocked", "in_progress", "in_review"]
  const order = (s: string) => (rank.includes(s) ? rank.indexOf(s) : rank.length)
  const open = items.filter((i) => i.status !== "done").sort((a, b) => order(a.status) - order(b.status))
  const blockers = (t.blockers ?? []).filter((b) => !b.resolved_at)
  return (
    <section aria-label="Tracker" className="flex flex-col gap-3 border-b border-border pb-4">
      {t.goal && <p className="type-body">{t.goal}</p>}
      <div className="flex flex-wrap items-center gap-2 text-muted-foreground type-label">
        <span>
          {finished.length} of {items.length} done
        </span>
        <span>{blockers.length} open blockers</span>
        {t.lead.handle && <span>Lead {t.lead.handle}</span>}
        {t.updated_at && <span title={time(t.updated_at)}>tracker updated {age(t.updated_at)} ago</span>}
      </div>
      <ul aria-label="Tracker items" className="flex flex-col divide-y divide-border">
        {[...open, ...(done ? finished : [])].map((i) => (
          <li key={i.id} className="flex min-w-0 flex-col gap-1 py-2">
            <div className="flex min-w-0 flex-wrap items-center gap-2 type-body">
              <Badge variant={stateTone(i.status)}>{i.status.replace("_", " ")}</Badge>
              <span className="min-w-0 break-words">
                {i.id} {i.title}
              </span>
              <span className="text-muted-foreground type-label">{age(i.updated_at)}</span>
            </div>
            {(i.next || i.summary) && (
              <p className="break-words text-muted-foreground type-label">
                <CiteText text={i.next ? `Next: ${i.next}` : (i.summary ?? "")} />
              </p>
            )}
            {blockers
              .filter((b) => b.item === i.id)
              .map((b) => (
                <p key={b.id} className="break-words text-destructive type-label">
                  <CiteText text={`${b.id}: ${b.text}${b.needs ? ` Needs: ${b.needs}` : ""}`} />
                </p>
              ))}
          </li>
        ))}
      </ul>
      {finished.length > 0 && (
        <Button size="xs" variant="ghost" className="self-start" aria-expanded={done} onClick={() => setDone(!done)}>
          {done ? "Hide finished" : `Show ${finished.length} finished`}
        </Button>
      )}
    </section>
  )
}

function Row({ r, stream, onStream }: { r: StreamRow; stream?: Stream; onStream: (id: string) => void }) {
  const [open, setOpen] = useState(false)
  const src = SOURCES[r.source] ?? { label: r.source, icon: "activity" }
  return (
    <li className="grid grid-cols-[3rem_1.25rem_minmax(0,1fr)] gap-x-2 py-2">
      <span className="text-muted-foreground tabular-nums type-label" title={time(r.at)}>
        {clockTime(r.at)}
      </span>
      <Icon name={src.icon} size={14} aria-label={src.label} className="mt-0.5 text-muted-foreground" />
      <div className="flex min-w-0 flex-col gap-1">
        <p className="break-words type-body">
          <CiteText text={r.summary} />
        </p>
        {open && r.body && <Markdown>{r.body}</Markdown>}
        <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-muted-foreground type-label">
          {r.state && <Badge variant={stateTone(r.state)}>{r.state}</Badge>}
          {r.actor && <span title={r.actor}>{shortActor(r.actor)}</span>}
          {r.task && !r.summary.startsWith(r.task) && <CiteText text={r.task} />}
          {r.shared && <span>shared channel</span>}
          {stream && (
            <Button size="xs" variant="ghost" className="max-w-72" onClick={() => onStream(stream.id)}>
              <Icon name="git-branch" size={12} />
              <span className="truncate">{stream.name}</span>
            </Button>
          )}
          {r.body && (
            <Button size="xs" variant="ghost" aria-expanded={open} onClick={() => setOpen(!open)}>
              {open ? "Less" : "More"}
            </Button>
          )}
        </div>
      </div>
    </li>
  )
}
