/**
 * The chat window's two panes side by side: the roster and the thread, with a divider between.
 *
 * The roster's width is the owner's, kept as the live setting chat.roster_width. Only the owner's
 * own resize is kept: a drag of the divider (once the pointer is released) or its arrow keys.
 * Everything else that changes the width is the layout's doing and is never saved: the window
 * opening, the window or the browser narrowing, and the clamp to the panes' minimum sizes that
 * follows. Saving those made a narrowed window the owner's width everywhere.
 */
import { type ReactNode, useEffect, useRef } from "react"
import type { PanelImperativeHandle } from "react-resizable-panels"
import { ResizableHandle, ResizablePanel, ResizablePanelGroup } from "@/components/ui/resizable"

export const ROSTER_MIN = 176
export const ROSTER_MAX = 480
export const ROSTER_DEFAULT = 256

/** The width a roster opens at, from the saved setting. */
export function rosterStartWidth(saved: unknown): number {
  const px = Number(saved)
  return Number.isFinite(px) && px >= ROSTER_MIN ? Math.min(px, ROSTER_MAX) : ROSTER_DEFAULT
}

export function RosterSplit({
  roster,
  thread,
  collapsed,
  width,
  onKeep,
  keepAfterMs = 400,
}: {
  roster: ReactNode
  thread: ReactNode
  /** The roster is hidden: the thread has the window. */
  collapsed: boolean
  /** The roster's width when it mounts. */
  width: number
  /** The owner resized the roster: keep this width. Called once a drag or key presses settle. */
  onKeep: (px: number) => void
  keepAfterMs?: number
}) {
  const panel = useRef<PanelImperativeHandle | null>(null)
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const keep = useRef(onKeep)
  keep.current = onKeep
  useEffect(() => () => clearTimeout(timer.current), [])
  return (
    <ResizablePanelGroup
      orientation="horizontal"
      className="h-full min-h-0"
      onLayoutChanged={(_layout, meta) => {
        clearTimeout(timer.current)
        // Only a change the owner made with the pointer or the keys; the library says false for
        // a mount, a window resize and a constraint recompute. One of those after the owner's
        // change and before it is kept cancels the keep: the width may be a clamp by then.
        if (!meta.isUserInteraction) return
        timer.current = setTimeout(() => {
          // Read once it has settled: just after a key press the size in pixels can lag.
          const px = Math.round(panel.current?.getSize().inPixels ?? 0)
          if (px >= ROSTER_MIN && px <= ROSTER_MAX) keep.current(px)
        }, keepAfterMs)
      }}
    >
      {/* Drag the divider (or focus it and use the arrow keys) to set the roster's width. */}
      {!collapsed && (
        <ResizablePanel
          id="roster"
          panelRef={panel}
          defaultSize={width}
          minSize={ROSTER_MIN}
          maxSize={ROSTER_MAX}
          groupResizeBehavior="preserve-pixel-size"
        >
          {roster}
        </ResizablePanel>
      )}
      {!collapsed && <ResizableHandle aria-label="Resize the roster" />}
      <ResizablePanel id="thread" minSize={320}>
        {thread}
      </ResizablePanel>
    </ResizablePanelGroup>
  )
}
