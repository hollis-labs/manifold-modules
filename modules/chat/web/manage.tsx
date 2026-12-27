/**
 * Managing the roster: a seat's menu (pin, hide, details), its details (what it runs with,
 * its archived sessions to restore or delete), a session's menu (rename, archive), and the
 * session header's usage meter, ask-before-tools toggle and actions menu.
 *
 * Seats are defined in agent-system (rendered boot dirs); this only shows them. Sessions are
 * the seat host's: everything here is its routes.
 */
import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { type FormEvent, useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Input } from "@/components/ui/input"
import { KeyValueStrip } from "@/components/ui/key-value-strip"
import { SectionLabel } from "@/components/ui/section-label"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { type Lifecycle, lifecycleTargets } from "./lifecycle"
import { type AgentOrigin, connectionName, hasLifecycle, type Session } from "./sources"

export interface SessionInfo {
  id: string
  seat: string
  title?: string
  created_at: string
  state: string
  ask?: boolean
  archived?: boolean
}

export interface SeatInfo extends AgentOrigin {
  seat: string
  name: string
  summary?: string
  shape: "continuity" | "concurrent"
  max_sessions: number
  adapter: string
  model?: string
  effort?: string
  version?: string
  lock?: { repo_sha?: string; [k: string]: unknown }
  mcp_servers?: string[]
  surface_tools?: string[]
  dir?: string
  archived?: number
  defined_name?: string
}

const enc = encodeURIComponent

const lifecycleItems: { verb: Lifecycle; label: string; icon: string; title: string }[] = [
  { verb: "start", label: "Start", icon: "play", title: "Start the agent again. The session resumes where it was." },
  { verb: "restart", label: "Restart", icon: "rotate-cw", title: "Stop and resume the agent" },
  { verb: "stop", label: "Stop", icon: "square", title: "Stop the agent process. The session stays resumable." },
]

/** Start, Restart and Stop for the sessions they apply to; nothing when none do. */
function LifecycleItems({ sessions, onAct }: { sessions: Session[]; onAct: (verb: Lifecycle, ids: string[]) => void }) {
  const targets = lifecycleTargets(sessions)
  const items = lifecycleItems.filter((i) => targets[i.verb].length > 0)
  if (items.length === 0) return null
  return (
    <>
      {items.map((i) => (
        <DropdownMenuItem key={i.verb} title={i.title} onClick={() => onAct(i.verb, targets[i.verb])}>
          <Icon name={i.icon} size={13} /> {i.label}
          {sessions.length > 1 && ` ${targets[i.verb].length} ${targets[i.verb].length === 1 ? "session" : "sessions"}`}
        </DropdownMenuItem>
      ))}
      <DropdownMenuSeparator />
    </>
  )
}

/** The "…" menu of a seat in the roster. */
export function SeatMenu({
  seat,
  sessions,
  onAct,
  onNew,
  pinned,
  hidden,
  onPin,
  onHide,
  onRemove,
  onDetails,
  onManage,
  onShadow,
  onRename,
}: {
  seat: SeatInfo
  /** The open sessions this viewer can start and stop; empty when the source has no such controls. */
  sessions: Session[]
  onAct: (verb: Lifecycle, ids: string[]) => void
  onNew?: () => void
  pinned: boolean
  hidden: boolean
  onPin: () => void
  onHide: () => void
  onRemove: () => void
  onDetails: () => void
  onManage?: () => void
  onShadow?: () => void
  onRename: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            title={`Actions for ${seat.name}`}
            label={`Actions for ${[seat.name, seat.address ?? connectionName(seat.source)].filter(Boolean).join(" · ")}`}
            icon={<Icon name="ellipsis" size={12} />}
          />
        }
      />
      <DropdownMenuContent align="end">
        {onShadow && (
          <DropdownMenuItem onClick={onShadow}>
            <Icon name="inbox" size={13} /> Front desk
          </DropdownMenuItem>
        )}
        {onNew && (
          <DropdownMenuItem onClick={onNew}>
            <Icon name="plus" size={13} /> New session
          </DropdownMenuItem>
        )}
        <LifecycleItems sessions={sessions} onAct={onAct} />
        <DropdownMenuItem onClick={onRename}>
          <Icon name="pencil" size={13} /> Set personal alias
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onPin}>
          <Icon name={pinned ? "pin-off" : "pin"} size={13} /> {pinned ? "Unpin" : "Pin to the top"}
        </DropdownMenuItem>
        <DropdownMenuItem onClick={onHide}>
          <Icon name={hidden ? "eye" : "eye-off"} size={13} /> {hidden ? "Show in the roster" : "Hide from the roster"}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {onManage && (
          <DropdownMenuItem onClick={onManage}>
            <Icon name="settings-2" size={13} />
            Manage agent
          </DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={onDetails}>
          <Icon name="info" size={13} /> Details and archived sessions
          {seat.archived ? ` (${seat.archived})` : ""}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onRemove}>
          <Icon name="minus" size={13} /> Remove from chat
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** A seat's details, and its archived sessions to restore or delete. */
export function SeatDetails({
  api,
  seat,
  open,
  onOpenChange,
  onChanged,
  onSelect,
}: {
  api: ModuleAPI
  seat: SeatInfo | null
  open: boolean
  onOpenChange: (open: boolean) => void
  onChanged: () => Promise<void>
  onSelect: (id: string) => void
}) {
  const [archived, setArchived] = useState<SessionInfo[]>([])
  const [error, setError] = useState("")
  const [confirm, setConfirm] = useState("")
  const load = useCallback(async () => {
    if (!seat || !hasLifecycle(seat.source)) return
    const r = await api
      .get<{ sessions: SessionInfo[] }>(`h/seats/${enc(seat.agentID)}/archived`)
      .catch(() => ({ sessions: [] }))
    setArchived(r.sessions)
  }, [api, seat])
  useEffect(() => {
    if (open) void load()
  }, [open, load])
  if (!seat) return null
  const act = async (fn: () => Promise<unknown>) => {
    setError("")
    try {
      await fn()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
    setConfirm("")
    await load()
    await onChanged()
  }
  const rows: [string, string | undefined][] = [
    ["Connection", connectionName(seat.source)],
    ["Defined as", seat.defined_name ? `${seat.defined_name} (${seat.agentID})` : seat.agentID],
    ["Shape", seat.shape === "continuity" ? "continuity (one long-running session)" : "concurrent (several sessions)"],
    ["Runtime", [seat.adapter, seat.model, seat.effort].filter(Boolean).join(" · ")],
    ["Boot commit", seat.lock?.repo_sha ? String(seat.lock.repo_sha).slice(0, 12) : undefined],
    ["Version", seat.version],
    ["MCP servers", seat.mcp_servers?.join(", ")],
    ["Surface tools", seat.surface_tools?.join(", ")],
    ["Boot dir", seat.dir],
  ]
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent width="lg">
        <DialogHeader>
          <DialogTitle>{seat.name}</DialogTitle>
          <DialogDescription>{seat.summary || "Agent details"}</DialogDescription>
        </DialogHeader>
        <KeyValueStrip
          items={rows
            .filter(([, value]) => value)
            .map(([label, value]) => ({
              id: label,
              label,
              value: label === "Boot commit" || label === "Boot dir" ? <Identifier>{value}</Identifier> : value,
            }))}
        />
        {hasLifecycle(seat.source) && (
          <>
            <SectionLabel>Use, last 7 days</SectionLabel>
            <SeatUsage api={api} seat={seat.agentID} />
            <SectionLabel trailing={archived.length}>Archived sessions</SectionLabel>
            <div className="-mt-1.5 flex min-h-0 flex-1 flex-col overflow-y-auto">
              {archived.length === 0 && <p className="pt-1.5 type-chrome text-muted-foreground">None.</p>}
              {archived.map((s) => (
                <div
                  key={s.id}
                  className="flex items-center gap-2 border-b border-border/60 py-1 pl-1 type-chrome last:border-b-0"
                >
                  <span className="min-w-0 flex-1 truncate">{s.title || "Untitled session"}</span>
                  <span className="shrink-0 type-label text-muted-foreground">
                    {new Date(s.created_at).toLocaleDateString()}
                  </span>
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      void act(async () => {
                        await api.post(`h/sessions/${enc(s.id)}/restore`)
                        onSelect(s.id)
                        onOpenChange(false)
                      })
                    }
                  >
                    Restore
                  </Button>
                  {confirm === s.id ? (
                    <Button
                      size="xs"
                      variant="destructive"
                      onClick={() => void act(() => api.del(`h/sessions/${enc(s.id)}?purge=1`))}
                    >
                      Delete for good
                    </Button>
                  ) : (
                    <IconButton
                      size="icon-xs"
                      variant="chrome-icon"
                      title="Delete this session"
                      onClick={() => setConfirm(s.id)}
                      label="Delete this session"
                      icon={<Icon name="trash" size={12} />}
                    />
                  )}
                </div>
              ))}
            </div>
          </>
        )}
        {error && <p className="type-chrome text-destructive">{error}</p>}
      </DialogContent>
    </Dialog>
  )
}

/** A session's "…" menu: rename, and archive (concurrent seats; a continuity seat resets). */
export function SessionMenu({
  sessions,
  onAct,
  canArchive,
  onRename,
  onArchive,
}: {
  /** This session, or nothing when its source has no start and stop. */
  sessions: Session[]
  onAct: (verb: Lifecycle, ids: string[]) => void
  canArchive: boolean
  onRename: () => void
  onArchive: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            title="Session actions"
            label="Session actions"
            icon={<Icon name="ellipsis" size={12} />}
          />
        }
      />
      <DropdownMenuContent align="end">
        <LifecycleItems sessions={sessions} onAct={onAct} />
        <DropdownMenuItem onClick={onRename}>
          <Icon name="pencil" size={13} /> Rename
        </DropdownMenuItem>
        {canArchive && (
          <DropdownMenuItem onClick={onArchive}>
            <Icon name="archive" size={13} /> Archive
          </DropdownMenuItem>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** An inline title editor: Enter saves, Escape cancels. */
export function RenameField({
  label = "Session title",
  value,
  onSave,
  onCancel,
}: {
  label?: string
  value: string
  onSave: (title: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(value)
  const submit = (e: FormEvent) => {
    e.preventDefault()
    onSave(draft.trim())
  }
  return (
    <form className="flex min-w-0 flex-1 items-center gap-1" onSubmit={submit}>
      <Input
        controlSize="xs"
        autoFocus
        value={draft}
        aria-label={label}
        placeholder={label}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => e.key === "Escape" && onCancel()}
        onBlur={onCancel}
      />
    </form>
  )
}

interface Usage {
  turns: number
  cost: number | null
  turn_cost: number | null
  currency?: string
  context_used?: number
  context_size?: number
  input_tokens: number
  output_tokens: number
  cache_read_tokens: number
  cache_write_tokens: number
}

const money = (n: number | null | undefined) => (n == null ? "–" : `$${n < 1 ? n.toFixed(3) : n.toFixed(2)}`)
const tokens = (n: number) => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${Math.round(n / 1e3)}k` : String(n))

interface Priced {
  usd: number | null
  priced: boolean
  error?: string
  basis: string
  models: { model: string; usd: number | null; turns: number; partial?: boolean }[]
}

interface Subscription {
  account: string
  plan?: string
  window: { id: string; group?: string; used_percent?: number | null; resets_at?: string }
  seat_share?: number
  seat_usd?: number
  basis: string
}

interface PricedUsage {
  usage: Usage
  api_equivalent: Priced
  subscription?: Subscription
}

const pct = (n: number) => `${n < 10 ? n.toFixed(1).replace(/\.0$/, "") : Math.round(n)}%`

function resets(at?: string) {
  if (!at) return ""
  const d = new Date(at)
  return Number.isNaN(d.getTime())
    ? ""
    : d.toLocaleString(undefined, { weekday: "short", hour: "numeric", minute: "2-digit" })
}

/** How close to a limit: quiet, then warning from 75%, then destructive from 90%. */
const nearTone = (n: number) => (n >= 90 ? "destructive" : n >= 75 ? "warning" : "")

/**
 * What the session has used, as one quiet meter in the header: how full the context is and
 * what the same tokens would have cost at API rates (the agents run on subscriptions, so it is
 * not a bill). The runtime's subscription window joins the meter only once it is nearly used
 * up. Everything else (models, the window, the seat's share, tokens) is a hover or a focus away.
 * It sits in the session header and sizes itself by that header's container (`@container/head`).
 */
export function UsageMeter({
  api,
  session,
  seat,
  refresh,
  className = "",
}: {
  api: ModuleAPI
  session: string
  seat: string
  refresh: number
  className?: string
}) {
  const [r, setR] = useState<PricedUsage | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: refresh is the signal to read again
  useEffect(() => {
    void api
      .get<PricedUsage>(`usage/sessions/${enc(session)}?seat=${enc(seat)}`)
      .then(setR)
      .catch(() => setR(null))
  }, [api, session, seat, refresh])
  const u = r?.usage
  if (!u || u.turns === 0) return null
  const ctx = u.context_size ? Math.round(((u.context_used ?? 0) / u.context_size) * 100) : null
  const api$ = r.api_equivalent
  const sub = r.subscription
  const used = sub?.window.used_percent ?? null
  const windowName = sub ? sub.window.group || sub.window.id : ""
  const price = api$.priced ? `≈${money(api$.usd)}` : money(u.cost)
  const ctxTone = ctx === null ? "" : nearTone(ctx)
  const usedTone = used === null ? "" : nearTone(used)

  type Row = [string, string, ("sub" | "head")?]
  const rows: Row[] = []
  if (ctx !== null) rows.push(["Context", `${ctx}% · ${tokens(u.context_used ?? 0)} of ${tokens(u.context_size ?? 0)}`])
  if (api$.priced) {
    rows.push(["At API rates", `≈${money(api$.usd)}`])
    if (api$.models.length > 1)
      for (const m of api$.models)
        rows.push([
          m.model || "unknown model",
          `${m.usd == null ? "no price" : money(m.usd)}${m.partial ? " (part)" : ""}`,
          "sub",
        ])
  } else {
    rows.push(["Agent's estimate", money(u.cost)])
  }
  rows.push(["Turns", String(u.turns)])
  rows.push(["Tokens", `${tokens(u.input_tokens)} in · ${tokens(u.output_tokens)} out`])
  rows.push(["Cache", `${tokens(u.cache_read_tokens)} read · ${tokens(u.cache_write_tokens)} written`])
  if (sub && used !== null) {
    rows.push([`${sub.account}${sub.plan ? ` ${sub.plan}` : ""}`, "", "head"])
    rows.push([`${windowName} window`, `${pct(used)} used`])
    if (sub.seat_share != null) rows.push(["This agent", `~${pct(sub.seat_share * 100)} of agent usage`])
    if (resets(sub.window.resets_at)) rows.push(["Resets", resets(sub.window.resets_at)])
  }
  const notes = [
    api$.priced ? api$.basis : api$.error ? `No API prices: ${api$.error}` : "",
    sub && used !== null ? sub.basis : "",
  ].filter(Boolean)
  const says = [
    ctx !== null ? `context ${ctx}% full` : "",
    api$.priced ? `about ${money(api$.usd)} at API rates` : `${money(u.cost)} by the agent's estimate`,
    usedTone ? `${windowName} window ${pct(used ?? 0)} used` : "",
  ]
    .filter(Boolean)
    .join(", ")
  return (
    <Tooltip>
      <TooltipTrigger
        delay={250}
        render={
          <Button
            variant="ghost"
            size="xs"
            aria-label={`Usage: ${says}`}
            className={`shrink-0 gap-1.5 tabular-nums ${className}`}
          >
            {ctx !== null && (
              <span
                data-tone={ctxTone || undefined}
                className="type-identifier data-[tone=destructive]:text-destructive data-[tone=warning]:text-warning"
              >
                {ctx}%
              </span>
            )}
            {ctx !== null && !usedTone && <span aria-hidden="true">·</span>}
            {/* The meter keeps to two figures where the header is short of room: a window that
                is nearly used up takes the price's place there (the price is in the details). */}
            <span className={`type-identifier ${usedTone ? "hidden @2xl/head:inline" : ""}`}>{price}</span>
            {usedTone && (
              <span
                data-tone={usedTone}
                className="flex items-center gap-1 type-identifier data-[tone=destructive]:text-destructive data-[tone=warning]:text-warning"
              >
                <Icon name="gauge" size={11} />
                {windowName} {pct(used ?? 0)}
              </span>
            )}
          </Button>
        }
      />
      <TooltipContent density="compact" side="bottom" align="end" sideOffset={6} className="max-w-none   ">
        {/* A column of its own: the tooltip lays its children out in a row. */}
        <div className="flex w-64 flex-col">
          <dl className="grid grid-cols-[1fr_auto] gap-x-4 gap-y-1 type-label whitespace-nowrap">
            {rows.map(([k, v, kind]) =>
              kind === "head" ? (
                <dt
                  key={k}
                  className="col-span-2 mt-1 border-t border-current/20 pt-1.5 type-label uppercase opacity-70"
                >
                  {k}
                </dt>
              ) : (
                <div key={k} className="contents">
                  <dt className={kind === "sub" ? "truncate pl-2 opacity-55" : "opacity-70"}>{k}</dt>
                  <dd className={kind === "sub" ? "text-right opacity-70" : "text-right"}>{v}</dd>
                </div>
              ),
            )}
          </dl>
          {notes.map((n) => (
            <p key={n} className="mt-1.5 type-label opacity-60">
              {n}
            </p>
          ))}
        </div>
      </TooltipContent>
    </Tooltip>
  )
}

/** A seat's use over the last 7 days, priced at API rates. */
function SeatUsage({ api, seat }: { api: ModuleAPI; seat: string }) {
  const [r, setR] = useState<{ usage: Usage; api_equivalent: Priced } | null | undefined>(undefined)
  useEffect(() => {
    const since = new Date(Date.now() - 7 * 864e5).toISOString()
    void api
      .get<{ seats: Record<string, { usage: Usage; api_equivalent: Priced }> }>(`usage/seats?since=${enc(since)}`)
      .then((x) => setR(x.seats[seat] ?? null))
      .catch(() => setR(null))
  }, [api, seat])
  if (r === undefined) return <p className="-mt-1.5 type-chrome text-muted-foreground">Loading…</p>
  if (!r || r.usage.turns === 0)
    return <p className="-mt-1.5 type-chrome text-muted-foreground">No turns in the last 7 days.</p>
  const p = r.api_equivalent
  return (
    <div className="-mt-1.5 flex flex-col type-chrome" title={p.basis}>
      <div className="flex items-baseline gap-2 py-1 pl-1">
        <span className="min-w-0 flex-1">{r.usage.turns} turns</span>
        <span className="shrink-0 type-label">{p.priced ? `≈${money(p.usd)} at API rates` : "no API prices"}</span>
      </div>
      {p.models.map((m) => (
        <div
          key={m.model}
          className="flex items-baseline gap-2 border-t border-border/60 py-1 pl-1 type-label text-muted-foreground"
        >
          <span className="min-w-0 flex-1 truncate">{m.model || "unknown model"}</span>
          <span className="shrink-0">{m.turns} turns</span>
          <span className="w-16 shrink-0 text-right">{m.usd == null ? "no price" : money(m.usd)}</span>
        </div>
      ))}
    </div>
  )
}

/**
 * Ask before tools: the agent asks through the approvals queue instead of running freely.
 * One control that names the mode it is in, in the colour of a question for the owner.
 */
export function AskToggle({
  api,
  session,
  ask,
  onChanged,
}: {
  api: ModuleAPI
  session: string
  ask: boolean
  onChanged: () => Promise<void>
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Tooltip>
      <TooltipTrigger
        delay={350}
        render={
          <Button
            type="button"
            variant="ghost"
            size="xs"
            disabled={busy}
            aria-pressed={ask}
            aria-label="Ask before using tools"
            className="shrink-0"
            onClick={() => {
              setBusy(true)
              void fetchPatch(api, session, { ask: !ask }).finally(async () => {
                setBusy(false)
                await onChanged()
              })
            }}
          >
            <span>{ask ? "ask mode" : "auto mode"}</span>
            <Icon name="chevron-down" size={11} />
          </Button>
        }
      />
      <TooltipContent density="compact" side="bottom" sideOffset={6} className="max-w-64">
        {ask
          ? "Asks before using tools. Answer in the approvals queue. Click to let it run freely."
          : "Uses tools without asking. Click to have it ask first."}
      </TooltipContent>
    </Tooltip>
  )
}

/**
 * The session header's "…" menu: the session's own window, then what is done to the agent's
 * process and to the session, destructive last. The app's own seats (`local`) run in the app:
 * no process to restart, stop or read the log of.
 */
export function SessionActions({
  local,
  running,
  continuity,
  disabled,
  onAct,
  onRename,
  onLogs,
  onPopOut,
}: {
  local: boolean
  running: boolean
  continuity: boolean
  disabled: boolean
  onAct: (verb: "stop" | "restart" | "reset" | "archive") => void
  onRename: () => void
  onLogs: () => void
  onPopOut: () => void
}) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            title="Session actions"
            label="Session actions"
            icon={<Icon name="ellipsis" size={14} />}
          />
        }
      />
      <DropdownMenuContent align="end" className="min-w-56">
        <DropdownMenuItem onClick={onPopOut}>
          <Icon name="external-link" size={13} /> Open in its own window
        </DropdownMenuItem>
        {!local && (
          <DropdownMenuItem onClick={onRename}>
            <Icon name="pencil" size={13} /> Rename session
          </DropdownMenuItem>
        )}
        {!local && (
          <>
            <DropdownMenuItem onClick={onLogs}>
              <Icon name="scroll-text" size={13} /> Agent log
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={disabled} onClick={() => onAct("restart")} title="Stop and resume the agent">
              <Icon name="rotate-cw" size={13} /> Restart the agent
            </DropdownMenuItem>
            {running && (
              <DropdownMenuItem
                disabled={disabled}
                onClick={() => onAct("stop")}
                title="Stop the agent process. The session stays resumable."
              >
                <Icon name="square" size={13} /> Stop the agent
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            {continuity ? (
              <DropdownMenuItem
                variant="destructive"
                disabled={disabled}
                onClick={() => onAct("reset")}
                title="A fresh session that continues from the agent’s progress and worklist"
              >
                <Icon name="rotate-ccw" size={13} /> Reset to a fresh session
              </DropdownMenuItem>
            ) : (
              <DropdownMenuItem
                variant="destructive"
                disabled={disabled}
                onClick={() => onAct("archive")}
                title="Stop and archive this session"
              >
                <Icon name="archive" size={13} /> Close and archive
              </DropdownMenuItem>
            )}
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** PATCH a session (the module API has no patch verb: the URL is the module's own route). */
export async function fetchPatch(api: ModuleAPI, session: string, body: Record<string, unknown>) {
  const res = await fetch(api.url(`h/sessions/${enc(session)}`), {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok) {
    const b = (await res.json().catch(() => ({}))) as { message?: string }
    throw new Error(b.message || `The agent service answered ${res.status}.`)
  }
}
