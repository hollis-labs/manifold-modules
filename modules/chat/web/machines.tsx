import { Icon, type ModuleAPI } from "@hollis-labs/surface-page/sdk"
import { useEffect, useId, useState } from "react"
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

interface Machine {
  name: string
  source: string
}
interface Catalog {
  revision: string
  templates: { id: string; name: string; summary: string; skills?: string[] }[]
  profiles: { id: string; label: string; model: string }[]
}

export function Machines({
  api,
  reload,
  add,
  browse,
}: {
  api: ModuleAPI
  reload: () => Promise<void>
  add: (key: string, include: boolean) => Promise<void>
  browse: () => void
}) {
  const [hosts, setHosts] = useState<Machine[]>([])
  const [open, setOpen] = useState(false)
  useEffect(() => {
    const ctrl = new AbortController()
    void api
      .get<Machine[]>("machines", { signal: ctrl.signal })
      .then((v) => {
        if (Array.isArray(v)) setHosts(v)
      })
      .catch(() => {})
    return () => ctrl.abort()
  }, [api, open])
  if (!hosts.length) return null
  return (
    <>
      <Button size="xs" variant="ghost" className="justify-start" onClick={() => setOpen(true)}>
        <Icon name="plus" /> Deploy agent
      </Button>
      {open && (
        <Deploy api={api} hosts={hosts} reload={reload} add={add} browse={browse} close={() => setOpen(false)} />
      )}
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
                  <div className="flex flex-wrap gap-2">
                    {catalog.profiles.map((v) => (
                      <Button
                        key={v.id}
                        variant={profile === v.id ? "default" : "outline"}
                        aria-pressed={profile === v.id}
                        size="xs"
                        onClick={() => setProfile(v.id)}
                      >
                        {v.label}
                      </Button>
                    ))}
                  </div>
                )}
                <p className="type-chrome text-muted-foreground">
                  {p?.label} · {p?.model}.{" "}
                  {profile === "local"
                    ? "Recent text only. No tools or file access."
                    : "Uses the machine’s signed-in Codex account and available integrations. Provider charges may apply."}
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
