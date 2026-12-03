/**
 * Right-hand Workstream Peek panel (06-operations-board design; G7 desktop right Sidebar,
 * G16 inline card peek on narrow viewports).
 * Composed on Sidebar, CardWell (edge), SegmentedMeter, Checkbox, Timeline, FootLine, DropdownMenu.
 */
import { CiteText, Icon } from "@hollis-labs/surface-page/sdk"
import { type ReactNode, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import { CardWell } from "@/components/ui/card"
import { Checkbox } from "@/components/ui/checkbox"
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { FootLine, FootLineActions } from "@/components/ui/foot-line"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { MessageNotice } from "@/components/ui/message"
import { SegmentedMeter } from "@/components/ui/segmented-meter"
import { Sidebar, SidebarBody, SidebarFooter, SidebarPeekHeader } from "@/components/ui/sidebar"
import { Timeline, TimelineGroup, TimelineItem } from "@/components/ui/timeline"
import { SOURCE_LABEL } from "./activity-row"
import { age, message, type Card as OpsCard, type OpsClient, type Rollup, STAGES, type Stage, stageLabel } from "./api"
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
  const [error, setError] = useState("")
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
    setError("")
    setSavingCheck(idx)
    try {
      const nextChecks = w.active_when.map((chk, i) => (i === idx ? { ...chk, done: !chk.done } : chk))
      await ops.update(w.id, { base_rev: w.rev, active_when: nextChecks })
      onRefresh()
    } catch (e) {
      setError(message(e))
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
        by: SOURCE_LABEL[e.source] || e.source,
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

  const explanation = exc.reason || w.purpose
  const body = (
    <div className="flex flex-col gap-4">
      {/* Exceptional state callout with tone edge */}
      {exc.tone && exc.label && (
        <CardWell edge tone={exc.tone} label={exc.label}>
          <div className="flex flex-col gap-1.5">
            {explanation && (
              <p className="type-body wrap-break-word">
                <CiteText text={explanation} />
              </p>
            )}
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
        {error && <MessageNotice tone="error">{error}</MessageNotice>}
        {w.active_when.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {w.active_when.map((chk, idx) => (
              <li key={`${idx}-${chk.text}`} className="flex items-start gap-2 py-0.5">
                <Checkbox
                  checked={chk.done}
                  disabled={savingCheck !== null}
                  aria-label={chk.text}
                  onCheckedChange={() => void toggleCheck(idx)}
                  className="mt-0.5"
                />
                <span className={`min-w-0 flex-1 type-body ${chk.done ? "text-muted-foreground" : "text-foreground"}`}>
                  <CiteText text={chk.text} />
                  {chk.ref && <CiteText text={chk.ref} />}
                </span>
              </li>
            ))}
          </ul>
        ) : units.units.length > 0 ? (
          <ul className="flex flex-col gap-1">
            {units.units.slice(0, 6).map((u) => (
              <li key={u.id} className="flex items-start justify-between gap-2 py-0.5 type-body">
                <span className="flex min-w-0 items-start gap-2">
                  <Icon
                    name={u.done ? "circle-check" : "circle"}
                    size={14}
                    aria-hidden="true"
                    className={u.done ? "mt-0.5 shrink-0 text-success" : "mt-0.5 shrink-0 text-muted-foreground"}
                  />
                  <span>{u.title}</span>
                </span>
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
                <TimelineItem key={ev.id} active={idx === 0} tone={ev.tone} time={ev.when && `${ev.when} ago`}>
                  <div className="flex min-w-0 flex-col">
                    <span className="type-body text-foreground">
                      <CiteText text={ev.title} />
                    </span>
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
    <div className="@container/peek-actions w-full">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button
          size="xs"
          variant="outline"
          aria-label="Request status"
          onClick={() => requestWorkstreamStatus(`ops:${w.id}`, w.title, onRefresh)}
        >
          <span className="hidden @[19rem]/peek-actions:inline">Request status</span>
          <span className="@[19rem]/peek-actions:hidden">Status</span>
        </Button>
        {sendAction}
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button size="xs" variant="outline">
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
      <SidebarPeekHeader
        eyebrow={stageLabel(w.stage)}
        title={w.title}
        meta={
          <>
            <Identifier>{w.id}</Identifier>
            <span>·</span>
            <span>{w.owner || "Unowned"}</span>
          </>
        }
        actions={
          <>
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
          </>
        }
      />
      <SidebarBody inset="peek">{body}</SidebarBody>
      <SidebarFooter>
        <FootLine variant="peek">
          <FootLineActions className="ml-0 w-full">{footerActions}</FootLineActions>
        </FootLine>
      </SidebarFooter>
    </Sidebar>
  )
}
