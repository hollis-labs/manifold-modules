/**
 * Connections: the app's provider connections over its Connect management service. Pair a provider
 * with a one-time code, replace a key (stage, test, activate), deactivate, restore.
 *
 * A key or a pairing code is typed into a password field, sent once in a request body and cleared from
 * the page at once. It is never echoed, stored in the browser or put in a URL; the page only ever shows
 * whether a key is staged.
 */
import { Icon, type ModuleWeb, type ViewProps } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useId, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldDescription, FieldLabel } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { MetaLine } from "@/components/ui/meta-line"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Text } from "@/components/ui/text"
import { ViewHeader } from "@/components/ui/view-header"
import {
  type Check,
  type Connection,
  canActivate,
  currentCheck,
  errorText,
  issuedCredential,
  keyLine,
  refusedText,
  STATUS,
  statusOf,
  type Target,
  validName,
} from "./model"

type Api = ViewProps["api"]
type Desk = ViewProps["desk"]
interface Note {
  error: boolean
  text: string
}

/** The error code of a failed call: the management API answers {"error": code}. */
const codeOf = (e: unknown) => (e instanceof Error ? e.message : String(e))
const bodyOf = (e: unknown) => (e as { body?: unknown } | null)?.body

function Connections({ api, desk, win }: ViewProps) {
  const [list, setList] = useState<Connection[] | null>(null)
  const [targets, setTargets] = useState<Target[]>([])
  const [loadError, setLoadError] = useState("")
  const [pairing, setPairing] = useState(false)
  const [checks, setChecks] = useState<Record<string, Check>>({})
  const [notes, setNotes] = useState<Record<string, Note>>({})

  const load = useCallback(
    () =>
      Promise.all([api.get<Connection[]>("connections"), api.get<Target[]>("targets")])
        .then(([c, t]) => {
          setList(c)
          setTargets(t)
          setLoadError("")
        })
        .catch((e) => setLoadError(codeOf(e))),
    [api],
  )
  useEffect(() => {
    void load()
  }, [load])
  useEffect(() => {
    desk.report(win.id, { kind: "data", ref: "connections:list" })
  }, [desk, win.id])

  const note = (name: string, n: Note | null) =>
    setNotes((all) => {
      const next = { ...all }
      if (n) next[name] = n
      else delete next[name]
      return next
    })
  const check = (name: string, c: Check) => setChecks((all) => ({ ...all, [name]: c }))

  return (
    <div className="flex h-full min-h-0 flex-col">
      <ViewHeader
        compact
        title="Connections"
        summary={list ? `${list.length} ${list.length === 1 ? "connection" : "connections"}` : undefined}
        primaryAction={
          loadError ? undefined : { id: "pair", label: "Pair a provider", onSelect: () => setPairing((p) => !p) }
        }
        actions={[{ id: "refresh", label: "Refresh", icon: <Icon name="refresh-cw" />, onSelect: () => void load() }]}
      />
      <div className="min-h-0 flex-1 overflow-auto">
        {loadError && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>Connections are unavailable</EmptyTitle>
              <EmptyDescription>{errorText(loadError)}</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {pairing && !loadError && (
          <PairForm
            api={api}
            targets={targets}
            list={list ?? []}
            onDone={(name, n) => {
              if (name) note(name, n)
              if (!n.error) setPairing(false)
              void load()
            }}
          />
        )}
        {list && list.length === 0 && !loadError && !pairing && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>No connections yet</EmptyTitle>
              <EmptyDescription>Pair a provider with a one-time code it gives you.</EmptyDescription>
            </EmptyHeader>
          </Empty>
        )}
        {list?.map((c) => (
          <ConnectionRow
            key={c.name}
            c={c}
            api={api}
            desk={desk}
            check={currentCheck(c, checks[c.name])}
            note={notes[c.name]}
            onCheck={(k) => check(c.name, k)}
            onNote={(n) => note(c.name, n)}
            reload={load}
          />
        ))}
      </div>
    </div>
  )
}

function PairForm({
  api,
  targets,
  list,
  onDone,
}: {
  api: Api
  targets: Target[]
  list: Connection[]
  onDone: (name: string, n: Note) => void
}) {
  const id = useId()
  const [name, setName] = useState("")
  const [target, setTarget] = useState(targets[0]?.name ?? "")
  const [code, setCode] = useState("")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")
  useEffect(() => {
    if (!target && targets[0]) setTarget(targets[0].name)
  }, [target, targets])

  const existing = list.find((c) => c.name === name.trim())
  const nameOk = validName(name.trim())
  const conflict = existing && existing.draft.target !== target
  const ready = nameOk && target && code.trim() && !conflict && !busy

  const submit = async () => {
    const n = name.trim()
    const secret = code.trim()
    setCode("") // the code leaves the page with this one request
    setBusy(true)
    setError("")
    try {
      let c = existing
      if (!c) c = await api.post<Connection>(`connections/${n}/create`, { target })
      await api.post<Connection>(`connections/${n}/pair`, { revision: c.revision, code: secret })
      onDone(n, {
        error: false,
        text: "Paired. The provider issued a key; it is staged (hidden). Test it, then activate.",
      })
    } catch (e) {
      const cred = issuedCredential(bodyOf(e))
      const text = errorText(codeOf(e)) + (cred ? ` Issued key: ${cred.name || "unnamed"} (${cred.id}).` : "")
      setError(text)
      onDone(n, { error: true, text })
    } finally {
      setBusy(false)
    }
  }

  return (
    <section aria-labelledby={`${id}-title`} className="flex flex-col gap-3 border-b p-3">
      <Text as="h3" id={`${id}-title`} variant="title">
        Pair a provider
      </Text>
      <Text tone="muted">
        At the provider, create a one-time pairing code for this app. Enter it here; the app exchanges it for a key and
        stages it for a test.
      </Text>
      <form
        className="grid gap-3 md:grid-cols-3"
        onSubmit={(e) => {
          e.preventDefault()
          if (ready) void submit()
        }}
      >
        <Field>
          <FieldLabel htmlFor={`${id}-name`}>Connection name</FieldLabel>
          <Input
            id={`${id}-name`}
            value={name}
            autoComplete="off"
            spellCheck={false}
            aria-invalid={name !== "" && !nameOk}
            onChange={(e) => setName(e.target.value)}
          />
          {name !== "" && !nameOk && <FieldDescription>{errorText("invalid_name")}</FieldDescription>}
          {existing && !conflict && <FieldDescription>Pairs again into the existing connection.</FieldDescription>}
          {conflict && <FieldDescription>That connection uses provider {existing?.draft.target}.</FieldDescription>}
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-target`}>Provider</FieldLabel>
          <Select value={target} onValueChange={(v) => v && setTarget(String(v))}>
            <SelectTrigger id={`${id}-target`} aria-label="Provider" className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {targets.map((t) => (
                <SelectItem key={t.name} value={t.name}>
                  {t.name} ({t.provider})
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
        <Field>
          <FieldLabel htmlFor={`${id}-code`}>Pairing code</FieldLabel>
          <Input
            id={`${id}-code`}
            type="password"
            value={code}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value)}
          />
        </Field>
        <div className="flex items-center gap-2 md:col-span-3">
          <Button type="submit" disabled={!ready}>
            {busy ? "Pairing…" : "Pair"}
          </Button>
          {error && (
            <p role="alert" className="text-destructive">
              {error}
            </p>
          )}
        </div>
      </form>
    </section>
  )
}

function ConnectionRow({
  c,
  api,
  desk,
  check,
  note,
  onCheck,
  onNote,
  reload,
}: {
  c: Connection
  api: Api
  desk: Desk
  check: Check | undefined
  note: Note | undefined
  onCheck: (c: Check) => void
  onNote: (n: Note | null) => void
  reload: () => Promise<void>
}) {
  const id = useId()
  const [busy, setBusy] = useState("")
  const [replacing, setReplacing] = useState(false)
  const [key, setKey] = useState("")
  const status = statusOf(c)
  const plan = c.active ?? c.restore_pending ?? c.draft
  const activatable = canActivate(c, check)

  const run = async (action: string, body: Record<string, string> = {}) => {
    setBusy(action)
    try {
      return await api.post<unknown>(`connections/${c.name}/${action}`, { revision: c.revision, ...body })
    } finally {
      setBusy("")
    }
  }
  const attempt = async (action: string, done: string, refused?: (code: string) => string) => {
    onNote(null)
    try {
      await run(action)
      onNote({ error: false, text: done })
    } catch (e) {
      onNote({ error: true, text: refused ? refused(codeOf(e)) : errorText(codeOf(e)) })
    }
    await reload()
  }

  const stage = async () => {
    const secret = key.trim()
    setKey("") // the key leaves the page with this one request
    onNote(null)
    try {
      await run("key", { key: secret })
      setReplacing(false)
      onNote({ error: false, text: "New key staged (hidden). Test it, then activate." })
    } catch (e) {
      onNote({ error: true, text: errorText(codeOf(e)) })
    }
    await reload()
  }
  const test = async () => {
    onNote(null)
    try {
      const v = (await run("test")) as { sources?: string[] }
      onCheck({ revision: c.revision, staged: Boolean(c.key_staged), ok: true, sources: v?.sources ?? [] })
    } catch (e) {
      onCheck({ revision: c.revision, staged: Boolean(c.key_staged), ok: false, error: codeOf(e) })
    }
  }
  const confirmThen = async (title: string, message: string, label: string, then: () => Promise<void>) => {
    if (await desk.confirm({ title, message, confirmLabel: label, danger: true })) await then()
  }

  const titleId = `${id}-title`
  const activateHint = `${id}-hint`
  return (
    <section aria-labelledby={titleId} className="flex flex-col gap-2 border-b p-3">
      <div className="flex flex-wrap items-center gap-2">
        <Text as="h3" id={titleId} variant="title" className="min-w-0 [overflow-wrap:anywhere]">
          {c.name}
        </Text>
        <Badge size="xs" tone={STATUS[status].tone} dot>
          {STATUS[status].label}
        </Badge>
        {c.key_staged && (
          <Badge size="xs" tone="info">
            New key staged
          </Badge>
        )}
      </div>
      <MetaLine
        items={[
          `Provider ${plan.target}`,
          ...(plan.sources?.length ? [plan.sources.join(", ")] : []),
          ...(plan.ttl ? [`cache ${plan.ttl}`] : []),
        ]}
      />
      <Text tone="muted">{keyLine(c)}</Text>
      {c.restore_error && (
        <p role="status" className="text-warning">
          Last restore failed: {errorText(c.restore_error)}
        </p>
      )}

      {replacing && (
        <form
          className="flex flex-wrap items-end gap-2"
          onSubmit={(e) => {
            e.preventDefault()
            if (key.trim()) void stage()
          }}
        >
          <Field className="min-w-0 flex-1 basis-56">
            <FieldLabel htmlFor={`${id}-key`}>New key for {c.name}</FieldLabel>
            <Input
              id={`${id}-key`}
              type="password"
              value={key}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => setKey(e.target.value)}
            />
          </Field>
          <Button type="submit" disabled={!key.trim() || Boolean(busy)}>
            {busy === "key" ? "Staging…" : "Stage key"}
          </Button>
          <Button
            type="button"
            variant="ghost"
            onClick={() => {
              setKey("")
              setReplacing(false)
            }}
          >
            Cancel
          </Button>
        </form>
      )}

      <div className="flex flex-wrap items-center gap-2">
        {!replacing && (
          <Button variant="outline" size="sm" onClick={() => setReplacing(true)}>
            Replace key
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={Boolean(busy)} onClick={() => void test()}>
          {busy === "test" ? "Testing…" : "Test"}
        </Button>
        <Button
          size="sm"
          disabled={!activatable || Boolean(busy)}
          aria-describedby={activatable ? undefined : activateHint}
          onClick={() =>
            void attempt("activate", "Activated. New reads use this connection now.", (code) => refusedText(c, code))
          }
        >
          {busy === "activate" ? "Activating…" : "Activate"}
        </Button>
        {c.restore_pending && (
          <Button
            variant="outline"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() => void attempt("restore", "Restored the last activation.")}
          >
            Restore
          </Button>
        )}
        {(c.active || c.restore_pending) && (
          <Button
            variant="outline"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() =>
              void confirmThen(
                `Deactivate ${c.name}?`,
                "New reads stop until it is activated again. The settings are kept.",
                "Deactivate",
                () => attempt("deactivate", "Deactivated. The settings are kept."),
              )
            }
          >
            Deactivate
          </Button>
        )}
        {!c.active && !c.restore_pending && (
          <Button
            variant="ghost"
            size="sm"
            disabled={Boolean(busy)}
            onClick={() =>
              void confirmThen(`Remove ${c.name}?`, "Its settings are deleted.", "Remove", () =>
                attempt("delete", "Removed."),
              )
            }
          >
            Remove
          </Button>
        )}
      </div>
      {!activatable && (
        <Text id={activateHint} variant="label" tone="muted">
          Activate is available after a passing test of the current settings.
        </Text>
      )}
      {check && (
        <p role="status" className={check.ok ? "text-success" : "text-destructive"}>
          {check.ok
            ? `Test passed${check.sources?.length ? `: ${check.sources.join(", ")} answered` : ""}.`
            : `Test failed: ${errorText(check.error ?? "")}`}
        </p>
      )}
      {note && (
        <p role={note.error ? "alert" : "status"} className={note.error ? "text-destructive" : undefined}>
          {note.text}
        </p>
      )}
    </section>
  )
}

export default { views: { "connections/main": Connections } } satisfies ModuleWeb
