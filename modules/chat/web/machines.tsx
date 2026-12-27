import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { type ReactNode, useEffect, useId, useRef, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog"
import { Field, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { MessageNotice } from "@/components/ui/message"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Textarea } from "@/components/ui/textarea"
import { applyRead, emptyPaired, markSource, pairedView, providerNote, switchNote } from "./machines-model"

export interface Machine {
  name: string
  source: string
}
interface Catalog {
  revision: string
  templates: { id: string; name: string; summary: string; skills?: string[] }[]
  profiles: Profile[]
  installations?: Installation[]
}

export function useMachines(api: ModuleAPI, enabled: boolean) {
  const [paired, setPaired] = useState(emptyPaired)
  const issued = useRef(0)
  const [open, show] = useState<"deploy" | { source?: string; workspace?: string } | null>(null)
  /** Read the paired machines. Resolves false when the list could not be read; the last list stays. */
  const read = async (signal?: AbortSignal): Promise<boolean> => {
    const seq = ++issued.current
    try {
      const v = await api.get<Machine[]>("machines", signal ? { signal } : undefined)
      if (!Array.isArray(v)) return false
      if (!signal?.aborted) setPaired((st) => applyRead(st, seq, v))
      return true
    } catch {
      return false
    }
  }
  // Read again when the app, access or Deploy dialog changes.
  useEffect(() => {
    if (!enabled) return
    const ctrl = new AbortController()
    void read(ctrl.signal)
    return () => ctrl.abort()
  }, [api, enabled, open])
  const refresh = () => (enabled ? read() : Promise.resolve(true))
  /** A machine was connected (`source` is its connection) or disconnected (`source` empty) here. */
  const mark = (name: string, source: string) => setPaired((st) => markSource(st, name, source, issued.current))
  return { hosts: enabled ? pairedView(paired) : [], open, show, refresh, mark }
}

interface Shared {
  api: ModuleAPI
  reload: () => Promise<void>
  add: (key: string, include: boolean) => Promise<void>
}

export function Machines({
  machines: { hosts, open, show },
  browse,
  roster,
  ...shared
}: Shared & {
  machines: ReturnType<typeof useMachines>
  roster: ReactNode
  browse: () => void
}) {
  const close = () => show(null)
  return (
    <>
      <Button size="xs" variant="ghost" className="justify-start" onClick={() => show({})}>
        <Icon name="settings-2" /> Manage agents
      </Button>
      {hosts.length > 0 && (
        <Button size="xs" variant="ghost" className="justify-start" onClick={() => show("deploy")}>
          <Icon name="plus" /> Deploy agent
        </Button>
      )}
      {hosts.length > 0 && open === "deploy" && <Deploy {...shared} hosts={hosts} browse={browse} close={close} />}
      {open && open !== "deploy" && (
        <Manage {...shared} roster={roster} hosts={hosts.filter((m) => m.source)} initial={open} close={close} />
      )}
    </>
  )
}

interface Profile {
  id: string
  label: string
  model: string
  models?: string[]
  /** The provider that runs the profile (default: the id), and its permission mode. */
  adapter?: string
  mode?: string
}
interface Installation {
  workspace: string
  name: string
  profile: string
  model: string
  removed: boolean
  version: string
}
function ModelPicker({
  profiles,
  profile,
  model,
  select,
}: {
  profiles: Profile[]
  profile: string
  model: string
  select: (p: string, m: string) => void
}) {
  const id = useId()
  const active = profiles.find((p) => p.id === profile)
  const choices = active ? [...new Set([active.model, ...(active.models ?? [])])] : []
  return (
    <>
      <Field>
        <FieldLabel>Provider</FieldLabel>
        <div className="flex flex-wrap gap-2">
          {profiles.map((v) => (
            <Button
              key={v.id}
              variant={profile === v.id ? "default" : "outline"}
              aria-pressed={profile === v.id}
              size="sm"
              onClick={() => {
                if (v.id !== profile) select(v.id, v.model)
              }}
            >
              {v.label}
            </Button>
          ))}
        </div>
      </Field>
      <Field>
        <FieldLabel htmlFor={id}>Model</FieldLabel>
        <Select
          value={model}
          onValueChange={(v) => {
            if (v) select(profile, v)
          }}
        >
          <SelectTrigger id={id} aria-label="Model">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {choices.map((v) => (
              <SelectItem key={v} value={v}>
                {v}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
      </Field>
    </>
  )
}

function Deploy({
  api,
  hosts,
  reload,
  add,
  browse,
  close,
}: {
  api: ModuleAPI
  hosts: Machine[]
  reload: () => Promise<void>
  add: (key: string, include: boolean) => Promise<void>
  browse: () => void
  close: () => void
}) {
  const id = useId()
  const [machine, pick] = useState<Machine>()
  const [catalog, set] = useState<Catalog>()
  const [role, choose] = useState("assistant")
  const [profile, setProfile] = useState("local")
  const [model, setModel] = useState("")
  const [name, rename] = useState("")
  const [folder, workspace] = useState("")
  const [instructions, edit] = useState("")
  const [busy, working] = useState(false)
  const [error, fail] = useState("")
  const [confirm, review] = useState(false)
  const [installed, receipt] = useState("")
  const [done, finish] = useState(false)
  const path = (m: Machine) => `machines/${encodeURIComponent(m.name)}`
  const load = async (m: Machine) => {
    pick(m)
    set(undefined)
    fail("")
    working(true)
    review(false)
    try {
      if (!m.source) return
      const c = await api.get<Catalog>(path(m))
      set(c)
      if (!c.templates.some((t) => t.id === role)) choose(c.templates[0].id)
      setProfile(c.profiles[0].id)
      setModel(c.profiles[0].model)
    } catch {
      fail("Could not reach this machine. Check its connection and retry.")
    } finally {
      working(false)
    }
  }
  const connect = async (m: Machine) => {
    working(true)
    fail("")
    try {
      const connection = await api.post<{ id: string }>(`${path(m)}/connect`, {})
      await reload()
      await load({ ...m, source: connection.id })
    } catch {
      fail("Could not connect. Check the pairing and reopen this dialog.")
    } finally {
      working(false)
    }
  }
  const t = catalog?.templates.find((v) => v.id === role)
  const p = catalog?.profiles.find((v) => v.id === profile)
  const valid =
    !!name.trim() &&
    /^[a-z][a-z0-9-]{0,47}$/.test(folder) &&
    (role !== "custom" || (!!instructions.trim() && new TextEncoder().encode(instructions).length <= 4000))
  const install = async () => {
    if (!machine || !catalog || busy || !confirm || !valid) return
    working(true)
    fail("")
    let created = false
    try {
      const result = await api.post<{ id: string }>(path(machine), {
        source: machine.source,
        confirm: true,
        revision: catalog.revision,
        definition: role,
        profile,
        model: model === p?.model ? undefined : model,
        workspace: folder,
        name: name.trim(),
        instructions: role === "custom" ? instructions : "",
      })
      if (result.id !== folder) throw new Error("Check Browse agents to confirm the installation.")
      receipt(result.id)
      created = true
      await reload()
      await add(`${machine.source}:${result.id}`, true)
      finish(true)
    } catch (e) {
      fail(
        created
          ? "Installed. Choose Browse agents to add it to chat."
          : e instanceof Error
            ? e.message
            : "Check Browse agents before retrying.",
      )
      review(false)
    } finally {
      working(false)
    }
  }
  const showAgents = () => {
    close()
    browse()
  }
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent width="md">
        <DialogHeader>
          <DialogTitle>{installed ? "Agent installed" : confirm ? "Review deployment" : "Deploy agent"}</DialogTitle>
          <DialogDescription>
            {installed
              ? `${name} · ${machine?.name}`
              : confirm
                ? "Confirm the machine, workspace and access for this new agent."
                : "Choose a paired machine. Tether manages the agent and keeps its history there."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 type-body">
          {!installed && !confirm && (
            <div className="flex flex-wrap gap-2">
              {hosts.map((m) => (
                <Button
                  key={m.name}
                  size="sm"
                  disabled={busy}
                  aria-pressed={m.name === machine?.name}
                  variant={m.name === machine?.name ? "default" : "outline"}
                  onClick={() => void load(m)}
                >
                  {m.name}
                </Button>
              ))}
            </div>
          )}
          {machine && !machine.source && (
            <>
              <p>
                Connect this machine to see its available agents. Choose Browse existing agents to add one to your
                roster.
              </p>
              <Button disabled={busy} onClick={() => void connect(machine)}>
                Connect {machine.name}
              </Button>
            </>
          )}
          {machine &&
            catalog &&
            (installed ? (
              <>
                <p>
                  Workspace <strong>{installed}</strong> is ready on {machine.name}. Open the agent to start its first
                  session.
                </p>
                {done && <p>Added to your chat roster.</p>}
              </>
            ) : (
              <>
                {confirm ? (
                  <p>
                    <strong>{name}</strong> · {machine.name} / {folder}
                  </p>
                ) : (
                  <Field>
                    <FieldLabel>Agent definition</FieldLabel>
                    <Select
                      value={role}
                      onValueChange={(v) => choose(String(v))}
                      items={[
                        { value: "custom", label: "Create an agent" },
                        ...catalog.templates.map((v) => ({ value: v.id, label: v.name })),
                      ]}
                    >
                      <SelectTrigger aria-label="Agent definition">
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="custom">Create an agent</SelectItem>
                        {catalog.templates.map((v) => (
                          <SelectItem key={v.id} value={v.id}>
                            {v.name}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </Field>
                )}
                {t ? (
                  <div className="type-chrome text-muted-foreground">
                    <p>
                      Agent System · {t.name} · {catalog.revision.slice(0, 8)}
                    </p>
                    <p>{t.summary}</p>
                    {!!t.skills?.length && <p>{t.skills.length} skill guides installed for file-capable runtimes</p>}
                  </div>
                ) : confirm ? (
                  <p className="line-clamp-3">{instructions}</p>
                ) : (
                  <Field>
                    <FieldLabel htmlFor={`${id}-prompt`}>Instructions</FieldLabel>
                    <Textarea
                      id={`${id}-prompt`}
                      value={instructions}
                      onChange={(e) => edit(e.target.value)}
                      placeholder="Describe this agent’s role and tasks"
                    />
                  </Field>
                )}
                {!confirm && (
                  <div className="grid grid-cols-2 gap-2">
                    <Field>
                      <FieldLabel htmlFor={`${id}-name`}>Agent name</FieldLabel>
                      <Input
                        id={`${id}-name`}
                        value={name}
                        maxLength={64}
                        placeholder="Research assistant"
                        onChange={(e) => {
                          const slug = (s: string) =>
                            s
                              .toLowerCase()
                              .replace(/[^a-z0-9]+/g, "-")
                              .slice(0, 48)
                          if (folder === slug(name)) workspace(slug(e.target.value))
                          rename(e.target.value)
                        }}
                      />
                    </Field>
                    <Field>
                      <FieldLabel htmlFor={`${id}-folder`}>Workspace</FieldLabel>
                      <Input
                        id={`${id}-folder`}
                        value={folder}
                        maxLength={48}
                        placeholder="research-assistant"
                        onChange={(e) => workspace(e.target.value)}
                      />
                    </Field>
                  </div>
                )}
                {!confirm && folder && !/^[a-z][a-z0-9-]{0,47}$/.test(folder) && (
                  <p>Start with a lowercase letter and use lowercase letters, numbers and hyphens.</p>
                )}
                {!confirm && (
                  <ModelPicker
                    profiles={catalog.profiles}
                    profile={profile}
                    model={model}
                    select={(p, m) => {
                      setProfile(p)
                      setModel(m)
                    }}
                  />
                )}
                <p className="type-chrome text-muted-foreground">
                  {p?.label} · {model}. {providerNote(p)}
                </p>
                {confirm && (
                  <p>
                    This creates a separate workspace and adds the agent to your roster. Credentials and history from
                    existing agents stay with them.
                  </p>
                )}
              </>
            ))}
          {busy && <p>Working…</p>}
          {error && <MessageNotice tone="error">{error}</MessageNotice>}
        </div>
        <DialogFooter>
          <Button variant="outline" disabled={busy} onClick={confirm && !installed ? () => review(false) : close}>
            {installed ? "Done" : confirm ? "Back" : "Cancel"}
          </Button>
          {catalog && !confirm && !installed && (
            <Button variant="outline" disabled={busy} onClick={showAgents}>
              Browse existing agents
            </Button>
          )}
          {catalog && !installed && (
            <Button disabled={busy || !valid} onClick={confirm ? () => void install() : () => review(true)}>
              {confirm ? "Install and add to chat" : "Review deployment"}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
type Action = "change" | "remove" | "restore"
function Manage({
  api,
  hosts,
  initial,
  roster,
  reload,
  add,
  close,
}: Shared & {
  hosts: Machine[]
  initial: { source?: string; workspace?: string }
  roster: ReactNode
  close: () => void
}) {
  const [source, pick] = useState(initial.source ?? "")
  const machine = hosts.find((m) => m.source === source)
  const switchList = (next: string) => {
    if (source === next) return
    pick(next)
    set(undefined)
    fail("")
    search("")
  }
  const [catalog, set] = useState<Catalog>()
  const [row, select] = useState<Installation>()
  const [profile, provider] = useState("")
  const [model, choose] = useState("")
  const [action, review] = useState<Action>()
  const [receipt, finish] = useState("")
  const [busy, working] = useState(false)
  const [error, fail] = useState("")
  const [filter, search] = useState("")
  const path = machine ? `machines/${encodeURIComponent(machine.name)}` : ""
  const id = useId()
  const edit = (v: Installation) => {
    select(v)
    provider(v.profile)
    choose(v.model)
    fail("")
  }
  useEffect(() => {
    const ctrl = new AbortController()
    if (!path) return
    void api
      .get<Catalog>(path, { signal: ctrl.signal })
      .then((c) => {
        if (ctrl.signal.aborted) return
        set(c)
        if (initial.source === source && initial.workspace) {
          const match = c.installations?.find((a) => a.workspace === initial.workspace)
          if (match) edit(match)
          else fail("This agent is no longer available for management.")
        }
      })
      .catch(() => {
        if (!ctrl.signal.aborted) fail("Could not load this machine. Check its connection and try again.")
      })
    return () => ctrl.abort()
  }, [api, path, source, initial])
  const apply = async () => {
    if (!catalog || !machine || !row || !action || busy) return
    working(true)
    fail("")
    try {
      const result = await api.post<{ id: string }>(path, {
        action,
        workspace: row.workspace,
        version: row.version,
        source,
        revision: catalog.revision,
        confirm: true,
        ...(action === "change" ? { profile, model } : {}),
      })
      if (result.id !== row.workspace) throw new Error("Check the machine before retrying.")
      finish(action === "change" ? "Settings saved" : action === "remove" ? "Agent removed" : "Agent restored")
      try {
        await reload()
        if (action !== "change") await add(`${source}:${row.workspace}`, action === "restore")
      } catch {
        fail("The change was saved on the machine. Refresh the roster to check your chat list.")
      }
    } catch (e) {
      fail(e instanceof Error ? e.message : "Could not verify the change. Reopen Manage agents before retrying.")
    } finally {
      working(false)
    }
  }
  const label = (p: string) => catalog?.profiles.find((v) => v.id === p)?.label ?? p
  const changed = row && (profile !== row.profile || model !== row.model)
  const rows = catalog?.installations ?? []
  const visible = rows.filter((a) =>
    [a.name, a.workspace, a.model, a.profile].join(" ").toLowerCase().includes(filter.toLowerCase()),
  )
  const title =
    action === "remove"
      ? "Remove from machine?"
      : action === "restore"
        ? "Restore agent?"
        : action === "change"
          ? "Change provider or model?"
          : row
            ? "Manage agent"
            : "Manage agents"
  return (
    <Dialog
      open
      onOpenChange={(v) => {
        if (!v && !busy) close()
      }}
    >
      <DialogContent width="md">
        <DialogHeader>
          <DialogTitle>{receipt || title}</DialogTitle>
          <DialogDescription>
            {row
              ? `${row.name} · ${machine?.name} / ${row.workspace}`
              : source
                ? "Change a provider or model, remove an installation, or restore one on this machine."
                : "Remove agents from your personal roster and groups. Their sessions and history stay with the original app. Use Browse agents to add them again."}
          </DialogDescription>
        </DialogHeader>
        <div className="flex flex-col gap-3 type-body">
          {!row && (
            <>
              {hosts.length > 0 && (
                <div className="flex flex-wrap gap-2">
                  <Button
                    size="sm"
                    aria-pressed={!source}
                    variant={!source ? "default" : "outline"}
                    onClick={() => switchList("")}
                  >
                    My roster
                  </Button>
                  {hosts.map((m) => (
                    <Button
                      key={m.source}
                      size="sm"
                      aria-pressed={m.source === source}
                      variant={m.source === source ? "default" : "outline"}
                      onClick={() => switchList(m.source)}
                    >
                      {m.name}
                    </Button>
                  ))}
                </div>
              )}
              {!source ? (
                roster
              ) : (
                <>
                  {!machine ? (
                    <p>Connect a paired machine in Deploy agent.</p>
                  ) : !catalog && !error ? (
                    <p>Loading agents…</p>
                  ) : catalog && !rows.length ? (
                    <p>No managed agents on this machine.</p>
                  ) : null}
                  {rows.length > 5 && (
                    <Input
                      id={id}
                      aria-label="Find agent"
                      placeholder="Find by name, provider or model"
                      value={filter}
                      onChange={(e) => search(e.target.value)}
                    />
                  )}
                  {rows.length > 0 && !visible.length && <p>No matching agents.</p>}
                  <div className="flex max-h-[45vh] flex-col gap-2 overflow-y-auto">
                    {visible.map((v) => (
                      <div key={v.workspace} className="flex items-center justify-between gap-2">
                        <span className="flex min-w-0 flex-col items-start">
                          <span className="max-w-full truncate">{v.name}</span>
                          <span className="max-w-full truncate type-chrome text-muted-foreground">
                            {v.workspace} · {v.profile} · {v.model}
                          </span>
                        </span>
                        <Button
                          variant="outline"
                          size="sm"
                          aria-label={`${v.removed ? "View removed" : "Manage"} ${v.name}`}
                          onClick={() => edit(v)}
                        >
                          {v.removed ? "Removed" : "Manage"}
                        </Button>
                      </div>
                    ))}
                  </div>
                </>
              )}
            </>
          )}
          {row &&
            catalog &&
            (receipt ? (
              <p>
                {action === "change"
                  ? `${label(profile)} · ${model}. Send a message to start the new session.`
                  : action === "remove"
                    ? "The workspace and chat history are saved on this machine. You can restore the agent in Manage agents."
                    : "The agent is back in your roster with its saved workspace and chat history."}
              </p>
            ) : (
              <>
                <p className="type-chrome text-muted-foreground">
                  {row.removed ? "Saved" : "Current"} · {label(row.profile)} · {row.model}
                </p>
                {!action && !row.removed && (
                  <>
                    <ModelPicker
                      profiles={catalog.profiles}
                      profile={profile}
                      model={model}
                      select={(p, m) => {
                        provider(p)
                        choose(m)
                      }}
                    />
                    <p className="type-chrome text-muted-foreground">
                      Changes apply only to this agent on this machine.
                    </p>
                  </>
                )}
                {action === "change" && (
                  <>
                    <p>
                      Switch to{" "}
                      <strong>
                        {label(profile)} · {model}
                      </strong>
                    </p>
                    <p>{switchNote(catalog?.profiles.find((v) => v.id === profile))}</p>
                    <p>
                      This stops the idle session. Your workspace and chat history stay here. The next message starts a
                      fresh session without the earlier conversation as context.
                    </p>
                  </>
                )}
                {action === "remove" && (
                  <p>
                    This stops the agent and removes it from this machine’s active agents for everyone. The workspace
                    and history stay on the machine for restore. To change only your own roster, choose Remove from chat
                    instead.
                  </p>
                )}
                {row.removed && (
                  <p>
                    Restore this workspace and its saved history on {machine?.name} and add the agent back to your chat
                    roster.
                  </p>
                )}
              </>
            ))}
          {error && <MessageNotice tone="error">{error}</MessageNotice>}
        </div>
        <DialogFooter>
          {row && !row.removed && !action && (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => {
                review("remove")
                fail("")
              }}
            >
              Remove from machine
            </Button>
          )}
          <Button
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (receipt || !row) return close()
              fail("")
              if (action) review(undefined)
              else select(undefined)
            }}
          >
            {receipt || !row ? "Done" : "Back"}
          </Button>
          {row &&
            !receipt &&
            (action ? (
              <Button
                variant={action === "remove" ? "destructive" : "default"}
                disabled={busy}
                onClick={() => void apply()}
              >
                {busy
                  ? "Saving…"
                  : action === "remove"
                    ? "Confirm removal"
                    : action === "restore"
                      ? "Confirm restore"
                      : "Save changes"}
              </Button>
            ) : row.removed ? (
              <Button onClick={() => review("restore")}>Restore agent</Button>
            ) : (
              <Button
                disabled={!changed}
                onClick={() => {
                  review("change")
                  fail("")
                }}
              >
                Review changes
              </Button>
            ))}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
