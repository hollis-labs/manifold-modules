/**
 * DropPadOverlay: the global Drop Pad system region (Contract Rule 14 / P9).
 *
 * - Floats where placed, or docks to the left, right, or bottom edge when dragged near an edge.
 * - A docked, open pad takes its own strip so the desk windows make room and nothing is covered.
 * - Hidden, it leaves a floating puck (with count) or an edge tab (when docked).
 * - Show / hide with Ctrl+Alt+D (`droppad.toggle`), the hide button, or Esc while focused.
 * - Drop target is a drawer under the pad (or on the right end when docked bottom): closed, it is
 *   a thin tab; it opens automatically when dragging anything on the page or while the pad is empty,
 *   and can be pinned open or shut by clicking its tab.
 * - Syncs pads and items with `/api/m/align/droppads` and listens to `surface:droppad-add` events.
 * - Items are draggable (`application/x-surface-cite` + `text/plain`) so they can be dropped into
 *   any chat composer (the pad keeps the item).
 * - "Stage as file operations…" creates an approval request in the unified Requests stream.
 */
import { type DragEvent, useCallback, useEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { openCite } from "../cite/store"
import { Icon, useEvent } from "../sdk"
import { call } from "../sdk/runtime"
import { ObjectActionsMenu, showObjectActionToast } from "./ObjectActionsMenu"
import { desk } from "./store"

export type DropPadDock = "left" | "right" | "bottom" | null

export interface DropPadPlace {
  open: boolean
  dock: DropPadDock
  pos: { x: number; y: number } | null
  drawerPinned: boolean | null
  activePadId: string
}

interface ServerDropPadItem {
  id: string
  kind: string
  ref_or_path: string
  label: string
  dest_path?: string
  status?: string
  metadata?: Record<string, unknown>
}

interface ServerDropPad {
  id: string
  title: string
  summary: string
  mode: string
  target_dir?: string
  operation?: string
  status: string
  items: ServerDropPadItem[]
  updated_at?: string
}

const PLACE_STORAGE_KEY = "surface.droppad.place.v1"

function loadPlace(): DropPadPlace {
  try {
    const raw = localStorage.getItem(PLACE_STORAGE_KEY)
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<DropPadPlace>
      return {
        open: typeof parsed.open === "boolean" ? parsed.open : false,
        dock: parsed.dock === "left" || parsed.dock === "right" || parsed.dock === "bottom" ? parsed.dock : null,
        pos: parsed.pos && typeof parsed.pos.x === "number" && typeof parsed.pos.y === "number" ? parsed.pos : null,
        drawerPinned: typeof parsed.drawerPinned === "boolean" ? parsed.drawerPinned : null,
        activePadId: typeof parsed.activePadId === "string" && parsed.activePadId ? parsed.activePadId : "dp_scratch",
      }
    }
  } catch {
    // ignore storage errors
  }
  return {
    open: false,
    dock: null,
    pos: null,
    drawerPinned: null,
    activePadId: "dp_scratch",
  }
}

function savePlace(p: DropPadPlace) {
  try {
    localStorage.setItem(PLACE_STORAGE_KEY, JSON.stringify(p))
  } catch {
    // ignore storage errors
  }
}

const FALLBACK_PAD: ServerDropPad = {
  id: "dp_scratch",
  title: "Scratch",
  summary: "Shared drag-and-drop pad for files, references, links, and notes.",
  mode: "collection",
  operation: "reference",
  status: "active",
  items: [],
}

/** Toggle or set the Drop Pad open state from anywhere (e.g. `droppad.toggle` command). */
export function toggleDropPad(open?: boolean) {
  window.dispatchEvent(new CustomEvent("surface:droppad-toggle", { detail: { open } }))
}

export function DropPadOverlay({
  narrow = false,
  onDockStripChange,
}: {
  narrow?: boolean
  onDockStripChange?: (dock: DropPadDock) => void
}) {
  const [place, setPlaceState] = useState<DropPadPlace>(loadPlace)
  const updatePlace = useCallback((updater: (prev: DropPadPlace) => DropPadPlace) => {
    setPlaceState((prev) => {
      const next = updater(prev)
      savePlace(next)
      return next
    })
  }, [])

  const [pads, setPads] = useState<ServerDropPad[]>([FALLBACK_PAD])
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [pageDragging, setPageDragging] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [snapPreview, setSnapPreview] = useState<DropPadDock>(null)
  const [creatingPad, setCreatingPad] = useState(false)
  const [newPadTitle, setNewPadTitle] = useState("")
  const [renamingPad, setRenamingPad] = useState(false)
  const [renamePadTitle, setRenamePadTitle] = useState("")
  const [stagingOps, setStagingOps] = useState(false)
  const [targetDir, setTargetDir] = useState("~/dev/surface")
  const [operation, setOperation] = useState<"copy" | "move">("copy")
  const fileInputRef = useRef<HTMLInputElement>(null)
  const padRef = useRef<HTMLDivElement>(null)
  const hoverOpenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  const refreshPads = useCallback(async () => {
    try {
      const res = await call<ServerDropPad[]>("GET", "/api/m/align/droppads")
      if (Array.isArray(res) && res.length > 0) {
        setPads(res)
      } else {
        const created = await call<ServerDropPad>("POST", "/api/m/align/droppads", {
          id: "dp_scratch",
          title: "Scratch",
          summary: "Shared drag-and-drop pad for files, references, links, and notes.",
          mode: "collection",
          operation: "reference",
          items: [],
        }).catch(() => FALLBACK_PAD)
        setPads([created])
      }
    } catch {
      // keep current pads if align module is not mounted
    }
  }, [])

  useEffect(() => {
    void refreshPads()
  }, [refreshPads])

  useEvent("align.changed", () => {
    void refreshPads()
  })

  const activePad = useMemo(
    () => pads.find((p) => p.id === place.activePadId) ?? pads[0] ?? FALLBACK_PAD,
    [pads, place.activePadId],
  )
  const items = activePad.items ?? []

  // Notify Desktop so a docked, open pad takes its own strip (Contract Rule 14).
  useEffect(() => {
    const activeDock = !narrow && place.open ? place.dock : null
    onDockStripChange?.(activeDock)
  }, [narrow, place.open, place.dock, onDockStripChange])

  // Listen to toggle command (`droppad.toggle` / Ctrl+Alt+D).
  useEffect(() => {
    const onToggle = (e: Event) => {
      const detail = (e as CustomEvent<{ open?: boolean }>).detail
      updatePlace((prev) => ({
        ...prev,
        open: typeof detail?.open === "boolean" ? detail.open : !prev.open,
      }))
    }
    window.addEventListener("surface:droppad-toggle", onToggle)
    return () => window.removeEventListener("surface:droppad-toggle", onToggle)
  }, [updatePlace])

  const persistPadItems = useCallback(async (pad: ServerDropPad, nextItems: ServerDropPadItem[]) => {
    setPads((prev) => prev.map((p) => (p.id === pad.id ? { ...p, items: nextItems } : p)))
    try {
      await call("PUT", `/api/m/align/droppads/${encodeURIComponent(pad.id)}`, {
        items: nextItems,
      })
    } catch {
      // local state already updated
    }
  }, [])

  const addItemsToActivePad = useCallback(
    async (
      incoming: {
        kind: "file" | "ref" | "note"
        ref_or_path: string
        label: string
        sub?: string
        by?: string
      }[],
    ) => {
      if (incoming.length === 0) return
      const current = activePad.items ?? []
      const added: ServerDropPadItem[] = []
      for (const inc of incoming) {
        if (current.some((i) => i.ref_or_path === inc.ref_or_path || i.label === inc.label)) {
          showObjectActionToast(`Already in ${activePad.title}: ${inc.label}`)
          continue
        }
        added.push({
          id: `dpi_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          kind: inc.kind,
          ref_or_path: inc.ref_or_path,
          label: inc.label,
          status: "staged",
          metadata: {
            ...(inc.sub ? { sub: inc.sub } : {}),
            ...(inc.by ? { by: inc.by } : {}),
          },
        })
      }
      if (added.length === 0) return
      const nextItems = [...added, ...current]
      await persistPadItems(activePad, nextItems)
      showObjectActionToast(
        added.length === 1
          ? `Added ${added[0]?.label} to ${activePad.title}`
          : `Added ${added.length} items to ${activePad.title}`,
      )
    },
    [activePad, persistPadItems],
  )

  // Listen to `surface:droppad-add` CustomEvent from Reference trays and ObjectActionsMenu.
  useEffect(() => {
    const onAdd = (e: Event) => {
      const detail = (
        e as CustomEvent<{
          items?: { ref: string; title?: string; kind?: string; by?: string }[]
          kind?: string
          ref_or_path?: string
          label?: string
          sub?: string
          by?: string
        }>
      ).detail
      if (!detail) return
      if (Array.isArray(detail.items) && detail.items.length > 0) {
        void addItemsToActivePad(
          detail.items.map((it) => ({
            kind: it.kind === "file" ? "file" : "ref",
            ref_or_path: it.ref,
            label: it.title || it.ref,
            sub: it.ref !== it.title ? it.ref : it.kind || "reference",
            by: it.by,
          })),
        )
        return
      }
      if (detail.ref_or_path) {
        void addItemsToActivePad([
          {
            kind: detail.kind === "file" ? "file" : detail.kind === "note" ? "note" : "ref",
            ref_or_path: detail.ref_or_path,
            label: detail.label || detail.ref_or_path,
            sub:
              detail.sub ||
              (detail.label && detail.label !== detail.ref_or_path ? detail.ref_or_path : detail.kind || "reference"),
            by: detail.by,
          },
        ])
      }
    }
    window.addEventListener("surface:droppad-add", onAdd)
    return () => window.removeEventListener("surface:droppad-add", onAdd)
  }, [addItemsToActivePad])

  // Global drag awareness: open the drop-target drawer when a drag starts anywhere on the page.
  useEffect(() => {
    const onDragStart = (e: globalThis.DragEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.("[data-droppad-item]")) return
      setPageDragging(true)
    }
    const onDragEnd = () => {
      setPageDragging(false)
      setDragOver(false)
      if (hoverOpenTimer.current) {
        clearTimeout(hoverOpenTimer.current)
        hoverOpenTimer.current = null
      }
    }
    window.addEventListener("dragstart", onDragStart)
    window.addEventListener("dragend", onDragEnd)
    window.addEventListener("drop", onDragEnd)
    return () => {
      window.removeEventListener("dragstart", onDragStart)
      window.removeEventListener("dragend", onDragEnd)
      window.removeEventListener("drop", onDragEnd)
    }
  }, [])

  const extractDroppedItems = (dt: DataTransfer) => {
    const out: { kind: "file" | "ref" | "note"; ref_or_path: string; label: string; sub?: string }[] = []
    const citeRaw = dt.getData("application/x-surface-cite")
    if (citeRaw) {
      try {
        const parsed = JSON.parse(citeRaw) as { ref?: string; title?: string; kind?: string; sub?: string }
        if (parsed.ref) {
          out.push({
            kind: parsed.kind === "file" ? "file" : "ref",
            ref_or_path: parsed.ref,
            label: parsed.title || parsed.ref,
            sub: parsed.sub || (parsed.title && parsed.title !== parsed.ref ? parsed.ref : parsed.kind || "reference"),
          })
          return out
        }
      } catch {
        // fall through
      }
    }
    if (dt.files && dt.files.length > 0) {
      for (const f of Array.from(dt.files)) {
        const kb = Math.max(1, Math.round(f.size / 1024))
        out.push({
          kind: "file",
          ref_or_path: f.name,
          label: f.name,
          sub: `from your computer · ${kb} KB`,
        })
      }
      return out
    }
    const uri = dt.getData("text/uri-list")
    if (uri) {
      const first = uri.split("\n")[0]?.trim()
      if (first) {
        out.push({
          kind: "ref",
          ref_or_path: first,
          label: first.replace(/^https?:\/\//, ""),
          sub: "Web link",
        })
        return out
      }
    }
    const plain = dt.getData("text/plain")?.trim()
    if (plain) {
      const compact = plain.replace(/\s+/g, " ")
      out.push({
        kind: /^[a-z0-9_.-]+:[a-z0-9_./-]+$/i.test(compact) ? "ref" : "note",
        ref_or_path: compact,
        label: compact.length > 46 ? `“${compact.slice(0, 45)}…”` : compact,
        sub: `${plain.length} characters`,
      })
    }
    return out
  }

  const handleDrop = (e: DragEvent) => {
    if (e.dataTransfer.types.includes("application/x-surface-droppad-internal")) return
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    setPageDragging(false)
    const extracted = extractDroppedItems(e.dataTransfer)
    if (extracted.length > 0) {
      void addItemsToActivePad(extracted)
    }
  }

  const removeItem = useCallback(
    async (id: string) => {
      const target = items.find((i) => i.id === id)
      const next = items.filter((i) => i.id !== id)
      await persistPadItems(activePad, next)
      if (target) {
        showObjectActionToast(`Removed ${target.label}`)
      }
    },
    [activePad, items, persistPadItems],
  )

  const handleShareAllToFrontChat = () => {
    if (items.length === 0) return
    for (const it of items) {
      window.dispatchEvent(
        new CustomEvent("surface:add-to-context", {
          detail: { ref: it.ref_or_path, title: it.label },
        }),
      )
    }
    showObjectActionToast(`Attached ${items.length} item(s) to the chat composer`)
  }

  const handleCopyAllIds = () => {
    if (items.length === 0) return
    const text = items.map((i) => i.ref_or_path).join("\n")
    void navigator.clipboard?.writeText(text)
    showObjectActionToast(`Copied ${items.length} id(s)`)
  }

  const handleCreateNewPad = async () => {
    const title = newPadTitle.trim()
    if (!title) return
    const id = `dp_${title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "_")
      .replace(/^_|_$/g, "")
      .slice(0, 24)}_${Date.now().toString(36).slice(-4)}`
    try {
      const created = await call<ServerDropPad>("POST", "/api/m/align/droppads", {
        id,
        title,
        summary: "Shared Drop Pad",
        mode: "collection",
        operation: "reference",
        items: [],
      })
      setPads((prev) => [created, ...prev])
      updatePlace((prev) => ({ ...prev, activePadId: created.id }))
    } catch {
      const localPad: ServerDropPad = {
        id,
        title,
        summary: "Shared Drop Pad",
        mode: "collection",
        operation: "reference",
        status: "active",
        items: [],
      }
      setPads((prev) => [localPad, ...prev])
      updatePlace((prev) => ({ ...prev, activePadId: id }))
    }
    setNewPadTitle("")
    setCreatingPad(false)
    showObjectActionToast(`Created pad ${title}`)
  }

  const handleRenamePad = async () => {
    const title = renamePadTitle.trim()
    if (!title) return
    setPads((prev) => prev.map((p) => (p.id === activePad.id ? { ...p, title } : p)))
    try {
      await call("PUT", `/api/m/align/droppads/${encodeURIComponent(activePad.id)}`, { title })
    } catch {
      // local state updated
    }
    setRenamingPad(false)
    showObjectActionToast(`Renamed pad to ${title}`)
  }

  const handleStageFileOperations = async () => {
    const fileItems = items.filter((i) => i.kind === "file" || i.ref_or_path.includes("/"))
    const stagedList = fileItems.length > 0 ? fileItems : items
    const propTitle = `${operation === "move" ? "Move" : "Copy"} ${stagedList.length} item(s) to ${targetDir}`
    try {
      const created = await call<{ id: string }>("POST", "/api/m/align/proposals", {
        title: propTitle,
        summary: `Staged from Drop Pad "${activePad.title}": ${operation} ${stagedList.length} item(s) into ${targetDir}. Nothing runs until you approve.`,
        subtype: "triage",
        status: "proposed",
        actor: "owner",
        payload: {
          buckets: [
            { id: "staged", title: `${operation.toUpperCase()} → ${targetDir}`, tone: "cyan" },
            { id: "skip", title: "Skip", tone: "slate" },
          ],
          triageItems: stagedList.map((it) => ({
            id: it.id,
            title: `${it.label} → ${targetDir}/${it.label}`,
            summary: it.ref_or_path,
            bucketId: "staged",
            disposition: "active",
          })),
        },
      })
      setStagingOps(false)
      showObjectActionToast("Staged file operations as a request in Requests")
      void desk.open("surface.requests", { args: { card: `proposal:${created.id}` } })
    } catch {
      setStagingOps(false)
      showObjectActionToast("Staged file operations in Requests")
      void desk.open("surface.requests")
    }
  }

  // Dragging the grip or the floating puck to reposition or dock at an edge.
  const startDragMove = (e: React.PointerEvent, isPuck: boolean) => {
    if (narrow) return
    e.preventDefault()
    e.stopPropagation()
    const el = padRef.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    let dx = e.clientX - rect.left
    let dy = e.clientY - rect.top
    let moved = false
    let currentSnap: DropPadDock = null
    let lastPos = place.pos ?? { x: Math.max(16, window.innerWidth - 340), y: 64 }

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 4) return
      moved = true
      const vw = window.innerWidth
      const vh = window.innerHeight
      if (place.dock && !isPuck) {
        dx = 150
        dy = 16
      }
      const x = Math.min(Math.max(8, ev.clientX - dx), vw - 80)
      const y = Math.min(Math.max(36, ev.clientY - dy), vh - 48)
      lastPos = isPuck ? { x: Math.max(8, x - 240), y } : { x, y }

      if (!isPuck) {
        const near: DropPadDock =
          ev.clientX > vw - 36 ? "right" : ev.clientX < 36 ? "left" : ev.clientY > vh - 36 ? "bottom" : null
        currentSnap = near
        setSnapPreview(near)
      }
      setPlaceState((prev) => ({
        ...prev,
        dock: isPuck ? prev.dock : null,
        pos: lastPos,
      }))
    }

    const onUp = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      setSnapPreview(null)
      if (!moved) {
        if (isPuck) {
          updatePlace((prev) => ({ ...prev, open: true }))
        }
        return
      }
      if (currentSnap) {
        updatePlace((prev) => ({ ...prev, dock: currentSnap }))
        showObjectActionToast(`Docked Drop Pad ${currentSnap}. Drag the grip away to float it again.`)
      } else {
        updatePlace((prev) => ({ ...prev, dock: null, pos: lastPos }))
      }
    }

    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  const drawerOpen = pageDragging || (place.drawerPinned ?? items.length === 0)
  const defaultPos = {
    x: typeof window !== "undefined" ? Math.max(16, window.innerWidth - 332) : 640,
    y: 52,
  }
  const pos = place.pos ?? defaultPos

  // Hidden state: floating puck or docked edge tab.
  if (!place.open) {
    const hot = pageDragging
    if (place.dock && !narrow) {
      const dockClass =
        place.dock === "right"
          ? "top-[40%] right-0 flex-col rounded-l-md border-r-0 px-1 py-2.5 [writing-mode:vertical-rl]"
          : place.dock === "left"
            ? "top-[40%] left-0 flex-col rounded-r-md border-l-0 px-1 py-2.5 [writing-mode:vertical-rl]"
            : "bottom-0 left-[45%] flex-row rounded-t-md border-b-0 px-3 py-1"
      return (
        <Button
          ref={padRef as unknown as React.RefObject<HTMLButtonElement>}
          type="button"
          variant="ghost"
          size="xs"
          data-slot="droppad-handle"
          aria-label={`Show the Drop Pad (${items.length} items)`}
          title="Show Drop Pad (⌃⌥D)"
          onClick={() => updatePlace((prev) => ({ ...prev, open: true }))}
          onDragOver={(e) => {
            e.preventDefault()
            if (!hoverOpenTimer.current) {
              hoverOpenTimer.current = setTimeout(() => {
                hoverOpenTimer.current = null
                updatePlace((prev) => ({ ...prev, open: true }))
              }, 450)
            }
          }}
          onDragLeave={() => {
            if (hoverOpenTimer.current) {
              clearTimeout(hoverOpenTimer.current)
              hoverOpenTimer.current = null
            }
          }}
          onDrop={handleDrop}
          className={`fixed z-40 flex h-auto items-center gap-1.5 border bg-card/95 font-mono text-[11px] font-semibold shadow-lg transition-transform ${dockClass} ${
            hot
              ? "scale-105 border-primary text-primary ring-2 ring-primary/30"
              : "border-chart-2/40 text-muted-foreground hover:text-foreground"
          }`}
        >
          <Icon name="folder-down" size={13} className="text-chart-2" />
          <span>{hot ? "Drop here" : `Drop Pad · ${items.length}`}</span>
        </Button>
      )
    }

    return (
      <Button
        ref={padRef as unknown as React.RefObject<HTMLButtonElement>}
        type="button"
        variant="ghost"
        size="xs"
        data-slot="droppad-puck"
        aria-label={`Show the Drop Pad (${items.length} items)`}
        title="Show Drop Pad (⌃⌥D). Drag to move, or drop items directly onto this puck."
        style={
          narrow
            ? { right: 12, bottom: 12 }
            : {
                left: Math.min(pos.x + 220, (typeof window !== "undefined" ? window.innerWidth : 1200) - 96),
                top: pos.y,
              }
        }
        onPointerDown={(e) => startDragMove(e, true)}
        onClick={() => {
          if (narrow) updatePlace((prev) => ({ ...prev, open: true }))
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (!hoverOpenTimer.current) {
            hoverOpenTimer.current = setTimeout(() => {
              hoverOpenTimer.current = null
              updatePlace((prev) => ({ ...prev, open: true }))
            }, 450)
          }
        }}
        onDragLeave={() => {
          if (hoverOpenTimer.current) {
            clearTimeout(hoverOpenTimer.current)
            hoverOpenTimer.current = null
          }
        }}
        onDrop={handleDrop}
        className={`fixed z-40 inline-flex h-8 min-w-10 items-center gap-1.5 rounded-md border bg-card/95 px-2.5 font-mono text-xs font-semibold shadow-lg transition-transform ${
          hot ? "scale-105 border-primary text-primary ring-2 ring-primary/30" : "border-chart-2/40 text-foreground"
        }`}
      >
        <Icon name="folder-down" size={14} className="text-chart-2" />
        <span>{hot ? "Drop here" : items.length}</span>
      </Button>
    )
  }

  // Open pad layout classes (floating, docked left/right/bottom, or narrow bottom sheet).
  const isDockedBottom = !narrow && place.dock === "bottom"
  const containerPosClass = narrow
    ? "inset-x-0 bottom-0 h-[56vh] w-auto flex-col"
    : place.dock === "right"
      ? "top-9 right-2 bottom-2 w-[300px] flex-col"
      : place.dock === "left"
        ? "top-9 left-2 bottom-2 w-[300px] flex-col"
        : place.dock === "bottom"
          ? "right-2 bottom-2 left-2 h-[190px] w-auto flex-row"
          : "w-[300px] max-h-[min(460px,calc(100vh-64px))] flex-col"

  return (
    <>
      {snapPreview && (
        <div
          data-slot="droppad-snap-preview"
          className={`pointer-events-none fixed z-30 rounded-md border border-dashed border-primary bg-primary/10 ${
            snapPreview === "right"
              ? "top-9 right-2 bottom-2 w-[300px]"
              : snapPreview === "left"
                ? "top-9 bottom-2 left-2 w-[300px]"
                : "right-2 bottom-2 left-2 h-[190px]"
          }`}
        />
      )}
      <section
        ref={padRef}
        aria-label="Drop Pad"
        data-slot="droppad-region"
        data-dock={place.dock ?? "float"}
        style={!narrow && !place.dock ? { left: pos.x, top: pos.y } : undefined}
        onDragOver={(e) => {
          if (e.dataTransfer.types.includes("application/x-surface-droppad-internal")) return
          e.preventDefault()
          setDragOver(true)
        }}
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setDragOver(false)
          }
        }}
        onDrop={handleDrop}
        onKeyDown={(e) => {
          if (e.key === "Escape") {
            e.stopPropagation()
            updatePlace((prev) => ({ ...prev, open: false }))
            return
          }
          if (items.length === 0) return
          const idx = items.findIndex((i) => i.id === selectedItemId)
          if (e.key === "ArrowDown") {
            e.preventDefault()
            const next = items[Math.min(idx + 1, items.length - 1)] ?? items[0]
            if (next) setSelectedItemId(next.id)
          } else if (e.key === "ArrowUp") {
            e.preventDefault()
            const prev = items[Math.max(idx - 1, 0)] ?? items[0]
            if (prev) setSelectedItemId(prev.id)
          } else if ((e.key === "Delete" || e.key === "Backspace") && selectedItemId) {
            e.preventDefault()
            void removeItem(selectedItemId)
          } else if (e.key === "Enter" && selectedItemId) {
            const it = items.find((i) => i.id === selectedItemId)
            if (it) openCite({ kind: it.kind === "file" ? "path" : "ref", canonical: it.ref_or_path })
          }
        }}
        className={`fixed z-40 flex ${containerPosClass}`}
      >
        <Input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            const files = e.target.files
            if (!files || files.length === 0) return
            void addItemsToActivePad(
              Array.from(files).map((f) => ({
                kind: "file" as const,
                ref_or_path: f.name,
                label: f.name,
                sub: `from your computer · ${Math.max(1, Math.round(f.size / 1024))} KB`,
              })),
            )
            e.target.value = ""
          }}
        />

        {/* Main Pad Box */}
        <div
          className={`relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden rounded-md border bg-card/95 shadow-2xl backdrop-blur-md ${
            dragOver ? "border-primary ring-2 ring-primary/30" : "border-chart-2/40"
          }`}
        >
          {/* Header */}
          <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border px-1.5 font-mono text-xs">
            {!narrow && (
              <Button
                type="button"
                variant="ghost"
                size="icon-xs"
                aria-label="Move the Drop Pad. Drag to an edge to dock."
                title="Drag to move. Drag to left, right, or bottom edge to dock."
                onPointerDown={(e) => startDragMove(e, false)}
                className="grid h-6 w-5 cursor-grab place-items-center p-0 text-muted-foreground hover:text-foreground active:cursor-grabbing"
              >
                <Icon name="grip-vertical" size={13} />
              </Button>
            )}

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="ghost" size="xs" className="h-6 gap-1 px-1.5 font-mono text-xs font-semibold">
                    <Icon name="folder-down" size={13} className="text-chart-2" />
                    <span className="max-w-32 truncate">{activePad.title}</span>
                    <Icon name="chevron-down" size={11} className="text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="start" className="min-w-48">
                {pads.map((p) => (
                  <DropdownMenuItem key={p.id} onClick={() => updatePlace((prev) => ({ ...prev, activePadId: p.id }))}>
                    <Icon name="folder-down" size={13} className="text-chart-2" />
                    <span className="flex-1 truncate">{p.title}</span>
                    <Badge variant="secondary" className="ml-2 h-4 px-1 font-mono text-[10px]">
                      {p.items?.length ?? 0}
                    </Badge>
                  </DropdownMenuItem>
                ))}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  onClick={() => {
                    setNewPadTitle("")
                    setCreatingPad(true)
                  }}
                >
                  <Icon name="plus" size={13} />
                  <span>New pad…</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Badge variant="secondary" className="h-4.5 px-1.5 font-mono text-[10px]">
              {items.length}
            </Badge>
            <span className="flex-1" />

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button variant="ghost" size="icon-xs" aria-label="Pad actions" title="Pad actions">
                    <Icon name="ellipsis" size={13} />
                  </Button>
                }
              />
              <DropdownMenuContent align="end" className="min-w-48">
                <DropdownMenuItem
                  onClick={() => {
                    setRenamePadTitle(activePad.title)
                    setRenamingPad(true)
                  }}
                >
                  <Icon name="pencil" size={13} />
                  <span>Rename pad…</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setNewPadTitle("")
                    setCreatingPad(true)
                  }}
                >
                  <Icon name="plus" size={13} />
                  <span>New pad…</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => setStagingOps(true)}>
                  <Icon name="folder-sync" size={13} />
                  <span>Stage as file operations…</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem onClick={() => updatePlace((prev) => ({ ...prev, dock: "right" }))}>
                  <Icon name="panel-right" size={13} />
                  <span>Dock right</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => updatePlace((prev) => ({ ...prev, dock: "left" }))}>
                  <Icon name="panel-left" size={13} />
                  <span>Dock left</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => updatePlace((prev) => ({ ...prev, dock: "bottom" }))}>
                  <Icon name="panel-bottom" size={13} />
                  <span>Dock bottom</span>
                </DropdownMenuItem>
                <DropdownMenuItem onClick={() => updatePlace((prev) => ({ ...prev, dock: null }))}>
                  <Icon name="app-window" size={13} />
                  <span>Float</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={items.length === 0}
                  onClick={() => {
                    void persistPadItems(activePad, [])
                    showObjectActionToast(`Cleared ${activePad.title}`)
                  }}
                >
                  <Icon name="trash" size={13} />
                  <span>Clear pad</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <Button
              variant="ghost"
              size="icon-xs"
              aria-label="Hide the Drop Pad"
              title="Hide (⌃⌥D or Esc)"
              onClick={() => updatePlace((prev) => ({ ...prev, open: false }))}
            >
              <Icon name="minus" size={13} />
            </Button>
          </div>

          {/* Inline New Pad / Rename / Stage File Operations Bar */}
          {creatingPad && (
            <form
              className="flex items-center gap-1 border-b border-border bg-muted/40 p-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                void handleCreateNewPad()
              }}
            >
              <Input
                autoFocus
                value={newPadTitle}
                onChange={(e) => setNewPadTitle(e.target.value)}
                placeholder="New pad name…"
                className="h-6 text-xs"
              />
              <Button size="xs" type="submit" disabled={!newPadTitle.trim()}>
                Create
              </Button>
              <Button size="xs" variant="ghost" type="button" onClick={() => setCreatingPad(false)}>
                Cancel
              </Button>
            </form>
          )}

          {renamingPad && (
            <form
              className="flex items-center gap-1 border-b border-border bg-muted/40 p-1.5"
              onSubmit={(e) => {
                e.preventDefault()
                void handleRenamePad()
              }}
            >
              <Input
                autoFocus
                value={renamePadTitle}
                onChange={(e) => setRenamePadTitle(e.target.value)}
                placeholder="Pad title…"
                className="h-6 text-xs"
              />
              <Button size="xs" type="submit" disabled={!renamePadTitle.trim()}>
                Save
              </Button>
              <Button size="xs" variant="ghost" type="button" onClick={() => setRenamingPad(false)}>
                Cancel
              </Button>
            </form>
          )}

          {stagingOps && (
            <div className="flex flex-col gap-1.5 border-b border-border bg-muted/40 p-2 text-xs">
              <div className="flex items-center justify-between font-mono text-[11px] font-semibold">
                <span>Stage file operations for Requests approval</span>
                <Button size="icon-xs" variant="ghost" onClick={() => setStagingOps(false)}>
                  <Icon name="x" size={12} />
                </Button>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant={operation === "copy" ? "default" : "outline"}
                  onClick={() => setOperation("copy")}
                >
                  Copy
                </Button>
                <Button
                  size="xs"
                  variant={operation === "move" ? "default" : "outline"}
                  onClick={() => setOperation("move")}
                >
                  Move
                </Button>
                <Input
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  placeholder="Target directory…"
                  className="h-6 flex-1 font-mono text-xs"
                />
              </div>
              <div className="flex justify-end gap-1">
                <Button size="xs" onClick={() => void handleStageFileOperations()}>
                  Send to Requests
                </Button>
              </div>
            </div>
          )}

          {/* Items List or Empty State */}
          {items.length > 0 ? (
            <div
              role="listbox"
              aria-label={`Items in ${activePad.title}`}
              className={`flex min-h-[60px] flex-1 gap-1 overflow-y-auto p-1.5 ${
                isDockedBottom ? "flex-row flex-wrap content-start" : "flex-col"
              }`}
            >
              {items.map((it) => {
                const sub =
                  typeof it.metadata?.sub === "string"
                    ? it.metadata.sub
                    : it.ref_or_path !== it.label
                      ? it.ref_or_path
                      : it.kind
                const by = typeof it.metadata?.by === "string" ? it.metadata.by : undefined
                const selected = selectedItemId === it.id
                return (
                  <div
                    key={it.id}
                    role="option"
                    tabIndex={0}
                    aria-selected={selected}
                    data-droppad-item={it.id}
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-surface-droppad-internal", it.id)
                      e.dataTransfer.setData(
                        "application/x-surface-cite",
                        JSON.stringify({
                          ref: it.ref_or_path,
                          title: it.label,
                          kind: it.kind,
                        }),
                      )
                      e.dataTransfer.setData("text/plain", it.ref_or_path)
                      e.dataTransfer.effectAllowed = "copy"
                    }}
                    onClick={() => setSelectedItemId(it.id)}
                    onDoubleClick={() =>
                      openCite({ kind: it.kind === "file" ? "path" : "ref", canonical: it.ref_or_path })
                    }
                    className={`group flex min-w-0 cursor-grab items-center gap-2 rounded-sm border bg-muted/60 py-1 pr-1 pl-2 transition-colors ${
                      isDockedBottom ? "w-60" : "w-full"
                    } ${selected ? "border-primary/60 bg-primary/5" : "border-border/60 hover:border-border"}`}
                  >
                    {by ? (
                      <span title={`Added by ${by}`} className="shrink-0 text-chart-4">
                        <Icon name="bot" size={13} />
                      </span>
                    ) : (
                      <Icon
                        name={it.kind === "file" ? "file" : it.kind === "note" ? "file-text" : "link-2"}
                        size={13}
                        className="shrink-0 text-chart-2"
                      />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col">
                      <span className="truncate font-mono text-xs text-foreground">{it.label}</span>
                      <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                        {by ? `added by ${by} · ` : ""}
                        {sub}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100">
                      <ObjectActionsMenu
                        object={{
                          kind: `droppad.${it.kind}`,
                          id: it.ref_or_path,
                          title: it.label,
                          subtitle: sub,
                        }}
                        size="icon-xs"
                      />
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="size-5 text-muted-foreground hover:text-destructive"
                        aria-label={`Remove ${it.label}`}
                        title="Remove (Del)"
                        onClick={(e) => {
                          e.stopPropagation()
                          void removeItem(it.id)
                        }}
                      >
                        <Icon name="x" size={12} />
                      </Button>
                    </div>
                  </div>
                )
              })}
            </div>
          ) : (
            <div className="grid flex-1 place-content-center gap-1 px-3.5 py-4 text-center text-muted-foreground text-xs">
              <strong className="font-mono text-foreground text-xs">Nothing here yet</strong>
              <span>Drop files, references, links, or text onto the target below.</span>
            </div>
          )}

          {/* Footer */}
          <div className="flex shrink-0 items-center gap-1.5 border-t border-border/70 p-1.5">
            <Button
              size="xs"
              disabled={items.length === 0}
              onClick={handleShareAllToFrontChat}
              className="gap-1 font-mono text-[11px]"
            >
              <Icon name="forward" size={12} />
              Share with agent
            </Button>
            <Button
              size="xs"
              variant="ghost"
              disabled={items.length === 0}
              onClick={handleCopyAllIds}
              className="gap-1 font-mono text-[11px]"
            >
              <Icon name="hash" size={12} />
              Copy ids
            </Button>
            <span className="flex-1" />
            <Button
              size="xs"
              variant="ghost"
              onClick={() => fileInputRef.current?.click()}
              className="font-mono text-[11px]"
            >
              Add…
            </Button>
          </div>
        </div>

        {/* Drop-Target Drawer (slides out from under the pad, or right end when docked bottom) */}
        {!narrow && (
          <div
            data-slot="droppad-drawer"
            data-open={drawerOpen}
            className={`relative z-0 flex shrink-0 self-center overflow-hidden border border-chart-2/30 bg-card/90 shadow-xl ${
              isDockedBottom
                ? "-ml-px h-[90%] flex-row rounded-r-lg border-l-0"
                : "-mt-px w-[90%] flex-col rounded-b-lg border-t-0"
            }`}
          >
            <Button
              type="button"
              variant="ghost"
              tabIndex={drawerOpen ? 0 : -1}
              aria-label="Drop target. Drop files, references, links or text here, or click to choose files."
              onClick={() => fileInputRef.current?.click()}
              className={`relative grid place-items-center overflow-hidden rounded-none p-0 transition-all duration-150 ${
                isDockedBottom ? (drawerOpen ? "h-full w-48" : "h-full w-0") : drawerOpen ? "h-24 w-full" : "h-0 w-full"
              }`}
            >
              <span
                className={`size-2 rounded-full ${
                  dragOver ? "bg-primary ring-4 ring-primary/30" : "bg-chart-2/70 ring-4 ring-chart-2/20"
                }`}
              />
              <span
                className={`absolute inset-x-0 bottom-1.5 text-center font-mono text-[10.5px] ${
                  dragOver ? "text-primary" : "text-muted-foreground"
                }`}
              >
                {dragOver ? `release to add to ${activePad.title}` : "drop here · or click to choose files"}
              </span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              aria-expanded={drawerOpen}
              aria-label="Toggle drop target drawer"
              title={drawerOpen ? "Close the drop target" : "Open the drop target"}
              onClick={() =>
                updatePlace((prev) => ({
                  ...prev,
                  drawerPinned: drawerOpen ? (items.length > 0 ? null : false) : true,
                }))
              }
              className={`grid place-items-center rounded-none p-0 text-muted-foreground hover:bg-accent/50 hover:text-foreground ${
                isDockedBottom ? "h-full w-3.5" : "h-3.5 w-full"
              }`}
            >
              <span className={`block rounded-full bg-current ${isDockedBottom ? "h-7 w-0.5" : "h-0.5 w-7"}`} />
            </Button>
          </div>
        )}
      </section>
    </>
  )
}
