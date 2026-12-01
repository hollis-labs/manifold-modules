/**
 * DropPadOverlay: the global Drop Pad system region (Contract Rule 14 / P9).
 *
 * - Three visibility states: hidden (nothing on the desk; default on a fresh profile),
 *   minimised (floating puck or docked edge tab), and open (full pad + drawer).
 * - The top bar icon and Ctrl+Alt+D (`droppad.toggle`) show and hide the pad: if anything
 *   is showing (open or minimised), hide it all; if hidden, open the pad and focus it.
 * - The pad's own "–" button and Esc minimise to the puck/tab; clicking the puck/tab opens.
 * - Floats where placed, or docks to the left, right, or bottom edge when dragged near an edge.
 * - A docked, open pad takes its own strip inside the desk canvas (between the windows and
 *   the agent panel) so nothing is covered.
 * - Clamps its drawn position using measured dimensions so the open pad (including drawer) and
 *   minimised button always stay inside the desk (below the top bar, 8px clear of edges) without
 *   mutating the saved anchor position.
 * - Drop target is a drawer under the pad (or on the right end when docked bottom): closed, it is
 *   a 13px tab; open, 108px with concentric rings, crosshair, centre bullseye, and caption;
 *   top-edge shadow from the pad above it.
 */

import {
  attachAgentContext,
  type Desk,
  detectCiteRefs,
  formatObjectRef,
  Icon,
  citeIcon as iconFor,
  type ModuleAPI,
  ObjectActionsMenu,
  openCite,
  registerObjectAction,
  showObjectActionToast,
  useEvent,
} from "@hollis-labs/surface-page/sdk"
import { type DragEvent, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { BarButton } from "@/components/ui/bar-button"
import { Button } from "@/components/ui/button"
import { DockHandle } from "@/components/ui/dock-handle"
import { DropZone } from "@/components/ui/drop-zone"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Input } from "@/components/ui/input"
import { Item } from "@/components/ui/item"
import {
  applyDropPadShowHideToggle,
  clampOpenPadPos,
  clampPuckPos,
  type DropPadDock,
  type DropPadPlace,
  PAD_WIDTH,
  PLACE_STORAGE_KEY,
  PUCK_OFFSET,
  parseDropPadPlace,
} from "./droppad-place"

export type { DropPadDock, DropPadPlace }

export interface DropPadStatus {
  hidden: boolean
  open: boolean
  showing: boolean
  count: number
  title: string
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

export function loadDropPadPlace(): DropPadPlace {
  try {
    return parseDropPadPlace(localStorage.getItem(PLACE_STORAGE_KEY))
  } catch {
    return parseDropPadPlace(null)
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

/**
 * Show or hide the Drop Pad from the top bar or Ctrl+Alt+D (`droppad.toggle`).
 * - With no argument: if anything of the pad is showing (open or minimised), hide it all;
 *   if nothing is showing (hidden), show the pad open and focus it.
 * - With `open: true`: show the pad open and focus it.
 * - With `open: false`: hide the pad completely.
 */
export function toggleDropPad(open?: boolean) {
  window.dispatchEvent(new CustomEvent("surface:droppad-toggle", { detail: { open } }))
}

function extractDroppedItemsFromDataTransfer(dt: DataTransfer) {
  const out: {
    kind: "file" | "ref" | "link" | "note"
    ref_or_path: string
    label: string
    sub?: string
    citeKind?: string
  }[] = []
  const citeRaw = dt.getData("application/x-surface-cite")
  if (citeRaw) {
    try {
      const parsed = JSON.parse(citeRaw) as {
        ref?: string
        canonical?: string
        raw?: string
        title?: string
        label?: string
        kind?: string
        sub?: string
      }
      const refToken = parsed.ref || parsed.raw || parsed.canonical
      if (refToken) {
        const display = parsed.title || parsed.label || refToken
        const isFile = parsed.kind === "file" || parsed.kind === "path" || parsed.kind === "path.relative"
        const isUrl = parsed.kind === "url" || /^https?:\/\//i.test(refToken)
        out.push({
          kind: isFile ? "file" : isUrl ? "link" : "ref",
          ref_or_path: refToken,
          label: display,
          sub: parsed.sub || (display !== refToken ? refToken : parsed.kind || "reference"),
          citeKind: parsed.kind,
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
        kind: "link",
        ref_or_path: first,
        label: first.replace(/^https?:\/\//, ""),
        sub: "Web page",
        citeKind: "url",
      })
      return out
    }
  }
  const plain = dt.getData("text/plain")?.trim()
  if (plain) {
    const compact = plain.replace(/\s+/g, " ")
    if (/^https?:\/\/\S+$/i.test(compact)) {
      out.push({
        kind: "link",
        ref_or_path: compact,
        label: compact.replace(/^https?:\/\//, ""),
        sub: "Web page",
        citeKind: "url",
      })
      return out
    }
    const detected = detectCiteRefs(compact)
    if (detected.length === 1 && detected[0]?.start === 0 && detected[0]?.end === compact.length) {
      const hit = detected[0]
      const isFile = hit.kind === "path" || hit.kind === "path.relative"
      out.push({
        kind: isFile ? "file" : "ref",
        ref_or_path: compact,
        label: compact,
        sub: hit.label,
        citeKind: hit.kind,
      })
      return out
    }
    if (/^[a-z0-9_.-]+:[a-z0-9_./-]+$/i.test(compact)) {
      out.push({
        kind: "ref",
        ref_or_path: compact,
        label: compact,
        sub: "reference",
      })
      return out
    }
    out.push({
      kind: "note",
      ref_or_path: compact,
      label: compact.length > 46 ? `“${compact.slice(0, 45)}…”` : `“${compact}”`,
      sub: `${plain.length} characters`,
    })
  }
  return out
}

/**
 * Render the appropriate icon for a Drop Pad item:
 * - File icon for files
 * - The reference kind's own cite icon for references
 * - Link icon for web links
 * - Text lines icon (`text-align-start`) for selected or pasted text
 */
function ItemKindIcon({ item }: { item: ServerDropPadItem }) {
  const metaKind = typeof item.metadata?.citeKind === "string" ? item.metadata.citeKind : ""
  const itemKind = item.kind
  if (itemKind === "file" || metaKind === "path" || metaKind === "path.relative") {
    return <Icon name="file" size={14} className="shrink-0 text-chart-2" />
  }
  if (itemKind === "note" || itemKind === "text") {
    return <Icon name="text-align-start" size={14} className="shrink-0 text-chart-2" />
  }
  if (itemKind === "link" || metaKind === "url" || /^https?:\/\//i.test(item.ref_or_path)) {
    return <Icon name="link-2" size={14} className="shrink-0 text-chart-2" />
  }
  // Resolve the cite kind for a reference so it uses the same icon as its cite chip.
  const detectedKind =
    metaKind || detectCiteRefs(item.ref_or_path)[0]?.kind || detectCiteRefs(item.label)[0]?.kind || ""
  if (detectedKind) {
    const LucideCmp = iconFor(detectedKind)
    return <LucideCmp size={14} className="shrink-0 text-chart-2" />
  }
  return <Icon name="crosshair" size={14} className="shrink-0 text-chart-2" />
}

/**
 * The top bar's Drop Pad button:
 * - Lit and `aria-pressed` whenever the pad is showing (open or minimised).
 * - Clicking hides everything if showing, or opens the pad if hidden.
 * - While hidden and holding items, shows the item count badge like Inbox.
 * - While hidden and something is being dragged on the page, acts as the drop target:
 *   lights in the accent, dropping adds to the active pad with a toast, and holding over
 *   it for ~450ms opens the pad.
 */
export function DropPadBarButton({ status }: { status: DropPadStatus }) {
  const [pageDragging, setPageDragging] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const hoverTimer = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const onStart = (e: globalThis.DragEvent) => {
      const target = e.target as HTMLElement | null
      if (target?.closest?.("[data-droppad-item]")) return
      setPageDragging(true)
    }
    const onEnd = () => {
      setPageDragging(false)
      setDragOver(false)
      if (hoverTimer.current) {
        clearTimeout(hoverTimer.current)
        hoverTimer.current = null
      }
    }
    window.addEventListener("dragstart", onStart)
    window.addEventListener("dragend", onEnd)
    window.addEventListener("drop", onEnd)
    return () => {
      window.removeEventListener("dragstart", onStart)
      window.removeEventListener("dragend", onEnd)
      window.removeEventListener("drop", onEnd)
      if (hoverTimer.current) clearTimeout(hoverTimer.current)
    }
  }, [])

  const clearHover = () => {
    if (hoverTimer.current) {
      clearTimeout(hoverTimer.current)
      hoverTimer.current = null
    }
  }

  const hotTarget = status.hidden && (pageDragging || dragOver)
  const showCount = status.hidden && status.count > 0

  return (
    <BarButton
      icon={<Icon name="folder-down" size={14} />}
      label={status.showing ? "Hide Drop Pad" : showCount ? `Show Drop Pad (${status.count} items)` : "Show Drop Pad"}
      title="Drop Pad"
      shortcut="⌃⌥D"
      on={status.showing || hotTarget}
      pressed={status.showing}
      data-slot="droppad-bar-button"
      data-hot={hotTarget || undefined}
      className={hotTarget ? "border border-primary/70 bg-accent text-primary shadow-[var(--glow)]" : ""}
      onClick={() => toggleDropPad()}
      onDragOver={(e) => {
        if (e.dataTransfer.types.includes("application/x-surface-droppad-internal")) return
        e.preventDefault()
        e.dataTransfer.dropEffect = "copy"
        if (!dragOver) setDragOver(true)
        if (status.hidden && !hoverTimer.current) {
          hoverTimer.current = setTimeout(() => {
            hoverTimer.current = null
            toggleDropPad(true)
          }, 450)
        }
      }}
      onDragLeave={() => {
        setDragOver(false)
        clearHover()
      }}
      onDrop={(e) => {
        if (e.dataTransfer.types.includes("application/x-surface-droppad-internal")) return
        e.preventDefault()
        e.stopPropagation()
        setDragOver(false)
        setPageDragging(false)
        clearHover()
        const extracted = extractDroppedItemsFromDataTransfer(e.dataTransfer)
        for (const item of extracted) {
          window.dispatchEvent(
            new CustomEvent("surface:droppad-add", {
              detail: {
                kind: item.kind,
                ref_or_path: item.ref_or_path,
                label: item.label,
                sub: item.sub,
                citeKind: item.citeKind,
              },
            }),
          )
        }
      }}
    >
      {showCount && (
        <Badge size="xs" variant="secondary">
          {status.count > 99 ? "99+" : status.count}
        </Badge>
      )}
    </BarButton>
  )
}

export function DropPadOverlay({
  narrow = false,
  api,
  desk,
  canvas,
  onDockStripChange,
  onStatusChange,
}: {
  narrow?: boolean
  api: ModuleAPI
  desk: Desk
  canvas: HTMLElement
  onDockStripChange?: (dock: DropPadDock) => void
  onStatusChange?: (status: DropPadStatus) => void
}) {
  // A fresh token per committed mount/API binding; StrictMode replay never revives
  // work started by a departed instance. Already-issued HTTP writes may finish.
  const lifetime = useRef({ active: false, api })
  useLayoutEffect(() => {
    const scope = { active: true, api }
    lifetime.current = scope
    return () => {
      scope.active = false
    }
  }, [api])
  const pendingAdds = useRef<Promise<void>>(Promise.resolve())
  const [place, setPlaceState] = useState<DropPadPlace>(loadDropPadPlace)
  const updatePlace = useCallback((updater: (prev: DropPadPlace) => DropPadPlace) => {
    setPlaceState((prev) => {
      const next = updater(prev)
      savePlace(next)
      return next
    })
  }, [])

  const [pads, setPads] = useState<ServerDropPad[]>([FALLBACK_PAD])
  const padsRef = useRef(pads)
  useLayoutEffect(() => {
    padsRef.current = pads
  }, [pads])
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null)
  const [pageDragging, setPageDragging] = useState(false)
  const [dragOver, setDragOver] = useState(false)
  const [snapPreview, setSnapPreview] = useState<DropPadDock>(null)
  const [creatingPad, setCreatingPad] = useState(false)
  const [newPadTitle, setNewPadTitle] = useState("")
  const [renamingPad, setRenamingPad] = useState(false)
  const [renamePadTitle, setRenamePadTitle] = useState("")
  const [stagingOps, setStagingOps] = useState(false)
  const [targetDir, setTargetDir] = useState("")
  const [operation, setOperation] = useState<"copy" | "move">("copy")
  const [pendingFocus, setPendingFocus] = useState(false)
  const fileInputRef = useRef<HTMLInputElement>(null)
  const padRef = useRef<HTMLDivElement>(null)
  const hoverOpenTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const cancelMove = useRef<(() => void) | null>(null)
  useEffect(
    () => () => {
      if (hoverOpenTimer.current) clearTimeout(hoverOpenTimer.current)
      cancelMove.current?.()
    },
    [],
  )

  // Measured bounds of the desk container and the rendered pad/puck so we can clamp the drawn
  // coordinates inside the desk without altering the saved anchor `place.pos`.
  const [bounds, setBounds] = useState<{
    deskW: number
    deskH: number
    elW: number
    elH: number
  }>({
    deskW: typeof window !== "undefined" ? window.innerWidth : 1280,
    deskH: typeof window !== "undefined" ? window.innerHeight - 32 : 768,
    elW: 300,
    elH: 232,
  })

  const refreshPads = useCallback(async () => {
    const scope = lifetime.current
    if (!scope.active) return
    try {
      const res = await api.get<ServerDropPad[]>("droppads")
      if (!scope.active) return
      if (Array.isArray(res) && res.length > 0) {
        setPads(res)
      } else {
        const created = await api
          .post<ServerDropPad>("droppads", {
            id: "dp_scratch",
            title: "Scratch",
            summary: "Shared drag-and-drop pad for files, references, links, and notes.",
            mode: "collection",
            operation: "reference",
            items: [],
          })
          .catch(() => FALLBACK_PAD)
        if (scope.active) setPads([created])
      }
    } catch {
      // Keep the current pad on a transient route failure.
    }
  }, [api])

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
  const activePadRef = useRef(activePad)
  useLayoutEffect(() => {
    activePadRef.current = activePad
  }, [activePad])
  const items = activePad.items ?? []
  const showing = !place.hidden

  // Let the contribution reserve its strip for a docked, open pad.
  // Hidden or minimised pads reserve no strip.
  useEffect(() => {
    const activeDock = !narrow && !place.hidden && place.open ? place.dock : null
    onDockStripChange?.(activeDock)
  }, [narrow, place.hidden, place.open, place.dock, onDockStripChange])

  // Report live status to the contribution's toolbar button.
  useEffect(() => {
    onStatusChange?.({
      hidden: place.hidden,
      open: !place.hidden && place.open,
      showing: !place.hidden,
      count: items.length,
      title: activePad.title,
    })
  }, [place.hidden, place.open, items.length, activePad.title, onStatusChange])

  useEvent<{ open?: boolean }>("align.droppad.toggle", ({ data }) => toggleDropPad(data?.open))

  // Listen to toggle command (`droppad.toggle` / Ctrl+Alt+D / top bar button).
  // If anything of the pad is showing (open or minimised), hide it all.
  // If nothing is showing (hidden), show the pad open and put the keyboard in it.
  useEffect(() => {
    const onToggle = (e: Event) => {
      const detail = (e as CustomEvent<{ open?: boolean }>).detail
      updatePlace((prev) => {
        const next = applyDropPadShowHideToggle(prev, detail?.open)
        if (!next.hidden && next.open) {
          setPendingFocus(true)
        }
        return next
      })
    }
    window.addEventListener("surface:droppad-toggle", onToggle)
    return () => window.removeEventListener("surface:droppad-toggle", onToggle)
  }, [updatePlace])

  // When opened via top bar icon or Ctrl+Alt+D, focus the pad (first item, or the pad region).
  useEffect(() => {
    if (!pendingFocus) return
    if (place.hidden || !place.open) return
    setPendingFocus(false)
    requestAnimationFrame(() => {
      const root = padRef.current
      if (!root) return
      const firstItem = root.querySelector<HTMLElement>("[data-droppad-item]")
      if (firstItem) {
        firstItem.focus()
        return
      }
      root.focus()
    })
  }, [pendingFocus, place.hidden, place.open])

  const persistPadItems = useCallback(
    async (pad: ServerDropPad, nextItems: ServerDropPadItem[]) => {
      const scope = lifetime.current
      if (!scope.active) return false
      try {
        await api.put(`droppads/${encodeURIComponent(pad.id)}`, { items: nextItems })
        if (!scope.active) return false
        if (activePadRef.current.id === pad.id) activePadRef.current = { ...pad, items: nextItems }
        padsRef.current = padsRef.current.map((p) => (p.id === pad.id ? { ...p, items: nextItems } : p))
        setPads((prev) => prev.map((p) => (p.id === pad.id ? { ...p, items: nextItems } : p)))
        return true
      } catch (error) {
        if (!scope.active) return false
        showObjectActionToast(error instanceof Error ? error.message : "Could not save Drop Pad changes.")
        return false
      }
    },
    [api],
  )

  const addItemsToActivePad = useCallback(
    (
      incoming: {
        kind: "file" | "ref" | "link" | "note"
        ref_or_path: string
        label: string
        sub?: string
        by?: string
        citeKind?: string
      }[],
      success?: (added: ServerDropPadItem[]) => string,
    ) => {
      const scope = lifetime.current
      const padId = activePadRef.current.id
      const add = pendingAdds.current.then(async () => {
        if (!scope.active || incoming.length === 0) return
        const activePad = padsRef.current.find((pad) => pad.id === padId)
        if (!activePad) return
        const current = activePad.items ?? []
        const added: ServerDropPadItem[] = []
        for (const inc of incoming) {
          if ([...current, ...added].some((i) => i.ref_or_path === inc.ref_or_path || i.label === inc.label)) {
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
              ...(inc.citeKind ? { citeKind: inc.citeKind } : {}),
            },
          })
        }
        if (added.length === 0) return
        const nextItems = [...added, ...current]
        const saved = await persistPadItems(activePad, nextItems)
        if (!scope.active || !saved) return
        showObjectActionToast(
          success
            ? success(added)
            : added.length === 1
              ? `Added ${added[0]?.label} to ${activePad.title}`
              : `Added ${added.length} items to ${activePad.title}`,
        )
      })
      pendingAdds.current = add.catch(() => {})
      return add
    },
    [persistPadItems],
  )

  // Actions exist only while this implementation is mounted. Core placements know
  // ObjectRefs and the action registry, never Align payloads or private events.
  useEffect(() => {
    const single = registerObjectAction({
      id: "builtin.send-droppad", // Retain the existing public action ID.
      label: "Send to Drop Pad",
      icon: "folder-input",
      group: "share",
      order: 15,
      quick: true,
      when: (obj) => obj.kind !== "surface.reference-tray",
      run: async (obj) => {
        const ref = formatObjectRef(obj)
        const path = obj.path || ref
        const label = obj.title || obj.id
        const rawKind = obj.kind === "files.file" || obj.kind === "path" ? "file" : "ref"
        await addItemsToActivePad(
          [
            {
              kind: rawKind === "file" ? "file" : /^https?:\/\//i.test(path) ? "link" : "ref",
              ref_or_path: path,
              label,
              sub: label !== path ? path : rawKind,
              citeKind: rawKind,
            },
          ],
          () => `Added ${obj.title || ref} to Drop Pad`,
        )
      },
    })
    const tray = registerObjectAction({
      id: "align.droppad.add-references",
      label: "Add all to Drop Pad",
      icon: "folder-plus",
      when: (obj) => obj.kind === "surface.reference-tray" && Array.isArray(obj.meta?.refs),
      run: async (obj) => {
        const refs = (Array.isArray(obj.meta?.refs) ? obj.meta.refs : []).filter(
          (ref): ref is string => typeof ref === "string",
        )
        await addItemsToActivePad(
          refs.map((ref) => ({
            kind: /^https?:\/\//i.test(ref) ? "link" : "ref",
            ref_or_path: ref,
            label: ref,
            sub: "reference",
          })),
          (added) => `Added ${added.length} references to Drop Pad`,
        )
      },
    })
    return () => {
      single()
      tray()
    }
  }, [addItemsToActivePad])

  // Private to Align: the toolbar drop target can forward extracted items here.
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
          citeKind?: string
        }>
      ).detail
      if (!detail) return
      if (Array.isArray(detail.items) && detail.items.length > 0) {
        void addItemsToActivePad(
          detail.items.map((it) => {
            const isFile = it.kind === "file" || it.kind === "path" || it.kind === "path.relative"
            const isLink = it.kind === "url" || it.kind === "link" || /^https?:\/\//i.test(it.ref)
            return {
              kind: isFile ? "file" : isLink ? "link" : "ref",
              ref_or_path: it.ref,
              label: it.title || it.ref,
              sub: it.ref !== it.title ? it.ref : it.kind || "reference",
              by: it.by,
              citeKind: it.kind,
            }
          }),
        )
        return
      }
      if (detail.ref_or_path) {
        const rawKind = detail.kind ?? ""
        const isFile = rawKind === "file" || rawKind === "path" || rawKind === "path.relative"
        const isNote = rawKind === "note" || rawKind === "text"
        const isLink = rawKind === "link" || rawKind === "url" || /^https?:\/\//i.test(detail.ref_or_path)
        void addItemsToActivePad([
          {
            kind: isFile ? "file" : isNote ? "note" : isLink ? "link" : "ref",
            ref_or_path: detail.ref_or_path,
            label: detail.label || detail.ref_or_path,
            sub:
              detail.sub ||
              (detail.label && detail.label !== detail.ref_or_path ? detail.ref_or_path : detail.kind || "reference"),
            by: detail.by,
            citeKind: detail.citeKind || detail.kind,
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

  const drawerOpen = pageDragging || (place.drawerPinned ?? items.length === 0)

  // Measure the desk container and the rendered pad/puck element whenever size, items, drawer, or window changes.
  useLayoutEffect(() => {
    if (place.hidden || narrow) return
    const el = padRef.current
    if (!el) return
    const parent = canvas
    const measure = () => {
      const pRect = parent.getBoundingClientRect()
      const eRect = el.getBoundingClientRect()
      const nextDeskW = pRect.width || window.innerWidth
      const nextDeskH = pRect.height || window.innerHeight
      const nextElW = eRect.width || (place.open ? 300 : 44)
      const nextElH = eRect.height || (place.open ? 232 : 34)
      setBounds((prev) =>
        prev.deskW === nextDeskW && prev.deskH === nextDeskH && prev.elW === nextElW && prev.elH === nextElH
          ? prev
          : { deskW: nextDeskW, deskH: nextDeskH, elW: nextElW, elH: nextElH },
      )
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(el)
    ro.observe(parent)
    window.addEventListener("resize", measure)
    return () => {
      ro.disconnect()
      window.removeEventListener("resize", measure)
    }
  }, [place.hidden, place.open, narrow, canvas])

  const handleDrop = (e: DragEvent) => {
    if (e.dataTransfer.types.includes("application/x-surface-droppad-internal")) return
    e.preventDefault()
    e.stopPropagation()
    setDragOver(false)
    setPageDragging(false)
    const extracted = extractDroppedItemsFromDataTransfer(e.dataTransfer)
    if (extracted.length > 0) {
      void addItemsToActivePad(extracted)
    }
  }

  const removeItem = useCallback(
    async (id: string) => {
      const target = items.find((i) => i.id === id)
      const next = items.filter((i) => i.id !== id)
      if (!(await persistPadItems(activePad, next))) return
      if (target) {
        showObjectActionToast(`Removed ${target.label}`)
      }
    },
    [activePad, items, persistPadItems],
  )

  const handleShareAllToFrontChat = async () => {
    if (items.length === 0) return
    try {
      await attachAgentContext(items.map((it) => ({ ref: it.ref_or_path, title: it.label })))
      showObjectActionToast(`Attached ${items.length} item(s) to the agent composer`)
    } catch (error) {
      showObjectActionToast(error instanceof Error ? error.message : "Could not attach items.")
    }
  }

  const handleCopyAllIds = async () => {
    if (items.length === 0) return
    try {
      if (!navigator.clipboard) throw new Error("Clipboard is unavailable.")
      await navigator.clipboard.writeText(items.map((i) => i.ref_or_path).join("\n"))
      showObjectActionToast(`Copied ${items.length} id(s)`)
    } catch (error) {
      showObjectActionToast(error instanceof Error ? error.message : "Could not copy items.")
    }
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
      const created = await api.post<ServerDropPad>("droppads", {
        id,
        title,
        summary: "Shared Drop Pad",
        mode: "collection",
        operation: "reference",
        items: [],
      })
      setPads((prev) => [created, ...prev])
      updatePlace((prev) => ({ ...prev, activePadId: created.id }))
    } catch (error) {
      showObjectActionToast(error instanceof Error ? error.message : "Could not create pad.")
      return
    }
    setNewPadTitle("")
    setCreatingPad(false)
    showObjectActionToast(`Created pad ${title}`)
  }

  const handleRenamePad = async () => {
    const title = renamePadTitle.trim()
    if (!title) return
    try {
      await api.put(`droppads/${encodeURIComponent(activePad.id)}`, { title })
      setPads((prev) => prev.map((p) => (p.id === activePad.id ? { ...p, title } : p)))
    } catch (error) {
      showObjectActionToast(error instanceof Error ? error.message : "Could not rename pad.")
      return
    }
    setRenamingPad(false)
    showObjectActionToast(`Renamed pad to ${title}`)
  }

  const handleStageFileOperations = async () => {
    if (!targetDir.trim()) {
      showObjectActionToast("Choose a destination directory first.")
      return
    }
    const fileItems = items.filter((i) => i.kind === "file" || i.ref_or_path.includes("/"))
    const stagedList = fileItems.length > 0 ? fileItems : items
    const propTitle = `${operation === "move" ? "Move" : "Copy"} ${stagedList.length} item(s) to ${targetDir}`
    try {
      const created = await api.post<{ id: string }>("proposals", {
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
      void desk.open("surface.requests", { args: { proposal: created.id } })
    } catch {
      showObjectActionToast("Could not stage file operations. Try again.")
    }
  }

  const defaultPos = {
    x: Math.max(8, bounds.deskW - 316),
    y: 16,
  }
  const anchorPos = place.pos ?? defaultPos

  // Clamp where the pad or puck is drawn without altering the saved anchor `place.pos`.
  // The pad is inside the desk container (which already sits below the top bar), kept 8px clear of edges.
  const clampedOpenPos = clampOpenPadPos(anchorPos, bounds)
  const clampedPuckPos = clampPuckPos(anchorPos, bounds, pageDragging)

  // Dragging the grip or the floating puck to reposition or dock at an edge.
  const startDragMove = (e: React.PointerEvent, isPuck: boolean) => {
    if (narrow) return
    e.preventDefault()
    e.stopPropagation()
    const el = padRef.current
    if (!el) return
    const parent = canvas
    const rect = el.getBoundingClientRect()
    const startX = e.clientX
    const startY = e.clientY
    let dx = e.clientX - rect.left
    let dy = e.clientY - rect.top
    let moved = false
    let currentSnap: DropPadDock = null
    const fromPos = place.pos ? { ...place.pos } : null
    let lastPos = place.pos ?? defaultPos

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 4) return
      moved = true
      const pRect = parent.getBoundingClientRect()
      const eRect = el.getBoundingClientRect()
      const elW = eRect.width || (isPuck ? 38 : PAD_WIDTH)
      const elH = eRect.height || (isPuck ? 34 : 232)
      if (place.dock && !isPuck) {
        dx = 150
        dy = 14
      }
      const maxX = Math.max(8, pRect.width - elW - 8)
      const maxY = Math.max(8, pRect.height - elH - 8)
      const x = Math.min(Math.max(8, ev.clientX - pRect.left - dx), maxX)
      const y = Math.min(Math.max(8, ev.clientY - pRect.top - dy), maxY)
      lastPos = isPuck ? { x: x - PUCK_OFFSET, y } : { x, y }

      if (!isPuck) {
        const near: DropPadDock =
          ev.clientX > pRect.right - 36
            ? "right"
            : ev.clientX < pRect.left + 36
              ? "left"
              : ev.clientY > pRect.bottom - 36
                ? "bottom"
                : null
        currentSnap = near
        setSnapPreview(near)
      }
      setPlaceState((prev) => ({
        ...prev,
        dock: isPuck ? prev.dock : null,
        pos: lastPos,
      }))
    }

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove)
      window.removeEventListener("pointerup", onUp)
      window.removeEventListener("pointercancel", cleanup)
      cancelMove.current = null
    }
    const onUp = () => {
      cleanup()
      setSnapPreview(null)
      if (!moved) {
        if (isPuck) {
          updatePlace((prev) => ({ ...prev, hidden: false, open: true }))
        }
        return
      }
      if (currentSnap) {
        // Restore the pre-drag floating anchor so undocking later returns to where it floated.
        updatePlace((prev) => ({ ...prev, dock: currentSnap, pos: fromPos ?? prev.pos }))
        showObjectActionToast(`Docked Drop Pad ${currentSnap}. Drag the grip away to float it again.`)
      } else {
        updatePlace((prev) => ({ ...prev, dock: null, pos: lastPos }))
      }
    }

    cancelMove.current?.()
    cancelMove.current = cleanup
    window.addEventListener("pointercancel", cleanup)
    window.addEventListener("pointermove", onMove)
    window.addEventListener("pointerup", onUp)
  }

  // Hidden state: nothing on the desk at all.
  if (!showing) {
    return null
  }

  // Minimised state: floating puck or docked edge tab.
  if (!place.open) {
    const hot = pageDragging
    if (place.dock && !narrow) {
      const dockClass =
        place.dock === "right"
          ? "top-[40%] right-0"
          : place.dock === "left"
            ? "top-[40%] left-0"
            : "bottom-0 left-[46%]"
      return (
        <div
          ref={padRef as unknown as React.RefObject<HTMLDivElement>}
          data-slot="droppad-handle"
          title="Open the Drop Pad"
          onDragOver={(e) => {
            e.preventDefault()
            if (!hoverOpenTimer.current) {
              hoverOpenTimer.current = setTimeout(() => {
                hoverOpenTimer.current = null
                updatePlace((prev) => ({ ...prev, hidden: false, open: true }))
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
          className={`absolute z-40 flex items-center gap-1 border border-border bg-card shadow-surface-popover ${dockClass}`}
        >
          <DockHandle
            side={place.dock}
            expanded={false}
            label={`Open the Drop Pad, ${items.length} items`}
            onToggle={() => updatePlace((prev) => ({ ...prev, hidden: false, open: true }))}
          />
          <Badge size="xs" tone={hot ? "attention" : "neutral"}>
            {items.length}
          </Badge>
        </div>
      )
    }

    return (
      <Button
        ref={padRef as unknown as React.RefObject<HTMLButtonElement>}
        type="button"
        variant="ghost"
        size="xs"
        data-slot="droppad-puck"
        aria-label={`Open the Drop Pad, ${items.length} items`}
        title="Open the Drop Pad. Drag to move, or drop items directly onto this button."
        style={
          narrow
            ? { right: 12, bottom: 12 }
            : {
                left: clampedPuckPos.x,
                top: clampedPuckPos.y,
              }
        }
        onPointerDown={(e) => startDragMove(e, true)}
        onKeyDown={(event) => {
          if (event.key !== "Enter" && event.key !== " ") return
          event.preventDefault()
          event.stopPropagation()
          updatePlace((prev) => ({ ...prev, hidden: false, open: true }))
          setPendingFocus(true)
        }}
        onClick={(event) => {
          // Pointer dragging is handled on pointerup; keyboard activation emits detail 0.
          if (narrow || event.detail === 0) {
            updatePlace((prev) => ({ ...prev, hidden: false, open: true }))
            setPendingFocus(true)
          }
        }}
        onDragOver={(e) => {
          e.preventDefault()
          if (!hoverOpenTimer.current) {
            hoverOpenTimer.current = setTimeout(() => {
              hoverOpenTimer.current = null
              updatePlace((prev) => ({ ...prev, hidden: false, open: true }))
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
        className={`absolute z-40 inline-flex  min-w-[38px] items-center gap-1.5  border bg-[color-mix(in_oklab,var(--p-bg),var(--p-fg)_9%)]   transition-transform hover:bg-[color-mix(in_oklab,var(--p-bg),var(--p-fg)_12%)] ${
          hot
            ? "scale-[1.08] border-primary text-primary shadow-[var(--glow)]"
            : "border-[color-mix(in_oklab,var(--p-cyan)_40%,var(--border))] text-foreground"
        }`}
      >
        <Icon name="folder-down" size={14} className="shrink-0 text-chart-2" />
        <span>{hot ? "Drop here" : items.length}</span>
      </Button>
    )
  }

  // Open pad layout classes (floating, docked left/right/bottom, or narrow bottom sheet).
  const isDockedBottom = !narrow && place.dock === "bottom"
  const containerPosClass = narrow
    ? "inset-x-0 bottom-0 h-[56%] w-auto flex-col"
    : place.dock === "right"
      ? "top-[10px] right-[10px] bottom-[10px] w-[300px] flex-col"
      : place.dock === "left"
        ? "top-[10px] bottom-[10px] left-[10px] w-[300px] flex-col"
        : place.dock === "bottom"
          ? "right-[10px] bottom-[10px] left-[10px] h-[190px] w-auto flex-row"
          : "w-[300px] max-h-[min(460px,calc(100%-16px))] flex-col"

  return (
    <>
      {snapPreview && (
        <div
          data-slot="droppad-snap-preview"
          className={`pointer-events-none absolute z-30 rounded-[6px] border border-dashed border-primary bg-primary/14 ${
            snapPreview === "right"
              ? "top-[10px] right-[10px] bottom-[10px] w-[300px]"
              : snapPreview === "left"
                ? "top-[10px] bottom-[10px] left-[10px] w-[300px]"
                : "right-[10px] bottom-[10px] left-[10px] h-[190px]"
          }`}
        />
      )}
      <section
        ref={padRef}
        tabIndex={-1}
        aria-label="Drop Pad"
        data-slot="droppad-region"
        data-dock={place.dock ?? "float"}
        data-over={dragOver || undefined}
        style={!narrow && !place.dock ? { left: clampedOpenPos.x, top: clampedOpenPos.y } : undefined}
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
          if (e.defaultPrevented) return
          if (e.target instanceof Element && e.target.closest("input, textarea, select, [contenteditable]")) {
            if (e.key === "Escape") {
              e.stopPropagation()
              setCreatingPad(false)
              setRenamingPad(false)
              setStagingOps(false)
              padRef.current?.focus()
            }
            return
          }
          if (e.target instanceof Element && e.target.closest("button, a")) return
          if (e.key === "Escape") {
            e.stopPropagation()
            // Esc in the pad minimises to the puck/tab (does not hide).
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
        className={`absolute z-40 flex outline-none ${containerPosClass}`}
      >
        <Input
          controlSize="xs"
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

        {/* Main Pad Box: opaque surface, 6px corner radius */}
        <div
          data-slot="droppad-box"
          className={`relative z-10 flex min-h-0 flex-1 flex-col overflow-hidden border bg-[color-mix(in_oklab,var(--p-bg),var(--p-fg)_7%)] shadow-surface-overlay ${
            narrow ? "rounded-t-[8px]" : "rounded-[6px]"
          } ${
            dragOver
              ? "border-primary shadow-surface-overlay"
              : "border-[color-mix(in_oklab,var(--p-cyan)_40%,var(--border))]"
          }`}
        >
          {/* Header: 32px tall, padding 0 4px 0 2px */}
          <div className="flex h-8 shrink-0 items-center gap-1 border-b border-border pr-1 pl-0.5 type-chrome">
            {!narrow && (
              <IconButton
                type="button"
                variant="chrome-icon"
                size="icon-xs"
                title="Drag to move. Drag to an edge to dock."
                onPointerDown={(e) => startDragMove(e, false)}
                className="grid shrink-0 cursor-grab place-items-center active:cursor-grabbing"
                label="Move the Drop Pad. Drag to an edge to dock."
                icon={<Icon name="grip-vertical" size={14} />}
              />
            )}

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    aria-label={`Pad: ${activePad.title}. Switch pad`}
                    className="inline-flex  items-center gap-1    text-foreground hover:bg-accent"
                  >
                    <Icon name="folder-down" size={14} className="shrink-0 text-chart-2" />
                    <span className="max-w-32 truncate">{activePad.title}</span>
                    <Icon name="chevron-down" size={12} className="shrink-0 text-muted-foreground" />
                  </Button>
                }
              />
              <DropdownMenuContent align="start" className="min-w-48">
                {pads.map((p) => (
                  <DropdownMenuItem key={p.id} onClick={() => updatePlace((prev) => ({ ...prev, activePadId: p.id }))}>
                    <Icon name="folder-down" size={13} className="text-chart-2" />
                    <span className="flex-1 truncate">{p.title}</span>
                    <Badge size="xs" variant="secondary" className="ml-2   ">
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

            <Badge
              size="xs"
              variant="outline"
              data-slot="droppad-count"
              className="  border-border bg-transparent   text-muted-foreground"
            >
              {items.length}
            </Badge>
            <span className="flex-1" />

            <DropdownMenu>
              <DropdownMenuTrigger
                render={
                  <IconButton
                    type="button"
                    variant="chrome-icon"
                    size="icon-xs"
                    title="Pad actions"
                    className="shrink-0"
                    label="Pad actions"
                    icon={<Icon name="ellipsis" size={14} />}
                  />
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
                    void persistPadItems(activePad, []).then((saved) => {
                      if (saved) showObjectActionToast(`Cleared ${activePad.title}`)
                    })
                  }}
                >
                  <Icon name="trash" size={13} />
                  <span>Clear pad</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>

            <DockHandle
              side={place.dock || "bottom"}
              expanded
              label="Minimise the Drop Pad"
              onToggle={() => updatePlace((prev) => ({ ...prev, open: false }))}
            />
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
                controlSize="xs"
                autoFocus
                value={newPadTitle}
                onChange={(e) => setNewPadTitle(e.target.value)}
                placeholder="New pad name…"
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
                controlSize="xs"
                autoFocus
                value={renamePadTitle}
                onChange={(e) => setRenamePadTitle(e.target.value)}
                placeholder="Pad title…"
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
            <div className="flex flex-col gap-1.5 border-b border-border bg-muted/40 p-2 type-chrome">
              <div className="flex items-center justify-between type-label ">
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
                  controlSize="xs"
                  value={targetDir}
                  onChange={(e) => setTargetDir(e.target.value)}
                  placeholder="Target directory…"
                  className=" flex-1 "
                />
              </div>
              <div className="flex justify-end gap-1">
                <Button size="xs" onClick={() => void handleStageFileOperations()}>
                  Send to Requests
                </Button>
              </div>
            </div>
          )}

          {/* Items List or Empty State: padding 5px, gap 3px, rows 38px tall (41px step) */}
          {items.length > 0 ? (
            <div
              role="listbox"
              aria-label={`Items in ${activePad.title}`}
              className={`flex min-h-[60px] flex-1 gap-[3px] overflow-y-auto p-[5px] ${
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
                  <Item
                    size="dense"
                    selected={selected}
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
                    className={`group flex-nowrap cursor-grab ${isDockedBottom ? "w-60" : "w-full"}`}
                  >
                    {by ? (
                      <span title={`Added by ${by}`} className="shrink-0 text-chart-3">
                        <Icon name="bot" size={14} />
                      </span>
                    ) : (
                      <ItemKindIcon item={it} />
                    )}
                    <div className="flex min-w-0 flex-1 flex-col gap-0">
                      <span className="truncate type-chrome text-foreground">{it.label}</span>
                      <span className="truncate type-label text-muted-foreground">
                        {by ? `added by ${by} · ` : ""}
                        {sub}
                      </span>
                    </div>
                    <div
                      className={`flex shrink-0 items-center transition-opacity ${
                        selected ? "opacity-100" : "opacity-0 group-hover:opacity-100 group-focus-within:opacity-100"
                      }`}
                    >
                      <ObjectActionsMenu
                        object={{
                          kind: `droppad.${it.kind}`,
                          id: it.ref_or_path,
                          title: it.label,
                          subtitle: sub,
                        }}
                        size="icon-xs"
                        className="size-[22px] rounded-[4px]"
                      />
                      <IconButton
                        type="button"
                        variant="chrome-icon"
                        size="icon-xs"
                        title="Remove (Del)"
                        onClick={(e) => {
                          e.stopPropagation()
                          void removeItem(it.id)
                        }}
                        label={`Remove ${it.label}`}
                        icon={<Icon name="x" size={14} />}
                      />
                    </div>
                  </Item>
                )
              })}
            </div>
          ) : (
            <div
              className={`grid flex-1 place-content-center gap-1 px-3.5 py-4 text-center type-body ${
                dragOver ? "text-foreground" : "text-muted-foreground"
              }`}
            >
              <strong className="type-body text-foreground">Nothing here yet</strong>
              <span>Drop onto the target, or paste with ⌘V.</span>
            </div>
          )}

          {/* Footer: 35px tall (padding 6px + 22px buttons + 1px border), gap 5px */}
          <div className="flex shrink-0 items-center gap-[5px] border-t border-border/60 p-[6px]">
            <Button
              type="button"
              size="xs"
              disabled={items.length === 0}
              onClick={handleShareAllToFrontChat}
              className=" gap-[6px]   disabled:opacity-45"
            >
              <Icon name="forward" size={14} />
              <span>Share with agent</span>
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={items.length === 0}
              onClick={handleCopyAllIds}
              className=" gap-[6px]   text-muted-foreground hover:bg-accent hover:text-foreground disabled:opacity-45"
            >
              <Icon name="hash" size={14} />
              <span>Copy ids</span>
            </Button>
            <span className="flex-1" />
            {narrow && (
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={() => fileInputRef.current?.click()}
                className=" gap-[6px]   text-muted-foreground hover:bg-accent hover:text-foreground"
              >
                Add…
              </Button>
            )}
          </div>
        </div>

        {/* Drop-Target Drawer (slides out from under the pad, or right end when docked bottom) */}
        {!narrow && (
          <div
            data-slot="droppad-drawer"
            data-open={drawerOpen}
            data-over={dragOver || undefined}
            className={`relative z-0 flex shrink-0 self-center overflow-hidden border bg-[color-mix(in_oklab,var(--p-bg),var(--p-fg)_4%)] shadow-surface-overlay ${
              isDockedBottom
                ? "-ml-px h-[90%] flex-row rounded-r-[8px] border-l-0"
                : "-mt-px w-[90%] flex-col rounded-b-[8px] border-t-0"
            } ${
              dragOver
                ? "border-[color-mix(in_oklab,var(--p-accent)_70%,transparent)]"
                : "border-[color-mix(in_oklab,var(--p-cyan)_30%,color-mix(in_oklab,var(--p-fg)_16%,var(--p-bg)))]"
            }`}
          >
            {drawerOpen && (
              <div
                data-slot="droppad-target"
                className={isDockedBottom ? "w-48" : "w-full"}
                onDrop={(event) => {
                  if (event.dataTransfer.files.length) event.stopPropagation()
                }}
              >
                <DropZone
                  state={dragOver ? "dragging" : "idle"}
                  label="Choose files"
                  description={`Drop files, references, links or text into ${activePad.title}.`}
                  onFiles={(files) =>
                    void addItemsToActivePad(
                      files.map((file) => ({
                        kind: "file" as const,
                        ref_or_path: file.name,
                        label: file.name,
                        sub: `from your computer · ${Math.max(1, Math.round(file.size / 1024))} KB`,
                      })),
                    )
                  }
                />
              </div>
            )}
            <DockHandle
              side={isDockedBottom ? "right" : "bottom"}
              expanded={drawerOpen}
              label={drawerOpen ? "Close the drop target" : "Open the drop target"}
              onToggle={() =>
                updatePlace((prev) => ({
                  ...prev,
                  drawerPinned: drawerOpen ? (items.length > 0 ? null : false) : true,
                }))
              }
            />
          </div>
        )}
      </section>
    </>
  )
}
