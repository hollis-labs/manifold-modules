/**
 * Notes: the list of notes on the left, the note in the middle (read, as rendered Markdown with
 * an outline of its headings; or its Markdown; or both side by side), and the marks on it on the
 * right; a narrow window stacks them. A note opens to be read and Edit turns it to its Markdown,
 * as in Basalisk. The text is saved as you write; every save names the revision it started from,
 * so a change the agent made meanwhile is never lost.
 *
 * Moving between the list, reading and editing keeps your place: the Markdown stays mounted, so
 * its draft, selection, scroll and undo history survive a round trip through Read; "/" finds,
 * "e" edits and Escape steps back out, each to where you were.
 */
import {
  ApiError,
  addMark,
  Icon,
  type Mark,
  type ModuleWeb,
  replyMark,
  resolveMark,
  SystemInstancePane,
  type SystemInstanceTarget,
  useEvent,
  useMarks,
  useSetting,
  type ViewProps,
  WindowStage,
} from "@hollis-labs/surface-page/sdk"
import {
  type ComponentProps,
  type FormEvent,
  type MutableRefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react"
import { Button } from "@/components/ui/button"
import { Card, CardAction, CardContent, CardDescription, CardHeader } from "@/components/ui/card"
import {
  Dialog,
  DialogClose,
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
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { FootLine } from "@/components/ui/foot-line"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { NavigationRow } from "@/components/ui/item"
import { Markdown, type MarkdownHeading } from "@/components/ui/markdown"
import {
  Sidebar,
  SidebarBody,
  SidebarFooter,
  SidebarGroupLabel,
  SidebarHeader,
  SidebarLayout,
  SidebarToggle,
} from "@/components/ui/sidebar"
import { TextEditor } from "@/components/ui/text-editor"
import { Textarea } from "@/components/ui/textarea"
import { Toggle } from "@/components/ui/toggle"
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip"
import { ViewHeader } from "@/components/ui/view-header"
import "./notes.css"
import { FILE, noteMarkdown, WIKI } from "./rich"
import { dragNote, NoteDestinations, noteRef, type Route, RoutePreview } from "./routing"

interface Note {
  path: string
  title: string
  text?: string
  rev?: string
  modified: string
}
interface Loaded {
  note: Note
  backlinks: Note[]
  /** [[name]] as written, to the path it leads to. A name that is not here has no note yet. */
  links: Record<string, string>
}
interface Hit {
  path: string
  title: string
  line: number
  text: string
}
type LayoutMode = "split" | "edit" | "preview"

/**
 * What a window remembers about each note it has shown, so that going to the list and back (which
 * unmounts a narrow window's note) or through Read and Edit puts you where you were.
 */
interface Place {
  layout?: LayoutMode
  defaultLayout?: LayoutMode
  /** The Markdown's selection and scroll, and the reader's scroll. */
  selection?: [number, number]
  editScroll?: number
  readScroll?: number
  /** Which of the two last had focus. */
  focus?: "editor" | "reader"
  /** Words not yet saved when the note was left (to another note), and the revision they began from. */
  draft?: { text: string; rev: string }
  /** The save that leaving started, so coming straight back reads what it wrote. */
  saving?: Promise<void>
}
type Places = MutableRefObject<Map<string, Place>>

/** True when a key goes to something the owner is typing into. */
const typing = (t: EventTarget | null) =>
  t instanceof HTMLElement && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))
/** True inside a dialog, whose own keys are not the note's. */
const inDialog = (t: EventTarget | null) => t instanceof HTMLElement && !!t.closest('[role="dialog"]')

/**
 * Give focus to an element once nothing makes it inert. The window behind a closing dialog is
 * inert for a frame or two, and some dialogs hand focus back after we do, so look once more.
 */
function focusWhenFree(pick: () => HTMLElement | null | undefined) {
  let frames = 0
  const go = () => {
    const el = pick()
    if (el?.closest("[inert]") && frames++ < 15) return void window.requestAnimationFrame(go)
    el?.focus({ preventScroll: true })
    window.setTimeout(() => {
      const now = document.activeElement
      if (el?.isConnected && (!now || now === document.body)) el.focus({ preventScroll: true })
    }, 150)
  }
  window.requestAnimationFrame(go)
}

/** One quiet line under the header for a state that needs the owner: what happened and what to do. */
function Notice({ tone, children, ...props }: { tone: "warning" | "danger" | "info" } & ComponentProps<"div">) {
  const color =
    tone === "warning"
      ? "bg-warning/10 text-warning"
      : tone === "danger"
        ? "bg-destructive/10 text-destructive"
        : "bg-muted text-muted-foreground"
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-2 px-3 py-1 type-label ${color}`} {...props}>
      {children}
    </div>
  )
}

type FileAction = (from: HTMLElement) => void
interface FileActions {
  rename: FileAction
  remove: FileAction
}

function NoteMenu({
  label,
  narrow,
  onOpen,
  rename,
  remove,
  route,
}: FileActions & {
  label: string
  narrow: boolean
  onOpen: () => void
  route: FileAction
}) {
  const trigger = useRef<HTMLButtonElement>(null)
  const run = (act: FileAction) => {
    if (trigger.current) act(trigger.current)
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="chrome-icon"
            size={narrow ? "icon-lg" : "icon-sm"}
            aria-label={label}
            data-note-menu=""
            title={label}
          >
            <Icon name="ellipsis" />
          </Button>
        }
      />
      <DropdownMenuContent align="end">
        <DropdownMenuItem onClick={onOpen}>
          <Icon name="external-link" /> Open note in new window
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => run(rename)}>
          <Icon name="pencil-line" /> Rename…
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => run(route)}>
          <Icon name="route" /> Route…
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        <DropdownMenuItem variant="destructive" onClick={() => run(remove)}>
          <Icon name="trash" /> Delete…
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

/** The menu and the link are siblings. Only the link navigates or starts a drag. */
function NoteRow({
  note,
  match,
  narrow,
  duplicate,
  on,
  held,
  onOpen,
  files,
  onRoute,
}: {
  note: Pick<Note, "path" | "title">
  match?: Hit
  narrow: boolean
  duplicate: boolean
  on: boolean
  held: boolean
  onOpen: (newWindow?: boolean) => void
  files: FileActions
  onRoute: (route: Route) => void
}) {
  const { title, path } = note
  const row = useRef<HTMLAnchorElement>(null)
  const [dragging, setDragging] = useState(false)
  const folder = path.slice(0, Math.max(0, path.lastIndexOf("/")))
  const stem = path.slice(path.lastIndexOf("/") + 1).replace(/\.md$/i, "")
  const hint = duplicate && stem !== title ? [stem, folder].filter(Boolean).join(" · ") : folder
  const context = match ? `L${match.line} · ${duplicate && hint ? hint : match.text}` : hint
  const about = match ? `${path}:${match.line}\n${match.text}` : path
  const ref = noteRef(path, title)
  useEffect(() => {
    const el = row.current
    if (!on || !el || match) return
    const box = el.closest('[data-slot="sidebar-body"]')?.getBoundingClientRect()
    const at = el.getBoundingClientRect()
    if (box && at.top >= box.top && at.bottom <= box.bottom) return
    el.scrollIntoView({ block: "center" })
  }, [on, match])
  return (
    <div data-library-row="" className="min-w-0 shrink-0">
      <NavigationRow
        selected={on}
        lead={<Icon name={on ? "file-text" : "file"} size={15} />}
        detail={context}
        meta={held && <span className="text-warning">Draft</span>}
        actions={
          <>
            <NoteDestinations
              note={ref}
              dragging={dragging}
              onChoose={(target) => {
                if (row.current) onRoute({ note: ref, from: row.current, target })
              }}
            />
            <NoteMenu
              narrow={narrow}
              label={`Actions for ${path}`}
              onOpen={() => onOpen(true)}
              {...files}
              route={(from) => onRoute({ note: ref, from })}
            />
          </>
        }
        ref={row}
        data-note-row=""
        title={`${title}\n${about}`}
        href={`#note:${encodeURIComponent(path)}`}
        draggable
        onDragStart={(event) => {
          dragNote(event.dataTransfer, ref)
          setDragging(true)
        }}
        onDragEnd={(event) => {
          setDragging(false)
          if (event.dataTransfer.dropEffect === "none") row.current?.focus({ preventScroll: true })
        }}
        onKeyDown={(event) => {
          if ((event.key === "F10" && event.shiftKey) || event.key === "ContextMenu") {
            event.preventDefault()
            event.currentTarget
              .closest("[data-library-row]")
              ?.querySelector<HTMLButtonElement>("[data-note-menu]")
              ?.click()
          }
        }}
        onClick={(e) => {
          e.preventDefault()
          onOpen(e.metaKey || e.ctrlKey || e.shiftKey)
        }}
      >
        <span className="min-w-0 flex-1 truncate">{title}</span>
      </NavigationRow>
    </div>
  )
}

/** What a question dialog asks for: one line (a name) or a few (a note). */
interface Question {
  title: string
  about?: string
  initial: string
  placeholder?: string
  confirmLabel: string
  multiline?: boolean
  answer: (text: string) => void
}

function AskForm({ q, onClose }: { q: Question; onClose: () => void }) {
  const [text, setText] = useState(q.initial)
  const submit = (e?: FormEvent) => {
    e?.preventDefault()
    const t = text.trim()
    if (!t) return
    onClose()
    q.answer(t)
  }
  return (
    <form className="grid gap-4" onSubmit={submit}>
      <DialogHeader>
        <DialogTitle>{q.title}</DialogTitle>
        {q.about && <DialogDescription>{q.about}</DialogDescription>}
      </DialogHeader>
      {q.multiline ? (
        <Textarea
          autoFocus
          aria-label={q.title}
          placeholder={q.placeholder}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            // Enter keeps the note, as it did in a one-line box; Shift+Enter starts a new line.
            if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) submit(e)
          }}
        />
      ) : (
        <Input
          autoFocus
          aria-label={q.title}
          placeholder={q.placeholder}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onFocus={(e) => e.target.select()}
        />
      )}
      <DialogFooter>
        <DialogClose render={<Button type="button" variant="outline" />}>Cancel</DialogClose>
        <Button type="submit" disabled={!text.trim()}>
          {q.confirmLabel}
        </Button>
      </DialogFooter>
    </form>
  )
}

/** A small dialog that asks for a line or a few of text. */
function Ask({ q, onClose, onClosed }: { q: Question | null; onClose: () => void; onClosed?: () => void }) {
  // The last question stays drawn while the dialog closes.
  const last = useRef<Question | null>(q)
  if (q) last.current = q
  const shown = q ?? last.current
  return (
    <Dialog
      open={!!q}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
      onOpenChangeComplete={(open) => {
        if (!open) onClosed?.()
      }}
    >
      <DialogContent showCloseButton={false}>{shown && <AskForm q={shown} onClose={onClose} />}</DialogContent>
    </Dialog>
  )
}

function Notes({ win, desk, api }: ViewProps) {
  const [notes, setNotes] = useState<Note[]>([])
  const [folder, setFolder] = useState("")
  const [query, setQuery] = useState("")
  /** The lines the search found, and the words they were found for. */
  const [hits, setHits] = useState<{ q: string; list: Hit[] } | null>(null)
  const [error, setError] = useState("")
  // Not loaded yet (so "no notes" is not claimed early), failed to load, or a note that could not be made.
  const [listed, setListed] = useState(false)
  const [listError, setListError] = useState("")
  const [createError, setCreateError] = useState("")
  const [fileError, setFileError] = useState("")
  const making = useRef(false)
  const listBody = useRef<HTMLDivElement>(null)
  /** Where the list was scrolled before a query narrowed it, so clearing puts it back. */
  const listScroll = useRef<number | null>(null)
  const path = typeof win.args.path === "string" ? win.args.path : ""

  const frame = useRef<HTMLDivElement>(null)
  const [narrow, setNarrow] = useState(false)
  const [browse, setBrowse] = useState(!path)
  const [libraryOpen, setLibraryOpen] = useState(true)
  const search = useRef<HTMLInputElement>(null)
  const places: Places = useRef(new Map())
  // The window is dirty while the open note has unsaved words and also while a note that was left holds
  // some (a save that failed) or is still being saved: closing then asks first.
  const [editorDirty, setEditorDirty] = useState(false)
  const [held, setHeld] = useState(new Set<string>())
  const refreshHeld = useCallback(() => {
    setHeld(new Set([...places.current].filter(([, p]) => p.draft || p.saving).map(([path]) => path)))
  }, [])
  useEffect(() => {
    desk.setDirty(win.id, editorDirty || held.size > 0)
  }, [desk, win.id, editorDirty, held])
  // Finding takes the keys at once: with no note open, on "/", and on the way back to the list.
  const wantSearch = useRef(!path)
  // Where focus was when finding began; Escape goes back to it.
  const cameFrom = useRef<HTMLElement | null>(null)
  useEffect(() => {
    const el = frame.current
    if (!el) return
    // 640 CSS px at the normal text size, and wider as the text is scaled up: a library column made
    // for 13px text does not fit beside a note at 200% text.
    const measure = () => {
      const scale = Number.parseFloat(getComputedStyle(document.documentElement).fontSize) / 16 || 1
      setNarrow(el.clientWidth < 640 * Math.max(1, scale))
    }
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    window.addEventListener("resize", measure)
    return () => {
      observer.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [])

  // With the note gone (deleted, closed) the next thing to do is find another.
  useEffect(() => {
    if (!path) wantSearch.current = true
  }, [path])
  useEffect(() => {
    if (!wantSearch.current || !search.current) return
    wantSearch.current = false
    search.current.focus()
    search.current.select()
  })

  const loadList = useCallback(() => {
    api
      .get<{ notes: Note[]; folder: string }>("notes")
      .then((r) => {
        setNotes(r.notes)
        setFolder(r.folder)
        setListed(true)
        setListError("")
      })
      .catch((e: Error) => setListError(e.message))
  }, [api])
  useEffect(loadList, [loadList])
  useEvent("notes.changed", loadList)

  // A window opened from Files carries a place and a path; ask where that is in the notes folder.
  useEffect(() => {
    const { place, path: p } = win.args as { place?: string; path?: string }
    if (!place || !p) return
    api
      .post<{ path: string }>("locate", { place, path: p })
      .then((r) => desk.setArgs(win.id, { path: r.path }))
      .catch((e: Error) => {
        setError(e.message)
        void desk.setArgs(win.id, {})
      })
  }, [api, desk, win.id, win.args])

  useEffect(() => {
    const q = query.trim()
    if (q.length < 2) {
      setHits(null)
      return
    }
    // Only the latest query's answer is kept; an older one arriving late is dropped.
    let live = true
    const t = window.setTimeout(() => {
      api
        .get<Hit[]>(`search?q=${encodeURIComponent(q)}`)
        .then((list) => live && setHits({ q, list }))
        .catch(() => live && setHits({ q, list: [] }))
    }, 180)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [api, query])

  const open = useCallback(
    (p: string, newWindow = false) => {
      setFileError("")
      if (newWindow) {
        const label = p.replace(/\.md$/i, "").split("/").pop() || p
        void desk.open("notes", { key: `notes:${p}:${Date.now()}`, title: label, args: { path: p } })
        return
      }
      setBrowse(false)
      void desk.setArgs(win.id, { path: p })
    },
    [desk, win.id],
  )
  /** A note just made opens for writing. */
  const openNew = useCallback(
    (p: string) => {
      setBrowse(false)
      void desk.setArgs(win.id, { path: p, fresh: true })
    },
    [desk, win.id],
  )

  const create = async (name?: string) => {
    // One at a time: a double click or a held Enter makes one note, not two.
    if (making.current) return
    const title =
      (name ?? query).trim() || `Untitled ${new Date().toISOString().slice(0, 16).replace("T", " ").replace(":", "")}`
    making.current = true
    setCreateError("")
    try {
      const n = await api.post<Note>("notes", { path: title, text: `# ${title.split("/").pop()}\n\n` })
      setQuery("")
      openNew(n.path)
    } catch (e) {
      // A name that is already a note opens that note (nothing is overwritten); anything else says why.
      const mine = `${title.replace(/^\/+/, "").replace(/\.md$/i, "")}.md`.toLowerCase()
      const existing =
        e instanceof ApiError && e.status === 409 ? notes.find((n) => n.path.toLowerCase() === mine) : undefined
      if (existing) {
        setQuery("")
        open(existing.path)
      } else setCreateError((e as Error).message)
    } finally {
      making.current = false
    }
  }

  /** The search box's words. Narrowing the list remembers where it was scrolled; clearing returns there. */
  const changeQuery = (next: string) => {
    if (query === "" && next !== "" && listBody.current) listScroll.current = listBody.current.scrollTop
    setCreateError("")
    setQuery(next)
  }
  const cleared = query === ""
  useLayoutEffect(() => {
    if (!cleared || listScroll.current === null || !listBody.current) return
    listBody.current.scrollTop = listScroll.current
    listScroll.current = null
  }, [cleared])

  const shown = useMemo(() => {
    const q = query.trim().toLowerCase()
    if (!q) return notes
    return notes.filter((n) => n.path.toLowerCase().includes(q) || n.title.toLowerCase().includes(q))
  }, [notes, query])

  /** Put focus back in the note: where it last was (the Markdown or the reading), else the reading. */
  const focusNote = useCallback(() => {
    const want = places.current.get(path)?.focus ?? "reader"
    const pick = (k: string) => frame.current?.querySelector<HTMLElement>(`[data-note-focus="${k}"]`)
    const el = [pick(want), pick(want === "editor" ? "reader" : "editor")].find((e) => e && e.offsetParent !== null)
    el?.focus({ preventScroll: true })
  }, [path])
  /** Start finding: the list shows, the search takes focus now, and Escape knows the way back. */
  const findNote = useCallback(() => {
    const here = document.activeElement
    cameFrom.current = here instanceof HTMLElement && here !== search.current ? here : null
    wantSearch.current = true
    if (narrow) setBrowse(true)
    else setLibraryOpen(true)
    // The list may already be showing: its search is there to take focus after this render.
    search.current?.focus()
    search.current?.select()
  }, [narrow])
  /** Escape from the list: back to where finding began, or to the note. */
  const leaveFind = () => {
    const back = cameFrom.current
    cameFrom.current = null
    if (narrow && path) setBrowse(false)
    window.requestAnimationFrame(() => {
      if (back?.isConnected && back.offsetParent !== null) back.focus({ preventScroll: true })
      else if (path) focusNote()
    })
  }
  const rows = () => [...(frame.current?.querySelectorAll<HTMLElement>("[data-note-row]") ?? [])]

  const q = query.trim()
  // The text search answers a moment after the words; until it does, Enter waits instead of making
  // a note the search was about to find. The last answer stays on screen meanwhile (no flicker).
  const pending = q.length >= 2 && hits?.q !== q
  const found = hits?.list ?? []
  const exact = notes.some(
    (n) => n.title.toLowerCase() === q.toLowerCase() || n.path.replace(/\.md$/i, "").toLowerCase() === q.toLowerCase(),
  )
  /** What Enter does in the search: open the one note, go to lines found in the text, or make the note. */
  const submit = () => {
    if (shown.length === 1) open(shown[0].path)
    else if (shown.length === 0) {
      // Words in the text go to those lines; only when nothing at all matches is a note made.
      if (found.length > 0) rows()[0]?.focus()
      else void create()
    }
  }
  const enterFor = useRef<string | null>(null)
  useEffect(() => {
    if (enterFor.current === null) return
    if (enterFor.current !== q) enterFor.current = null
    else if (!pending) {
      enterFor.current = null
      submit()
    }
  })
  // Nothing matches: the way to make the note sits right under the search. Otherwise it ends the list.
  const none = listed && shown.length === 0 && found.length === 0
  const createRow = q && !exact && (
    <Button
      data-note-row=""
      variant="ghost"
      size="sm"
      className="justify-start"
      title={`Start a note called ${q}`}
      onClick={() => void create()}
    >
      <Icon name="plus" />
      <span className="truncate">Create “{q}”</span>
    </Button>
  )
  const [route, setRoute] = useState<Route | null>(null)
  const [question, setQuestion] = useState<Question | null>(null)
  const askedFrom = useRef<HTMLElement | null>(null)
  const activeFiles = useRef<FileActions | null>(null)
  // An active note must go through the editor's save and conflict handling. A held
  // draft belongs to its old path, so never move or delete it from under the editor.
  const fileActions = (note: Pick<Note, "path" | "title">): FileActions => {
    const p = note.path
    const canChange = () => {
      setFileError("")
      const place = places.current.get(p)
      if (!place?.saving && !place?.draft) return true
      setFileError(`Open “${note.title}” and save its draft first.`)
      return false
    }
    return {
      rename: (from) => {
        if (p === path) return activeFiles.current?.rename(from)
        if (!canChange()) return
        askedFrom.current = from
        setQuestion({
          title: "Rename the note",
          about: "A name, or a path like folder/name.",
          initial: p.replace(/\.md$/, ""),
          confirmLabel: "Rename",
          answer: async (to) => {
            if (to === p.replace(/\.md$/, "") || !canChange()) return
            try {
              const n = await api.post<Note>("rename", { from: p, to })
              const place = places.current.get(p)
              if (place) places.current.set(n.path, place)
              if (n.path !== p) places.current.delete(p)
              search.current?.focus()
            } catch (e) {
              setFileError((e as Error).message)
            }
          },
        })
      },
      remove: async (from) => {
        if (p === path) return activeFiles.current?.remove(from)
        if (!canChange()) return
        const yes = await desk.confirm({
          title: `Delete “${note.title}”?`,
          message: `${p} goes to the notes folder's trash.`,
          confirmLabel: "Delete",
          danger: true,
        })
        if (!yes || !canChange()) return focusWhenFree(() => from)
        try {
          await api.del(`note?path=${encodeURIComponent(p)}`)
          places.current.delete(p)
          focusWhenFree(() => search.current)
        } catch (e) {
          setFileError(`Not deleted: ${(e as Error).message}`)
          focusWhenFree(() => from)
        }
      },
    }
  }
  const duplicates = useMemo(() => {
    const seen = new Set<string>()
    const repeated = new Set<string>()
    for (const { title } of notes) {
      if (seen.has(title)) repeated.add(title)
      seen.add(title)
    }
    return repeated
  }, [notes])
  const renderRow = (note: Note | Hit, match?: Hit) => (
    <NoteRow
      narrow={narrow}
      duplicate={duplicates.has(note.title)}
      key={match ? `match:${match.path}:${match.line}` : note.path}
      note={note}
      match={match}
      on={note.path === path}
      held={held.has(note.path)}
      files={fileActions(note)}
      onOpen={(newWin) => open(note.path, newWin)}
      onRoute={setRoute}
    />
  )
  const library = (
    <Sidebar label="Note library">
      <SidebarHeader>
        <div className="min-w-0 flex-1 py-2">
          <InputGroup>
            <InputGroupInput
              ref={search}
              placeholder="Find or name a new note…"
              aria-label="Find or name a new note"
              aria-keyshortcuts="/"
              value={query}
              onChange={(e) => changeQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  // Pressed before the text search has answered: do it the moment it does.
                  if (pending) enterFor.current = q
                  else submit()
                } else if (e.key === "ArrowDown" && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  // From the box into the list, on the current note if it is there.
                  const all = rows()
                  ;(all.find((r) => r.getAttribute("aria-current")) ?? all[0])?.focus()
                } else if (e.key === "Escape") {
                  // One layer at a time: the words first, then the search itself.
                  e.preventDefault()
                  e.stopPropagation()
                  if (query) changeQuery("")
                  else leaveFind()
                }
              }}
            />
            <InputGroupAddon align="inline-end">
              <InputGroupButton size="icon-xs" title="New note" aria-label="New note" onClick={() => void create()}>
                <Icon name="plus" />
              </InputGroupButton>
            </InputGroupAddon>
          </InputGroup>
          {fileError && (
            <Notice tone="danger" role="alert">
              {fileError}
              <Button variant="ghost" size="sm" onClick={() => setFileError("")}>
                Dismiss
              </Button>
            </Notice>
          )}
          {createError && (
            <p role="alert" className="px-1 pt-1.5 type-label text-destructive">
              {createError}
            </p>
          )}
        </div>
      </SidebarHeader>
      <SidebarBody
        ref={listBody}
        aria-busy={pending || undefined}
        className="gap-0"
        onKeyDown={(e) => {
          const all = rows()
          const at = all.indexOf(document.activeElement as HTMLElement)
          if (at < 0 || e.metaKey || e.ctrlKey || e.altKey) return
          if (e.key === "ArrowDown") all[Math.min(at + 1, all.length - 1)]?.focus()
          else if (e.key === "ArrowUp") (at === 0 ? search.current : all[at - 1])?.focus()
          else if (e.key === "Home") all[0]?.focus()
          else if (e.key === "End") all[all.length - 1]?.focus()
          else if (e.key === "Escape") leaveFind()
          else return
          e.preventDefault()
          e.stopPropagation()
        }}
      >
        <span className="sr-only" role="status">
          {pending ? "Searching" : q ? `${shown.length} notes match, ${found.length} lines in the text` : ""}
        </span>
        {!listed && !listError && <p className="px-2.5 py-3.5 text-muted-foreground">Loading notes…</p>}
        {!listed && listError && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>The notes could not be listed</EmptyTitle>
              <p className="text-destructive">{listError}</p>
            </EmptyHeader>
            <EmptyContent>
              <Button variant="outline" size="sm" onClick={loadList}>
                Try again
              </Button>
            </EmptyContent>
          </Empty>
        )}
        {none && createRow}
        {shown.map((n) => renderRow(n))}
        {found.length > 0 && <SidebarGroupLabel>In the text</SidebarGroupLabel>}
        {found.map((h) => renderRow(h, h))}
        {none && (
          <Empty>
            <EmptyHeader>
              <EmptyTitle>{q ? (pending ? "Looking…" : `No note matches “${q}”`) : "No notes yet"}</EmptyTitle>
              <EmptyDescription>
                {q
                  ? pending
                    ? "Searching the text of your notes."
                    : "Nothing has these words. Press Enter, or choose Create, to start a note with this name."
                  : "Type a name above, or start one here."}
              </EmptyDescription>
            </EmptyHeader>
            {!q && (
              <EmptyContent>
                <Button variant="outline" size="sm" onClick={() => void create()}>
                  <Icon name="plus" />
                  New note
                </Button>
              </EmptyContent>
            )}
          </Empty>
        )}
        {!none && createRow}
      </SidebarBody>
      <SidebarFooter>
        <FootLine>
          <span className="truncate type-identifier" title={folder}>
            {folder}
          </span>
        </FootLine>
      </SidebarFooter>
    </Sidebar>
  )
  // A narrow window finds in a layer over the note, which stays mounted beneath it: its draft,
  // caret, scroll and undo are exactly as they were when the list is left.
  const listOver = narrow && (!path || browse)

  return (
    <div
      ref={frame}
      className="@container/notes relative h-full min-h-0 bg-background type-body"
      onKeyDown={(e) => {
        if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return
        if (typing(e.target) || inDialog(e.target)) return
        e.preventDefault()
        findNote()
      }}
    >
      <div className="flex h-full min-h-0 flex-col" inert={listOver}>
        {/* A narrow window's way back to the list. The layout below always draws the same tree (it is
            told never to switch to its own narrow mode), so the note is not remounted, and loses
            neither its undo history nor its focus, when the window crosses the narrow width. */}
        {narrow && path && (
          <div className="flex shrink-0 items-center gap-2 border-b border-border bg-card px-2.5 py-1.5">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => {
                wantSearch.current = true
                setBrowse(true)
              }}
            >
              <Icon name="arrow-left" />
              All notes
            </Button>
          </div>
        )}
        <div className="min-h-0 flex-1">
          <SidebarLayout
            width="md"
            narrowBelow={0}
            sidebarTitle="Notes"
            open={narrow ? false : libraryOpen}
            onOpenChange={(open) => {
              if (!narrow) return setLibraryOpen(open)
              // "All notes" is a way to find one: its search is ready to type in.
              if (open) wantSearch.current = true
              setBrowse(open)
            }}
            collapsedHandle={false}
            sidebar={library}
          >
            {!path && <ViewHeader compact title="Notes" leading={<SidebarToggle />} />}
            {error && !path ? (
              <Empty>
                <EmptyHeader>
                  <EmptyDescription className="text-destructive">{error}</EmptyDescription>
                </EmptyHeader>
              </Empty>
            ) : path ? (
              <Editor
                key={path}
                path={path}
                win={win}
                desk={desk}
                api={api}
                places={places}
                narrow={narrow}
                onHold={refreshHeld}
                files={activeFiles}
                onRoute={setRoute}
                onDirty={setEditorDirty}
                onOpen={open}
                onCreate={create}
              />
            ) : (
              <Empty>
                <EmptyHeader>
                  <EmptyTitle>{listed && notes.length === 0 ? "Your notebook is empty" : "No note open"}</EmptyTitle>
                  <EmptyDescription>
                    {listed && notes.length === 0
                      ? "Start the first note, or type a name in the search and press Enter."
                      : "Pick a note from the list, or type a name and press Enter to start one."}
                  </EmptyDescription>
                </EmptyHeader>
                <EmptyContent>
                  <Button variant="outline" size="sm" onClick={() => void create()}>
                    <Icon name="plus" />
                    New note
                  </Button>
                </EmptyContent>
              </Empty>
            )}
          </SidebarLayout>
        </div>
      </div>
      <Ask
        q={question}
        onClose={() => setQuestion(null)}
        onClosed={() => focusWhenFree(() => (askedFrom.current?.isConnected ? askedFrom.current : search.current))}
      />
      {route && (
        <RoutePreview
          route={route}
          desk={desk}
          onClose={() => {
            setRoute(null)
            focusWhenFree(() => (route.from.isConnected ? route.from : search.current))
          }}
        />
      )}
      {listOver && <div className="absolute inset-0 z-10 flex min-h-0 flex-col bg-background">{library}</div>}
    </div>
  )
}

interface EditorProps extends ViewProps {
  path: string
  places: Places
  files: MutableRefObject<FileActions | null>
  onRoute: (route: Route) => void
  /** The window is in its narrow layout. */
  narrow: boolean
  /** The window's held words (a left note's draft or leaving save) changed: recount them. */
  onHold: () => void
  /** Whether this note has unsaved words. */
  onDirty: (dirty: boolean) => void
  onOpen: (path: string, newWindow?: boolean) => void
  onCreate: (name: string) => Promise<void>
}

function Editor({
  path,
  win,
  desk,
  api,
  places,
  files,
  onRoute,
  narrow,
  onHold,
  onDirty,
  onOpen,
  onCreate,
}: EditorProps) {
  const [loaded, setLoaded] = useState<Loaded | null>(null)
  const [text, setText] = useState("")
  const [status, setStatus] = useState<"saved" | "dirty" | "saving" | "failed" | "conflict" | "missing">("saved")
  const [error, setError] = useState("")
  // Why the last save failed (for its own notice), and whether a rename was refused for unsaved words.
  const [saveError, setSaveError] = useState("")
  const [renameBlocked, setRenameBlocked] = useState(false)
  // The note could not be read when it opened (so there is nothing safe to edit), and whether it ever has been.
  const [loadError, setLoadError] = useState("")
  const everLoaded = useRef(false)
  // After settling a conflict: the words set aside, so the choice can be undone for as long as the owner
  // has not written on. Held in memory only.
  const [swap, setSwap] = useState<{ kind: "theirs" | "mine"; text: string } | null>(null)
  const [selection, setSelection] = useState("")
  const [showMarks, setShowMarks] = useState(true)
  const [asking, setAsking] = useState<Question | null>(null)
  const [toolInstance, setToolInstance] = useState<SystemInstanceTarget | null>(null)
  const preference = useSetting<LayoutMode>("notes.layout")
  const opensIn = preference === "edit" || preference === "split" ? preference : "preview"
  // How this note shows: the setting's choice when it opens (a new note opens for writing), then
  // the owner's, from the Read / Edit / Split switch.
  const place = useMemo(() => {
    const had = places.current.get(path)
    if (had) return had
    const fresh: Place = {}
    places.current.set(path, fresh)
    return fresh
  }, [places, path])
  const [layout, setLayoutState] = useState<LayoutMode>(() => {
    if (win.args.fresh === true) return opensIn === "split" ? "split" : "edit"
    return place.layout && place.defaultLayout === opensIn ? place.layout : opensIn
  })
  const setLayout = (next: LayoutMode) => {
    place.defaultLayout = opensIn
    place.layout = next
    setLayoutState(next)
  }
  // Where focus goes once the layout has drawn: the Markdown when it is being written, the
  // reading when Escape came from the Markdown or Read was chosen.
  const focusAfter = useRef<"editor" | "reader" | null>(null)
  const startedWriting = useRef(win.args.fresh === true && layout !== "preview")
  const [headings, setHeadings] = useState<MarkdownHeading[]>([])
  const page = useRef<HTMLElement>(null)
  const revRef = useRef("")
  const textRef = useRef("")
  const dirtyRef = useRef(false)
  const area = useRef<HTMLTextAreaElement>(null)
  const ref = `notes:${path}`
  const marks = useMarks(ref)
  const openMarks = marks.filter((m) => m.status === "open")

  const load = useCallback(
    (force: boolean, opening = false) => {
      api
        .get<Loaded>(`note?path=${encodeURIComponent(path)}`)
        .then((r) => {
          everLoaded.current = true
          setLoadError("")
          setLoaded(r)
          const left = opening ? place.draft : undefined
          if (left) {
            // Words left unsaved when this note was last walked away from come back as they were,
            // against the revision they began from: still the server's, or a conflict to settle.
            place.draft = undefined
            onHold()
            revRef.current = left.rev
            textRef.current = left.text
            setText(left.text)
            dirtyRef.current = true
            setStatus(r.note.rev === left.rev ? "dirty" : "conflict")
          } else if (force || !dirtyRef.current) {
            // Take the server's text unless the owner has unsaved words of their own.
            revRef.current = r.note.rev ?? ""
            textRef.current = r.note.text ?? ""
            setText(textRef.current)
            dirtyRef.current = false
            setStatus("saved")
          } else if (r.note.rev !== revRef.current) {
            setStatus("conflict")
          }
          setError("")
        })
        .catch((e: Error) => {
          if (e instanceof ApiError && e.status === 404) setStatus("missing")
          // Never read yet: nothing to edit, and typing would save over a note that was not seen.
          if (!everLoaded.current) setLoadError(e.message)
          else setError(e.message)
        })
    },
    [api, path, place, onHold],
  )
  // Opening waits for the save that leaving this note started, so it reads what that wrote.
  useEffect(() => {
    let live = true
    void (place.saving ?? Promise.resolve()).then(() => {
      if (live) load(true, true)
    })
    return () => {
      live = false
    }
  }, [load, place])
  // The agent (or another window) saved this note: show it, unless the owner is mid-edit.
  useEvent<{ path: string }>("notes.changed", (ev) => {
    if (ev.data?.path === path) load(false)
  })

  const save = useCallback(async () => {
    if (!dirtyRef.current) return
    const sending = textRef.current
    // A note already known to have changed elsewhere stays in conflict (its banner is not pulled
    // away from under a click on "take that version" by the save a blur starts).
    setStatus((s) => (s === "conflict" ? s : "saving"))
    try {
      const n = await api.put<Note>("note", { path, text: sending, rev: revRef.current })
      revRef.current = n.rev ?? ""
      setError("")
      setSaveError("")
      setRenameBlocked(false)
      if (place.draft?.text === sending) {
        place.draft = undefined
        onHold()
      }
      if (textRef.current === sending) {
        dirtyRef.current = false
        setStatus("saved")
      } else {
        setStatus("dirty")
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) setStatus("conflict")
      else if (e instanceof ApiError && e.status === 404)
        setStatus("missing") // gone meanwhile: the words are still held
      else {
        // Not saved, and not going to retry on its own: the words stay, the status says so, and
        // Retry (or Ctrl/Cmd+S, or the next keystroke) tries again.
        setSaveError((e as Error).message)
        setStatus((s) => (s === "conflict" ? s : "failed"))
      }
    }
  }, [api, path, place, onHold])

  // Save a moment after the typing stops, and when the window goes away.
  useEffect(() => {
    if (status !== "dirty") return
    const t = window.setTimeout(() => void save(), 900)
    return () => window.clearTimeout(t)
  }, [status, text, save])
  useEffect(
    () => () => {
      // Leaving with unsaved words: keep them (in case the save fails) and start the save.
      if (!dirtyRef.current) return
      place.draft = { text: textRef.current, rev: revRef.current }
      place.saving = save().finally(() => {
        place.saving = undefined
        onHold()
      })
      onHold()
    },
    [save, place, onHold],
  )

  useEffect(() => {
    onDirty(status === "dirty" || status === "saving" || status === "failed" || status === "conflict")
  }, [onDirty, status])
  useEffect(() => () => onDirty(false), [onDirty])

  const statusWord =
    status === "saved"
      ? "saved"
      : status === "saving"
        ? "saving…"
        : status === "dirty"
          ? "unsaved"
          : status === "failed"
            ? "not saved"
            : "changed elsewhere"
  const title = loaded?.note.title ?? path
  const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : ""
  const edited = useMemo(() => {
    const when = new Date(loaded?.note.modified ?? "")
    return Number.isNaN(when.getTime())
      ? "just now"
      : when.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })
  }, [loaded?.note.modified])
  useEffect(() => {
    void desk.setTitle(win.id, title)
  }, [desk, win.id, title])

  // What this window is showing, for the agent and the context slots.
  useEffect(() => {
    desk.report(win.id, { kind: "document", ref, path, selection: selection || undefined })
  }, [desk, win.id, ref, path, selection])

  /** Note where the Markdown's caret and scroll are; read from the box itself, so nothing is missed. */
  const keepPlace = () => {
    const el = area.current
    if (!el || el.offsetParent === null) return
    place.selection = [el.selectionStart, el.selectionEnd]
    place.editScroll = el.scrollTop
  }
  const onSelect = () => {
    const el = area.current
    if (!el) return
    keepPlace()
    setSelection(el.value.slice(el.selectionStart, el.selectionEnd).trim().slice(0, 2000))
  }

  // A hidden box has no scroll of its own: when the Markdown or the reading shows again, give each
  // back its selection and place. Runs again once the text has arrived.
  const ready = loaded !== null
  useLayoutEffect(() => {
    const el = area.current
    if (el && layout !== "preview") {
      const end = startedWriting.current ? el.value.length : 0
      const [a, b] = place.selection ?? [end, end]
      el.setSelectionRange(a, b)
      el.scrollTop = place.editScroll ?? 0
    }
    if (page.current && layout !== "edit") page.current.scrollTop = place.readScroll ?? 0
    const want = focusAfter.current
    focusAfter.current = null
    if (want === "editor") el?.focus({ preventScroll: true })
    else if (want === "reader") page.current?.focus({ preventScroll: true })
    // A reading has no selection of the Markdown's: what the agent sees is what is selected now.
    if (layout === "preview") setSelection("")
  }, [layout, ready])

  // A note that opens with nothing focused (after a rename, say) and had focus before takes it back;
  // one that opens while the owner is on something else is left alone.
  const recovered = useRef(false)
  useLayoutEffect(() => {
    if (!ready || recovered.current) return
    recovered.current = true
    const idle = !document.activeElement || document.activeElement === document.body
    if (!idle || !place.focus) return
    const el = place.focus === "editor" && layout !== "preview" ? area.current : page.current
    el?.focus({ preventScroll: true })
  }, [ready])

  /** Show another layout. Writing takes focus; reading leaves it where it was unless asked. */
  const show = (next: LayoutMode, focus: "editor" | "reader" | null = next === "preview" ? null : "editor") => {
    keepPlace()
    focusAfter.current = focus
    setLayout(next)
  }
  /** Back to the reading, with focus on it: Escape from the Markdown. */
  const stopWriting = () => {
    void save()
    show("preview", "reader")
  }

  const change = (v: string) => {
    textRef.current = v
    dirtyRef.current = true
    setText(v)
    setSwap(null)
    if (status !== "conflict") setStatus("dirty")
  }

  // A question dialog gives focus back to what asked it (or, if that is gone, to the note).
  const askedFrom = useRef<HTMLElement | null>(null)
  const ask = (q: Question, from?: HTMLElement | null) => {
    const here = document.activeElement
    askedFrom.current = from ?? (here instanceof HTMLElement && here !== document.body ? here : null)
    setAsking(q)
  }
  // Once the dialog has finished closing. The window behind it can still be inert for a frame or
  // two, and an inert control cannot take focus, so wait for it.
  const askClosed = () => {
    const back = askedFrom.current
    askedFrom.current = null
    focusWhenFree(() =>
      back?.isConnected && back.offsetParent !== null
        ? back
        : place.focus === "editor" && layout !== "preview"
          ? area.current
          : page.current,
    )
  }

  const markSelection = () => {
    const quote = (layout === "preview" ? "" : selection) || window.getSelection()?.toString().trim() || ""
    ask({
      title: "Mark",
      about: quote ? `Note on “${quote.slice(0, 80)}”` : "Note on this note",
      initial: "",
      placeholder: "What to say about it…",
      confirmLabel: "Add mark",
      multiline: true,
      answer: (body) => {
        void addMark({ ref, quote: quote || undefined, body }).then(() => setShowMarks(true))
      },
    })
  }

  /** The note as it is now, for settling a conflict against its real revision (not one seen long ago). */
  const latest = async () => api.get<Loaded>(`note?path=${encodeURIComponent(path)}`)
  /** Conflict: use the other version. The owner's words are set aside, and can be brought back. */
  const useTheirs = async () => {
    try {
      const r = await latest()
      const mine = textRef.current
      revRef.current = r.note.rev ?? ""
      textRef.current = r.note.text ?? ""
      setText(textRef.current)
      dirtyRef.current = false
      setLoaded(r)
      setError("")
      setStatus("saved")
      setSwap({ kind: "theirs", text: mine })
    } catch (e) {
      setError((e as Error).message)
    }
  }
  /** Conflict: keep the owner's words over the other version, against the revision that is there now. */
  const keepMine = async () => {
    try {
      const r = await latest()
      revRef.current = r.note.rev ?? ""
      setLoaded(r)
      setError("")
      setStatus("dirty")
      setSwap({ kind: "mine", text: r.note.text ?? "" })
    } catch (e) {
      setError((e as Error).message)
    }
  }
  /** Undo that choice: the words set aside come back and the ones on screen are set aside instead. */
  const exchange = () => {
    if (!swap) return
    const now = textRef.current
    textRef.current = swap.text
    dirtyRef.current = true
    setText(swap.text)
    setStatus("dirty")
    setSwap({ kind: swap.kind === "theirs" ? "mine" : "theirs", text: now })
  }

  const remove = async (from: HTMLElement) => {
    const yes = await desk.confirm({
      title: `Delete “${title}”?`,
      message: `${path} goes to the notes folder's trash.`,
      confirmLabel: "Delete",
      danger: true,
    })
    if (!yes) {
      // Declined: back to the menu that offered it, with the note untouched.
      focusWhenFree(() => from)
      return
    }
    // Only once the note is really gone are the unsaved words let go.
    const unsaved = dirtyRef.current
    dirtyRef.current = false
    try {
      await api.del(`note?path=${encodeURIComponent(path)}`)
      await desk.setArgs(win.id, {})
    } catch (e) {
      dirtyRef.current = unsaved
      setError(`Not deleted: ${(e as Error).message}`)
      focusWhenFree(() => from)
    }
  }

  const renameTo = async (to: string) => {
    if (to === path.replace(/\.md$/, "")) return
    await save()
    // A rename moves the file; words that could not be saved would be left behind. Settle that first.
    if (dirtyRef.current) {
      setRenameBlocked(true)
      return
    }
    try {
      const n = await api.post<Note>("rename", { from: path, to })
      // The note's place goes with it, and focus comes back to it once it has opened.
      places.current.set(n.path, { ...place })
      if (n.path !== path) places.current.delete(path)
      onOpen(n.path)
    } catch (e) {
      setError((e as Error).message)
    }
  }
  const rename = (from: HTMLElement) =>
    ask(
      {
        title: "Rename the note",
        about: "A name, or a path like folder/name.",
        initial: path.replace(/\.md$/, ""),
        confirmLabel: "Rename",
        answer: (to) => void renameTo(to),
      },
      // Cancel or rename, focus comes back to the menu that offered it (or, renamed, to the note).
      from,
    )

  useLayoutEffect(() => {
    files.current = { rename, remove }
    return () => {
      files.current = null
    }
  })

  const follow = useCallback(
    (name: string, newWindow = false) => {
      const target = loaded?.links[name]
      if (target) onOpen(target, newWindow)
      else void onCreate(name)
    },
    [loaded, onOpen, onCreate],
  )

  // The note as drawn: [[links]] and relative links and images resolved for this note's folder.
  const drawn = useMemo(
    () => noteMarkdown(text, path, (p) => api.url(`asset?path=${encodeURIComponent(p)}`)),
    [text, path, api],
  )
  const links = loaded?.links
  const components = useMemo<ComponentProps<typeof Markdown>["components"]>(
    () => ({
      a({ node: _n, href, children }) {
        if (href?.startsWith(WIKI)) {
          const name = decodeURIComponent(href.slice(WIKI.length))
          return (
            <a
              href={href}
              className="notes-wiki"
              data-missing={!links?.[name]}
              title={
                links?.[name] ? `${links[name]} (⌘-click to open in new window)` : "No note yet: click to start it"
              }
              onClick={(e) => {
                e.preventDefault()
                follow(name, e.metaKey || e.ctrlKey || e.shiftKey)
              }}
            >
              {children}
            </a>
          )
        }
        if (href?.startsWith(FILE)) {
          // A relative link: a note opens here; any other file of the folder opens on its own.
          const [file] = href.slice(FILE.length).split("#")
          const target = decodeURIComponent(file)
          return (
            <a
              href={href}
              className="notes-wiki"
              title={`${target} (⌘-click to open in new window)`}
              onClick={(e) => {
                e.preventDefault()
                if (/\.md$/i.test(target)) onOpen(target, e.metaKey || e.ctrlKey || e.shiftKey)
                else window.open(api.url(`asset?path=${encodeURIComponent(target)}`), "_blank", "noopener")
              }}
            >
              {children}
            </a>
          )
        }
        // An anchor in the note scrolls to its heading (the Markdown view does that).
        if (href?.startsWith("#")) return <a href={href}>{children}</a>
        return (
          <a
            href={href}
            title={href ? `${href} (click to open beside note, ⌘-click to open in new Browser window)` : undefined}
            onClick={(e) => {
              e.preventDefault()
              if (!href) return
              if (e.metaKey || e.ctrlKey || e.shiftKey) {
                void desk
                  .open("browser", { key: `browser:${href}:${Date.now()}`, title: href, args: { url: href } })
                  .catch(() => window.open(href, "_blank", "noopener"))
                return
              }
              setToolInstance({ kind: "browser", url: href })
            }}
          >
            {children}
          </a>
        )
      },
    }),
    [links, follow, onOpen, desk, api],
  )
  const goTo = (id: string) =>
    page.current?.querySelector(`[id="${CSS.escape(id)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" })

  if (!loaded && loadError && status !== "missing") {
    return (
      <>
        <ViewHeader compact title={path} leading={<SidebarToggle />} />
        <Empty>
          <EmptyHeader>
            <EmptyTitle>This note could not be opened</EmptyTitle>
            <p className="text-destructive">{loadError}</p>
            <EmptyDescription>Nothing was changed. It cannot be edited until it has been read.</EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <Button
              onClick={() => {
                setLoadError("")
                load(true, true)
              }}
            >
              Try again
            </Button>
          </EmptyContent>
        </Empty>
      </>
    )
  }

  if (status === "missing") {
    // Gone while the owner had unsaved words: they are still held, and can be put back.
    const kept = dirtyRef.current ? textRef.current : ""
    const restore = async () => {
      try {
        await api.post<Note>("notes", { path: path.replace(/\.md$/, ""), text: kept })
        load(true)
      } catch (e) {
        setError((e as Error).message)
      }
    }
    return (
      <>
        <ViewHeader compact title={path} leading={<SidebarToggle />} />
        <Empty>
          <EmptyHeader>
            <EmptyDescription>There is no note at {path}.</EmptyDescription>
            {kept && <EmptyDescription>Your unsaved words are still here.</EmptyDescription>}
            {error && <p className="text-destructive">{error}</p>}
          </EmptyHeader>
          <EmptyContent>
            {kept && <Button onClick={() => void restore()}>Restore it with my words</Button>}
            <Button variant={kept ? "outline" : "default"} onClick={() => void onCreate(path.replace(/\.md$/, ""))}>
              Create it empty
            </Button>
          </EmptyContent>
        </Empty>
      </>
    )
  }

  // Keep the text edge fixed when switching modes, including room for a wide reading outline.
  const documentInset = "border border-transparent px-4 pt-5 @xl/main:px-6 @xl/main:pt-8"
  // Balance the outline gutter on both sides, even when Edit opens before headings are known.
  const gutters = layout === "split" ? "" : "@4xl/document:mx-44"
  const editorInset =
    layout === "split" ? "px-2 py-3 @xl/main:px-4" : `${documentInset} ${gutters} pb-3 focus-within:border-focus-line`
  const documentColumn = "mx-auto w-full max-w-[68ch] type-reading"
  const noteMeta = (
    <p className="mb-3 shrink-0 truncate type-meta text-muted-foreground">
      {[...(folder ? [folder] : []), `Edited ${edited}`].join(" · ")}
    </p>
  )
  return (
    <div className="@container/main flex min-h-0 min-w-0 flex-1 flex-col">
      <ViewHeader
        compact
        leading={narrow ? undefined : <SidebarToggle />}
        title={
          <span title={path}>
            {folder && <span className="hidden font-normal text-muted-foreground @lg/main:inline">{folder}/</span>}
            {title}
          </span>
        }
        summary={
          narrow && status === "saved" ? undefined : (
            <span
              className={`ml-1 shrink-0 type-label ${status === "conflict" ? "text-warning" : status === "failed" ? "text-destructive" : "text-muted-foreground"}`}
            >
              {statusWord}
            </span>
          )
        }
        viewSwitch={
          <div className="flex items-center gap-1">
            <Button
              size="sm"
              variant="outline"
              onClick={() => (layout === "preview" ? show("edit") : show("preview", "reader"))}
            >
              <Icon name={layout === "preview" ? "pencil" : "book-open"} />
              {layout === "preview" ? "Edit" : "Read"}
            </Button>
            <Button
              size="icon-sm"
              variant="chrome-icon"
              aria-label="Split"
              title="Split view"
              aria-pressed={layout === "split"}
              onClick={() => show(layout === "split" ? "edit" : "split")}
            >
              <Icon name="columns-2" />
            </Button>
          </div>
        }
        trailing={
          <NoteMenu
            narrow={narrow}
            label="Note actions"
            onOpen={() => onOpen(path, true)}
            rename={rename}
            remove={remove}
            route={(from) => onRoute({ note: noteRef(path, title), from })}
          />
        }
      >
        <Tooltip>
          <TooltipTrigger
            render={<Button variant="ghost" size="sm" aria-label="Mark" onClick={() => void markSelection()} />}
          >
            <Icon name="message-square-quote" />
            <span className="hidden @md/main:inline">Mark</span>
          </TooltipTrigger>
          <TooltipContent>Pin a note to the selection</TooltipContent>
        </Tooltip>
        {openMarks.length > 0 && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Toggle
                  size="sm"
                  aria-label="Show or hide the marks"
                  pressed={showMarks}
                  onPressedChange={(on) => setShowMarks(on)}
                />
              }
            >
              <Icon name="messages-square" />
              {openMarks.length}
            </TooltipTrigger>
            <TooltipContent>Show or hide the marks</TooltipContent>
          </Tooltip>
        )}
      </ViewHeader>
      <span className="sr-only" role="status" data-status={status}>
        {statusWord}
      </span>
      {status === "conflict" ? (
        <Notice tone="warning" role="alert">
          <span className="min-w-0">Changed elsewhere while you were writing.</span>
          <Button variant="outline" size="sm" onClick={() => void useTheirs()}>
            use theirs
          </Button>
          <Button variant="outline" size="sm" onClick={() => void keepMine()}>
            keep mine
          </Button>
        </Notice>
      ) : status === "failed" ? (
        <Notice tone="danger" role="alert">
          <span className="min-w-0 break-words" title={saveError}>
            Not saved{saveError ? `: ${saveError}` : ""}. Your words are kept.
          </span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setSaveError("")
              void save()
            }}
          >
            retry
          </Button>
        </Notice>
      ) : swap ? (
        <Notice tone="info" role="status">
          <span className="min-w-0">
            {swap.kind === "theirs"
              ? "Using the other version."
              : "Keeping your words; the other version goes when this saves."}
          </span>
          <Button variant="outline" size="sm" onClick={exchange}>
            {swap.kind === "theirs" ? "get my words back" : "use the other version instead"}
          </Button>
        </Notice>
      ) : null}
      {renameBlocked && (
        <Notice tone="danger" role="alert">
          <span className="min-w-0 break-words">Not renamed: the note has unsaved words. Save them first.</span>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              setSaveError("")
              void save()
            }}
          >
            save now
          </Button>
          <Button variant="outline" size="sm" onClick={() => setRenameBlocked(false)}>
            dismiss
          </Button>
        </Notice>
      )}
      {error && (
        <Notice tone="danger" role="alert">
          <span className="min-w-0 break-words" title={error}>
            {error}
          </span>
          <Button variant="outline" size="sm" onClick={() => setError("")}>
            dismiss
          </Button>
        </Notice>
      )}
      {/* A narrow window stacks the text, the preview and the marks instead of squeezing them. */}
      <WindowStage
        tool={
          toolInstance ? <SystemInstancePane target={toolInstance} onClose={() => setToolInstance(null)} /> : undefined
        }
        onEscape={() => {
          if (toolInstance) {
            setToolInstance(null)
            return true
          }
          return false
        }}
        list={
          <div className="flex min-h-0 flex-1 flex-col @3xl/main:flex-row" data-layout={layout}>
            <div className="@container/document flex min-h-0 min-w-0 flex-1 flex-col divide-y divide-border @2xl/main:flex-row @2xl/main:divide-x @2xl/main:divide-y-0">
              {/* Mounted while reading, only hidden, so its draft, selection and undo survive Read. */}
              <div
                className={`flex min-h-0 min-w-0 flex-1 basis-0 justify-center ${layout === "preview" ? "hidden" : editorInset}`}
                onMouseDown={(e) => {
                  if (e.target !== e.currentTarget) return
                  e.preventDefault()
                  area.current?.focus()
                }}
                onWheel={(e) => {
                  if (e.target === e.currentTarget && area.current) area.current.scrollTop += e.deltaY
                }}
              >
                <div
                  className={`flex min-h-0 min-w-0 flex-col ${layout === "split" ? "w-full rounded-md border border-transparent focus-within:border-focus-line" : documentColumn}`}
                >
                  {layout === "edit" && noteMeta}
                  {/* TextEditor owns its px-4 py-3 inset. Extend its box into the gutter. */}
                  <TextEditor
                    className={layout === "split" ? undefined : "-mx-4 -mt-3 w-auto flex-1"}
                    ref={area}
                    markdown
                    data-note-focus="editor"
                    autoFocus={startedWriting.current}
                    value={text}
                    readOnly={!loaded}
                    spellCheck
                    aria-label="The note's Markdown"
                    onChange={(e) => change(e.target.value)}
                    onSelect={onSelect}
                    onScroll={(e) => {
                      place.editScroll = e.currentTarget.scrollTop
                    }}
                    onFocus={() => {
                      place.focus = "editor"
                    }}
                    onKeyDown={(e) => {
                      // Ctrl/Cmd+S keeps the words now (the browser's own Save is not wanted here).
                      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "s") {
                        e.preventDefault()
                        setError("")
                        void save()
                        return
                      }
                      // Escape steps out of writing, to the reading; the words stay where they are.
                      if (e.key !== "Escape" || layout === "preview" || e.nativeEvent.isComposing) return
                      e.preventDefault()
                      stopWriting()
                    }}
                    onBlur={(event) => {
                      keepPlace()
                      // Saving on pointer-down can reorder the library before click or dragstart.
                      // Navigation saves on unmount. Staying here still has the typing timer.
                      if (event.relatedTarget instanceof Element && event.relatedTarget.closest("[data-library-row]"))
                        return
                      void save()
                    }}
                    placeholder="Write in Markdown. Link notes with [[name]]."
                  />
                </div>
              </div>
              {layout !== "edit" && (
                <div className="relative flex min-h-0 min-w-0 flex-1 basis-0">
                  {layout === "preview" && headings.length > 2 && (
                    <nav
                      aria-label="Outline"
                      className="absolute inset-y-0 left-0 hidden w-44 flex-col gap-px overflow-auto border-r border-border py-3 @4xl/document:flex"
                    >
                      {headings.map((h) => (
                        <Button
                          key={h.id}
                          variant="ghost"
                          size="xs"
                          className="justify-start"
                          style={{ paddingLeft: `${0.5 + (Math.min(h.level, 4) - 1) * 0.75}rem` }}
                          title={h.text}
                          onClick={() => goTo(h.id)}
                        >
                          <span className="truncate">{h.text}</span>
                        </Button>
                      ))}
                    </nav>
                  )}
                  <article
                    ref={page}
                    data-note-focus="reader"
                    tabIndex={-1}
                    aria-label={`${title}, reading`}
                    aria-keyshortcuts="e"
                    className={`notes-preview min-h-0 min-w-0 flex-1 overflow-auto pb-16 outline-none focus-visible:border-focus-line focus-visible:shadow-none ${documentInset} ${gutters}`}
                    onDoubleClick={() => layout === "preview" && show("edit")}
                    onScroll={(e) => {
                      place.readScroll = e.currentTarget.scrollTop
                    }}
                    onFocus={() => {
                      place.focus = "reader"
                    }}
                    onKeyDown={(e) => {
                      // E writes, from the reading itself (not from a link or button in it).
                      if (e.target !== e.currentTarget || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented)
                        return
                      if (e.key === "e" && layout === "preview") {
                        e.preventDefault()
                        show("edit")
                      }
                    }}
                  >
                    {/* A line of about 68 characters at the reading size; tables and code scroll within it. */}
                    <div className={documentColumn}>
                      {noteMeta}
                      <Markdown size="document" images components={components} onHeadings={setHeadings}>
                        {drawn}
                      </Markdown>
                      {loaded && loaded.backlinks.length > 0 && (
                        <div className="mt-6 flex flex-wrap items-center gap-x-1 gap-y-0.5 border-t border-border pt-2.5">
                          <span className="type-label text-muted-foreground">Linked from</span>
                          {loaded.backlinks.map((b) => (
                            <Button
                              key={b.path}
                              variant="link"
                              size="sm"
                              onClick={(e) => onOpen(b.path, e.metaKey || e.ctrlKey || e.shiftKey)}
                            >
                              {b.title}
                            </Button>
                          ))}
                        </div>
                      )}
                    </div>
                  </article>
                </div>
              )}
            </div>
            {showMarks && openMarks.length > 0 && (
              <div className="max-h-1/3 min-h-0 shrink-0 border-t border-border @3xl/main:max-h-none @3xl/main:w-64 @3xl/main:border-t-0 @3xl/main:border-l">
                <Sidebar surface="peek" label="Marks">
                  <SidebarHeader>Marks</SidebarHeader>
                  <SidebarBody className="gap-2">
                    {openMarks.map((m) => (
                      <MarkNote key={m.id} mark={m} />
                    ))}
                  </SidebarBody>
                </Sidebar>
              </div>
            )}
          </div>
        }
      />
      <Ask q={asking} onClose={() => setAsking(null)} onClosed={askClosed} />
    </div>
  )
}

function MarkNote({ mark }: { mark: Mark }) {
  const [reply, setReply] = useState("")
  return (
    <Card size="sm" className="shrink-0" data-author={mark.author}>
      <CardHeader>
        <CardDescription className="flex items-center gap-1.5">
          <Icon name={mark.author === "agent" ? "bot" : "user"} size={14} />
          {mark.author === "agent" ? "Agent" : "You"}
        </CardDescription>
        <CardAction>
          <Button variant="ghost" size="sm" onClick={() => void resolveMark(mark.id)}>
            resolve
          </Button>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-col gap-2">
        {mark.quote && (
          <blockquote className="border-l-2 border-border pl-2 text-muted-foreground">{mark.quote}</blockquote>
        )}
        <Markdown className="wrap-anywhere">{mark.body}</Markdown>
        {mark.replies?.map((r) => (
          <p key={r.created + r.body} className="flex items-start gap-1.5 text-muted-foreground">
            <Icon name={r.author === "agent" ? "bot" : "user"} size={12} className="mt-1 shrink-0" />
            <Markdown className="min-w-0 wrap-anywhere">{r.body}</Markdown>
          </p>
        ))}
        <form
          onSubmit={(e) => {
            e.preventDefault()
            if (reply.trim()) void replyMark(mark.id, reply.trim()).then(() => setReply(""))
          }}
        >
          <Input placeholder="Reply…" aria-label="Reply" value={reply} onChange={(e) => setReply(e.target.value)} />
        </form>
      </CardContent>
    </Card>
  )
}

export default {
  saveAs: {
    id: "send.notes",
    label: "Save as Note",
    icon: "notebook-pen",
    when: (obj) => !obj.meta?.selection,
    async save(obj, ref, ctx) {
      const title = obj.title || obj.id
      await ctx.runCommand("notes.new", {
        title,
        text: `# ${title}\n\nSource: ${ref}\n\n${obj.body || obj.subtitle || ""}\n`,
      })
    },
  },
  views: { "notes/main": Notes },
} satisfies ModuleWeb
