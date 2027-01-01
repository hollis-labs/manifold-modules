import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Field, FieldLabel } from "@/components/ui/field"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { MessageNotice } from "@/components/ui/message"
import { SectionLabel } from "@/components/ui/section-label"
import { LocalSetup } from "./local-setup"
import { Machines, type useMachines } from "./machines"
import { unconnected } from "./machines-model"
import { inRoster, type Membership, type PersonalGroup } from "./roster"
import { connectionName, route, type Seat, type SourceState, sourceTitle } from "./sources"

interface Props {
  fleet: boolean
  machines: ReturnType<typeof useMachines>
  api: ModuleAPI
  sources: SourceState[]
  discover: () => Promise<void>
  canManage: boolean
  agents: Seat[]
  available: Seat[]
  membership: Membership
  aliases: Record<string, string>
  changeMembership: (key: string, include: boolean) => Promise<void>
  groups: PersonalGroup[]
  groupID: string
  sourceID: string
  onGroup: (id: string) => void
  onSource: (id: string) => void
  saveGroups: (groups: PersonalGroup[]) => Promise<void>
  reload: () => Promise<void>
}

export function RosterTools(props: Props) {
  const { sources, groups, sourceID, groupID, onSource, onGroup } = props
  const [panel, setPanel] = useState<"connections" | "group" | "browse" | null>(null)
  const group = groups.find((g) => g.id === groupID)
  const name = group?.name ?? sources.find((s) => s.id === sourceID)?.name ?? (sourceID ? "Unavailable" : "All sources")
  const pick = (source = "", id = "") => {
    onGroup(id)
    onSource(source)
  }
  const offline = sources.filter((s) => s.status === "offline")
  const close = () => setPanel(null)
  return (
    <>
      <div className="flex min-w-0 items-center gap-1 px-2 py-1">
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button
                variant="ghost"
                size="xs"
                aria-label={props.fleet ? `Choose machine — ${name}` : `Filter agents — ${name}`}
                className="min-w-0 flex-1 justify-start"
              >
                <Icon name="list-filter" />
                <span className="truncate">{name}</span>
                <Icon name="chevron-down" />
              </Button>
            }
          />
          <DropdownMenuContent align="start">
            <DropdownMenuItem onClick={() => pick()}>All sources</DropdownMenuItem>
            {sources.map((s) => (
              <DropdownMenuItem key={s.id} onClick={() => pick(s.id)}>
                {s.name}
                {s.status === "offline" ? " · unavailable" : ""}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {groups.map((g) => (
              <DropdownMenuItem key={g.id} onClick={() => pick("", g.id)}>
                {g.name} · {g.members.length}
              </DropdownMenuItem>
            ))}
            <DropdownMenuItem
              onClick={() => {
                pick()
                setPanel("group")
              }}
            >
              <Icon name="plus" />
              New personal group
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
        <IconButton
          label={group ? "Edit group" : "New personal group"}
          title={group ? "Edit group" : "New personal group"}
          variant="chrome-icon"
          size="icon-xs"
          icon={<Icon name={group ? "pencil" : "folder-plus"} />}
          onClick={() => setPanel("group")}
        />
        {!props.fleet && (
          <IconButton
            label="Connections"
            title="Connections"
            variant="chrome-icon"
            size="icon-xs"
            icon={<Icon name="plug" />}
            onClick={() => setPanel("connections")}
          />
        )}
      </div>
      <Button
        variant="ghost"
        size="xs"
        className="justify-start"
        onClick={() => {
          void props.discover()
          setPanel("browse")
        }}
      >
        <Icon name="search" /> Browse agents
      </Button>
      {props.canManage && <LocalSetup api={props.api} />}
      {!props.fleet && (
        <Machines
          roster={<RosterList {...props} />}
          machines={props.machines}
          api={props.api}
          reload={props.reload}
          add={props.changeMembership}
          browse={() => {
            void props.discover()
            setPanel("browse")
          }}
        />
      )}
      {offline.length > 0 && (
        <MessageNotice tone="error">{offline.map((s) => s.name).join(", ")} unavailable</MessageNotice>
      )}
      <Dialog
        open={!!panel}
        onOpenChange={(o) => {
          if (!o) close()
        }}
      >
        {panel === "connections" && (
          <ConnectionsPanel
            {...props}
            close={close}
            browse={() => {
              void props.discover()
              setPanel("browse")
            }}
          />
        )}
        {panel === "browse" && <BrowsePanel {...props} close={close} connect={() => setPanel("connections")} />}
        {panel === "group" && <GroupPanel {...props} group={group} close={close} />}
      </Dialog>
    </>
  )
}

function ConnectionsPanel({
  api,
  sources,
  sourceID,
  onSource,
  canManage,
  reload,
  machines,
  close,
  browse,
}: Props & { close: () => void; browse: () => void }) {
  const [kind, setKind] = useState<"app" | "service" | "exo">("app")
  const [queue, setQueue] = useState(false)
  const id = useId()
  const [name, setName] = useState("")
  const [url, setURL] = useState("")
  const [token, setToken] = useState("")
  const [confirm, setConfirm] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  const [linking, setLinking] = useState("")
  const [stale, setStale] = useState(false)
  const [focusKey, setFocusKey] = useState("")
  const list = useRef<HTMLDivElement>(null)
  const paired = canManage ? unconnected(machines.hosts) : []
  // Read the paired list once each time the dialog opens.
  useEffect(() => {
    if (canManage) void machines.refresh().then((ok) => setStale(!ok))
  }, [])
  // After a connect or disconnect, keep focus in the dialog: on the new row's Disconnect, or the machine's Connect.
  useEffect(() => {
    if (!focusKey || !list.current) return
    const target = list.current.querySelector<HTMLElement>(`[data-focus-key="${CSS.escape(focusKey)}"]`)
    ;(target ?? list.current).focus()
    setFocusKey("")
  }, [focusKey, sources, machines.hosts])
  const refreshPaired = async () => {
    const ok = await machines.refresh()
    setStale(!ok)
    return ok
  }
  const connectMachine = async (machine: string) => {
    setLinking(machine)
    setError("")
    let id = ""
    try {
      id = (await api.post<{ id: string }>(`machines/${encodeURIComponent(machine)}/connect`, {})).id
    } catch {
      setError(`Could not connect ${machine}. Check its pairing and try again.`)
      setLinking("")
      return
    }
    machines.mark(machine, id)
    try {
      await reload()
    } catch {
      // The connection exists; the sources list catches up on its next read.
    }
    await refreshPaired()
    setLinking("")
    setFocusKey(`source:${id}`)
  }
  const change = async (remove?: SourceState) => {
    setBusy(true)
    setError("")
    try {
      if (remove) {
        await api.del(route(remove))
        if (remove.id === sourceID) onSource("")
        setConfirm("")
      } else {
        await api.post("sources", { name, url, token, kind: kind === "exo" && queue ? "exo-queue" : kind })
        setQueue(false)
        setToken("")
        setName("")
        setURL("")
      }
      // A paired machine is identified by its connection id, not by the connection's label.
      const machine = remove && machines.hosts.find((m) => m.source === remove.id)
      if (machine) machines.mark(machine.name, "")
      await reload()
      if (machine) {
        await refreshPaired()
        setFocusKey(`machine:${machine.name}`)
      }
      if (!remove) browse()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update connections.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogContent width="md">
      <DialogHeader>
        <DialogTitle>Connections</DialogTitle>
        <DialogDescription>
          Each service manages its own agents. Disconnecting leaves remote sessions running.
        </DialogDescription>
      </DialogHeader>
      <div ref={list} tabIndex={-1} className="flex min-h-0 flex-col gap-2 overflow-y-auto outline-none">
        {sources.map((s) => (
          <div className="flex items-center gap-2" key={s.id}>
            <span className="min-w-0 flex-1 truncate">
              {s.name} · {s.status}
            </span>
            {canManage && !s.primary && s.id !== "local" && s.kind !== "mail" && (
              <Button
                variant={confirm === s.id ? "destructive" : "outline"}
                size="xs"
                data-focus-key={`source:${s.id}`}
                disabled={busy}
                onClick={() => (confirm === s.id ? void change(s) : setConfirm(s.id))}
              >
                {confirm === s.id ? "Confirm disconnect" : "Disconnect"}
              </Button>
            )}
          </div>
        ))}
        {paired.length > 0 && (
          <>
            <SectionLabel>Paired machines</SectionLabel>
            {paired.map((m) => (
              <div className="flex items-center gap-2" key={m.name}>
                <span className="min-w-0 flex-1 truncate">{m.name} · not connected</span>
                <Button
                  variant="outline"
                  size="xs"
                  aria-label={`Connect ${m.name}`}
                  data-focus-key={`machine:${m.name}`}
                  disabled={busy || !!linking}
                  onClick={() => void connectMachine(m.name)}
                >
                  {linking === m.name ? "Connecting…" : "Connect"}
                </Button>
              </div>
            ))}
          </>
        )}
        {canManage && stale && (
          <MessageNotice tone="error">
            <span className="flex items-center gap-2">
              <span className="min-w-0 flex-1">The paired machine list couldn’t be refreshed.</span>
              <Button variant="outline" size="xs" disabled={!!linking} onClick={() => void refreshPaired()}>
                Retry
              </Button>
            </span>
          </MessageNotice>
        )}
        {canManage && (
          <>
            <SectionLabel>Add a private connection</SectionLabel>
            <div className="flex flex-wrap gap-1">
              <Button
                size="xs"
                variant={kind === "app" ? "default" : "outline"}
                aria-pressed={kind === "app"}
                disabled={busy}
                onClick={() => setKind("app")}
              >
                Manifold app
              </Button>
              <Button
                size="xs"
                variant={kind === "service" ? "default" : "outline"}
                aria-pressed={kind === "service"}
                disabled={busy}
                onClick={() => setKind("service")}
              >
                Agent service
              </Button>
              <Button
                size="xs"
                variant={kind === "exo" ? "default" : "outline"}
                aria-pressed={kind === "exo"}
                disabled={busy}
                onClick={() => setKind("exo")}
              >
                Exo tasks
              </Button>
            </div>
            <p className="type-chrome text-muted-foreground">
              {kind === "exo"
                ? "Use the Exo hub URL. Choose individual tasks to follow in chat. Exo manages the workers."
                : kind === "app"
                  ? "Use the app’s base URL to chat with agents it lists. The app controls their sessions."
                  : "Use a Tether v2 URL for chat and session controls, or connect a compatible agent service."}
            </p>
            <Field>
              <FieldLabel htmlFor={`${id}-name`}>Name</FieldLabel>
              <Input
                id={`${id}-name`}
                maxLength={64}
                placeholder="Workshop"
                value={name}
                onChange={(e) => setName(e.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-url`}>Service URL</FieldLabel>
              <Input
                id={`${id}-url`}
                type="url"
                placeholder="HTTPS or loopback HTTP"
                value={url}
                onChange={(e) => setURL(e.target.value)}
              />
            </Field>
            <Field>
              <FieldLabel htmlFor={`${id}-token`}>
                {kind === "exo" ? "Exo API key" : "Access token (optional)"}
              </FieldLabel>
              <Input
                id={`${id}-token`}
                type="password"
                autoComplete="new-password"
                value={token}
                onChange={(e) => setToken(e.target.value)}
              />
            </Field>
            <p className="type-chrome text-muted-foreground">
              {kind === "exo"
                ? queue
                  ? "Sending requires an Exo key with Read and act. That key has wider app access. This connection only queues messages for the active worker."
                  : "Use a dedicated, expiring Read only key from Exo. You can view tasks and worker replies."
                : kind === "app"
                  ? "In the other app, open Settings → Integrations → Manage API keys. Choose Chat with the agent you want and set an expiry. Older apps may offer only app-wide access."
                  : "For Tether, use a dedicated token with the tether.session scope. Only connect services you trust."}
            </p>
            {kind === "exo" && (
              <div className="flex items-center gap-2 text-sm">
                <Checkbox
                  id={`${id}-queue`}
                  checked={queue}
                  onCheckedChange={(checked) => setQueue(checked === true)}
                />{" "}
                <FieldLabel htmlFor={`${id}-queue`}>Allow queued messages</FieldLabel>
              </div>
            )}
          </>
        )}
        {error && <MessageNotice tone="error">{error}</MessageNotice>}
      </div>
      <DialogFooter>
        <Button variant="outline" onClick={close}>
          Done
        </Button>
        {canManage && (
          <Button disabled={busy || !url.trim() || !name.trim()} onClick={() => void change()}>
            Connect
          </Button>
        )}
      </DialogFooter>
    </DialogContent>
  )
}

// Keep rows removed in this dialog in place so a second click cannot
// accidentally remove a different agent. Re-adding never calls an agent.
function RosterList({ available, membership, sources, aliases, changeMembership }: Props) {
  const [query, search] = useState("")
  const [removed, keep] = useState<string[]>([])
  const [busy, working] = useState("")
  const [error, fail] = useState("")
  const change = async (key: string, include: boolean) => {
    working(key)
    fail("")
    try {
      await changeMembership(key, include)
      keep((prev) => (include ? prev.filter((k) => k !== key) : [...prev, key]))
    } catch (e) {
      fail(e instanceof Error ? e.message : "Could not update your roster.")
    } finally {
      working("")
    }
  }
  const rows = available
    .filter((a) => inRoster(a, membership) || removed.includes(a.seat))
    .map((a) => ({
      key: a.seat,
      name: a.name,
      detail: a.address ?? connectionName(a.source) ?? "",
      added: inRoster(a, membership),
    }))
  for (const key of Object.keys(membership)) {
    if (!membership[key] || available.some((a) => a.seat === key)) continue
    const split = key.indexOf(":")
    const source = sources.find((s) => s.id === key.slice(0, split))
    const id = key.slice(split + 1)
    rows.push({
      key,
      name: aliases[key] || (key.startsWith("mail:") ? `Registry contact · ${id.slice(0, 8)}` : id),
      detail: `${source?.name ?? "Disconnected"} · Unavailable`,
      added: true,
    })
  }
  const term = query.trim().toLowerCase()
  const visible = rows.filter((r) => [r.name, r.detail].some((value) => value.toLowerCase().includes(term)))
  return (
    <>
      {(rows.length > 5 || query) && (
        <Input
          aria-label="Search my roster"
          placeholder="Find an agent or source"
          value={query}
          onChange={(e) => search(e.target.value)}
        />
      )}
      {!visible.length && <p>{term ? "No matching agents." : "Your roster is empty."}</p>}
      <div className="flex max-h-[45vh] flex-col gap-3 overflow-y-auto">
        {visible.map((r) => {
          const label = r.added ? "Remove from chat" : "Add back"
          return (
            <div key={r.key} className="flex items-center gap-2">
              <div className="min-w-0 flex-1">
                <div className="truncate">{r.name}</div>
                {r.detail && <div className="truncate type-chrome text-muted-foreground">{r.detail}</div>}
              </div>
              <Button
                size="xs"
                variant={r.added ? "outline" : "default"}
                disabled={!!busy}
                aria-label={`${label} — ${[r.name, r.detail].filter(Boolean).join(" · ")}`}
                onClick={() => void change(r.key, !r.added)}
              >
                {busy === r.key ? "Saving…" : label}
              </Button>
            </div>
          )
        })}
      </div>
      {error && <MessageNotice tone="error">{error}</MessageNotice>}
    </>
  )
}

function BrowsePanel({
  available,
  sources,
  membership,
  aliases,
  changeMembership,
  close,
  connect,
  canManage,
  onSource,
  onGroup,
}: Props & { close: () => void; connect: () => void }) {
  const [query, setQuery] = useState("")
  const [busy, setBusy] = useState("")
  const [error, setError] = useState("")
  const term = query.trim().toLowerCase()
  const matches = (...values: (string | undefined)[]) => values.some((v) => v?.toLowerCase().includes(term))
  const discovered = available.filter((a) =>
    matches(a.name, a.defined_name, a.address, a.source.name, a.summary, a.agentID, a.model, a.adapter),
  )
  const change = async (key: string, include: boolean) => {
    setBusy(key)
    setError("")
    try {
      await changeMembership(key, include)
      if (include) {
        onGroup("")
        onSource("")
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not update your roster.")
    } finally {
      setBusy("")
    }
  }
  const missing = Object.keys(membership).filter((key) => membership[key] && !available.some((a) => a.seat === key))
  const action = (key: string, added: boolean, name: string) => (
    <Button
      variant={added ? "outline" : "default"}
      size="xs"
      disabled={!!busy}
      aria-label={`${added ? "Remove from chat" : "Add to chat"} — ${name}`}
      onClick={() => void change(key, !added)}
    >
      {busy === key ? "Saving…" : added ? "Remove from chat" : "Add to chat"}
    </Button>
  )
  return (
    <DialogContent width="md">
      <DialogHeader>
        <DialogTitle>Browse agents</DialogTitle>
        <DialogDescription>
          Choose who appears in your roster. Removing an agent leaves its sessions and history with the original app.
        </DialogDescription>
      </DialogHeader>
      <Input
        aria-label="Search available agents"
        placeholder="Search by agent, connection, role or model"
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
      <div className="flex min-h-0 flex-col gap-3 overflow-y-auto">
        {sources.map((source) => {
          const rows = discovered.filter((a) => a.source.id === source.id)
          const absent = missing.filter(
            (k) => k.startsWith(`${source.id}:`) && matches(source.name, aliases[k], k.slice(source.id.length + 1)),
          )
          if (term && !rows.length && !absent.length) return null
          return (
            <div key={source.id} className="flex flex-col gap-2">
              <SectionLabel
                trailing={
                  source.status === "online" ? rows.length : source.status === "offline" ? "Unavailable" : "Connecting"
                }
              >
                {connectionName(source) ?? "Agents"}
              </SectionLabel>
              {rows.map((a) => (
                <div key={a.seat} className="flex items-center gap-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate type-body">{a.name}</div>
                    <div className="truncate type-chrome text-muted-foreground">
                      {[a.defined_name, a.address ?? (a.assistant ? "Built-in" : a.agentID), a.model || a.adapter]
                        .filter(Boolean)
                        .join(" · ")}
                    </div>
                    {(a.error || a.summary) && (
                      <p className="line-clamp-2 type-chrome text-muted-foreground">{a.error || a.summary}</p>
                    )}
                  </div>
                  {action(a.seat, inRoster(a, membership), a.address ?? sourceTitle(a))}
                </div>
              ))}
              {absent.map((key) => {
                const label =
                  aliases[key] || (source.kind === "mail" ? "Registry contact" : key.slice(source.id.length + 1))
                return (
                  <div className="flex items-center gap-2" key={key}>
                    <span className="min-w-0 flex-1 truncate type-chrome text-muted-foreground">
                      {label} · Unavailable
                    </span>
                    {action(key, true, `${label} · ${source.name}`)}
                  </div>
                )
              })}
              {!rows.length && !absent.length && source.status === "online" && (
                <p className="type-chrome text-muted-foreground">No chat agents listed.</p>
              )}
            </div>
          )
        })}
        {term &&
          !discovered.length &&
          !sources.some((s) =>
            missing.some((k) => k.startsWith(`${s.id}:`) && matches(s.name, aliases[k], k.slice(s.id.length + 1))),
          ) && <p className="type-chrome text-muted-foreground">No matching agents.</p>}
      </div>
      {error && <MessageNotice tone="error">{error}</MessageNotice>}
      <DialogFooter>
        {canManage && (
          <Button variant="outline" disabled={!!busy} onClick={connect}>
            <Icon name="plug" />
            Connections
          </Button>
        )}
        <Button disabled={!!busy} onClick={close}>
          Done
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}

function GroupPanel({
  groups,
  group,
  agents,
  onGroup,
  onSource,
  saveGroups,
  close,
}: Props & { group?: PersonalGroup; close: () => void }) {
  const id = useId()
  const [name, setName] = useState(group?.name ?? "")
  const [members, setMembers] = useState(group?.members ?? [])
  const [confirm, setConfirm] = useState(false)
  const [error, setError] = useState("")
  const [busy, setBusy] = useState(false)
  const missing = members.filter((key) => !agents.some((a) => a.seat === key))
  const save = async (remove = false) => {
    const others = groups.filter((g) => g.id !== group?.id)
    if (!remove && others.some((g) => g.name.toLowerCase() === name.trim().toLowerCase())) {
      setError("Choose a different group name.")
      return
    }
    const next = { id: group?.id ?? crypto.randomUUID(), name: name.trim(), members }
    setBusy(true)
    try {
      await saveGroups(remove ? others : [...others, next])
      onSource("")
      onGroup(remove ? "" : next.id)
      close()
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save this group.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <DialogContent width="md">
      <DialogHeader>
        <DialogTitle>{group ? "Edit personal group" : "New personal group"}</DialogTitle>
        <DialogDescription>
          Only you see this group. Removing a member leaves the agent and its conversations intact.
        </DialogDescription>
      </DialogHeader>
      <Field>
        <FieldLabel htmlFor={id}>Group name</FieldLabel>
        <Input id={id} value={name} maxLength={64} onChange={(e) => setName(e.target.value)} />
      </Field>
      <SectionLabel trailing={members.length}>Agents</SectionLabel>
      <div className="flex min-h-0 flex-col gap-2 overflow-y-auto">
        {agents.map((a, i) => (
          <Field key={a.seat} orientation="horizontal">
            <Checkbox
              id={`${id}-${i}`}
              checked={members.includes(a.seat)}
              onCheckedChange={(checked) =>
                setMembers((prev) => (checked ? [...prev, a.seat] : prev.filter((m) => m !== a.seat)))
              }
            />
            <FieldLabel htmlFor={`${id}-${i}`}>{sourceTitle(a)}</FieldLabel>
          </Field>
        ))}
        {missing.length > 0 && (
          <Button size="xs" variant="outline" onClick={() => setMembers(members.filter((m) => !missing.includes(m)))}>
            Remove unavailable members ({missing.length})
          </Button>
        )}
        {!agents.length && <p>No agents available.</p>}
      </div>
      {error && <MessageNotice tone="error">{error}</MessageNotice>}
      <DialogFooter>
        {group && (
          <Button variant="destructive" disabled={busy} onClick={() => (confirm ? void save(true) : setConfirm(true))}>
            {confirm ? "Confirm delete" : "Delete group"}
          </Button>
        )}
        <Button variant="outline" onClick={close}>
          Cancel
        </Button>
        <Button disabled={busy || !name.trim()} onClick={() => void save()}>
          Save group
        </Button>
      </DialogFooter>
    </DialogContent>
  )
}
