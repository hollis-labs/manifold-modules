/**
 * Right-hand Workstream Peek panel (06-operations-board design; G7 desktop right Sidebar,
 * G16 inline card peek on narrow viewports).
 * Composed on Sidebar, CardWell (edge), SegmentedMeter, Checkbox, Timeline, FootLine, DropdownMenu.
 */
import { Icon } from "@hollis-labs/surface-page/sdk"
import { type ReactNode, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { CardWell } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FootLine, FootLineActions } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { SegmentedMeter } from "@/components/ui/segmented-meter"
import { Sidebar, SidebarBody, SidebarFooter } from "@/components/ui/sidebar"
import { Timeline, TimelineGroup, TimelineItem } from "@/components/ui/timeline"
import { age, type Card as OpsCard, type OpsClient, type Rollup, STAGES, type Stage, stageLabel } from "./api"
import { cardException } from "./board-card"
import { computeWorkUnits, requestWorkstreamStatus } from "./parts"

export interface WorkstreamPeekProps {
  w: OpsCard
  childWorkstreams: OpsCard[]
  ops: OpsClient
  /** True when rendered inline inside a card on narrow viewports (hides header chrome & outer Sidebar). */
  inline?: boolean
  onOpenFullPage: () => void
  onOpenNewWindow: () => void
  onClose: () => void
  onMove: (id: string, stage: Stage) => void
  onRefresh: () => void
  sendAction?: ReactNode
}

export function WorkstreamPeek({
  w,
  childWorkstreams,
  ops,
  inline = false,
  onOpenFullPage,
  onOpenNewWindow,
  onClose,
  onMove,
  onRefresh,
  sendAction,
}: WorkstreamPeekProps) {
  const [rollup, setRollup] = useState<Rollup | null>(null)
  const [savingCheck, setSavingCheck] = useState<number | null>(null)

  useEffect(() => {
    let live = true
    setRollup(null)
    void ops
      .activity(w.id, false)
      .then((r) => {
        if (live) setRollup(r)
      })
      .catch(() => {})
    return () => {
      live = false
    }
  }, [ops, w.id, w.rev])

  const units = computeWorkUnits(w, childWorkstreams)
  const exc = cardException(w)

  const toggleCheck = async (idx: number) => {
    if (savingCheck !== null) return
    setSavingCheck(idx)
    try {
      const nextChecks = w.active_when.map((chk, i) => (i === idx ? { ...chk, done: !chk.done } : chk))
      await ops.update(w.id, { base_rev: w.rev, active_when: nextChecks })
      onRefresh()
    } finally {
      setSavingCheck(null)
    }
  }

  const activityItems = (() => {
    if (rollup?.entries && rollup.entries.length > 0) {
      return rollup.entries.slice(0, 4).map((e, i) => ({
        id: `${e.at}-${i}`,
        title: e.summary,
        by: e.source,
        when: age(e.at),
        tone: (e.state === "failed" || e.state === "blocked" ? "warning" : i === 0 ? "info" : "neutral") as
          | "warning"
          | "info"
          | "neutral",
      }))
    }
    return [...(w.transitions ?? [])]
      .reverse()
      .slice(0, 4)
      .map((t, i) => ({
        id: `${t.at}-${i}`,
        title: t.why ? `${stageLabel(t.to)} · ${t.why}` : `Moved from ${stageLabel(t.from)} to ${stageLabel(t.to)}`,
        by: t.by || w.owner || "Operations",
        when: age(t.at),
        tone: (i === 0 ? "info" : "neutral") as "info" | "neutral",
      }))
  })()

  const body = (
    <div className="flex flex-col gap-4">
      {/* Exceptional state callout with tone edge */}
      {exc.tone && exc.label && (
        <CardWell edge tone={exc.tone} label={exc.label}>
          <div className="flex flex-col gap-1.5">
            {exc.reason && <span>{exc.reason}</span>}
            {!exc.reason && w.purpose && <span>{w.purpose}</span>}
            <Button variant="link" size="xs" className="self-start" onClick={onOpenFullPage}>
              Open full workstream
            </Button>
          </div>
        </CardWell>
      )}

      {/* CHECKS section with SegmentedMeter */}
      <section className="flex flex-col gap-2" aria-label="Checks">
        <div className="flex items-baseline justify-between gap-2">
          <span className="type-label type-eyebrow text-muted-foreground">Checks</span>
          <span className="type-label text-foreground tabular-nums">
            {units.done} of {units.total}
          </span>
        </div>
        {units.total > 0 && (
          <SegmentedMeter done={units.done} total={units.total} label={`${units.done} of ${units.total} checks`} />
        )}
        {w.active_when.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {w.active_when.map((chk, idx) => (
              <li key={`${idx}-${chk.text}`} className="flex items-start gap-2 py-0.5">
                <Checkbox
                  checked={chk.done}
                  disabled={savingCheck === idx}
                  aria-label={chk.text}
                  onCheckedChange={() => void toggleCheck(idx)}
                  className="mt-0.5"
                />
                <span className={`min-w-0 flex-1 type-body ${chk.done ? "text-muted-foreground" : "text-foreground"}`}>
                  {chk.text}
                </span>
              </li>
            ))}
          </ul>
        ) : units.units.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {units.units.slice(0, 6).map((u) => (
              <li key={u.id} className="flex items-start justify-between gap-2 py-0.5 type-body">
                <span className={u.done ? "text-muted-foreground" : "text-foreground"}>{u.title}</span>
                <span className="shrink-0 type-label text-muted-foreground">{u.status}</span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="type-label text-muted-foreground">No checks recorded yet.</p>
        )}
      </section>

      {/* ACTIVITY timeline section */}
      <section className="flex flex-col gap-2" aria-label="Activity">
        <span className="type-label type-eyebrow text-muted-foreground">Activity</span>
        {activityItems.length > 0 ? (
          <Timeline>
            <TimelineGroup>
              {activityItems.map((ev, idx) => (
                <TimelineItem key={ev.id} active={idx === 0} tone={ev.tone} time={ev.when}>
                  <div className="flex min-w-0 flex-col">
                    <span className="type-body text-foreground">{ev.title}</span>
                    <span className="type-label text-muted-foreground">{ev.by}</span>
                  </div>
                </TimelineItem>
              ))}
            </TimelineGroup>
          </Timeline>
        ) : (
          <p className="type-label text-muted-foreground">No recent activity.</p>
        )}
        <Button variant="ghost" size="xs" className="self-start" onClick={onOpenFullPage}>
          All activity
          <Icon name="chevron-right" size={12} />
        </Button>
      </section>
    </div>
  )

  const footerActions = (
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" variant="outline" onClick={() => requestWorkstreamStatus(`ops:${w.id}`, w.title, onRefresh)}>
        Request status
      </Button>
      {sendAction}
      <DropdownMenu>
        <DropdownMenuTrigger
          render={
            <Button size="sm" variant="outline">
              Move
              <Icon name="chevron-down" size={12} />
            </Button>
          }
        />
        <DropdownMenuContent align="end">
          {STAGES.filter((s) => s !== w.stage).map((s) => (
            <DropdownMenuItem key={s} onClick={() => onMove(w.id, s)}>
              {stageLabel(s)}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </div>
  )

  if (inline) {
    return (
      <div className="flex flex-col gap-4">
        {body}
        <div className="border-t border-border pt-3">{footerActions}</div>
      </div>
    )
  }

  return (
    <Sidebar surface="peek" label={`Peek ${w.title}`}>
      <div className="flex shrink-0 flex-col gap-1 px-4 pt-2.5 pb-3">
        <div className="flex items-center gap-1 type-label text-muted-foreground">
          <span>{stageLabel(w.stage)}</span>
          <span className="flex-1" />
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label="Open full workstream"
            onClick={onOpenFullPage}
            icon={<Icon name="maximize-2" size={12} />}
          />
          <IconButton
            variant="chrome-icon"
            size="icon-xs"
            label="Pop out into new window"
            onClick={onOpenNewWindow}
            icon={<Icon name="external-link" size={12} />}
          />
          <IconButton
            variant="close"
            size="icon-xs"
            label="Close peek"
            onClick={onClose}
            icon={<Icon name="x" size={12} />}
          />
        </div>
        <h2 className="type-title text-foreground wrap-break-word">{w.title}</h2>
        <div className="flex flex-wrap items-center gap-1.5 type-label text-muted-foreground">
          <Identifier>{w.id}</Identifier>
          {w.owner && (
            <>
              <span>·</span>
              <span>{w.owner}</span>
            </>
          )}
        </div>
      </div>
      <SidebarBody flush>
        <div className="px-4 pb-4">{body}</div>
      </SidebarBody>
      <SidebarFooter>
        <FootLine variant="peek">
          <FootLineActions className="ml-0 w-full">{footerActions}</FootLineActions>
        </FootLine>
      </SidebarFooter>
    </Sidebar>
  )
}
