/**
 * Files' window (08-files design):
 * - Single-line header (folds cleanly at 390): Back/Up, Place picker as breadcrumb root,
 *   Filter input with `/` shortcut, outline New folder, and overflow menu (Add/Remove place).
 * - Sortable column headers (Name, Size, Modified) over clean dense Item rows with
 *   inside-radius selected edge, monochrome icons (G10), and hover/focus actions.
 * - Right-hand resizable Peek sidebar (SidebarLayout side="right" width="peek", G7) on desktop
 *   and inline row peek on narrow viewports (<860px, G16).
 * - Pinned FootLine (G4) with item/folder/total-size counts.
 */
import {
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
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { FootLine, FootLineCounts } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Input } from "@/components/ui/input"
import { Item } from "@/components/ui/item"
import { Kbd } from "@/components/ui/kbd"
import { Markdown } from "@/components/ui/markdown"
import { MessageNotice } from "@/components/ui/message"
import { Sidebar, SidebarBody, SidebarLayout, SidebarPeekHeader } from "@/components/ui/sidebar"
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

function formatDate(iso: string) {
  const d = new Date(iso)
  if (Number.isNaN(d.getTime())) return ""
  return d.toLocaleDateString(undefined, { month: "short", day: "numeric" })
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
  const [entries, setEntries] = useState<Entry[]>([])
  const [error, setError] = useState("")
  const [note, setNote] = useState("")
  const [filter, setFilter] = useState("")
  const [selected, setSelected] = useState(select)
  const [naming, setNaming] = useState<Naming>(null)
  const [adding, setAdding] = useState(false)
  const [sortKey, setSortKey] = useState<SortKey>("modified")
  const [sortDir, setSortDir] = useState<SortDir>("desc")
  const [copiedPath, setCopiedPath] = useState(false)

  const peekSidebar = useSidebarState("files.peek", { open: true, sizePx: 380 })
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

  const isNarrow = windowWidth < 860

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
        setEntries(l.entries)
        setError("")
      })
      .catch((e: Error) => {
        if (mine !== request.current) return
        setEntries([])
        setError(e.message)
      })
  }, [api, place, path])
  useEffect(loadList, [loadList])

  useEvent("files.changed", () => {
    loadPlaces()
    loadList()
  })

  const go = useCallback(
    (toPlace: string, toPath: string) => {
      setSelected("")
      setFilter("")
      setNaming(null)
      setNote("")
      void desk.setArgs(win.id, { place: toPlace, path: toPath })
    },
    [desk, win.id],
  )

  useEffect(() => {
    if (!places || places.length === 0) return
    if (!places.some((p) => p.id === place)) go(places[0].id, "")
  }, [places, place, go])

  useEffect(() => {
    if (select) setSelected(select)
  }, [select])

  const here = places?.find((p) => p.id === place)
  const placeName = here?.name
  const remote = here?.remote === true
  const folderName = path ? path.slice(path.lastIndexOf("/") + 1) : (placeName ?? "Files")
  useEffect(() => {
    void desk.setTitle(win.id, folderName)
  }, [desk, win.id, folderName])

  const current = entries.find((e) => e.path === selected && !e.dir && !e.locked)
  const selection = current?.path

  useEffect(() => {
    if (place) desk.report(win.id, { kind: "folder", ref: `files:${place}:${path}`, selection })
  }, [desk, win.id, place, path, selection])

  // Keyboard `/` focuses the filter field (08-files).
  useEffect(() => {
    const onKey = (ev: KeyboardEvent) => {
      const target = ev.target as HTMLElement | null
      if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) return
      if (ev.key === "/") {
        ev.preventDefault()
        filterInputRef.current?.focus()
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [])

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
        if (selected === entry.path) setSelected(to)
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

  const copyFilePath = (entry: Entry) => {
    const full = here?.path ? `${here.path.replace(/\/$/, "")}/${entry.path}` : entry.path
    void navigator.clipboard?.writeText(full).then(() => {
      setCopiedPath(true)
      setTimeout(() => setCopiedPath(false), 1500)
    })
  }

  const renderPeekContent = (entry: Entry, inline: boolean) => {
    const isMd = /\.md$/i.test(entry.name) && !remote
    const displayPath = here?.path ? `${here.path.replace(/\/$/, "")}/${entry.path}` : entry.path
    const pathMeta = (
      <div className="flex min-w-0 w-full flex-col gap-0.5">
        <div className="type-label text-muted-foreground tabular-nums">
          {formatSize(entry.size)} · Modified {formatDateTime(entry.modified)}
        </div>
        <div className="flex min-w-0 items-center gap-1.5 pt-0.5 type-label text-muted-foreground">
          <span className="min-w-0 flex-1 truncate">
            <Identifier>{displayPath}</Identifier>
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
    const actionsAndPreview = (
      <div className="flex min-w-0 flex-col gap-3">
        <div className="flex flex-wrap items-center gap-1.5">
          {isMd && (
            <Button size="sm" onClick={() => openInNotes(entry)}>
              Open in Notes
            </Button>
          )}
          <Button
            size="sm"
            variant="outline"
            nativeButton={false}
            render={<a href={api.url(`raw?${at(place, entry.path)}&download=1`)} />}
          >
            <Icon name="download" size={13} />
            Download
          </Button>
          <IconButton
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
              <DropdownMenuSeparator />
              <DropdownMenuItem variant="destructive" onClick={() => void remove(entry)}>
                Delete
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        </div>

        <div className="min-w-0 overflow-hidden border-t border-border pt-3">
          <Preview api={api} place={place} entry={entry} limitKb={limitKb} />
        </div>
      </div>
    )

    if (inline) {
      return (
        <div
          className="mt-2 flex w-full min-w-0 flex-col gap-3 overflow-hidden border-t border-border pt-2.5"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex min-w-0 flex-col gap-1">
            <div className="flex items-center justify-between gap-2">
              <span className="type-label type-eyebrow text-muted-foreground">{fileKindLabel(entry.name)}</span>
              <IconButton
                variant="close"
                size="icon-xs"
                label="Close preview"
                icon={<Icon name="x" size={12} />}
                onClick={() => setSelected("")}
              />
            </div>
            {pathMeta}
          </div>
          {actionsAndPreview}
        </div>
      )
    }

    return (
      <Sidebar surface="peek" label={`Preview of ${entry.name}`}>
        <SidebarPeekHeader
          eyebrow={fileKindLabel(entry.name)}
          title={entry.name}
          meta={pathMeta}
          actions={
            <IconButton
              variant="close"
              size="icon-xs"
              label="Close preview"
              icon={<Icon name="x" size={12} />}
              onClick={() => setSelected("")}
            />
          }
        />
        <SidebarBody inset="peek">{actionsAndPreview}</SidebarBody>
      </Sidebar>
    )
  }

  const listPane = (
    <div className="@container/list flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
      {/* Sortable column headers (desktop, 08-files) */}
      <div className="hidden shrink-0 grid-cols-[minmax(0,1fr)_5.5rem_7.5rem] items-center gap-2 border-b border-border px-3 py-1.5 type-label text-muted-foreground @xl/list:grid">
        <Button variant="ghost" size="xs" className="justify-start gap-1" onClick={() => toggleSort("name")}>
          <span>Name</span>
          {sortKey === "name" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
        </Button>
        <Button variant="ghost" size="xs" className="justify-end gap-1" onClick={() => toggleSort("size")}>
          <span>Size</span>
          {sortKey === "size" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
        </Button>
        <Button variant="ghost" size="xs" className="justify-end gap-1" onClick={() => toggleSort("modified")}>
          <span>Modified</span>
          {sortKey === "modified" && <Icon name={sortDir === "asc" ? "arrow-up" : "arrow-down"} size={11} />}
        </Button>
      </div>

      {/* Scrollable file list */}
      <div className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
        {naming?.kind === "folder" && (
          <div className="flex items-center gap-2 px-2 py-1">
            <Icon name="folder" size={14} className="shrink-0 text-muted-foreground" />
            <NameBox initial="" onDone={makeFolder} onCancel={() => setNaming(null)} />
          </div>
        )}

        {shown.length === 0 && !error && naming?.kind !== "folder" ? (
          <Empty className="py-12">
            <EmptyHeader>
              <EmptyTitle>{needle ? "No matches" : "Empty folder"}</EmptyTitle>
              <EmptyDescription>
                {needle ? `Nothing in ${folderName} matches "${filter}".` : "This folder has no files yet."}
              </EmptyDescription>
            </EmptyHeader>
          </Empty>
        ) : (
          <div className="flex flex-col gap-0.5">
            {shown.map((e) => {
              const renaming = naming?.kind === "rename" && naming.entry.path === e.path
              const isSelected = e.path === selection
              return (
                <Item
                  key={e.path}
                  size="dense"
                  selected={isSelected}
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
                    if (ev.metaKey || ev.ctrlKey || ev.shiftKey) {
                      openInNewWindow(e)
                    } else if (e.dir) {
                      go(place, e.path)
                    } else {
                      setSelected(isNarrow && isSelected ? "" : e.path)
                    }
                  }}
                  onKeyDown={(ev) => {
                    if (e.locked || renaming) return
                    if (ev.key === "Enter") {
                      ev.preventDefault()
                      if (e.dir) go(place, e.path)
                      else setSelected(e.path)
                    }
                  }}
                  className={`group/row w-full min-w-0 flex-col items-stretch overflow-hidden ${e.locked ? "cursor-default opacity-60" : "cursor-pointer"}`}
                >
                  <div className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-2 @xl/list:grid-cols-[minmax(0,1fr)_5.5rem_7.5rem]">
                    <div className="flex min-w-0 items-center gap-2">
                      <Icon name={iconOf(e)} size={14} className="shrink-0 text-muted-foreground" />
                      {renaming ? (
                        <NameBox initial={e.name} onDone={(n) => rename(e, n)} onCancel={() => setNaming(null)} />
                      ) : (
                        <div className="flex min-w-0 flex-1 items-center gap-2">
                          <span className="truncate type-chrome text-foreground">{e.name}</span>
                          {e.locked && <span className="shrink-0 type-label text-muted-foreground">Locked</span>}
                          {e.symlink && (
                            <Icon name="corner-down-right" size={12} className="shrink-0 text-muted-foreground" />
                          )}
                          {!e.locked && (
                            <div
                              className="ml-auto hidden shrink-0 items-center gap-0.5 [@media(hover:hover)]:group-hover/row:flex [@media(hover:hover)]:group-focus-within/row:flex"
                              onClick={(ev) => ev.stopPropagation()}
                            >
                              <IconButton
                                variant="chrome-icon"
                                size="icon-xs"
                                label="Open in new window"
                                icon={<Icon name="external-link" size={12} />}
                                onClick={() => openInNewWindow(e)}
                              />
                              <IconButton
                                variant="chrome-icon"
                                size="icon-xs"
                                label="Rename"
                                icon={<Icon name="pencil" size={12} />}
                                onClick={() => setNaming({ kind: "rename", entry: e })}
                              />
                              <IconButton
                                variant="chrome-icon"
                                size="icon-xs"
                                label="Delete"
                                icon={<Icon name="trash-2" size={12} />}
                                onClick={() => void remove(e)}
                              />
                            </div>
                          )}
                        </div>
                      )}
                    </div>

                    {/* Desktop size & modified columns */}
                    <span className="hidden text-right type-label text-muted-foreground tabular-nums @xl/list:block">
                      {e.dir ? "—" : formatSize(e.size)}
                    </span>
                    <span className="hidden text-right type-label text-muted-foreground tabular-nums @xl/list:block">
                      {formatDate(e.modified)}
                    </span>

                    {/* Narrow trailing size */}
                    <span className="text-right type-label text-muted-foreground tabular-nums @xl/list:hidden">
                      {e.dir ? formatDate(e.modified) : formatSize(e.size)}
                    </span>
                  </div>

                  {/* Inline peek on narrow viewports (G16) */}
                  {isNarrow && isSelected && current && renderPeekContent(current, true)}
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
            {needle ? `${shown.length} of ${entries.length}` : entries.length} {entries.length === 1 ? "item" : "items"}
            {folderCount > 0 ? ` · ${folderCount} ${folderCount === 1 ? "folder" : "folders"}` : ""}
            {totalBytes > 0 ? ` · ${formatSize(totalBytes)}` : ""}
            {showHidden ? " · hidden shown" : ""}
            {remote && here ? ` · ${here.host}` : ""}
          </span>
        </FootLineCounts>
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
                  <Icon name={remote ? "server" : "home"} size={13} />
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
    <div ref={containerRef} className="flex h-full min-h-0 flex-col bg-background">
      {/* Shared compact ViewHeader (folds cleanly at 390, 08-files) */}
      <ViewHeader
        compact
        leading={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label="Up one folder"
            disabled={!path}
            icon={<Icon name="arrow-left" size={13} />}
            onClick={() => go(place, parentPath)}
          />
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
            {current && !isNarrow && (
              <IconButton
                variant="chrome-icon"
                size="icon-sm"
                label={peekSidebar.open ? "Hide preview" : "Show preview"}
                icon={<Icon name="panel-right" size={14} />}
                onClick={peekSidebar.toggle}
              />
            )}
          </>
        }
      >
        <div className="relative flex w-44 items-center">
          <Input
            ref={filterInputRef}
            controlSize="xs"
            placeholder={`Filter ${folderName}`}
            value={filter}
            aria-label={`Filter ${folderName}`}
            onChange={(e) => setFilter(e.target.value)}
          />
          {!filter && (
            <span className="pointer-events-none absolute right-1.5">
              <Kbd size="xs">/</Kbd>
            </span>
          )}
        </div>
        <Button variant="outline" size="sm" disabled={!place} onClick={() => setNaming({ kind: "folder" })}>
          <Icon name="folder-plus" size={13} />
          New folder
        </Button>
      </ViewHeader>

      {adding && <AddPlace onAdd={addPlace} onCancel={() => setAdding(false)} />}
      {error && (
        <div className="border-b border-border bg-destructive/10 px-3 py-1.5">
          <MessageNotice tone="error">{error}</MessageNotice>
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

      {current && !isNarrow ? (
        <SidebarLayout
          side="right"
          width="peek"
          open={peekSidebar.open}
          onOpenChange={peekSidebar.setOpen}
          sizePx={peekSidebar.sizePx}
          onSizeChange={peekSidebar.setSizePx}
          sidebarTitle={current.name}
          collapsedHandle={false}
          narrow="overlay"
          narrowBelow={860}
          sidebar={renderPeekContent(current, false)}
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
