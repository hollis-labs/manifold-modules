/**
 * Agencies, divisions and cells for the roster.
 *
 * An agency is the tenant (a company, personal work, a client). It has divisions (departments),
 * and a division has cells (teams). A division may also hold agents directly, when it is too
 * small to need a cell. A cell has one lead. Every agent has one kind.
 *
 * The seat host keeps this structure (`h/agencies`), so every app that uses the host sees the
 * same one; what a roster shows and which kinds it hides belong to the viewer. A host without the
 * routes answers 404 and the roster behaves exactly as it did before (no picker, no kinds).
 *
 * Picking a scope only filters the roster: the open conversation stays, whether or not its agent
 * is in the scope (the owner's decision of 2026-11-29); its header then says it is outside.
 *
 * Everything here is drawn with registry components and type roles: no sizes, colours or faces
 * are set at the call site. The data rules are in org-model.ts.
 */
import { type Desk, Icon, type ModuleAPI, type Win } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldLabel } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { MessageNotice } from "@/components/ui/message"
import { SectionLabel } from "@/components/ui/section-label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Text } from "@/components/ui/text"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import {
  type Agency,
  agencyOf,
  type Cell,
  countOf,
  createArgsWriter,
  type Division,
  deleteConsequence,
  emptyManager,
  errorText,
  inAgency,
  inDivision,
  KINDS,
  type Kind,
  kindOf,
  type ManagerState,
  type OrgStatus,
  openManagerOn,
  orgFailure,
  orgRead,
  outsideScope,
  resolveManager,
  type Scope,
  scopeMembers,
  scopeName,
  scopeToRecord,
  type Target,
  windowScope,
  withLeadFirst,
  withMember,
  withoutMember,
} from "./org-model"
import type { RosterFilter } from "./roster"

export { kindOf, refreshAll } from "./org-model"

/** The structure as the seat host has it, and whether it has one at all. */
export function useOrg(api: ModuleAPI | undefined) {
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [status, setStatus] = useState<OrgStatus>("loading")
  const [error, setError] = useState("")
  const generation = useRef(0)
  const reload = useCallback(async () => {
    const n = ++generation.current
    if (!api) {
      setAgencies([])
      setStatus("unsupported")
      setError("")
      return
    }
    try {
      const r = orgRead(await api.get<{ agencies?: Agency[]; supported?: boolean }>("h/agencies"))
      if (n !== generation.current) return
      setAgencies(r.agencies)
      setStatus(r.status)
      setError("")
    } catch (err) {
      if (n !== generation.current) return
      const failure = orgFailure(err)
      setStatus(failure)
      if (failure === "unsupported") {
        // A seat host (or proxy) without the routes: the roster shows everything, as before.
        setAgencies([])
        setError("")
      } else {
        // The routes exist and failed: keep what was read last and say so; never an empty structure.
        setError(errorText(err))
      }
    }
  }, [api])
  useEffect(() => {
    setAgencies([])
    void reload()
    return () => {
      generation.current++
    }
  }, [reload])
  return { agencies, status, error, reload }
}

interface OrgSeat {
  seat: string
  name: string
  kind?: string
  sessions: { state: string }[]
}

/** Changes some of a window's args and keeps the rest (see createArgsWriter). */
export type WriteArgs = (change: Record<string, unknown>) => void

/**
 * Writes to one window's args. Two writes close together never undo each other, and once the
 * desk has answered and shown the window again, its state wins over what this page wrote.
 */
export function useWindowArgs(desk: Desk, win: Win): WriteArgs {
  const shown = useRef(win.args)
  shown.current = win.args
  const writer = useMemo(
    () => createArgsWriter({ setArgs: (args) => desk.setArgs(win.id, args), shown: () => shown.current }),
    [desk, win.id],
  )
  useEffect(() => {
    writer.shown(win.args)
  }, [writer, win.args])
  return useCallback((change) => void writer.write(change), [writer])
}

/**
 * The roster's scope, kinds and manager for one chat window. The scope is the window's own
 * (its args). A new window starts on the saved default and records it in its args when it first
 * opens, so a remount or a reload keeps it and a pick in another window never moves it. The last
 * pick is saved as the default for new windows.
 */
export function useRosterOrg<T extends OrgSeat>(
  api: ModuleAPI | undefined,
  primaryID: string | undefined,
  writeArgs: WriteArgs,
  win: Win,
  every: T[],
  shown: T[],
  filter: RosterFilter | undefined,
  saveFilter: (value: RosterFilter) => void,
) {
  const { agencies: original, status, error, reload } = useOrg(api)
  // The organization editor speaks the primary service's own IDs. Only
  // its display projection participates in the multi-source roster.
  const agencies = useMemo(() => {
    const key = (id: string) => `${primaryID}:${id}`
    return original.map((a) => ({
      ...a,
      divisions: (a.divisions ?? []).map((d) => ({
        ...d,
        members: (d.members ?? []).map(key),
        cells: (d.cells ?? []).map((c) => ({
          ...c,
          members: (c.members ?? []).map(key),
          lead: c.lead ? key(c.lead) : undefined,
        })),
      })),
    }))
  }, [original, primaryID])
  // Preferences load asynchronously. Capture the first available default once
  // and let the window's own selection win, including during the initial load.
  const startedWith = useRef<string | undefined>(undefined)
  const scope = windowScope(win.args?.scope, startedWith.current ?? filter?.scope)
  useEffect(() => {
    if (startedWith.current !== undefined || !filter) return
    startedWith.current = filter.scope
    const first = scopeToRecord(win.args?.scope, filter.scope)
    if (first) writeArgs({ scope: first })
  }, [filter, win.args?.scope, writeArgs])
  const pickScope = (next: Scope) => {
    startedWith.current = next
    writeArgs({ scope: next })
    saveFilter({ scope: next, hiddenKinds: filter?.hiddenKinds ?? "worker" })
  }
  // Without the structure nothing is filtered: no scope and no kinds, as before.
  const supported = status === "ready" || status === "error"
  const members = supported
    ? scopeMembers(
        scope,
        agencies,
        every.map((s) => s.seat),
      )
    : { ids: null, lead: undefined }
  const inScope = members.ids ? shown.filter((s) => members.ids?.has(s.seat)) : shown

  // Which kinds show. A kind that is off is counted and can be shown for this window; an agent
  // that is waiting on the owner always shows, whatever its kind: hiding never hides a question.
  const kindsSetting = filter?.hiddenKinds ?? "worker"
  const kindsOff = supported
    ? kindsSetting
        .split(",")
        .map((k) => k.trim())
        .filter((k): k is Kind => KINDS.some((x) => x.id === k))
    : []
  const [revealed, setRevealed] = useState(false)
  const toggleKind = (kind: Kind) =>
    saveFilter({
      scope: filter?.scope ?? scope,
      hiddenKinds: (kindsOff.includes(kind) ? kindsOff.filter((k) => k !== kind) : [...kindsOff, kind]).join(","),
    })
  const waitsOnOwner = (s: T) => s.sessions.some((x) => x.state === "waiting")
  const kindCounts = Object.fromEntries(
    KINDS.map((k) => [k.id, inScope.filter((s) => kindOf(s.kind) === k.id).length]),
  ) as Record<Kind, number>
  const offNow = inScope.filter((s) => kindsOff.includes(kindOf(s.kind)) && !waitsOnOwner(s))
  const listed = revealed ? inScope : inScope.filter((s) => !offNow.includes(s))

  // The manager's selection and unsaved input live here, above the window's wide and narrow
  // layouts, so a resize that remounts the manager keeps them.
  const [managing, setManaging] = useState(false)
  useEffect(() => setManaging(false), [primaryID])
  const [manager, setManager] = useState<ManagerState>(() => emptyManager())
  const managerFrom = useRef<"roster" | "thread">("thread")
  const openManager = (from: "roster" | "thread") => {
    managerFrom.current = from
    setManager((m) => openManagerOn(m, agencyOf(scope, agencies)?.id ?? (m.agencyId || agencies[0]?.id)))
    setManaging(true)
  }
  /** Closes the manager; says whether the window goes back to the roster or the conversation. */
  const closeManager = () => {
    setManaging(false)
    return managerFrom.current
  }

  return {
    agencies,
    original,
    status,
    error,
    reload,
    supported,
    scope,
    pickScope,
    lead: members.lead,
    inScope,
    listed,
    kindsOff,
    kindCounts,
    toggleKind,
    offNow,
    revealed,
    setRevealed,
    /** Orders a roster with the cell's lead first. */
    leadFirst: <S extends { seat: string }>(o: { pinned: S[]; rest: S[]; recent: Set<string> }) =>
      withLeadFirst(o, members.lead),
    /** "Outside Build cell" for a conversation whose agent the scope leaves out. */
    outside: (seat: string | undefined) => outsideScope(scope, agencies, seat ?? "", status),
    managing,
    manager,
    setManager,
    openManager,
    closeManager,
  }
}

export type RosterOrg = ReturnType<typeof useRosterOrg>

/** "6 workers hidden · 2 running": what the kinds that are off are doing, in one line. */
function hiddenLine(off: OrgSeat[]): string {
  const kinds = KINDS.filter((k) => off.some((s) => kindOf(s.kind) === k.id))
  const what =
    kinds.length === 1
      ? `${off.length} ${(off.length === 1 ? kinds[0]?.one : kinds[0]?.many)?.toLowerCase()}`
      : `${off.length} agents`
  const running = off.filter((s) => s.sessions.some((x) => x.state === "running" || x.state === "starting")).length
  return `${what} hidden${running ? ` · ${running} running` : ""}`
}

/** The roster header's controls when the host has a structure: the scope picker and the kinds. */
export function RosterScopeControls({ org, host, onManage }: { org: RosterOrg; host: string; onManage: () => void }) {
  return (
    <>
      <ScopePicker
        scope={org.scope}
        agencies={org.agencies}
        host={host}
        onPick={org.pickScope}
        onManage={onManage}
        onOpen={() => void org.reload()}
      />
      <KindFilter hidden={org.kindsOff} counts={org.kindCounts} onToggle={org.toggleKind} />
    </>
  )
}

/** What the roster says about the structure: a failed read, an empty scope, the hidden kinds. */
export function RosterOrgNotes({
  org,
  hasSeats,
  onManage,
}: {
  org: RosterOrg
  hasSeats: boolean
  onManage: () => void
}) {
  return (
    <>
      {org.status === "error" && hasSeats && (
        <div className="flex items-center gap-2 px-2 py-1" role="alert">
          <MessageNotice tone="error" className="min-w-0 flex-1">
            Could not read the agencies: {org.error}
          </MessageNotice>
          <Button variant="outline" size="xs" onClick={() => void org.reload()}>
            Retry
          </Button>
        </div>
      )}
      {org.supported && hasSeats && org.inScope.length === 0 && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>No agents here</EmptyTitle>
            <EmptyDescription>
              {org.scope === "unassigned" ? "Every agent has a place in an agency." : "Nothing is assigned here yet."}
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button variant="outline" size="sm" onClick={onManage}>
              Manage divisions and cells
            </Button>
          </EmptyContent>
        </Empty>
      )}
      {org.offNow.length > 0 && (
        <Button
          variant="ghost"
          size="xs"
          className="mt-1 min-w-0 max-w-full justify-start"
          onClick={() => org.setRevealed((v) => !v)}
        >
          <Icon name={org.revealed ? "eye-off" : "eye"} />
          <span className="min-w-0 truncate">{org.revealed ? "Hide them again" : hiddenLine(org.offNow)}</span>
        </Button>
      )}
    </>
  )
}

/** The roster header's picker: which agency, division or cell the roster shows. */
export function ScopePicker({
  scope,
  agencies,
  host,
  onPick,
  onManage,
  onOpen,
}: {
  scope: Scope
  agencies: Agency[]
  host: string
  onPick: (scope: Scope) => void
  onManage: () => void
  /** The menu opened: read the structure again, so changes made elsewhere show. */
  onOpen?: () => void
}) {
  // The menu lists one agency's divisions and cells; the agency is switched in its own submenu.
  const agency = agencyOf(scope, agencies) ?? agencies[0]
  return (
    <DropdownMenu onOpenChange={(open) => open && onOpen?.()}>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            className="min-w-0 shrink justify-start"
            data-scope-picker
            title={host ? `Agents on ${host}` : undefined}
          >
            <span className="truncate">{scopeName(scope, agencies)}</span>
            <Icon name="chevron-down" size={12} className="shrink-0 text-muted-foreground" />
          </Button>
        }
      />
      <DropdownMenuContent align="start" className="min-w-60">
        {agencies.length > 0 && (
          <DropdownMenuSub>
            <DropdownMenuSubTrigger>
              <Icon name="building" /> {agency?.name ?? "Agency"}
            </DropdownMenuSubTrigger>
            <DropdownMenuSubContent>
              <DropdownMenuGroup>
                <DropdownMenuLabel>Agency</DropdownMenuLabel>
                {agencies.map((a) => (
                  <DropdownMenuItem key={a.id} onClick={() => onPick(`agency:${a.id}`)}>
                    {a.name}
                    <Badge variant="secondary" className="ml-auto">
                      {countOf(inAgency(a))}
                    </Badge>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuGroup>
            </DropdownMenuSubContent>
          </DropdownMenuSub>
        )}
        <DropdownMenuRadioGroup value={scope} onValueChange={(v) => onPick(v as Scope)}>
          {agency && (
            <DropdownMenuRadioItem value={`agency:${agency.id}`} closeOnClick>
              Everyone in {agency.name}
            </DropdownMenuRadioItem>
          )}
          {agency?.divisions.map((d) => (
            <DropdownMenuGroup key={d.id}>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{d.name}</DropdownMenuLabel>
              <DropdownMenuRadioItem value={`division:${d.id}`} closeOnClick>
                All of {d.name}
                <Badge variant="secondary" className="ml-auto">
                  {countOf(inDivision(d))}
                </Badge>
              </DropdownMenuRadioItem>
              {d.cells.map((c) => (
                <DropdownMenuRadioItem key={c.id} value={`cell:${c.id}`} closeOnClick>
                  {c.name}
                  <Badge variant="secondary" className="ml-auto">
                    {c.members.length}
                  </Badge>
                </DropdownMenuRadioItem>
              ))}
            </DropdownMenuGroup>
          ))}
          {agency && <DropdownMenuSeparator />}
          <DropdownMenuRadioItem value="all" closeOnClick>
            All agents, every agency
          </DropdownMenuRadioItem>
          <DropdownMenuRadioItem value="unassigned" closeOnClick>
            Unassigned
          </DropdownMenuRadioItem>
        </DropdownMenuRadioGroup>
        <DropdownMenuSeparator />
        <DropdownMenuItem onClick={onManage}>
          <Icon name="settings-2" /> Manage agencies, divisions and cells…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** Which kinds the roster shows. A kind that is off is still counted, never lost. */
export function KindFilter({
  hidden,
  counts,
  onToggle,
}: {
  hidden: Kind[]
  counts: Record<Kind, number>
  onToggle: (kind: Kind) => void
}) {
  const off = hidden.length
  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="chrome-icon"
                  size="icon-xs"
                  aria-label={off ? `Kinds shown: ${KINDS.length - off} of ${KINDS.length}` : "Kinds shown: all"}
                >
                  <Icon name={off ? "list-filter-plus" : "list-filter"} size={12} />
                </Button>
              }
            />
          }
        />
        <TooltipContent side="bottom" density="compact">
          Show kinds of agent
        </TooltipContent>
      </Tooltip>
      <DropdownMenuContent align="end" className="min-w-48">
        <DropdownMenuGroup>
          <DropdownMenuLabel>Show</DropdownMenuLabel>
          {KINDS.map((k) => (
            <DropdownMenuCheckboxItem
              key={k.id}
              checked={!hidden.includes(k.id)}
              closeOnClick={false}
              onCheckedChange={() => onToggle(k.id)}
            >
              <Icon name={k.icon} /> {k.many}
              <Badge variant="secondary" className="ml-auto">
                {counts[k.id] ?? 0}
              </Badge>
            </DropdownMenuCheckboxItem>
          ))}
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

async function patch(api: ModuleAPI, path: string, body: unknown) {
  const res = await fetch(api.url(path), {
    method: "PATCH",
    credentials: "same-origin",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  })
  if (!res.ok)
    throw new Error(
      ((await res.json().catch(() => ({}))) as { message?: string }).message || `${res.status} ${res.statusText}`,
    )
}

interface Agent {
  seat: string
  name: string
  kind: Kind
}

const enc = encodeURIComponent
/** Below this width of its own the manager shows the list or one object, not both. */
const MANAGER_NARROW_PX = 600

/**
 * The structure, managed in the chat window, in the conversation's place while it is open; the
 * roster stays beside it at wide widths, so a change shows at once. Wide: the agency's divisions
 * and cells on the left, the picked object on the right. Narrow (its own width, not the
 * viewport's): the list, then the picked object over the whole width with a Back to the list.
 *
 * Its selection and unsaved input are the caller's (`state`), so a resize keeps them. Nothing is
 * saved by a resize: a name is saved by Save or Enter only.
 */
export function OrgManager({
  api,
  desk,
  agencies,
  status,
  error: loadError,
  agents,
  state,
  setState,
  onChanged,
  onClose,
  onShow,
}: {
  api: ModuleAPI
  desk: Desk
  agencies: Agency[]
  status: OrgStatus
  error: string
  agents: Agent[]
  state: ManagerState
  setState: (fn: (s: ManagerState) => ManagerState) => void
  onChanged: () => Promise<void>
  onClose: () => void
  onShow: (scope: Scope) => void
}) {
  const root = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  useLayoutEffect(() => {
    const el = root.current
    if (!el) return
    setNarrow(el.getBoundingClientRect().width < MANAGER_NARROW_PX)
    const ro = new ResizeObserver(([entry]) => {
      if (entry) setNarrow(entry.contentRect.width < MANAGER_NARROW_PX)
    })
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const act = async (fn: () => Promise<unknown>) => {
    setError("")
    setBusy(true)
    try {
      await fn()
      await onChanged()
      return true
    } catch (err) {
      setError(errorText(err))
      return false
    } finally {
      setBusy(false)
    }
  }
  const set = (next: Partial<ManagerState>) => setState((s) => ({ ...s, ...next }))

  const { agency, target, missing } = resolveManager(state, agencies)
  const showDetail = !!state.picked && (!narrow || !state.listing)
  const showList = !narrow || !showDetail

  // Focus follows the step: into the detail after a pick, back to the picked row after Back.
  const focusNext = useRef<"" | "detail" | "list">("")
  useEffect(() => {
    const want = focusNext.current
    if (!want || !narrow) return
    focusNext.current = ""
    const sel = want === "list" ? `[data-org-pick="${CSS.escape(state.picked)}"]` : "[data-org-back]"
    root.current?.querySelector<HTMLElement>(sel)?.focus()
  })
  // Opened from a menu whose trigger is no longer on screen (a slim window): focus comes inside.
  useEffect(() => {
    requestAnimationFrame(() => {
      const el = root.current
      const now = document.activeElement
      if (!el || el.contains(now) || (now?.isConnected && now.matches("button, input, textarea, [role=combobox]")))
        return
      for (const sel of [
        "[data-org-back]",
        '[data-org-pick][aria-pressed="true"]',
        '[aria-label="Agency"]',
        '[aria-label="Close the manager"]',
      ]) {
        const target = el.querySelector<HTMLElement>(sel)
        if (target) return target.focus()
      }
    })
  }, [])
  const pick = (picked: string) => {
    focusNext.current = "detail"
    set({ picked, listing: false })
  }
  const back = () => {
    focusNext.current = "list"
    set({ listing: true })
  }

  const name = (seat: string) => agents.find((a) => a.seat === seat)?.name ?? seat
  const kind = (seat: string) => KINDS.find((k) => k.id === agents.find((a) => a.seat === seat)?.kind)

  const header = (
    <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border pr-1.5 pl-3">
      {narrow && showDetail ? (
        <Button variant="ghost" size="xs" data-org-back onClick={back}>
          <Icon name="chevron-left" />
          {agency ? `Back to ${agency.name}` : "Back"}
        </Button>
      ) : (
        <>
          <Icon name="building" size={14} />
          <Text variant="title" className="min-w-0 flex-1 truncate">
            Agencies, divisions and cells
          </Text>
        </>
      )}
      <IconButton
        size="icon-xs"
        className="ml-auto"
        label="Close the manager"
        icon={<Icon name="x" />}
        onClick={onClose}
      />
    </header>
  )

  const list = (
    <div
      className={`flex min-h-0 min-w-0 flex-col gap-3 overflow-y-auto p-3 ${narrow ? "flex-1" : "w-72 shrink-0 border-r border-border"}`}
    >
      {agencies.length === 0 ? (
        status === "error" ? (
          <div className="flex flex-col items-start gap-2" role="alert">
            <MessageNotice tone="error">Could not read the agencies: {loadError}</MessageNotice>
            <Button variant="outline" size="sm" onClick={() => void onChanged()}>
              Retry
            </Button>
          </div>
        ) : (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No agencies yet</EmptyTitle>
              <EmptyDescription>
                An agency is who the work is for: a company, your personal work, a client. It has divisions, and a
                division has cells.
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        )
      ) : (
        <Select
          value={agency?.id ?? ""}
          items={agencies.map((a) => ({ value: a.id, label: a.name }))}
          onValueChange={(v) => setState((s) => ({ ...emptyManager(String(v)), newAgency: s.newAgency }))}
        >
          <SelectTrigger aria-label="Agency">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {agencies.map((a) => (
              <SelectItem key={a.id} value={a.id}>
                {a.name}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      )}
      {agency && (
        <ItemGroup density="dense">
          <PickRow
            id={`agency:${agency.id}`}
            picked={state.picked}
            icon="building"
            title={`About ${agency.name}`}
            description={`${plural(agency.divisions.length, "division", "divisions")} · ${plural(countOf(inAgency(agency)), "agent", "agents")}`}
            onPick={pick}
          />
        </ItemGroup>
      )}
      {agency?.divisions.length === 0 && (
        <Text variant="chrome" tone="muted">
          No divisions in {agency.name} yet.
        </Text>
      )}
      {agency?.divisions.map((d) => (
        <ItemGroup key={d.id} density="dense">
          <PickRow
            id={`division:${d.id}`}
            picked={state.picked}
            icon="folder"
            title={d.name}
            description={`${plural(d.cells.length, "cell", "cells")} · ${plural(countOf(inDivision(d)), "agent", "agents")}`}
            onPick={pick}
          />
          {d.cells.map((c) => (
            <PickRow
              key={c.id}
              id={`cell:${c.id}`}
              picked={state.picked}
              icon="users-round"
              title={c.name}
              description={`${c.lead ? `Lead: ${name(c.lead)}` : "No lead"} · ${plural(c.members.length, "agent", "agents")}`}
              onPick={pick}
              nested
            />
          ))}
        </ItemGroup>
      ))}
      {agency && (
        <AddForm
          label={`New division in ${agency.name}`}
          placeholder="New division…"
          value={state.newDivision}
          disabled={busy}
          onChange={(v) => set({ newDivision: v })}
          onAdd={(n) =>
            act(async () => {
              await api.post(`h/agencies/${enc(agency.id)}/divisions`, { name: n })
              set({ newDivision: "" })
            })
          }
        />
      )}
      <AddForm
        label="New agency name"
        placeholder="New agency…"
        value={state.newAgency}
        disabled={busy}
        onChange={(v) => set({ newAgency: v })}
        onAdd={(n) =>
          act(async () => {
            const a = await api.post<Agency>("h/agencies", { name: n })
            setState((s) => ({ ...emptyManager(a?.id || s.agencyId), newDivision: s.newDivision }))
          })
        }
      />
    </div>
  )

  const detail = (
    <div data-org-detail className="flex min-h-0 min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-3">
      {!state.picked && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>{agency?.divisions.length ? "Pick a division or a cell" : "Start with a division"}</EmptyTitle>
            <EmptyDescription>
              {agency?.divisions.length
                ? "Its agents are set here. The roster can then show just that division or cell."
                : "Name a division, then add cells to it, or put agents straight into it."}
            </EmptyDescription>
          </EmptyHeader>
        </Empty>
      )}
      {state.picked && missing && status !== "loading" && (
        <Empty>
          <EmptyHeader>
            <EmptyTitle>This is no longer here</EmptyTitle>
            <EmptyDescription>It was deleted on the agent service. Pick another from the list.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                focusNext.current = "list"
                set({ picked: "", listing: true })
              }}
            >
              Back to the list
            </Button>
          </EmptyContent>
        </Empty>
      )}
      {target && (
        <Editor
          key={state.picked}
          api={api}
          desk={desk}
          target={target}
          draft={state.names[state.picked]}
          setDraft={(v) =>
            setState((s) => {
              const names = { ...s.names }
              if (v === undefined) delete names[s.picked]
              else names[s.picked] = v
              return { ...s, names }
            })
          }
          newCell={state.newCell}
          setNewCell={(v) => set({ newCell: v })}
          agents={agents}
          name={name}
          kind={kind}
          busy={busy}
          act={act}
          onPick={pick}
          onShow={onShow}
          onDeleted={() => {
            focusNext.current = "list"
            set({ picked: "", listing: true })
          }}
        />
      )}
    </div>
  )

  return (
    <div ref={root} className="flex h-full min-h-0 min-w-0 flex-col">
      {header}
      {error && (
        <div className="border-b border-border px-3 py-1" role="alert">
          <MessageNotice tone="error">{error}</MessageNotice>
        </div>
      )}
      <div className="flex min-h-0 min-w-0 flex-1">
        {showList && list}
        {(showDetail || !narrow) && detail}
      </div>
    </div>
  )
}

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`

/** A division, cell or agency in the manager's list. */
function PickRow({
  id,
  picked,
  icon,
  title,
  description,
  nested = false,
  onPick,
}: {
  id: string
  picked: string
  icon: string
  title: string
  description: string
  nested?: boolean
  onPick: (id: string) => void
}) {
  return (
    <Item
      as="button"
      size="dense"
      selected={picked === id}
      data-org-pick={id}
      className={nested ? "pl-6" : undefined}
      onClick={() => onPick(id)}
    >
      <ItemMedia variant="icon">
        <Icon name={icon} />
      </ItemMedia>
      <ItemContent>
        <ItemTitle>{title}</ItemTitle>
        <ItemDescription>{description}</ItemDescription>
      </ItemContent>
    </Item>
  )
}

function AddForm({
  label,
  placeholder,
  value,
  disabled,
  onChange,
  onAdd,
}: {
  label: string
  placeholder: string
  value: string
  disabled: boolean
  onChange: (v: string) => void
  onAdd: (name: string) => Promise<unknown>
}) {
  return (
    <form
      className="flex min-w-0 gap-1"
      onSubmit={(e) => {
        e.preventDefault()
        const n = value.trim()
        if (n && !disabled) void onAdd(n)
      }}
    >
      <Input
        className="min-w-0 flex-1"
        value={value}
        aria-label={label}
        placeholder={placeholder}
        onChange={(e) => onChange(e.target.value)}
      />
      <Button type="submit" variant="outline" disabled={disabled || !value.trim()}>
        Add
      </Button>
    </form>
  )
}

/** One agency, division or cell: its name, where the roster shows it, its agents, delete. */
function Editor({
  api,
  desk,
  target,
  draft,
  setDraft,
  newCell,
  setNewCell,
  agents,
  name,
  kind,
  busy,
  act,
  onPick,
  onShow,
  onDeleted,
}: {
  api: ModuleAPI
  desk: Desk
  target: Target
  draft: string | undefined
  setDraft: (v: string | undefined) => void
  newCell: string
  setNewCell: (v: string) => void
  agents: Agent[]
  name: (seat: string) => string
  kind: (seat: string) => (typeof KINDS)[number] | undefined
  busy: boolean
  act: (fn: () => Promise<unknown>) => Promise<boolean>
  onPick: (id: string) => void
  onShow: (scope: Scope) => void
  onDeleted: () => void
}) {
  const deleteButton = useRef<HTMLButtonElement>(null)
  const [deleting, setDeleting] = useState(false)
  const value = draft ?? target.name
  const changed = draft !== undefined && draft.trim() !== "" && draft.trim() !== target.name
  const where =
    target.level === "agency"
      ? "Agency name"
      : target.level === "division"
        ? `Division name, in ${target.agency.name}`
        : `Cell name, in ${target.division.name}`
  const save = () => {
    if (!changed || busy) return
    const n = (draft ?? "").trim()
    void act(async () => {
      await patch(api, target.path, { name: n })
      setDraft(undefined)
    })
  }
  const remove = async () => {
    if (deleting) return
    setDeleting(true)
    try {
      const yes = await desk.confirm({
        title: `Delete the ${target.level} ${target.name}?`,
        message: deleteConsequence(target),
        confirmLabel: `Delete ${target.level}`,
        danger: true,
      })
      if (!yes) {
        deleteButton.current?.focus()
        return
      }
      if (await act(() => api.del(target.path))) onDeleted()
      else deleteButton.current?.focus()
    } finally {
      setDeleting(false)
    }
  }
  const members = target.level === "agency" ? [] : target.members
  const outside = agents.filter((a) => !members.includes(a.seat))
  const scope = `${target.level}:${target.id}` as Scope

  return (
    <>
      <form
        className="flex min-w-0 flex-wrap items-end gap-2"
        onSubmit={(e) => {
          e.preventDefault()
          save()
        }}
      >
        <Field className="min-w-0 flex-1 basis-48">
          <FieldLabel htmlFor={`org-name-${target.level}-${target.id}`}>{where}</FieldLabel>
          <Input
            id={`org-name-${target.level}-${target.id}`}
            value={value}
            onChange={(e) => setDraft(e.target.value === target.name ? undefined : e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape" && draft !== undefined) {
                e.stopPropagation()
                setDraft(undefined)
              }
            }}
          />
        </Field>
        <Button type="submit" variant="outline" disabled={busy || !changed}>
          Save
        </Button>
      </form>
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <Button variant="outline" size="sm" onClick={() => onShow(scope)}>
          <Icon name="eye" /> Show in roster
        </Button>
        <Button ref={deleteButton} variant="ghost" size="sm" disabled={busy || deleting} onClick={() => void remove()}>
          <Icon name="trash" /> Delete {target.level}
        </Button>
      </div>
      {target.level === "agency" ? (
        <div className="flex min-w-0 flex-col gap-2">
          <SectionLabel>Divisions ({target.agency.divisions.length})</SectionLabel>
          {target.agency.divisions.length === 0 ? (
            <Text variant="chrome" tone="muted">
              No divisions yet. Add one from the list.
            </Text>
          ) : (
            <ItemGroup density="dense">
              {target.agency.divisions.map((d: Division) => (
                <PickRow
                  key={d.id}
                  id={`division:${d.id}`}
                  picked=""
                  icon="folder"
                  title={d.name}
                  description={plural(d.cells.length, "cell", "cells")}
                  onPick={onPick}
                />
              ))}
            </ItemGroup>
          )}
        </div>
      ) : (
        <>
          <div className="flex min-w-0 flex-col gap-2">
            <SectionLabel>
              {target.level === "cell"
                ? `Members (${members.length}). One of them leads.`
                : `Agents in the division itself, in no cell (${members.length})`}
            </SectionLabel>
            {members.length === 0 && (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>
                    {target.level === "cell" ? "No agents in this cell" : "No agents directly in this division"}
                  </EmptyTitle>
                  <EmptyDescription>
                    {target.level === "cell"
                      ? "Add the first one below. It becomes the lead."
                      : "A small division can hold its agents here and have no cells."}
                  </EmptyDescription>
                </EmptyHeader>
              </Empty>
            )}
            <ItemGroup density="dense">
              {members.map((m) => (
                <Item key={m} size="dense" variant="outline">
                  <ItemMedia variant="icon">
                    <Icon name={kind(m)?.icon ?? "bot"} />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>
                      {name(m)}
                      {target.level === "cell" && target.lead === m && <Badge size="xs">Lead</Badge>}
                    </ItemTitle>
                    <ItemDescription>{kind(m)?.one ?? "Unknown agent"}</ItemDescription>
                  </ItemContent>
                  <div className="ml-auto flex shrink-0 items-center gap-1">
                    {target.level === "cell" && target.lead !== m && (
                      <Button
                        variant="ghost"
                        size="xs"
                        aria-label={`Make lead: ${name(m)}`}
                        disabled={busy}
                        onClick={() => void act(() => patch(api, target.path, { lead: m }))}
                      >
                        Make lead
                      </Button>
                    )}
                    <IconButton
                      size="icon-xs"
                      label={`Remove ${name(m)} from ${target.name}`}
                      icon={<Icon name="x" />}
                      disabled={busy}
                      onClick={() => void act(() => patch(api, target.path, withoutMember(target, m)))}
                    />
                  </div>
                </Item>
              ))}
            </ItemGroup>
            <Select
              key={members.join(",")}
              items={outside.map((a) => ({ value: a.seat, label: a.name }))}
              onValueChange={(v) => void act(() => patch(api, target.path, withMember(target, String(v))))}
            >
              <SelectTrigger aria-label={`Add an agent to ${target.name}`} disabled={busy || outside.length === 0}>
                <SelectValue placeholder={outside.length ? "Add an agent…" : "Every agent is here already"} />
              </SelectTrigger>
              <SelectContent>
                {outside.map((a) => (
                  <SelectItem key={a.seat} value={a.seat}>
                    {a.name} · {KINDS.find((k) => k.id === a.kind)?.one}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          {target.level === "division" && (
            <div className="flex min-w-0 flex-col gap-2">
              <SectionLabel>Cells ({target.division.cells.length})</SectionLabel>
              {target.division.cells.length > 0 && (
                <ItemGroup density="dense">
                  {target.division.cells.map((c: Cell) => (
                    <PickRow
                      key={c.id}
                      id={`cell:${c.id}`}
                      picked=""
                      icon="users-round"
                      title={c.name}
                      description={`${c.lead ? `Lead: ${name(c.lead)}` : "No lead"} · ${plural(c.members.length, "agent", "agents")}`}
                      onPick={onPick}
                    />
                  ))}
                </ItemGroup>
              )}
              <AddForm
                label={`New cell in ${target.name}`}
                placeholder="New cell…"
                value={newCell}
                disabled={busy}
                onChange={setNewCell}
                onAdd={(n) =>
                  act(async () => {
                    const c = await api.post<Cell>(`h/divisions/${enc(target.id)}/cells`, { name: n })
                    setNewCell("")
                    if (c?.id) onPick(`cell:${c.id}`)
                  })
                }
              />
            </div>
          )}
        </>
      )}
    </>
  )
}
