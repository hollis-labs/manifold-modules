/**
 * Agencies, divisions and cells for the roster.
 *
 * An agency is the tenant (a company, personal work, a client). It has divisions (departments),
 * and a division has cells (teams). A division may also hold agents directly, when it is too
 * small to need a cell. A cell has one lead. Every agent has one kind.
 *
 * The seat host keeps this structure (`h/agencies`), so every app that uses the host sees the
 * same one; what a roster shows and which kinds it hides belong to the app. A host without the
 * routes answers 404 and the roster behaves as it did before.
 *
 * Everything here is drawn with registry components as they are: no sizes, colours or faces
 * are set at the call site.
 */
import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useState } from "react"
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
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { Item, ItemActions, ItemContent, ItemDescription, ItemGroup, ItemMedia, ItemTitle } from "@/components/ui/item"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"

export type Kind = "lead" | "specialist" | "orchestrator" | "reviewer" | "worker"

/** The kinds in the order a roster lists them, with the word for one and for several. */
export const KINDS: { id: Kind; one: string; many: string; icon: string }[] = [
  { id: "lead", one: "Lead", many: "Leads", icon: "crown" },
  { id: "specialist", one: "Specialist", many: "Specialists", icon: "sparkles" },
  { id: "orchestrator", one: "Orchestrator", many: "Orchestrators", icon: "workflow" },
  { id: "reviewer", one: "Reviewer", many: "Reviewers", icon: "scan-eye" },
  { id: "worker", one: "Worker", many: "Workers", icon: "hammer" },
]

export const kindOf = (k?: string): Kind => (KINDS.some((x) => x.id === k) ? (k as Kind) : "specialist")

export interface Cell {
  id: string
  name: string
  lead?: string
  members: string[]
}

export interface Division {
  id: string
  name: string
  /** Agents that sit in the division itself, in no cell. */
  members: string[]
  cells: Cell[]
}

export interface Agency {
  id: string
  name: string
  divisions: Division[]
}

/** What the roster shows: everything, one agency, one division, one cell, or agents in none. */
export type Scope = "all" | "unassigned" | `agency:${string}` | `division:${string}` | `cell:${string}`

const idOf = (scope: Scope) => scope.slice(scope.indexOf(":") + 1)
const inDivision = (d: Division) => [...d.members, ...d.cells.flatMap((c) => c.members)]
const inAgency = (a: Agency) => a.divisions.flatMap(inDivision)

export function useOrg(api: ModuleAPI) {
  const [agencies, setAgencies] = useState<Agency[]>([])
  const [supported, setSupported] = useState(true)
  const reload = useCallback(async () => {
    try {
      const r = await api.get<{ agencies: Agency[] }>("h/agencies")
      setAgencies(r.agencies ?? [])
      setSupported(true)
    } catch {
      // A seat host without this structure: the roster shows everything, as before.
      setAgencies([])
      setSupported(false)
    }
  }, [api])
  useEffect(() => void reload(), [reload])
  return { agencies, supported, reload }
}

/** The agency a scope is in, if any. */
export function agencyOf(scope: Scope, agencies: Agency[]): Agency | undefined {
  const id = idOf(scope)
  if (scope.startsWith("agency:")) return agencies.find((a) => a.id === id)
  if (scope.startsWith("division:")) return agencies.find((a) => a.divisions.some((d) => d.id === id))
  if (scope.startsWith("cell:")) return agencies.find((a) => a.divisions.some((d) => d.cells.some((c) => c.id === id)))
  return undefined
}

export function scopeName(scope: Scope, agencies: Agency[]): string {
  if (scope === "unassigned") return "Unassigned"
  const id = idOf(scope)
  for (const a of agencies) {
    if (scope === `agency:${a.id}`) return a.name
    for (const d of a.divisions) {
      if (scope === `division:${d.id}`) return d.name
      const c = d.cells.find((x) => x.id === id && scope.startsWith("cell:"))
      if (c) return c.name
    }
  }
  return "All agents"
}

/** The seat ids a scope covers and its lead, or null when it covers every agent. */
export function scopeMembers(
  scope: Scope,
  agencies: Agency[],
  every: string[],
): { ids: Set<string> | null; lead?: string } {
  if (scope === "all") return { ids: null }
  if (scope === "unassigned") {
    const placed = new Set(agencies.flatMap(inAgency))
    return { ids: new Set(every.filter((s) => !placed.has(s))) }
  }
  const id = idOf(scope)
  for (const a of agencies) {
    if (scope === `agency:${a.id}`) return { ids: new Set(inAgency(a)) }
    for (const d of a.divisions) {
      if (scope === `division:${d.id}`) return { ids: new Set(inDivision(d)) }
      const c = d.cells.find((x) => x.id === id && scope.startsWith("cell:"))
      if (c) return { ids: new Set(c.members), lead: c.lead }
    }
  }
  return { ids: null }
}

/** The roster header's picker: which agency, division or cell the roster shows. */
export function ScopePicker({
  scope,
  agencies,
  host,
  onPick,
  onManage,
}: {
  scope: Scope
  agencies: Agency[]
  host: string
  onPick: (scope: Scope) => void
  onManage: () => void
}) {
  // The menu lists one agency's divisions and cells; the agency is switched in its own submenu.
  const agency = agencyOf(scope, agencies) ?? agencies[0]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="xs"
            className="min-w-0 flex-1 justify-start"
            title={host ? `Seats on ${host}` : undefined}
          >
            <Icon name="users-round" />
            <span className="truncate">{scopeName(scope, agencies)}</span>
            <Icon name="chevron-down" className="ml-auto" />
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
                      {new Set(inAgency(a)).size}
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
                  {new Set(inDivision(d)).size}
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
          <DropdownMenuSeparator />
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
                  variant="ghost"
                  size="icon-xs"
                  aria-label={off ? `Kinds shown: ${KINDS.length - off} of ${KINDS.length}` : "Kinds shown: all"}
                >
                  <Icon name={off ? "list-filter-plus" : "list-filter"} />
                </Button>
              }
            />
          }
        />
        <TooltipContent side="bottom">Show kinds of agent</TooltipContent>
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
    throw new Error(((await res.json().catch(() => ({}))) as { message?: string }).message || `${res.status}`)
}

interface Agent {
  seat: string
  name: string
  kind: Kind
}

const enc = encodeURIComponent

/**
 * The structure, managed in the chat window: one agency's divisions and cells on the left, the
 * picked division or cell on the right. It takes the conversation's place while it is open; the
 * roster stays, so a change shows at once.
 */
export function OrgManager({
  api,
  agencies,
  agents,
  start,
  onChanged,
  onClose,
  onShow,
}: {
  api: ModuleAPI
  agencies: Agency[]
  agents: Agent[]
  /** The agency to open on (the one the roster is showing). */
  start?: string
  onChanged: () => Promise<void>
  onClose: () => void
  onShow: (scope: Scope) => void
}) {
  const [agencyId, setAgencyId] = useState(start ?? agencies[0]?.id ?? "")
  const [picked, setPicked] = useState("") // "division:<id>" or "cell:<id>"
  const [error, setError] = useState("")
  const [newAgency, setNewAgency] = useState("")
  const [newDivision, setNewDivision] = useState("")
  const act = async (fn: () => Promise<unknown>) => {
    setError("")
    try {
      await fn()
      await onChanged()
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }
  const agency = agencies.find((a) => a.id === agencyId) ?? agencies[0]
  const division = agency?.divisions.find(
    (d) => picked === `division:${d.id}` || d.cells.some((c) => picked === `cell:${c.id}`),
  )
  const cell = division?.cells.find((c) => picked === `cell:${c.id}`)
  const target = cell
    ? { path: `h/cells/${enc(cell.id)}`, name: cell.name, members: cell.members, lead: cell.lead, isCell: true }
    : division && picked === `division:${division.id}`
      ? {
          path: `h/divisions/${enc(division.id)}`,
          name: division.name,
          members: division.members,
          lead: undefined,
          isCell: false,
        }
      : undefined
  const name = (seat: string) => agents.find((a) => a.seat === seat)?.name ?? seat
  const kind = (seat: string) => KINDS.find((k) => k.id === agents.find((a) => a.seat === seat)?.kind)
  const outside = target ? agents.filter((a) => !target.members.includes(a.seat)) : []

  return (
    <div className="flex h-full min-h-0 flex-col">
      <header className="flex h-10 shrink-0 items-center gap-2 border-b border-border px-3">
        <Icon name="building" size={16} />
        <span className="flex-1 font-semibold">Agencies, divisions and cells</span>
        <Button variant="ghost" size="icon-xs" aria-label="Close" title="Close" onClick={onClose}>
          <Icon name="x" />
        </Button>
      </header>
      {error && <p className="border-b border-border px-3 py-1 text-xs text-destructive">{error}</p>}
      <div className="flex min-h-0 flex-1">
        <div className="flex w-72 shrink-0 flex-col gap-3 overflow-y-auto border-r border-border p-3">
          {agencies.length === 0 ? (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>No agencies yet</EmptyTitle>
                <EmptyDescription>
                  An agency is who the work is for: a company, your personal work, a client. It has divisions, and a
                  division has cells.
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          ) : (
            <Select
              value={agency?.id ?? ""}
              items={agencies.map((a) => ({ value: a.id, label: a.name }))}
              onValueChange={(v) => {
                setAgencyId(String(v))
                setPicked("")
              }}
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
          {agency?.divisions.length === 0 && (
            <p className="text-xs text-muted-foreground">No divisions in {agency.name} yet.</p>
          )}
          {agency?.divisions.map((d) => (
            <ItemGroup key={d.id}>
              <Item
                size="xs"
                variant={picked === `division:${d.id}` ? "muted" : "default"}
                render={<a href={`#${d.id}`} />}
                aria-current={picked === `division:${d.id}`}
                onClick={(e) => {
                  e.preventDefault()
                  setPicked(`division:${d.id}`)
                }}
              >
                <ItemMedia variant="icon">
                  <Icon name="folder" />
                </ItemMedia>
                <ItemContent>
                  <ItemTitle>{d.name}</ItemTitle>
                  <ItemDescription>
                    {d.cells.length} {d.cells.length === 1 ? "cell" : "cells"} · {new Set(inDivision(d)).size}{" "}
                    {new Set(inDivision(d)).size === 1 ? "agent" : "agents"}
                  </ItemDescription>
                </ItemContent>
                <ItemActions>
                  <Button
                    variant="ghost"
                    size="icon-xs"
                    aria-label={`New cell in ${d.name}`}
                    title="New cell"
                    onClick={(e) => {
                      e.preventDefault()
                      e.stopPropagation()
                      void act(async () => {
                        const c = await api.post<Cell>(`h/divisions/${enc(d.id)}/cells`, { name: "New cell" })
                        setPicked(`cell:${c.id}`)
                      })
                    }}
                  >
                    <Icon name="plus" />
                  </Button>
                </ItemActions>
              </Item>
              {d.cells.map((c) => (
                <Item
                  key={c.id}
                  size="xs"
                  variant={picked === `cell:${c.id}` ? "muted" : "default"}
                  render={<a href={`#${c.id}`} />}
                  aria-current={picked === `cell:${c.id}`}
                  onClick={(e) => {
                    e.preventDefault()
                    setPicked(`cell:${c.id}`)
                  }}
                >
                  <ItemMedia variant="icon">
                    <Icon name="users-round" />
                  </ItemMedia>
                  <ItemContent>
                    <ItemTitle>{c.name}</ItemTitle>
                    <ItemDescription>
                      {c.lead ? `Lead: ${name(c.lead)}` : "No lead"} · {c.members.length}{" "}
                      {c.members.length === 1 ? "agent" : "agents"}
                    </ItemDescription>
                  </ItemContent>
                </Item>
              ))}
            </ItemGroup>
          ))}
          {agency && (
            <form
              className="flex gap-1"
              onSubmit={(e) => {
                e.preventDefault()
                const n = newDivision.trim()
                if (!n) return
                setNewDivision("")
                void act(() => api.post(`h/agencies/${enc(agency.id)}/divisions`, { name: n }))
              }}
            >
              <Input
                value={newDivision}
                aria-label={`New division in ${agency.name}`}
                placeholder="New division…"
                onChange={(e) => setNewDivision(e.target.value)}
              />
              <Button type="submit" variant="outline" disabled={!newDivision.trim()}>
                Add
              </Button>
            </form>
          )}
          <form
            className="flex gap-1"
            onSubmit={(e) => {
              e.preventDefault()
              const n = newAgency.trim()
              if (!n) return
              setNewAgency("")
              void act(async () => {
                const a = await api.post<Agency>("h/agencies", { name: n })
                setAgencyId(a.id)
                setPicked("")
              })
            }}
          >
            <Input
              value={newAgency}
              aria-label="New agency name"
              placeholder="New agency…"
              onChange={(e) => setNewAgency(e.target.value)}
            />
            <Button type="submit" variant="outline" disabled={!newAgency.trim()}>
              Add
            </Button>
          </form>
        </div>
        <div className="flex min-w-0 flex-1 flex-col gap-4 overflow-y-auto p-4">
          {!target && (
            <Empty>
              <EmptyHeader>
                <EmptyTitle>
                  {agency?.divisions.length ? "Pick a division or a cell" : "Start with a division"}
                </EmptyTitle>
                <EmptyDescription>
                  {agency?.divisions.length
                    ? "Its agents are set here. The roster can then show just that division or cell."
                    : "Name a division on the left, then add cells to it, or put agents straight into it."}
                </EmptyDescription>
              </EmptyHeader>
            </Empty>
          )}
          {target && division && agency && (
            <>
              <div className="flex items-end gap-2">
                <Field className="min-w-0 flex-1">
                  <FieldLabel htmlFor={`name-${picked}`}>
                    {target.isCell ? `Cell name, in ${division.name}` : `Division name, in ${agency.name}`}
                  </FieldLabel>
                  <Input
                    key={picked}
                    id={`name-${picked}`}
                    defaultValue={target.name}
                    onBlur={(e) => {
                      const n = e.target.value.trim()
                      if (n && n !== target.name) void act(() => patch(api, target.path, { name: n }))
                    }}
                  />
                </Field>
                <Button variant="outline" onClick={() => onShow(picked as Scope)}>
                  <Icon name="eye" /> Show in roster
                </Button>
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={`Delete ${target.name}`}
                  title={target.isCell ? "Delete this cell" : "Delete this division"}
                  onClick={() =>
                    void act(async () => {
                      await api.del(target.path)
                      setPicked("")
                    })
                  }
                >
                  <Icon name="trash" />
                </Button>
              </div>
              <div className="flex flex-col gap-1">
                <span className="text-xs text-muted-foreground">
                  {target.isCell
                    ? `Members (${target.members.length}). One of them leads.`
                    : `Agents in the division itself, in no cell (${target.members.length}).`}
                </span>
                {target.members.length === 0 && (
                  <Empty>
                    <EmptyHeader>
                      <EmptyTitle>
                        {target.isCell ? "No agents in this cell" : "No agents directly in this division"}
                      </EmptyTitle>
                      <EmptyDescription>
                        {target.isCell
                          ? "Add the first one below. It becomes the lead."
                          : "A small division can hold its agents here and have no cells."}
                      </EmptyDescription>
                    </EmptyHeader>
                  </Empty>
                )}
                <ItemGroup>
                  {target.members.map((m) => (
                    <Item key={m} size="xs" variant="outline">
                      <ItemMedia variant="icon">
                        <Icon name={kind(m)?.icon ?? "bot"} />
                      </ItemMedia>
                      <ItemContent>
                        <ItemTitle>
                          {name(m)}
                          {target.lead === m && <Badge>Lead</Badge>}
                        </ItemTitle>
                        <ItemDescription>{kind(m)?.one ?? "Unknown agent"}</ItemDescription>
                      </ItemContent>
                      <ItemActions>
                        {target.isCell && target.lead !== m && (
                          <Button
                            variant="ghost"
                            size="xs"
                            onClick={() => void act(() => patch(api, target.path, { lead: m }))}
                          >
                            Make lead
                          </Button>
                        )}
                        <Button
                          variant="ghost"
                          size="icon-xs"
                          aria-label={`Remove ${name(m)} from ${target.name}`}
                          title="Remove"
                          onClick={() =>
                            void act(() =>
                              patch(api, target.path, {
                                members: target.members.filter((x) => x !== m),
                                ...(target.isCell ? { lead: target.lead === m ? "" : target.lead } : {}),
                              }),
                            )
                          }
                        >
                          <Icon name="x" />
                        </Button>
                      </ItemActions>
                    </Item>
                  ))}
                </ItemGroup>
              </div>
              <div>
                <Select
                  key={target.members.join(",")}
                  items={outside.map((a) => ({ value: a.seat, label: a.name }))}
                  onValueChange={(v) =>
                    void act(() =>
                      patch(api, target.path, {
                        members: [...target.members, String(v)],
                        ...(target.isCell && !target.lead && target.members.length === 0 ? { lead: String(v) } : {}),
                      }),
                    )
                  }
                >
                  <SelectTrigger aria-label={`Add an agent to ${target.name}`} disabled={outside.length === 0}>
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
            </>
          )}
        </div>
      </div>
    </div>
  )
}
