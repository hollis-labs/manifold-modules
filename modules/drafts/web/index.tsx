/**
 * Drafts (04-drafts-review design):
 * - Compact single-line ViewHeader (G2): All drafts button, title, inline meta (lang · rN · lines · updated),
 *   recessed Read | Review | Edit | Compare ToggleGroup, Save (in Edit mode), pop-out & ObjectActionsMenu.
 * - Docked right-hand Marks margin (SidebarLayout side="right" width="peek", Sidebar surface="peek", G8):
 *   index of marks at top + active mark Card with CardLead, CardWell quote excerpt, replies, and Resolve.
 * - Pinned bottom FootLine variant="action-bar" (G5): open/resolved mark counts + Next open mark (J) stepper.
 */
import {
  ApiError,
  addMark,
  Icon,
  type Mark,
  type ModuleWeb,
  ObjectActionsMenu,
  replyMark,
  resolveMark,
  useAnchor,
  useEvent,
  useMarks,
  useSidebarState,
  type ViewProps,
} from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardFooter, CardHeader, CardLead, CardTitle, CardWell } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { Field, FieldLabel } from "@/components/ui/field"
import { FootLine, FootLineActions, FootLineCounts } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Item, ItemContent, ItemDescription, ItemTitle, ItemTrailing } from "@/components/ui/item"
import { Kbd } from "@/components/ui/kbd"
import { Markdown } from "@/components/ui/markdown"
import { MessageNotice } from "@/components/ui/message"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sidebar, SidebarBody, SidebarLayout, SidebarPeekHeader } from "@/components/ui/sidebar"
import { TextEditor } from "@/components/ui/text-editor"
import { Textarea } from "@/components/ui/textarea"
import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group"
import { ViewHeader } from "@/components/ui/view-header"

interface Draft {
  id: string
  title: string
  lang: string
  body?: string
  rev: number
  updated: string
  lines?: number
}
interface Revision {
  rev: number
  author: string
  summary?: string
  created: string
}
interface DiffLine {
  op: " " | "+" | "-"
  text: string
}
type Mode = "read" | "review" | "edit" | "compare"

const MODES: { mode: Mode; label: string }[] = [
  { mode: "read", label: "Read" },
  { mode: "review", label: "Review" },
  { mode: "edit", label: "Edit" },
  { mode: "compare", label: "Compare" },
]

function readable(body: string, lang: string): string {
  if (!lang || lang === "markdown" || lang === "md" || lang === "text") return body
  const longest = Math.max(0, ...(body.match(/`+/g) ?? []).map((r) => r.length))
  const fence = "`".repeat(Math.max(3, longest + 1))
  return `${fence}${lang}\n${body.replace(/\n$/, "")}\n${fence}`
}

function when(iso: string) {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })
}

function lineRangeOf(m: Mark): { start: number; end: number } | null {
  const l = (m.anchor as { lines?: { start: number; end?: number } } | undefined)?.lines
  if (!l || typeof l.start !== "number") return null
  return { start: l.start, end: l.end ?? l.start }
}

function DraftsView({ win, desk, api }: ViewProps) {
  const id = typeof win.args.id === "string" ? win.args.id : ""
  const frame = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  useEffect(() => {
    const el = frame.current
    if (!el) return
    const observer = new ResizeObserver(() => setNarrow(el.clientWidth < 860))
    observer.observe(el)
    return () => observer.disconnect()
  }, [])
  return (
    <div ref={frame} className="@container flex h-full min-h-0 flex-col bg-background">
      {id ? (
        <DraftEditor narrow={narrow} key={id} id={id} win={win} desk={desk} api={api} />
      ) : (
        <DraftList desk={desk} api={api} win={win} />
      )}
    </div>
  )
}

function DraftList({ win, desk, api }: ViewProps) {
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [q, setQ] = useState("")
  const load = useCallback(() => {
    api.get<Draft[]>(`drafts?q=${encodeURIComponent(q)}`).then(setDrafts, () => {})
  }, [api, q])
  useEffect(load, [load])
  useEvent("drafts.changed", load)

  const show = (d: Draft, newWindow = false) => {
    if (newWindow) {
      void desk.open("drafts", { key: `${d.id}:${Date.now()}`, title: d.title, args: { id: d.id } })
      return
    }
    void desk.setArgs(win.id, { id: d.id })
    void desk.setTitle(win.id, d.title)
  }
  const create = async () => show(await api.post<Draft>("drafts", { title: "Untitled" }))

  return (
    <>
      <ViewHeader
        compact
        title="Drafts"
        summary={`${drafts.length} ${drafts.length === 1 ? "draft" : "drafts"}`}
        primaryAction={{
          id: "new-draft",
          label: "New draft",
          icon: <Icon name="file-plus-corner" size={13} />,
          onSelect: () => void create(),
        }}
      >
        <Input
          controlSize="xs"
          className="w-48"
          placeholder="Find a draft…"
          aria-label="Find a draft"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </ViewHeader>
      {drafts.length === 0 ? (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>{q ? "No draft matches" : "No drafts yet"}</EmptyTitle>
            <EmptyDescription>Start one with New draft, or ask the agent to write one.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-auto p-2">
          {drafts.map((d) => (
            <li key={d.id}>
              <Item
                size="default"
                className="group cursor-pointer"
                onClick={(e) => show(d, e.metaKey || e.ctrlKey || e.shiftKey)}
              >
                <ItemContent className="min-w-0">
                  <ItemTitle>{d.title}</ItemTitle>
                  <ItemDescription>
                    {d.lang} · r{d.rev} · {d.lines ?? 0} lines · {when(d.updated)}
                  </ItemDescription>
                </ItemContent>
                <ItemTrailing>
                  <IconButton
                    variant="chrome-icon"
                    size="icon-xs"
                    className="opacity-0 transition-opacity group-hover:opacity-100"
                    label={`Open ${d.title} in new window`}
                    icon={<Icon name="external-link" size={12} />}
                    onClick={(e) => {
                      e.stopPropagation()
                      show(d, true)
                    }}
                  />
                </ItemTrailing>
              </Item>
            </li>
          ))}
        </ul>
      )}
    </>
  )
}

function DraftEditor({ id, win, desk, api, narrow }: ViewProps & { id: string; narrow: boolean }) {
  const [draft, setDraft] = useState<Draft | null>(null)
  const [mode, setMode] = useState<Mode>((win.state?.mode as Mode) || "review")
  const [text, setText] = useState("")
  const [title, setTitle] = useState("")
  const [dirty, setDirty] = useState(false)
  const [notice, setNotice] = useState("")
  const [revs, setRevs] = useState<Revision[]>([])
  const [from, setFrom] = useState(0)
  const [diff, setDiff] = useState<DiffLine[]>([])
  const [picked, setPicked] = useState<{ quote: string; start: number; end: number } | null>(null)
  const [composing, setComposing] = useState("")
  const [activeMarkId, setActiveMarkId] = useState<string>("")
  const ref = `drafts:${id}`
  const marks = useMarks(ref)
  const marksSidebar = useSidebarState("drafts.marks", { open: true, sizePx: 360 })
  const [reviewBody, setReviewBody] = useState<HTMLDivElement | null>(null)
  const modesAnchor = useAnchor(win, "modes", "Read, Review, Edit and Compare")
  const textAnchor = useAnchor(win, "text", "The draft's text")
  const marksAnchor = useAnchor(win, "marks", "The marks on the draft")

  const load = useCallback(async () => {
    try {
      const d = await api.get<Draft>(`drafts/${id}`)
      setDraft(d)
      setText(d.body ?? "")
      setTitle(d.title)
      setDirty(false)
      desk.setDirty(win.id, false)
      setNotice("")
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e))
    }
  }, [api, id, desk, win.id])
  useEffect(() => {
    void load()
  }, [load])

  const savedTitle = draft?.title
  useEffect(() => {
    if (savedTitle && savedTitle !== win.title) void desk.setTitle(win.id, savedTitle)
  }, [savedTitle, win.title, win.id, desk])

  useEvent<{ id: string; rev: number; author: string }>("drafts.changed", (ev) => {
    if (ev.data?.id !== id) return
    if (dirty) setNotice(`Revision ${ev.data.rev} was saved by ${ev.data.author} while you were editing.`)
    else void load()
  })

  useEffect(() => {
    if (mode !== "compare" || !draft) return
    api.get<Revision[]>(`drafts/${id}/revisions`).then(setRevs, () => {})
  }, [mode, draft, api, id])
  useEffect(() => {
    if (mode !== "compare" || !draft) return
    const f = from || Math.max(1, draft.rev - 1)
    api.get<{ lines: DiffLine[] }>(`drafts/${id}/diff?from=${f}&to=${draft.rev}`).then(
      (r) => setDiff(r.lines ?? []),
      () => {},
    )
  }, [mode, from, draft, api, id])

  const report = (m: Mode, sel?: { quote: string; start: number; end: number } | null) =>
    desk.report(
      win.id,
      sel ? { mode: m, selection: sel.quote.slice(0, 2000), line_start: sel.start, line_end: sel.end } : { mode: m },
    )

  const switchMode = (m: Mode) => {
    setMode(m)
    setPicked(null)
    report(m)
  }

  const markDirty = () => {
    if (!dirty) {
      setDirty(true)
      desk.setDirty(win.id, true)
    }
  }

  const save = async () => {
    if (!draft) return
    try {
      const d = await api.put<Draft>(`drafts/${id}`, {
        body: text,
        title,
        expect_rev: draft.rev,
        summary: "edited by the owner",
      })
      setDraft(d)
      setDirty(false)
      desk.setDirty(win.id, false)
      setNotice("")
      if (d.title !== win.title) void desk.setTitle(win.id, d.title)
    } catch (e) {
      if (e instanceof ApiError && e.status === 409)
        setNotice("The draft changed since you opened it. Copy your text, then reload.")
      else setNotice(e instanceof Error ? e.message : String(e))
    }
  }

  const openMarks = useMemo(() => marks.filter((m) => m.status === "open"), [marks])
  const resolvedCount = marks.length - openMarks.length

  const activeMark = marks.find((m) => m.id === activeMarkId) ?? openMarks[0] ?? marks[0]
  const selectedId = activeMark?.id
  const activeRange = activeMark ? lineRangeOf(activeMark) : null
  const selectedLine = activeRange?.start

  useEffect(() => {
    if (selectedId) setActiveMarkId(selectedId)
  }, [selectedId])

  const revealLine = useCallback(
    (line?: number) => {
      const pane = reviewBody?.parentElement
      const row = reviewBody?.querySelector(`[data-line="${line}"]`)
      if (!pane || !row) return
      const viewport = pane.getBoundingClientRect()
      const bounds = row.getBoundingClientRect()
      if (bounds.top >= viewport.top && bounds.bottom <= viewport.bottom) return
      const inset = Math.max(0, (pane.clientHeight - bounds.height) / 2)
      pane.scrollTop += bounds.top - viewport.top - inset
    },
    [reviewBody],
  )

  useLayoutEffect(() => {
    const pane = reviewBody?.parentElement
    if (!pane || !selectedLine) return
    revealLine(selectedLine)
    const observer = new ResizeObserver(() => revealLine(selectedLine))
    observer.observe(pane)
    return () => observer.disconnect()
  }, [reviewBody, selectedLine, revealLine])

  const focusMark = useCallback(
    (m: Mark) => {
      setActiveMarkId(m.id)
      revealLine(lineRangeOf(m)?.start)
    },
    [revealLine],
  )

  const stepMark = useCallback(
    (delta: 1 | -1) => {
      if (openMarks.length === 0) return
      const curIdx = openMarks.findIndex((m) => m.id === selectedId)
      const nextIdx = curIdx < 0 ? 0 : (curIdx + delta + openMarks.length) % openMarks.length
      const next = openMarks[nextIdx]
      if (next) focusMark(next)
    },
    [selectedId, focusMark, openMarks],
  )

  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const t = ev.target as HTMLElement | null
      if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.isContentEditable)) return
      if (ev.key === "j") {
        ev.preventDefault()
        stepMark(1)
      } else if (ev.key === "k") {
        ev.preventDefault()
        stepMark(-1)
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [stepMark])

  const onSelect = () => {
    const sel = window.getSelection()
    const root = reviewBody
    if (!sel || !root || sel.isCollapsed || !root.contains(sel.anchorNode)) {
      if (picked) {
        setPicked(null)
        report(mode)
      }
      return
    }
    const lineOf = (n: Node | null) => {
      let el = n instanceof Element ? n : n?.parentElement
      while (el && !el.hasAttribute("data-line")) el = el.parentElement
      return el ? Number(el.getAttribute("data-line")) : 0
    }
    const a = lineOf(sel.anchorNode)
    const b = lineOf(sel.focusNode)
    const quote = sel.toString().trim()
    if (!quote) return
    const p = { quote, start: Math.min(a, b), end: Math.max(a, b) }
    setPicked(p)
    report(mode, p)
  }

  const mark = async () => {
    if (!picked || !composing.trim()) return
    await addMark({
      ref,
      body: composing.trim(),
      quote: picked.quote,
      anchor: { lines: { start: picked.start, end: picked.end } },
    })
    setComposing("")
    setPicked(null)
    report(mode)
  }

  if (!draft) {
    return (
      <div className="p-4">
        <MessageNotice tone={notice ? "error" : "quiet"}>{notice || "Loading…"}</MessageNotice>
      </div>
    )
  }

  const lines = (draft.body ?? "").replace(/\n$/, "").split("\n")
  const markedLines = new Set<number>()
  for (const m of openMarks) {
    const l = lineRangeOf(m)
    if (l) for (let i = l.start; i <= l.end; i++) markedLines.add(i)
  }
  const fromRev = from || Math.max(1, draft.rev - 1)
  const older = revs
    .filter((r) => r.rev < draft.rev)
    .map((r) => ({ value: String(r.rev), label: `r${r.rev} · ${r.author} · ${r.summary || when(r.created)}` }))

  const markdown = !draft.lang || ["markdown", "md", "text"].includes(draft.lang)
  let fence = ""

  const documentPane = (
    <div ref={textAnchor} className="min-h-0 min-w-0 flex-1 overflow-auto bg-background">
      {mode === "read" && (
        <article className="max-w-3xl px-6 pt-5 pb-10">
          <Markdown size="document">{readable(draft.body ?? "", draft.lang)}</Markdown>
        </article>
      )}
      {mode === "review" && (
        <div ref={setReviewBody} className="max-w-3xl px-4 py-4 type-reading" onMouseUp={onSelect} onKeyUp={onSelect}>
          {lines.map((l, i) => {
            // Preserve one addressable row per source line, including fenced code.
            const marker = markdown && /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(l)
            if (marker) {
              if (!fence) fence = marker[1]
              else if (marker[1].startsWith(fence) && !marker[2].trim()) fence = ""
            }
            const heading = markdown && !fence && /^ {0,3}(#{1,6})(?:[ \t]+|$)(.*)$/.exec(l)
            const Heading = heading ? (`h${heading[1].length}` as "h1" | "h2" | "h3" | "h4" | "h5" | "h6") : null
            const lineNo = i + 1
            const isMarked = markedLines.has(lineNo)
            const isActiveLine = Boolean(activeRange && lineNo >= activeRange.start && lineNo <= activeRange.end)
            return (
              <div
                key={lineNo}
                data-line={lineNo}
                className={`flex gap-3 rounded-sm px-2 py-0.5 ${
                  isActiveLine ? "border-l-2 border-l-attention bg-accent/60" : isMarked ? "bg-attention/10" : ""
                }`}
              >
                <span className="w-7 shrink-0 text-right type-label text-muted-foreground tabular-nums select-none">
                  {lineNo}
                </span>
                {Heading && heading ? (
                  <Heading className={`min-w-0 flex-1 break-words ${Heading === "h1" ? "type-heading" : "type-title"}`}>
                    {heading[2].replace(/[ \t]+#+[ \t]*$/, "")}
                  </Heading>
                ) : (
                  <span className="min-w-0 flex-1 break-words whitespace-pre-wrap text-foreground">{l || " "}</span>
                )}
              </div>
            )
          })}
        </div>
      )}
      {mode === "edit" && (
        <TextEditor
          value={text}
          markdown={draft.lang === "markdown" || draft.lang === "text"}
          aria-label="Text"
          spellCheck={draft.lang === "markdown" || draft.lang === "text"}
          onChange={(e) => {
            setText(e.target.value)
            markDirty()
          }}
          onKeyDown={(e) => {
            if ((e.metaKey || e.ctrlKey) && e.key === "s") {
              e.preventDefault()
              void save()
            }
          }}
        />
      )}
      {mode === "compare" && (
        <div className="p-4">
          <div className="mb-3 flex flex-wrap items-center gap-2 type-label text-muted-foreground">
            <span>Revision</span>
            <Select value={String(fromRev)} onValueChange={(v) => setFrom(Number(v))} items={older}>
              <SelectTrigger size="sm" aria-label="Revision to compare">
                <SelectValue placeholder={`r${fromRev}`} />
              </SelectTrigger>
              <SelectContent>
                {older.map((o) => (
                  <SelectItem key={o.value} value={o.value}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <span>against the latest (r{draft.rev})</span>
          </div>
          <CardWell>
            <div className="type-identifier type-label leading-5">
              {draft.rev === 1 && <p className="text-muted-foreground">There is only one revision.</p>}
              {diff.map((d, i) => (
                <div
                  key={`${i}-${d.op}`}
                  className={`px-2 break-words whitespace-pre-wrap ${
                    d.op === "+"
                      ? "bg-success/15 text-foreground"
                      : d.op === "-"
                        ? "bg-destructive/10 text-muted-foreground line-through"
                        : ""
                  }`}
                >
                  <span className="text-muted-foreground select-none">{d.op} </span>
                  {d.text || " "}
                </div>
              ))}
            </div>
          </CardWell>
        </div>
      )}
    </div>
  )

  const marksMargin = (
    <MarksMargin
      narrow={narrow}
      anchor={marksAnchor}
      marks={marks}
      activeMarkId={activeMark?.id ?? ""}
      onSelectMark={focusMark}
      picked={picked}
      composing={composing}
      setComposing={setComposing}
      onMark={() => void mark()}
    />
  )

  return (
    <>
      <ViewHeader
        compact
        leading={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label="All drafts"
            icon={<Icon name="list" size={14} />}
            onClick={() => void desk.setArgs(win.id, {})}
          />
        }
        title={
          mode === "edit" ? (
            <Input
              controlSize="xs"
              className="w-56"
              value={title}
              aria-label="Title"
              onChange={(e) => {
                setTitle(e.target.value)
                markDirty()
              }}
            />
          ) : (
            draft.title
          )
        }
        summary={`${draft.lang} · r${draft.rev} · ${lines.length} lines · updated ${when(draft.updated)}`}
        viewSwitch={
          <ToggleGroup
            ref={modesAnchor}
            size="sm"
            spacing={0}
            value={[mode]}
            onValueChange={(v: string[]) => v[0] && switchMode(v[0] as Mode)}
            aria-label="Draft view mode"
          >
            {MODES.map(({ mode: m, label }) => (
              <ToggleGroupItem key={m} value={m}>
                {label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        }
        primaryAction={
          mode === "edit"
            ? {
                id: "save-draft",
                label: "Save",
                icon: <Icon name="save" size={13} />,
                disabled: !dirty,
                onSelect: () => void save(),
              }
            : undefined
        }
        trailing={
          <div className="flex items-center gap-1">
            <IconButton
              variant="chrome-icon"
              size="icon-sm"
              label={marksSidebar.open ? "Hide marks margin" : "Show marks margin"}
              icon={<Icon name="panel-right" size={14} />}
              onClick={marksSidebar.toggle}
            />
            <IconButton
              variant="chrome-icon"
              size="icon-sm"
              label="Open draft in new window"
              icon={<Icon name="external-link" size={14} />}
              onClick={() =>
                void desk.open("drafts", {
                  key: `${draft.id}:${Date.now()}`,
                  title: title || draft.title,
                  args: { id: draft.id },
                })
              }
            />
            <ObjectActionsMenu
              object={{
                kind: "drafts.draft",
                id: draft.id,
                title: title || draft.title,
                subtitle: `${draft.lang} · r${draft.rev}`,
                body: text,
              }}
            />
          </div>
        }
      />

      {notice && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-warning/10 px-3 py-1.5">
          <MessageNotice>{notice}</MessageNotice>
          <Button variant="outline" size="xs" onClick={() => void load()}>
            Reload
          </Button>
        </div>
      )}

      {narrow ? (
        <div className="flex min-h-0 flex-1 flex-col">
          {documentPane}
          {marksSidebar.open && <div className="h-2/5 min-h-0 border-t border-border">{marksMargin}</div>}
        </div>
      ) : (
        <SidebarLayout
          side="right"
          width="peek"
          open={marksSidebar.open}
          onOpenChange={marksSidebar.setOpen}
          sizePx={marksSidebar.sizePx}
          onSizeChange={marksSidebar.setSizePx}
          sidebarTitle="Marks"
          collapsedHandle={false}
          narrow="overlay"
          narrowBelow={0}
          className="min-h-0 flex-1"
          sidebar={marksMargin}
        >
          {documentPane}
        </SidebarLayout>
      )}

      {/* Pinned bottom review action bar (04-drafts-review, G5) */}
      <FootLine variant="action-bar">
        <FootLineCounts>
          {openMarks.length > 0 ? (
            <Badge size="xs" tone="attention" variant="outline">
              {openMarks.length} open
            </Badge>
          ) : (
            <span>0 open</span>
          )}
          <span>{resolvedCount} resolved</span>
        </FootLineCounts>
        <FootLineActions>
          {openMarks.length > 0 && (
            <>
              <IconButton
                variant="chrome-icon"
                size="icon-xs"
                label="Previous open mark (K)"
                icon={<Icon name="arrow-up" size={12} />}
                onClick={() => stepMark(-1)}
              />
              <Button size="xs" variant="outline" onClick={() => stepMark(1)}>
                Next open mark
                <Icon name="arrow-down" size={12} />
                <Kbd size="xs">J</Kbd>
              </Button>
            </>
          )}
        </FootLineActions>
      </FootLine>
    </>
  )
}

function MarksMargin({
  narrow,
  anchor,
  marks,
  activeMarkId,
  onSelectMark,
  picked,
  composing,
  setComposing,
  onMark,
}: {
  narrow: boolean
  anchor?: (el: HTMLElement | null) => void
  marks: Mark[]
  activeMarkId: string
  onSelectMark: (m: Mark) => void
  picked: { quote: string; start: number; end: number } | null
  composing: string
  setComposing: (s: string) => void
  onMark: () => void
}) {
  const [showDone, setShowDone] = useState(true)
  const id = useId()
  const openCount = marks.filter((m) => m.status === "open").length
  const resolvedCount = marks.length - openCount
  const list = marks.filter((m) => showDone || m.status === "open")

  return (
    <Sidebar surface="peek" label="Marks margin">
      <SidebarPeekHeader
        ref={anchor}
        title={`${openCount} open ${openCount === 1 ? "mark" : "marks"}`}
        meta={resolvedCount ? `${resolvedCount} resolved` : undefined}
        actions={
          <Field orientation="horizontal" className="w-auto">
            <Checkbox id={`${id}-done`} checked={showDone} onCheckedChange={(on) => setShowDone(on === true)} />
            <FieldLabel htmlFor={`${id}-done`}>Resolved</FieldLabel>
          </Field>
        }
      />

      <SidebarBody flush>
        <div className="flex flex-col gap-3 px-4 pb-4">
          {picked && (
            <Card size="sm">
              <CardContent className="flex flex-col gap-2">
                <CardWell compact>
                  <span className="line-clamp-2 type-label text-muted-foreground">
                    Lines {picked.start}
                    {picked.end !== picked.start ? `–${picked.end}` : ""}: “{picked.quote}”
                  </span>
                </CardWell>
                <Textarea
                  placeholder="A comment, a question, a change to make"
                  aria-label="Mark"
                  rows={3}
                  value={composing}
                  onChange={(e) => setComposing(e.target.value)}
                  onKeyDown={(e) => {
                    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") onMark()
                  }}
                />
                <div className="flex items-center justify-between gap-2">
                  <span className="type-label text-muted-foreground">
                    <Kbd size="xs">⌘↵</Kbd> to add
                  </span>
                  <Button size="xs" disabled={!composing.trim()} onClick={onMark}>
                    <Icon name="message-square-plus" size={12} />
                    Add mark
                  </Button>
                </div>
              </CardContent>
            </Card>
          )}

          {!picked && list.length === 0 && (
            <p className="type-label text-muted-foreground">
              Select a passage in Review to mark it. The agent sees your marks and answers them.
            </p>
          )}

          {/* Compact marks index (04-drafts-review, G8) */}
          {narrow && list.length > 0 && (
            <Select
              value={list.some((m) => m.id === activeMarkId) ? activeMarkId : null}
              items={list.map((m) => ({ value: m.id, label: m.body }))}
              onValueChange={(id) => {
                const mark = list.find((m) => m.id === id)
                if (mark) onSelectMark(mark)
              }}
            >
              <SelectTrigger size="sm" aria-label="Review mark" className="w-full">
                <SelectValue placeholder="Choose a mark" />
              </SelectTrigger>
              <SelectContent>
                {list.map((m) => (
                  <SelectItem key={m.id} value={m.id}>
                    {lineRangeOf(m) ? `Line ${lineRangeOf(m)?.start} · ` : ""}
                    {m.body}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
          {!narrow && list.length > 0 && (
            <div className="flex flex-col gap-0.5 border-b border-border pb-2">
              {list.map((m) => {
                const range = lineRangeOf(m)
                const isSelected = m.id === activeMarkId
                return (
                  <Item
                    key={m.id}
                    size="dense"
                    selected={isSelected}
                    as="button"
                    type="button"
                    onClick={() => onSelectMark(m)}
                  >
                    {range && (
                      <span className="w-6 shrink-0 type-label text-muted-foreground tabular-nums">{range.start}</span>
                    )}
                    <ItemContent className="min-w-0">
                      <ItemTitle className="truncate">{m.body}</ItemTitle>
                    </ItemContent>
                    <ItemTrailing>
                      {m.status === "resolved" ? (
                        <span className="text-success">Resolved</span>
                      ) : (
                        <span className="inline-flex items-center gap-1 text-attention">
                          <Badge bare size="xs" tone="attention" aria-hidden="true" />
                          Open
                        </span>
                      )}
                    </ItemTrailing>
                  </Item>
                )
              })}
            </div>
          )}

          {/* Mark cards */}
          <div className="flex flex-col gap-2.5">
            {(narrow ? list.filter((m) => m.id === activeMarkId) : list).map((m) => (
              <MarkCard key={m.id} mark={m} selected={m.id === activeMarkId} onSelect={() => onSelectMark(m)} />
            ))}
          </div>
        </div>
      </SidebarBody>
    </Sidebar>
  )
}

function MarkCard({ mark, selected, onSelect }: { mark: Mark; selected: boolean; onSelect: () => void }) {
  const [reply, setReply] = useState("")
  const [replyOpen, setReplyOpen] = useState(false)
  const range = lineRangeOf(mark)
  const send = async () => {
    if (!reply.trim()) return
    await replyMark(mark.id, reply.trim())
    setReply("")
    setReplyOpen(false)
  }

  return (
    <Card
      size="sm"
      selected={selected}
      className={mark.status === "resolved" ? "opacity-60" : undefined}
      onClick={onSelect}
    >
      <CardHeader className="grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2">
        <CardLead size="sm" tone="neutral">
          <Icon name="bot" size={13} />
        </CardLead>
        <div className="min-w-0">
          <CardTitle className="truncate">{mark.author}</CardTitle>
          <div className="type-label text-muted-foreground tabular-nums">
            {range ? `line ${range.start}` : "document"}
          </div>
        </div>
        {mark.status === "open" ? (
          <Badge size="xs" tone="attention" variant="outline">
            <Badge bare size="xs" tone="attention" aria-hidden="true" />
            Open
          </Badge>
        ) : (
          <Badge size="xs" tone="success" variant="outline">
            Resolved
          </Badge>
        )}
      </CardHeader>

      <CardContent className="flex flex-col gap-2">
        {mark.quote && (
          <CardWell compact>
            <span className="line-clamp-2 type-label text-muted-foreground">{mark.quote}</span>
          </CardWell>
        )}
        <div className="type-body text-foreground">
          <Markdown>{mark.body}</Markdown>
        </div>
        {mark.replies?.map((r) => (
          <div key={`${r.created}-${r.author}-${r.body.slice(0, 16)}`} className="border-l border-border pl-2.5">
            <span className="type-label text-foreground">{r.author}</span>
            <Markdown>{r.body}</Markdown>
          </div>
        ))}
        {replyOpen && mark.status === "open" && (
          <div className="flex items-center gap-1.5 pt-1" onClick={(e) => e.stopPropagation()}>
            <Input
              controlSize="xs"
              className="min-w-0 flex-1"
              placeholder="Write a reply…"
              aria-label="Reply"
              value={reply}
              onChange={(e) => setReply(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") void send()
              }}
            />
            <Button size="xs" disabled={!reply.trim()} onClick={() => void send()}>
              Send
            </Button>
          </div>
        )}
      </CardContent>

      {mark.status === "open" && (
        <CardFooter className="gap-1.5 py-1.5" onClick={(e) => e.stopPropagation()}>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              onSelect()
              setReplyOpen((v) => !v)
            }}
          >
            Reply
          </Button>
          <Button size="xs" variant="ghost" onClick={() => void resolveMark(mark.id)}>
            Resolve
          </Button>
        </CardFooter>
      )}
    </Card>
  )
}

export default {
  saveAs: {
    id: "send.drafts",
    label: "Create Draft from object",
    icon: "file-pen",
    when: (obj) => !obj.meta?.selection,
    async save(obj, ref, ctx) {
      const title = obj.title || obj.id
      await ctx.runCommand("drafts.new", {
        title,
        body: `# ${title}\n\nSource: ${ref}\n\n${obj.body || obj.subtitle || ""}\n`,
      })
    },
  },
  views: { "drafts/main": DraftsView },
} satisfies ModuleWeb
