/**
 * Compact workstream card for the Operations Board and List views (06-operations-board design).
 * Built strictly from Surface registry primitives: Card, CardProgressRing, CardWell,
 * CardHoverActions, Badge, Button, IconButton, Identifier, DropdownMenu.
 */
import { Icon } from "@hollis-labs/surface-page/sdk"
import type { DragEvent, KeyboardEvent, ReactNode } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardHoverActions, CardProgressRing, type CardTone, CardWell } from "@/components/ui/card"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Item } from "@/components/ui/item"
import { age, type Card as OpsCard, STAGES, type Stage, stageLabel } from "./api"
import { computeWorkUnits, DRAG_TYPE, requestWorkstreamStatus } from "./parts"

export function isLandingReady(w: OpsCard): boolean {
  if (w.suggest === "complete") return true
  return w.stage === "landing" && w.active_when.length > 0 && w.active_when.every((c) => c.done)
}

export function cardException(w: OpsCard): {
  tone?: Exclude<CardTone, "neutral">
  label?: string
  reason?: string
} {
  if (w.held) {
    return {
      tone: "attention",
      label: w.held.reason ? `Held: ${w.held.reason}` : "Held",
      reason: w.last?.summary || w.purpose,
    }
  }
  const missing = w.no_live_agent?.length ?? 0
  if (missing > 0) {
    return {
      tone: "warning",
      label: `No live agent for ${missing} ${missing === 1 ? "task" : "tasks"}`,
    }
  }
  if (isLandingReady(w)) {
    return {
      tone: "success",
      label: "Suggested: complete",
      reason: w.suggest_why || (w.active_when.length > 0 ? `All ${w.active_when.length} checks pass` : undefined),
    }
  }
  return {}
}

export interface BoardCardProps {
  w: OpsCard
  childWorkstreams: OpsCard[]
  selected: boolean
  /** 1-based position when rendered inside the Queued lane. */
  ordinal?: number
  narrow?: boolean
  exceptionSendAction?: ReactNode
  listMode?: boolean
  onSelect: (id: string, newWindow?: boolean) => void
  onMove: (id: string, stage: Stage) => void
  onReorder?: (dir: "up" | "down") => void
  canMoveUp?: boolean
  canMoveDown?: boolean
  onRequestStatus: (id: string) => void
  sendAction?: ReactNode
  /** Inline peek content rendered inside the card on narrow viewports (G16). */
  inlinePeek?: ReactNode
  onDragOverItem?: (e: DragEvent) => void
  onDropItem?: (e: DragEvent) => void
}

export function BoardCard({
  w,
  childWorkstreams,
  selected,
  ordinal,
  listMode = false,
  narrow = false,
  exceptionSendAction,
  onSelect,
  onMove,
  onReorder,
  canMoveUp,
  canMoveDown,
  onRequestStatus,
  sendAction,
  inlinePeek,
  onDragOverItem,
  onDropItem,
}: BoardCardProps) {
  const units = computeWorkUnits(w, childWorkstreams)
  const exc = cardException(w)
  const updatedAge = age(w.last?.at ?? w.updated ?? w.stage_since)
  const ringState =
    w.stage === "planned"
      ? "planned"
      : w.stage === "landing" && (units.total === 0 || units.done >= units.total)
        ? "complete"
        : "in_progress"

  const handleKey = (event: KeyboardEvent<HTMLElement>) => {
    if (event.target !== event.currentTarget) return
    if (event.altKey && onReorder && (event.key === "ArrowUp" || event.key === "ArrowDown")) {
      event.preventDefault()
      if (event.key === "ArrowUp" && canMoveUp) onReorder("up")
      if (event.key === "ArrowDown" && canMoveDown) onReorder("down")
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault()
      onSelect(w.id)
    }
  }

  const moveMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label={`Move ${w.title}`}
            icon={<Icon name={narrow ? "ellipsis" : "arrow-left-right"} size={12} />}
            onClick={(e) => e.stopPropagation()}
          />
        }
      />
      <DropdownMenuContent align="end" onClick={(e) => e.stopPropagation()}>
        <DropdownMenuGroup>
          <DropdownMenuLabel>Move to lane</DropdownMenuLabel>
          {STAGES.filter((s) => s !== w.stage).map((s) => (
            <DropdownMenuItem key={s} onClick={() => onMove(w.id, s)}>
              {stageLabel(s)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {onReorder && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem disabled={!canMoveUp} onClick={() => onReorder("up")}>
              Move up in queue
            </DropdownMenuItem>
            <DropdownMenuItem disabled={!canMoveDown} onClick={() => onReorder("down")}>
              Move down in queue
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )

  const lead =
    ordinal !== undefined ? (
      <span className="inline-flex size-4 shrink-0 items-center justify-center type-label text-foreground tabular-nums">
        <span className={narrow ? undefined : "group-hover/card:hidden"}>{ordinal}</span>
        {!narrow && <Icon name="grip-vertical" size={12} className="hidden group-hover/card:block" />}
      </span>
    ) : (
      <CardProgressRing
        state={ringState}
        done={units.done}
        total={units.total}
        label={units.total > 0 ? `${units.done} of ${units.total} checks` : stageLabel(w.stage)}
      />
    )

  if (listMode) {
    return (
      <Item
        selected={selected}
        tabIndex={0}
        aria-current={selected ? "true" : undefined}
        draggable
        onDragStart={(e) => {
          e.dataTransfer.setData(DRAG_TYPE, w.id)
          e.dataTransfer.effectAllowed = "move"
        }}
        onDragOver={onDragOverItem}
        onDrop={onDropItem}
        onClick={(e) => onSelect(w.id, e.metaKey || e.ctrlKey || e.shiftKey)}
        onKeyDown={handleKey}
        className="group/card relative flex-col items-stretch cursor-pointer"
      >
        <div className="flex min-w-0 items-start gap-2.5">
          <div className="mt-0.5">{lead}</div>
          <div className="grid min-w-0 flex-1 grid-cols-1 gap-x-4 gap-y-1 @lg:grid-cols-[minmax(0,1fr)_minmax(0,0.9fr)_minmax(8rem,0.85fr)] @lg:items-start">
            <div className="min-w-0">
              <div className="type-chrome font-medium wrap-break-word text-foreground">{w.title}</div>
              {w.stage === "in_flight" && (selected || Boolean(w.held)) && (
                <div className="truncate type-label text-muted-foreground">
                  <Identifier>{w.id}</Identifier>
                </div>
              )}
            </div>
            <div className="min-w-0">
              {exc.tone && exc.label && (
                <div className="flex items-center gap-1.5 type-label text-foreground">
                  <Badge bare size="xs" tone={exc.tone} aria-hidden="true" />
                  <span className="truncate">{exc.label}</span>
                </div>
              )}
              {exc.reason && <div className="truncate type-label text-muted-foreground">{exc.reason}</div>}
            </div>
            <div className="flex items-center gap-2 type-label text-muted-foreground">
              <span className="inline-flex shrink-0 items-center gap-1 type-label text-foreground tabular-nums">
                <Icon name="circle-check" size={12} className="text-muted-foreground" />
                {units.done}/{units.total}
              </span>
              <span className="min-w-0 flex-1 truncate">{w.owner || "Unowned"}</span>
              {updatedAge && <span className="shrink-0 tabular-nums">{updatedAge}</span>}
            </div>
          </div>
        </div>
        {!narrow && (
          <CardHoverActions>
            <Button
              size="xs"
              variant="ghost"
              onClick={() => requestWorkstreamStatus(`ops:${w.id}`, w.title, () => onRequestStatus(w.id))}
            >
              <Icon name="message-circle-question-mark" size={12} />
              Request status
            </Button>
            {sendAction}
            {moveMenu}
          </CardHoverActions>
        )}
        {narrow && <div className="absolute top-1 right-1">{moveMenu}</div>}
        {inlinePeek && (
          <div onClick={(e) => e.stopPropagation()} className="mt-2 border-t border-border pt-2.5">
            {inlinePeek}
          </div>
        )}
      </Item>
    )
  }

  return (
    <Card
      size="sm"
      interactive={!inlinePeek}
      selected={selected}
      aria-label={w.title}
      role="button"
      tabIndex={0}
      aria-current={selected ? "true" : undefined}
      draggable
      onDragStart={(e) => {
        e.dataTransfer.setData(DRAG_TYPE, w.id)
        e.dataTransfer.effectAllowed = "move"
      }}
      onDragOver={onDragOverItem}
      onDrop={onDropItem}
      onClick={(e) => onSelect(w.id, e.metaKey || e.ctrlKey || e.shiftKey)}
      onKeyDown={handleKey}
      className="cursor-pointer"
    >
      <CardContent className="flex flex-col gap-1.5">
        <div className="flex min-w-0 items-start gap-2">
          <div className="mt-0.5">{lead}</div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="type-chrome font-medium text-foreground wrap-break-word">{w.title}</div>
            {w.stage === "in_flight" && (selected || Boolean(w.held)) && (
              <div className="truncate type-label text-muted-foreground">
                <Identifier>{w.id}</Identifier>
              </div>
            )}

            {/* Exceptional state well (G11): only on cards whose state needs words (held, no live agent) */}
            {!inlinePeek && exc.tone && exc.label && (exc.tone === "attention" || exc.tone === "warning") && (
              <div className="mt-1">
                <CardWell compact tone={exc.tone} label={exc.label}>
                  {exc.reason}
                </CardWell>
              </div>
            )}

            {/* Quiet inline state for Landing suggestion (matches p3-desktop.png) */}
            {!inlinePeek && exc.tone === "success" && exc.label && (
              <div className="mt-0.5 flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5 type-label text-success">
                  <Badge bare size="xs" tone="success" aria-hidden="true" />
                  <span>{exc.label}</span>
                </div>
                {exc.reason && <div className="type-label text-muted-foreground">{exc.reason}</div>}
              </div>
            )}

            {/* Bottom facts row */}
            <div className="mt-1 flex min-w-0 items-center gap-2 type-label text-muted-foreground">
              <span className="inline-flex shrink-0 items-center gap-1 type-label text-foreground tabular-nums">
                <Icon name="circle-check" size={12} className="text-muted-foreground" />
                {units.done}/{units.total}
              </span>
              <span
                className={`min-w-0 flex-1 truncate ${!w.owner ? "underline decoration-border-raised decoration-dashed underline-offset-2" : ""}`}
              >
                {w.owner || "Unowned"}
              </span>
              {updatedAge && <span className="shrink-0 tabular-nums">{updatedAge}</span>}
            </div>
            {narrow && !inlinePeek && exc.label && (
              <div className="mt-1 self-start" onClick={(event) => event.stopPropagation()}>
                {exc.tone === "warning" ? (
                  exceptionSendAction
                ) : (
                  <Button
                    size="xs"
                    variant="outline"
                    onClick={() =>
                      exc.tone === "success"
                        ? onMove(w.id, "complete")
                        : requestWorkstreamStatus(`ops:${w.id}`, w.title, () => onRequestStatus(w.id))
                    }
                  >
                    {exc.tone === "success" ? "Mark complete" : "Request status"}
                  </Button>
                )}
              </div>
            )}
          </div>
          {narrow && moveMenu}
        </div>

        {/* Inline peek on narrow viewports (G16) */}
        {inlinePeek && (
          <div className="mt-1.5 border-t border-border pt-2.5" onClick={(e) => e.stopPropagation()}>
            {inlinePeek}
          </div>
        )}
      </CardContent>

      {/* Desktop hover/focus floating action pill */}
      {!narrow && !inlinePeek && (
        <CardHoverActions>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => requestWorkstreamStatus(`ops:${w.id}`, w.title, () => onRequestStatus(w.id))}
          >
            <Icon name="message-circle-question-mark" size={12} />
            Request status
          </Button>
          {sendAction}
          {moveMenu}
        </CardHoverActions>
      )}
    </Card>
  )
}
