/**
 * Pure placement, visibility state (hidden / minimised / open), and bounds-clamping helpers for
 * the Drop Pad system region. Kept pure so they can be tested directly under `node --test`.
 */

export type DropPadDock = "left" | "right" | "bottom" | null

export interface DropPadPlace {
  /** Whether the pad is completely hidden from the desk (nothing shown at all). Default true on a fresh profile. */
  hidden: boolean
  /** When not hidden: true = full pad open, false = minimised puck / edge tab. */
  open: boolean
  dock: DropPadDock
  pos: { x: number; y: number } | null
  drawerPinned: boolean | null
  activePadId: string
}

export const PLACE_STORAGE_KEY = "surface.droppad.place.v1"
export const PAD_WIDTH = 300
/** Prototype offset: the 38px puck right-aligns with the 300px pad's right edge (300 - 38 = 262). */
export const PUCK_OFFSET = 262

export function parseDropPadPlace(raw: string | null | undefined): DropPadPlace {
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Partial<DropPadPlace>
      const hasHidden = typeof parsed.hidden === "boolean"
      const open = typeof parsed.open === "boolean" ? parsed.open : true
      // A fresh or legacy profile where neither hidden nor open was set starts hidden.
      const hidden = hasHidden ? (parsed.hidden as boolean) : !open
      return {
        hidden,
        open,
        dock: parsed.dock === "left" || parsed.dock === "right" || parsed.dock === "bottom" ? parsed.dock : null,
        pos: parsed.pos && typeof parsed.pos.x === "number" && typeof parsed.pos.y === "number" ? parsed.pos : null,
        drawerPinned: typeof parsed.drawerPinned === "boolean" ? parsed.drawerPinned : null,
        activePadId: typeof parsed.activePadId === "string" && parsed.activePadId ? parsed.activePadId : "dp_scratch",
      }
    } catch {
      // fall through to default
    }
  }
  return {
    hidden: true,
    open: true,
    dock: null,
    pos: null,
    drawerPinned: null,
    activePadId: "dp_scratch",
  }
}

/**
 * Top bar icon & Ctrl+Alt+D (`droppad.toggle`) transition:
 * - If anything of the pad is showing (open or minimised), hide it all (`hidden: true`).
 * - If nothing is showing (`hidden: true`), show the pad open (`hidden: false, open: true`).
 * - Explicit `wantShow` forces show-open (`true`) or hide-all (`false`).
 */
export function applyDropPadShowHideToggle(prev: DropPadPlace, wantShow?: boolean): DropPadPlace {
  const currentlyShowing = !prev.hidden
  const nextShow = typeof wantShow === "boolean" ? wantShow : !currentlyShowing
  if (nextShow) {
    return { ...prev, hidden: false, open: true }
  }
  return { ...prev, hidden: true }
}

/**
 * Clamp where the open pad is drawn so the whole pad (including drawer) stays inside the desk
 * container (8px clear of every edge), without mutating the saved `anchorPos`.
 */
export function clampOpenPadPos(
  anchorPos: { x: number; y: number },
  bounds: { deskW: number; deskH: number; elW: number; elH: number },
): { x: number; y: number } {
  const w = Math.max(PAD_WIDTH, bounds.elW)
  const h = Math.max(120, bounds.elH)
  const maxX = Math.max(8, bounds.deskW - w - 8)
  const maxY = Math.max(8, bounds.deskH - h - 8)
  return {
    x: Math.min(Math.max(8, anchorPos.x), maxX),
    y: Math.min(Math.max(8, anchorPos.y), maxY),
  }
}

/**
 * Clamp where the minimised floating button (puck) is drawn so it stays 8px clear of the desk
 * edges, derived from the saved `anchorPos` without mutating `anchorPos`.
 */
export function clampPuckPos(
  anchorPos: { x: number; y: number },
  bounds: { deskW: number; deskH: number; elW: number; elH: number },
  pageDragging = false,
): { x: number; y: number } {
  const w = Math.max(38, bounds.elW)
  const h = Math.max(34, bounds.elH)
  const maxX = Math.max(8, bounds.deskW - w - 8)
  const maxY = Math.max(8, bounds.deskH - h - 8)
  const rawX = anchorPos.x + PUCK_OFFSET - (pageDragging ? 60 : 0)
  return {
    x: Math.min(Math.max(8, rawX), maxX),
    y: Math.min(Math.max(8, anchorPos.y), maxY),
  }
}
