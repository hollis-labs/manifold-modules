import {
  attachAgentContext,
  Icon,
  type ModuleAPI,
  type ModuleWeb,
  useEvent,
  useSetting,
  useSidebarState,
  type ViewProps,
} from "@hollis-labs/surface-page/sdk"
import { type FormEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbLink,
  BreadcrumbList,
  BreadcrumbPage,
  BreadcrumbSeparator,
} from "@/components/ui/breadcrumb"
import { Button } from "@/components/ui/button"
import { CardWell } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { FootLine, FootLineActions, FootLineCounts } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Input } from "@/components/ui/input"
import { InputGroup, InputGroupAddon, InputGroupButton, InputGroupInput } from "@/components/ui/input-group"
import { Item, ItemActions } from "@/components/ui/item"
import { Kbd } from "@/components/ui/kbd"
import { Markdown } from "@/components/ui/markdown"
import { MessageNotice } from "@/components/ui/message"
import { Sidebar, SidebarBody, SidebarLayout, SidebarPeekHeader } from "@/components/ui/sidebar"
import { Skeleton } from "@/components/ui/skeleton"
import { ViewHeader } from "@/components/ui/view-header"

interface Place {
  id: string
  name: string
  path: string
  host?: string
  remote?: boolean
}

interface Entry {
  name: string
  path: string
  dir: boolean
  size: number
  modified: string
  symlink?: boolean
  locked?: boolean
}

interface Listing {
  place: string
  path: string
  entries: Entry[]
}

interface TextPart {
  text: string
  truncated: boolean
  size: number
}

type Naming = { kind: "folder" } | { kind: "rename"; entry: Entry } | null
type SortKey = "name" | "size" | "modified"
type SortDir = "asc" | "desc"

const IMAGE = /\.(png|jpe?g|gif|webp|avif|bmp|ico|svg)$/i
const CODE = /\.(ts|tsx|js|jsx|mjs|go|rs|py|json|yaml|yml|toml|css|html|sh|sql)$/i
const NOTE = /\.(md|txt)$/i

const at = (place: string, path: string) => `place=${encodeURIComponent(place)}&path=${encodeURIComponent(path)}`
const join = (dir: string, name: string) => (dir ? `${dir}/${name}` : name)

function formatSize(n: number) {
  if (n < 1024) return `${n} B`
  const units = ["KB", "MB", "GB", "TB"]
  let v = n / 1024
  let u = 0
  while (v >= 1024 && u < units.length - 1) {
    v /= 1024
    u++
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[u]}`
}

function formatDateTime(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })
}

function fileKindLabel(name: string): string {
  if (/\.md$/i.test(name)) return "Markdown"
  if (IMAGE.test(name)) return "Image"
  if (CODE.test(name)) return "Code"
  if (/\.csv$/i.test(name)) return "CSV"
  if (/\.txt$/i.test(name)) return "Text"
  const dot = name.lastIndexOf(".")
  return dot > 0 ? name.slice(dot + 1).toUpperCase() : "File"
}

function iconOf(e: Entry) {
  if (e.locked) return "lock"
  if (e.dir) return "folder"
  if (IMAGE.test(e.name)) return "image"
  if (CODE.test(e.name)) return "file-code"
  return NOTE.test(e.name) ? "file-text" : "file"
}

function NameBox({
  initial,
  onDone,
  onCancel,
}: {
  initial: string
  onDone: (name: string) => void
  onCancel: () => void
}) {
  const [name, setName] = useState(initial)
  const box = useRef<HTMLInputElement>(null)
  useEffect(() => {
    box.current?.focus()
    box.current?.select()
  }, [])
  const submit = (e: FormEvent) => {
    e.preventDefault()
    const n = name.trim()
    if (!n || n === initial) onCancel()
    else onDone(n)
  }
  return (
    <form className="flex min-w-0 flex-1" onSubmit={submit} onClick={(e) => e.stopPropagation()}>
      <Input
        ref={box}
        controlSize="xs"
        className="flex-1"
        value={name}
        aria-label="Name"
        onChange={(e) => setName(e.target.value)}
        onBlur={onCancel}
        onKeyDown={(e) => {
          if (e.key === "Escape") onCancel()
        }}
      />
    </form>
  )
}

function AddPlace({ onAdd, onCancel }: { onAdd: (name: string, path: string) => void; onCancel: () => void }) {
  const [name, setName] = useState("")
  const [path, setPath] = useState("")
  const submit = (e: FormEvent) => {
    e.preventDefault()
    if (path.trim()) onAdd(name.trim(), path.trim())
  }
  return (
    <form className="flex flex-wrap items-center gap-2 border-b border-border bg-card px-3 py-2" onSubmit={submit}>
      <Input
        controlSize="xs"
        className="w-32"
        placeholder="Name"
        value={name}
        aria-label="Place name"
        onChange={(e) => setName(e.target.value)}
      />
      <Input
        controlSize="xs"
        className="min-w-44 flex-1"
        placeholder="Folder, like ~/Documents"
        value={path}
        aria-label="Folder path"
        onChange={(e) => setPath(e.target.value)}
      />
      <Button type="submit" size="xs" disabled={!path.trim()}>
        Add place
      </Button>
      <Button type="button" size="xs" variant="outline" onClick={onCancel}>
        Cancel
      </Button>
      <p className="basis-full type-label text-muted-foreground">
        A folder on another host is added in the Files setting "Remote folders", and reached over ssh.
      </p>
    </form>
  )
}

function Preview({ api, place, entry, limitKb }: { api: ModuleAPI; place: string; entry: Entry; limitKb: number }) {
  const [part, setPart] = useState<TextPart | null>(null)
  const [error, setError] = useState("")
  const image = IMAGE.test(entry.name)
  const stamp = `${entry.modified}:${entry.size}`

  useEffect(() => {
    void stamp
    setPart(null)
    setError("")
    if (image) return
    let live = true
    api
      .get<TextPart>(`read?${at(place, entry.path)}`)
      .then((p) => live && setPart(p))
      .catch((e: Error) => live && setError(e.message))
    return () => {
      live = false
    }
  }, [api, place, entry.path, image, stamp])

  if (image) {
    return (
      <CardWell className="flex items-center justify-center p-3">
        <img
          className="max-h-72 max-w-full rounded-sm object-contain"
          src={api.url(`raw?${at(place, entry.path)}&v=${encodeURIComponent(stamp)}`)}
          alt={entry.name}
        />
      </CardWell>
    )
  }
  if (error) {
    return <p className="type-label text-muted-foreground">No text preview: {error}</p>
  }
  if (!part) return <p className="type-label text-muted-foreground">Reading…</p>
  return (
    <div className="flex flex-col gap-2">
      {part.text ? (
        /\.md$/i.test(entry.name) ? (
          <div className="min-w-0">
            <Markdown>{part.text}</Markdown>
          </div>
        ) : (
          <CardWell>
            <pre className="type-identifier m-0 max-h-96 overflow-auto type-label leading-relaxed wrap-anywhere whitespace-pre-wrap">
              {part.text}
            </pre>
          </CardWell>
        )
      ) : (
        <p className="type-label text-muted-foreground">This file is empty.</p>
      )}
      {part.truncated && (
        <p className="border-t border-border pt-2 type-label text-muted-foreground tabular-nums">
          Showing the first {formatSize(Math.min(limitKb * 1024, part.size))} of {formatSize(part.size)}.
        </p>
      )}
    </div>
  )
}

function Files({ win, desk, api }: ViewProps) {
  const place = typeof win.args.place === "string" ? win.args.place : ""
  const path = typeof win.args.path === "string" ? win.args.path : ""
  const select = typeof win.args.select === "string" ? win.args.select : ""
  const showHidden = useSetting<boolean>("files.show_hidden") ?? false
  const limitKb = useSetting<number>("files.preview_limit_kb") ?? 256

  const [places, setPlaces] = useState<Place[] | null>(null)
  const [history, setHistory] = useState<{ place: string; path: string }[]>([])
  const [forward, setForward] = useState<{ place: string; path: string }[]>([])
  const [listingFor, setListingFor] = useState("")
  const location = at(place, path)
  const [entries, setEntries] = useState<Entry[]>([])
  const [error, setError] = useState("")
  const [note, setNote] = useState("")
  const [filter, setFilter] = useState("")
  const [selected, setSelected] = useState<string[]>(select ? [select] : [])
  const anchor = useRef(select)
  const [naming, setNaming] = useState<Naming>(null)
  const [adding, setAdding] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>("modified")
  const [sortDir, setSortDir] = useState<SortDir>("desc")
  const [copiedPath, setCopiedPath] = useState(false)

  const peekSidebar = useSidebarState("files.peek", { open: true, sizePx: 360 })
  const containerRef = useRef<HTMLDivElement | null>(null)
  const filterInputRef = useRef<HTMLInputElement | null>(null)
  const [windowWidth, setWindowWidth] = useState(1280)
  const request = useRef(0)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return
    const measure = () => setWindowWidth(el.clientWidth || 1280)
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    return () => ro.disconnect()
  }, [])

  const isNarrow = windowWidth <= 760

  const fail = (e: Error) => setError(e.message)

  const loadPlaces = useCallback(() => {
    api
      .get<Place[]>("places")
      .then(setPlaces)
      .catch((e: Error) => setError(e.message))
  }, [api])
  useEffect(loadPlaces, [loadPlaces])

  const loadList = useCallback(() => {
    if (!place) return
    const mine = ++request.current
    api
      .get<Listing>(`list?${at(place, path)}`)
      .then((l) => {
        if (mine !== request.current) return
        setListingFor(at(place, path))
        setEntries(l.entries)
        setError("")
      })
      .catch((e: Error) => {
        if (mine !== request.current) return
        setListingFor(at(place, path))
        setEntries([])
        setError(e.message)
      })
  }, [api, place, path])
  useEffect(loadList, [loadList])

  useEvent("files.changed", () => {
    loadPlaces()
    loadList()
  })

  const navigate = useCallback(
    (toPlace: string, toPath: string) => {
      setSelected([])
      setFilter("")
      setNaming(null)
      setNote("")
      void desk.setArgs(win.id, { place: toPlace, path: toPath }).catch(fail)
    },
    [desk, win.id],
  )

  const go = (toPlace: string, toPath: string) => {
    if (toPlace === place && toPath === path) return
    setHistory((previous) => [...previous, { place, path }])
    setForward([])
    navigate(toPlace, toPath)
  }

  useEffect(() => {
    if (!places || places.length === 0) return
    if (!places.some((p) => p.id === place)) navigate(places[0].id, "")
  }, [places, place, navigate])

  useEffect(() => {
    if (select) {
      setSelected([select])
      anchor.current = select
    }
  }, [select])

  const here = places?.find((p) => p.id === place)
  const placeName = here?.name
  const remote = here?.remote === true
  const folderName = path ? path.slice(path.lastIndexOf("/") + 1) : (placeName ?? "Files")
  useEffect(() => {
    void desk.setTitle(win.id, folderName)
  }, [desk, win.id, folderName])

  const picked = listingFor !== location ? [] : entries.filter((e) => selected.includes(e.path) && !e.locked)
  const current = picked.length === 1 ? picked[0] : undefined
  const selection = current?.path

  useEffect(() => {
    if (place) desk.report(win.id, { kind: "folder", ref: `files:${place}:${path}`, selection })
  }, [desk, win.id, place, path, selection])

  const toggleSort = (key: SortKey) => {
    if (sortKey === key) setSortDir((d) => (d === "asc" ? "desc" : "asc"))
    else {
      setSortKey(key)
      setSortDir(key === "name" ? "asc" : "desc")
    }
  }

  const needle = filter.trim().toLowerCase()
  const shown = useMemo(() => {
    const filtered = needle ? entries.filter((e) => e.name.toLowerCase().includes(needle)) : entries
    const mult = sortDir === "asc" ? 1 : -1
    return [...filtered].sort((a, b) => {
      if (a.dir !== b.dir) return a.dir ? -1 : 1
      if (sortKey === "size") return (a.size - b.size) * mult
      if (sortKey === "modified") return a.modified.localeCompare(b.modified) * mult
      return a.name.localeCompare(b.name) * mult
    })
  }, [entries, needle, sortKey, sortDir])

  const folderCount = useMemo(() => entries.filter((e) => e.dir).length, [entries])
  const totalBytes = useMemo(() => entries.reduce((sum, e) => sum + (e.dir ? 0 : e.size), 0), [entries])

  const makeFolder = (name: string) => {
    setNaming(null)
    api.post("mkdir", { place, path: join(path, name) }).catch(fail)
  }
  const rename = (entry: Entry, name: string) => {
    setNaming(null)
    const to = join(path, name)
    api
      .post("move", { place, from: entry.path, to })
      .then(() => {
        setSelected((paths) => paths.map((p) => (p === entry.path ? to : p)))
      })
      .catch(fail)
  }
  const remove = async (entry: Entry) => {
    const ok = await desk.confirm({
      title: `Delete ${entry.name}?`,
      message: entry.dir
        ? "Only an empty folder can be deleted. This cannot be undone."
        : "The file is deleted for good, not moved to a trash.",
      confirmLabel: "Delete",
      danger: true,
    })
    if (ok) api.post("delete", { place, path: entry.path }).catch(fail)
  }
  const openInNewWindow = (entry: Entry) => {
    const folder = entry.dir ? entry.path : path
    const sel = entry.dir ? "" : entry.path
    void desk.open("files", {
      key: `${place}:${entry.path}:${Date.now()}`,
      title: entry.name,
      args: sel ? { place, path: folder, select: sel } : { place, path: folder },
    })
  }
  const openInNotes = (entry: Entry) => {
    setNote("")
    desk
      .open("notes", { args: { place, path: entry.path }, key: `${place}:${entry.path}` })
      .catch(() => setNote(`${entry.name} was not opened: this app has no Notes, or Notes could not open it.`))
  }
  const addPlace = (name: string, dir: string) => {
    api
      .post<Place>("places", { name, path: dir })
      .then((p) => {
        setAdding(false)
        go(p.id, "")
      })
      .catch(fail)
  }
  const removePlace = async () => {
    const ok = await desk.confirm({
      title: `Remove the place ${placeName ?? place}?`,
      message: "Only the place is removed from Files. The folder and its files stay where they are.",
      confirmLabel: "Remove",
    })
    if (ok) api.del(`places/${encodeURIComponent(place)}`).catch(fail)
  }

  const crumbs = path ? path.split("/") : []
  const parentPath = crumbs.length > 1 ? crumbs.slice(0, -1).join("/") : ""

  const fullPath = (entry: Entry) => (here?.path ? `${here.path.replace(/\/$/, "")}/${entry.path}` : entry.path)
  const handToAgent = (items: Entry[]) => {
    void attachAgentContext(
      items.map((entry) => ({
        ref: here?.host ? `${here.host}:${fullPath(entry)}` : fullPath(entry),
        title: entry.name,
      })),
    ).catch(fail)
  }

  const copyFilePath = (entry: Entry) => {
    const full = fullPath(entry)
    void navigator.clipboard
      ?.writeText(full)
      .then(() => {
        setCopiedPath(true)
        setTimeout(() => setCopiedPath(false), 1500)
      })
      .catch(fail)
  }

  const renderPeekContent = (entry: Entry, inline: boolean) => {
    const isMd = !entry.dir && /\.md$/i.test(entry.name) && !remote
    const displayPath = fullPath(entry)
    const pathMeta = (
      <div className="flex min-w-0 w-full flex-col gap-0.5">
        {!inline && (
          <div className="type-label text-muted-foreground tabular-nums">
            {!entry.dir && `${formatSize(entry.size)} · `}Modified {formatDateTime(entry.modified)}
          </div>
        )}
        <div className="flex min-w-0 items-center gap-1.5 pt-0.5 type-label text-muted-foreground">
          <span dir="rtl" title={displayPath} className="min-w-0 flex-1 truncate text-left">
            <bdi dir="ltr">
              <Identifier>{displayPath}</Identifier>
            </bdi>
          </span>
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label={copiedPath ? "Copied path" : "Copy path"}
            icon={<Icon name={copiedPath ? "check" : "copy"} size={12} />}
            onClick={() => copyFilePath(entry)}
          />
        </div>
      </div>
    )
    const actions = (
      <div className="flex w-full flex-wrap items-center gap-1.5">
        {entry.dir && (
          <Button size="sm" onClick={() => go(place, entry.path)}>
            Open folder
          </Button>
        )}
        {isMd && (
          <Button size="sm" onClick={() => openInNotes(entry)}>
            Open in Notes
          </Button>
        )}
        {!isMd && !entry.dir && (
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href={api.url(`raw?${at(place, entry.path)}&download=1`)} />}
          >
            <Icon name="download" size={13} />
            Download
          </Button>
        )}
        <Button variant="outline" size="sm" onClick={() => handToAgent([entry])}>
          <Icon name="bot" size={13} />
          Hand to agent
        </Button>
        <IconButton
          className="ml-auto"
          variant="chrome-icon"
          size="icon-sm"
          label="Rename"
          icon={<Icon name="pencil" size={13} />}
          onClick={() => setNaming({ kind: "rename", entry })}
        />
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <IconButton
                variant="chrome-icon"
                size="icon-sm"
                label="More file actions"
                icon={<Icon name="ellipsis" size={13} />}
              />
            }
          />
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => openInNewWindow(entry)}>Open in new window</DropdownMenuItem>
            <DropdownMenuItem onClick={() => copyFilePath(entry)}>Copy full path</DropdownMenuItem>
            {isMd && (
              <DropdownMenuItem render={<a href={api.url(`raw?${at(place, entry.path)}&download=1`)} />}>
                Download
              </DropdownMenuItem>
            )}
            <DropdownMenuSeparator />
            <DropdownMenuItem variant="destructive" onClick={() => void remove(entry)}>
              Delete
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
    )
    const preview = !entry.dir && <Preview key={entry.path} api={api} place={place} entry={entry} limitKb={limitKb} />
    const kind = entry.dir ? "Folder" : fileKindLabel(entry.name)

    if (inline) {
      return (
        <div className="flex w-full min-w-0 flex-col gap-2 overflow-hidden pl-7" onClick={(e) => e.stopPropagation()}>
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="type-label type-eyebrow text-muted-foreground">{kind}</span>
              <IconButton
                variant="close"
                size="icon-xs"
                label="Close preview"
                icon={<Icon name="x" size={12} />}
                onClick={() => setSelected([])}
              />
            </div>
            {pathMeta}
          </div>
          {actions}
          {isMd ? <CardWell>{preview}</CardWell> : preview}
        </div>
      )
    }

    return (
      <Sidebar surface="peek" label={`Preview of ${entry.name}`}>
        <SidebarPeekHeader
          eyebrow={<span className="type-eyebrow">{kind}</span>}
          title={entry.name}
          meta={
            <>
              {pathMeta}
              {actions}
            </>
          }
          actions={
            <IconButton
              variant="close"
              size="icon-xs"
              label="Close preview"
              icon={<Icon name="x" size={12} />}
              onClick={() => setSelected([])}
            />
          }
        />
        <SidebarBody inset="peek">{preview}</SidebarBody>
      </Sidebar>
    )
  }

  useEffect(() => {
    if (!win.focused) return
    const handle = (event: KeyboardEvent) => {
      if (
        event.defaultPrevented ||
        (event.target instanceof HTMLElement &&
          event.target.closest("input,textarea,[contenteditable=true],[role=menu]"))
      )
        return
      if (event.key === "/") {
        event.preventDefault()
        filterInputRef.current?.focus()
      } else if (!isNarrow && event.altKey && (event.metaKey || event.ctrlKey) && event.code === "KeyB") {
        event.preventDefault()
        peekSidebar.toggle()
      }
    }
    window.addEventListener("keydown", handle)
    return () => window.removeEventListener("keydown", handle)
  }, [win.focused, isNarrow, peekSidebar.toggle])

  const toggleEntry = (entry: Entry) => {
    anchor.current = entry.path
    setSelected((paths) =>
      paths.includes(entry.path) ? paths.filter((p) => p !== entry.path) : [...paths, entry.path],
    )
  }

  const pickRange = (entry: Entry) => {
    const start = shown.findIndex((e) => e.path === anchor.current)
    const end = shown.indexOf(entry)
    if (start < 0) {
      anchor.current = entry.path
      setSelected([entry.path])
    } else {
      setSelected(
        shown
          .slice(Math.min(start, end), Math.max(start, end) + 1)
          .filter((e) => !e.locked)
          .map((e) => e.path),
      )
    }
  }

  const multiPreview = (
    <div className="flex min-w-0 flex-col gap-2">
      <span className="type-title">{picked.length} items selected</span>
      <ul className="flex min-w-0 flex-col gap-1">
        {picked.map((e) => (
          <li key={e.path} className="flex min-w-0 items-center gap-2">
            <Icon name={iconOf(e)} size={14} />
            <span className="wrap-anywhere type-chrome">{e.name}</span>
          </li>
        ))}
      </ul>
      <Button size="xs" variant="outline" className="self-start" onClick={() => setSelected([])}>
        Clear selection
      </Button>
    </div>
  )
  const inlineAnchor =
    shown.find((e) => e.path === anchor.current && selected.includes(e.path)) ??
    shown.find((e) => selected.includes(e.path))

  const listPane = (
    <div className="@container/list flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Sortable column headers (desktop, 08-files) */}
      {!isNarrow && (
        <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_4.25rem_7rem] items-center gap-2 border-b border-border px-3 py-0.5 type-label text-muted-foreground">
          <Button variant="ghost" size="xs" className="ml-6 justify-self-start" onClick={() => toggleSort("name")}>
            <span>Name</span>
            {sortKey === "name" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
          </Button>
          <Button variant="ghost" size="xs" className="justify-self-end" onClick={() => toggleSort("size")}>
            <span>Size</span>
            {sortKey === "size" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
          </Button>
          <Button variant="ghost" size="xs" className="justify-self-start" onClick={() => toggleSort("modified")}>
            <span>Modified</span>
            {sortKey === "modified" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
          </Button>
        </div>
      )}

      {/* Scrollable file list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
        {naming?.kind === "folder" && (
          <div className="flex items-center gap-2 px-2 py-1">
            <Icon name="folder" size={14} className="shrink-0 text-muted-foreground" />
            <NameBox initial="" onDone={makeFolder} onCancel={() => setNaming(null)} />
          </div>
        )}

        {place && listingFor !== location ? (
          <div role="status" aria-label="Loading files" aria-busy="true" className="flex flex-col gap-2 p-2">
            {["w-2/3", "w-1/2", "w-3/4"].map((width) => (
              <Skeleton key={width} className={`h-5 ${width}`} />
            ))}
          </div>
        ) : shown.length === 0 && !error && naming?.kind !== "folder" ? (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyTitle>{needle ? "No matches" : "Empty folder"}</EmptyTitle>
              <EmptyDescription>
                {needle ? `Nothing in ${folderName} matches "${filter}".` : "This folder has no files yet."}
              </EmptyDescription>
            </EmptyHeader>
            {needle && (
              <Button variant="outline" size="sm" onClick={() => setFilter("")}>
                Clear filter
              </Button>
            )}
          </Empty>
        ) : (
          <div className="flex flex-col gap-0.5">
            {shown.map((e) => {
              const renaming = naming?.kind === "rename" && naming.entry.path === e.path
              const isSelected = selected.includes(e.path)
              return (
                <Item
                  key={e.path}
                  size="dense"
                  selected={isSelected}
                  aria-label={e.name}
                  data-file-path={e.path}
                  tabIndex={e.locked ? -1 : 0}
                  draggable={!e.locked}
                  onDragStart={(ev) => {
                    if (e.locked) return
                    const ref = `files:${place}:${e.path}`
                    ev.dataTransfer.setData(
                      "application/x-surface-cite",
                      JSON.stringify({
                        ref,
                        title: e.name,
                        kind: e.dir ? "folder" : "file",
                        sub: `${placeName ?? place} · ${e.dir ? "Folder" : formatSize(e.size)}`,
                      }),
                    )
                    ev.dataTransfer.setData("text/plain", ref)
                    ev.dataTransfer.effectAllowed = "copy"
                  }}
                  onClick={(ev) => {
                    if (e.locked || renaming) return
                    if (ev.shiftKey) {
                      pickRange(e)
                    } else if (ev.metaKey || ev.ctrlKey) {
                      toggleEntry(e)
                    } else if (e.dir) {
                      go(place, e.path)
                    } else {
                      anchor.current = e.path
                      setSelected(isNarrow && isSelected && picked.length === 1 ? [] : [e.path])
                    }
                  }}
                  onKeyDown={(ev) => {
                    if (ev.target !== ev.currentTarget || e.locked || renaming) return
                    if (ev.key === "F2") {
                      ev.preventDefault()
                      setNaming({ kind: "rename", entry: e })
                    }
                    if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
                      ev.preventDefault()
                      const available = shown.filter((file) => !file.locked)
                      const target = available[available.indexOf(e) + (ev.key === "ArrowDown" ? 1 : -1)]
                      if (target) {
                        if (ev.shiftKey) pickRange(target)
                        else {
                          setSelected([target.path])
                          anchor.current = target.path
                        }
                        requestAnimationFrame(() =>
                          containerRef.current
                            ?.querySelector<HTMLElement>(`[data-file-path="${CSS.escape(target.path)}"]`)
                            ?.focus(),
                        )
                      }
                    }
                    if (ev.key === " ") {
                      ev.preventDefault()
                      toggleEntry(e)
                    }
                    if (ev.key === "Enter") {
                      ev.preventDefault()
                      if (e.dir) go(place, e.path)
                      else {
                        anchor.current = e.path
                        setSelected([e.path])
                      }
                    }
                  }}
                  className={`group/row w-full min-w-0 flex-col items-stretch overflow-hidden ${e.locked ? "cursor-default opacity-60" : "cursor-pointer"}`}
                >
                  <div
                    className={
                      isNarrow
                        ? "grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_auto] items-center gap-x-2"
                        : "grid w-full min-w-0 grid-cols-[auto_minmax(0,1fr)_auto_4.25rem_7rem] items-center gap-x-2"
                    }
                  >
                    <div className="grid size-5 place-items-center">
                      <span
                        className={
                          picked.length > 1 && isSelected
                            ? "hidden"
                            : "group-focus-within/row:hidden [@media(hover:hover)]:group-hover/row:hidden"
                        }
                      >
                        <Icon name={iconOf(e)} size={14} />
                      </span>
                      <span
                        className={
                          picked.length > 1 && isSelected
                            ? "flex"
                            : "hidden group-focus-within/row:flex [@media(hover:hover)]:group-hover/row:flex"
                        }
                        onClick={(ev) => ev.stopPropagation()}
                      >
                        <Checkbox
                          aria-label={`Select ${e.name}`}
                          disabled={e.locked}
                          checked={isSelected}
                          onCheckedChange={() => toggleEntry(e)}
                        />
                      </span>
                    </div>
                    <div className={isNarrow ? "min-w-0" : "flex min-w-0 items-center gap-2"}>
                      {renaming ? (
                        <NameBox initial={e.name} onDone={(n) => rename(e, n)} onCancel={() => setNaming(null)} />
                      ) : (
                        <span
                          title={e.name}
                          className={
                            isNarrow && isSelected ? "block wrap-anywhere type-chrome" : "flex min-w-0 type-chrome"
                          }
                        >
                          {isNarrow && isSelected ? (
                            e.name
                          ) : (
                            <>
                              <span className="truncate">{e.name.length > 34 ? e.name.slice(0, -12) : e.name}</span>
                              {e.name.length > 34 && <span className="shrink-0">{e.name.slice(-12)}</span>}
                            </>
                          )}
                        </span>
                      )}
                      {isNarrow && (
                        <span className="block type-label text-muted-foreground tabular-nums">
                          {e.locked ? "Locked · " : e.symlink ? "Link · " : ""}
                          {formatDateTime(e.modified)}
                        </span>
                      )}
                      {!isNarrow && (e.locked || e.symlink) && (
                        <span className="type-label text-muted-foreground">{e.locked ? "Locked" : "Link"}</span>
                      )}
                    </div>
                    <ItemActions
                      reveal={isNarrow ? "always" : "hover"}
                      className={isNarrow ? "order-last" : undefined}
                      onClick={(ev) => ev.stopPropagation()}
                    >
                      {!isNarrow && !e.locked && (
                        <IconButton
                          variant="chrome-icon"
                          size="icon-xs"
                          label="Rename"
                          icon={<Icon name="pencil" size={12} />}
                          onClick={() => setNaming({ kind: "rename", entry: e })}
                        />
                      )}
                      <DropdownMenu>
                        <DropdownMenuTrigger
                          render={
                            <IconButton
                              variant="chrome-icon"
                              size={isNarrow ? "icon-sm" : "icon-xs"}
                              label={`Actions for ${e.name}`}
                              icon={<Icon name="ellipsis" size={14} />}
                            />
                          }
                        />
                        <DropdownMenuContent align="end">
                          <DropdownMenuItem disabled={e.locked} onClick={() => toggleEntry(e)}>
                            {isSelected ? "Remove from selection" : "Add to selection"}
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={e.locked} onClick={() => openInNewWindow(e)}>
                            Open in new window
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={e.locked} onClick={() => handToAgent([e])}>
                            Hand to agent
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={e.locked} onClick={() => copyFilePath(e)}>
                            Copy full path
                          </DropdownMenuItem>
                          <DropdownMenuItem disabled={e.locked} onClick={() => setNaming({ kind: "rename", entry: e })}>
                            Rename
                          </DropdownMenuItem>
                          <DropdownMenuSeparator />
                          <DropdownMenuItem variant="destructive" disabled={e.locked} onClick={() => void remove(e)}>
                            Delete
                          </DropdownMenuItem>
                        </DropdownMenuContent>
                      </DropdownMenu>
                    </ItemActions>
                    <span className="text-right type-label text-muted-foreground tabular-nums">
                      {e.dir ? (isNarrow ? "" : "—") : formatSize(e.size)}
                    </span>
                    {!isNarrow && (
                      <span className="type-label text-muted-foreground tabular-nums">
                        {formatDateTime(e.modified)}
                      </span>
                    )}
                  </div>
                  {isNarrow && isSelected && current && renderPeekContent(current, true)}
                  {isNarrow && picked.length > 1 && e === inlineAnchor && (
                    <div onClick={(ev) => ev.stopPropagation()}>{multiPreview}</div>
                  )}
                </Item>
              )
            })}
          </div>
        )}
      </div>

      {/* Pinned FootLine (G4) */}
      <FootLine variant="pane">
        <FootLineCounts>
          <span>
            {picked.length > 1 ? `${picked.length} selected · ` : ""}
            {needle ? `${shown.length} of ${entries.length}` : entries.length} {entries.length === 1 ? "item" : "items"}
            {folderCount > 0 ? ` · ${folderCount} ${folderCount === 1 ? "folder" : "folders"}` : ""}
            {totalBytes > 0 ? ` · ${formatSize(totalBytes)}` : ""}
            {showHidden ? " · hidden shown" : ""}
            {remote && here ? ` · ${here.host}` : ""}
          </span>
        </FootLineCounts>
        {picked.length > 1 && (
          <FootLineActions>
            <Button variant="ghost" size="xs" onClick={() => handToAgent(picked)}>
              Hand to agent
            </Button>
            <IconButton
              variant="chrome-icon"
              size="icon-xs"
              label="Clear selection"
              icon={<Icon name="x" size={12} />}
              onClick={() => setSelected([])}
            />
          </FootLineActions>
        )}
      </FootLine>
    </div>
  )

  const pathBreadcrumbs = (
    <Breadcrumb className="min-w-0" aria-label="Folder path">
      <BreadcrumbList className="flex-nowrap">
        <BreadcrumbItem>
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button variant="ghost" size="xs" className="gap-1">
                  <Icon name={remote ? "server" : "house"} size={13} />
                  <span className="truncate">{placeName ?? "Place"}</span>
                  <Icon name="chevron-down" size={11} />
                </Button>
              }
            />
            <DropdownMenuContent align="start">
              <DropdownMenuLabel>Places</DropdownMenuLabel>
              {(places ?? []).map((p) => (
                <DropdownMenuItem key={p.id} onClick={() => p.id !== place && go(p.id, "")}>
                  <Icon name={p.remote ? "server" : "folder"} size={13} />
                  <span>{p.name}</span>
                </DropdownMenuItem>
              ))}
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => setAdding(true)}>
                <Icon name="plus" size={13} />
                Add a place
              </DropdownMenuItem>
              {place && !remote && (
                <DropdownMenuItem onClick={() => void removePlace()}>
                  <Icon name="minus" size={13} />
                  Remove this place
                </DropdownMenuItem>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        </BreadcrumbItem>
        {crumbs.map((seg, i) => {
          const to = crumbs.slice(0, i + 1).join("/")
          const last = i === crumbs.length - 1
          return [
            <BreadcrumbSeparator key={`${to}/`} />,
            <BreadcrumbItem key={to} className="min-w-0">
              {last ? (
                <BreadcrumbPage className="truncate">{seg}</BreadcrumbPage>
              ) : (
                <BreadcrumbLink
                  href="#"
                  className="truncate"
                  onClick={(ev) => {
                    ev.preventDefault()
                    go(place, to)
                  }}
                >
                  {seg}
                </BreadcrumbLink>
              )}
            </BreadcrumbItem>,
          ]
        })}
      </BreadcrumbList>
    </Breadcrumb>
  )

  return (
    <div
      ref={containerRef}
      className="flex h-full min-h-0 min-w-0 flex-col bg-background"
      onKeyDown={(ev) => {
        const el = ev.target as HTMLElement
        if (el.closest("input,textarea,[contenteditable=true]")) return
        if (ev.key === "Escape") setSelected([])
        if ((ev.ctrlKey || ev.metaKey) && ev.key === "a" && el.closest("[data-slot=item]")) {
          ev.preventDefault()
          setSelected(shown.filter((e) => !e.locked).map((e) => e.path))
        }
      }}
    >
      {/* Shared compact ViewHeader (folds cleanly at 390, 08-files) */}
      <ViewHeader
        compact
        leading={
          <>
            <IconButton
              variant="chrome-icon"
              size="icon-xs"
              label="Back"
              disabled={!history.length && !path}
              icon={<Icon name="arrow-left" size={13} />}
              onClick={() => {
                const last = history.at(-1) ?? { place, path: parentPath }
                setHistory(history.slice(0, -1))
                setForward([...forward, { place, path }])
                navigate(last.place, last.path)
              }}
            />
            <IconButton
              variant="chrome-icon"
              size="icon-xs"
              label="Forward"
              disabled={!forward.length}
              icon={<Icon name="arrow-right" size={13} />}
              onClick={() => {
                const next = forward.at(-1)
                if (next) {
                  setHistory([...history, { place, path }])
                  setForward(forward.slice(0, -1))
                  navigate(next.place, next.path)
                }
              }}
            />
          </>
        }
        breadcrumbs={pathBreadcrumbs}
        trailing={
          <>
            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <IconButton
                    variant="chrome-icon"
                    size="icon-sm"
                    label="Folder actions"
                    icon={<Icon name="ellipsis" size={14} />}
                  />
                }
              />
              <DropdownMenuContent align="end">
                <DropdownMenuItem disabled={!path} onClick={() => go(place, parentPath)}>
                  Up one folder
                </DropdownMenuItem>
                <DropdownMenuItem onClick={loadList}>
                  <Icon name="refresh-cw" size={13} />
                  Refresh folder
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setAdding((a) => !a)}>
                  <Icon name="plus" size={13} />
                  Add a place
                </DropdownMenuItem>
                {place && !remote && (
                  <DropdownMenuItem onClick={() => void removePlace()}>
                    <Icon name="minus" size={13} />
                    Remove this place
                  </DropdownMenuItem>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
            {picked.length > 0 && !isNarrow && (
              <IconButton
                variant="chrome-icon"
                size="icon-sm"
                aria-pressed={peekSidebar.open}
                label={peekSidebar.open ? "Hide preview" : "Show preview"}
                icon={<Icon name="panel-right" size={14} />}
                onClick={peekSidebar.toggle}
              />
            )}
          </>
        }
      >
        <InputGroup controlSize="xs" className="w-48 max-w-full">
          <InputGroupAddon>
            <Icon name="search" size={14} />
          </InputGroupAddon>
          <InputGroupInput
            ref={filterInputRef}
            placeholder={`Filter ${folderName}`}
            value={filter}
            aria-label={`Filter ${folderName}`}
            onChange={(e) => setFilter(e.target.value)}
          />
          <InputGroupAddon align="inline-end">
            {filter ? (
              <InputGroupButton
                size="icon-xs"
                aria-label="Clear filter"
                onClick={() => {
                  setFilter("")
                  filterInputRef.current?.focus()
                }}
              >
                <Icon name="x" size={12} />
              </InputGroupButton>
            ) : (
              <Kbd size="xs">/</Kbd>
            )}
          </InputGroupAddon>
        </InputGroup>
        <Button variant="outline" size="sm" disabled={!place} onClick={() => setNaming({ kind: "folder" })}>
          <Icon name="folder-plus" size={13} />
          New folder
        </Button>
      </ViewHeader>

      {adding && <AddPlace onAdd={addPlace} onCancel={() => setAdding(false)} />}
      {error && (
        <div className="border-b border-border bg-destructive/10 px-3 py-1.5">
          <MessageNotice tone="error">{error}</MessageNotice>
          <Button
            variant="ghost"
            size="xs"
            onClick={() => {
              loadPlaces()
              loadList()
            }}
          >
            Refresh folder
          </Button>
        </div>
      )}
      {note && (
        <div className="border-b border-border px-3 py-1.5">
          <MessageNotice>{note}</MessageNotice>
        </div>
      )}
      {places?.length === 0 && (
        <div className="border-b border-border px-3 py-2">
          <MessageNotice>There are no places yet. Add one from the Place menu.</MessageNotice>
        </div>
      )}

      {!isNarrow ? (
        <SidebarLayout
          side="right"
          width="peek"
          open={picked.length > 0 && peekSidebar.open}
          onOpenChange={peekSidebar.setOpen}
          sizePx={peekSidebar.sizePx}
          onSizeChange={peekSidebar.setSizePx}
          sidebarTitle={current?.name ?? "Selection"}
          collapsedHandle={false}
          narrow="overlay"
          narrowBelow={760}
          sidebar={
            current ? (
              renderPeekContent(current, false)
            ) : (
              <Sidebar surface="peek" label="Selection">
                <SidebarBody inset="peek">{multiPreview}</SidebarBody>
              </Sidebar>
            )
          }
          className="min-h-0 flex-1"
        >
          {listPane}
        </SidebarLayout>
      ) : (
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden">{listPane}</div>
      )}
    </div>
  )
}

export default { views: { "files/main": Files } } satisfies ModuleWeb
