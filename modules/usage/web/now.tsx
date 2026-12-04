/**
 * Usage Overview — View 1: NOW (`modules/usage/web/now.tsx`, 05-usage-overview design).
 *
 * Composed on Surface registry primitives:
 * - Plain-English executive headline synthesized from live backend signals (never invented in browser).
 * - Responsive auto-fill card grid (minmax(var(--card-col-min), 1fr)) so names & reset times never truncate.
 * - Each provider Card: CardLead icon tile, title + Kind · id, ONE status Badge (G10: no edge beside chip),
 *   primary metric + 20-segment SegmentedMeter size="bar", exceptional CardWell only when actionable (G11),
 *   and CardFooter with reset fact + Details button (filled primary only when selected, G14) + settings icon.
 * - Floating right-hand OverlayPanel (G15) for full per-window breakdown, cost_kind splits, and collector metadata.
 */
import { Icon } from "@hollis-labs/surface-page/sdk"
import { useLayoutEffect, useMemo, useRef, useState } from "react"
import { Badge, type BadgeTone } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Card, CardContent, CardFooter, CardHeader, CardLead, CardTitle, CardWell } from "@/components/ui/card"
import { Empty, EmptyDescription, EmptyHeader, EmptyTitle } from "@/components/ui/empty"
import { IconButton } from "@/components/ui/icon-button"
import { Identifier } from "@/components/ui/identifier"
import { Item, ItemContent, ItemDescription, ItemTitle } from "@/components/ui/item"
import {
  OverlayPanel,
  OverlayPanelBody,
  OverlayPanelContent,
  OverlayPanelFooter,
  OverlayPanelHeader,
  OverlayPanelTitle,
} from "@/components/ui/overlay-panel"
import { SectionLabel } from "@/components/ui/section-label"
import { SegmentedMeter, type SegmentedMeterTone } from "@/components/ui/segmented-meter"
import {
  COST_KIND_META,
  formatCountdown,
  formatLocalTimestamp,
  formatPct,
  formatRelativeAge,
  formatUSD,
  formatValueWithUnit,
  type UsageAccount,
  type UsageNowPayload,
  type UsageWindowItem,
  type UseItOrLoseItEntry,
} from "./types"

export type UsageFilterKind = "all" | "attention" | "subscription" | "api" | "unknown"

const FRIENDLY_WINDOW_LABELS: Record<string, string> = {
  ai_credits_monthly: "AI Credits",
  premium_requests_monthly: "Premium Requests",
  actions_minutes_monthly: "Actions Minutes",
  weekly_all: "Weekly · all models",
  extra_usage: "Extra Usage",
  primary: "Primary window",
  credits_balance: "Credits balance",
  characters_monthly: "Monthly characters",
  characters_monthly_percent: "Monthly characters",
  account_balance: "Account balance",
  month_to_date_usage: "Month-to-date usage",
  month_to_date_spend: "Month-to-date spend",
  subscription_generations: "Subscription generations",
}

function windowPct(win: UsageWindowItem): number | null {
  if (win.unit === "percent" && win.used != null) return Math.min(100, Math.max(0, win.used))
  if (win.used != null && win.limit != null && win.limit > 0)
    return Math.min(100, Math.max(0, (win.used / win.limit) * 100))
  if (win.kind === "balance" && win.remaining != null && win.limit != null && win.limit > 0) {
    return Math.min(100, Math.max(0, ((win.limit - win.remaining) / win.limit) * 100))
  }
  return null
}

function isWindowExhausted(win: UsageWindowItem): boolean {
  if (win.parent_blocked) return false
  if (win.unit === "percent" && win.used != null && win.used >= 99.9) return true
  if ((win.kind === "quota" || win.unit === "percent") && win.remaining != null && win.remaining <= 0) return true
  return false
}

function accountIcon(kind: string): string {
  if (kind === "subscription") return "repeat"
  if (kind === "api") return "server"
  if (kind === "credit") return "coins"
  if (kind === "local") return "cpu"
  return "gauge"
}

function accountKindLabel(kind: string): string {
  if (kind === "subscription") return "Subscription"
  if (kind === "api") return "Gateway"
  if (kind === "credit") return "Credits"
  if (kind === "local") return "Local"
  return kind || "Source"
}

interface AccountAssessment {
  statusLabel: string
  statusTone: BadgeTone
  meterTone: SegmentedMeterTone
  primaryWindow?: UsageWindowItem
  primaryPct: number | null
  forfeitable?: UseItOrLoseItEntry
  advisory?: { tone: "warning" | "destructive" | "attention"; label: string; detail: string }
  needsAttention: boolean
  priority: number
}

function assessAccount(acc: UsageAccount, forfeitsByAccount: Map<string, UseItOrLoseItEntry>): AccountAssessment {
  const forfeitable = forfeitsByAccount.get(acc.id)
  const windows = acc.windows ?? []
  const primaryWindow =
    windows.find((w) => isWindowExhausted(w)) ??
    windows.find((w) => w.kind === "quota" || w.unit === "percent") ??
    windows[0]
  const primaryPct = primaryWindow ? windowPct(primaryWindow) : null
  const exhausted = primaryWindow ? isWindowExhausted(primaryWindow) : false

  if (acc.health === "unknown" || (!windows.length && !acc.spend_by_cost_kind?.length)) {
    return {
      statusLabel: "Unknown",
      statusTone: "neutral",
      meterTone: "neutral",
      primaryWindow,
      primaryPct: null,
      forfeitable,
      needsAttention: false,
      priority: 4,
    }
  }

  if (exhausted || acc.health === "error") {
    return {
      statusLabel: exhausted ? "Exhausted" : "Error",
      statusTone: "destructive",
      meterTone: "destructive",
      primaryWindow,
      primaryPct: exhausted ? 100 : primaryPct,
      forfeitable,
      advisory: acc.latest_error
        ? { tone: "destructive", label: "Collector error", detail: acc.latest_error }
        : undefined,
      needsAttention: true,
      priority: 0,
    }
  }

  if (forfeitable && (forfeitable.forfeitable_percent ?? 0) >= 25) {
    const resetWhen = forfeitable.resets_at ? formatLocalTimestamp(forfeitable.resets_at) : "the next reset"
    return {
      statusLabel: "OK",
      statusTone: "neutral",
      meterTone: "neutral",
      primaryWindow,
      primaryPct,
      forfeitable,
      advisory: {
        tone: "warning",
        label: `Unused capacity · resets ${forfeitable.resets_at ? formatCountdown(forfeitable.resets_at) : "soon"}`,
        detail: `${formatPct(forfeitable.forfeitable_percent)} of the window is unused and resets at ${resetWhen}. Route background turns here before reset.`,
      },
      needsAttention: true,
      priority: 1,
    }
  }

  if (acc.low_balance || acc.stale || (primaryPct !== null && primaryPct >= 85)) {
    return {
      statusLabel: "Warning",
      statusTone: "warning",
      meterTone: "warning",
      primaryWindow,
      primaryPct,
      forfeitable,
      advisory: acc.low_balance
        ? {
            tone: "warning",
            label: "Low balance",
            detail:
              acc.runway_days != null
                ? `Estimated ${Math.round(acc.runway_days)} days of runway left. Top up or route to a subscription.`
                : "Top up or route background turns to a subscription.",
          }
        : acc.stale
          ? {
              tone: "warning",
              label: "Stale reading",
              detail: `Last collected ${formatRelativeAge(acc.collected_at)}.`,
            }
          : undefined,
      needsAttention: true,
      priority: 2,
    }
  }

  return {
    statusLabel: "OK",
    statusTone: "neutral",
    meterTone: "neutral",
    primaryWindow,
    primaryPct,
    forfeitable,
    needsAttention: false,
    priority: 3,
  }
}

function primaryMetricText(acc: UsageAccount, w?: UsageWindowItem): { lead: string; rest: string } {
  if (!w) {
    const spend = acc.spend_by_cost_kind?.[0]
    if (spend && spend.known_cost_usd != null) {
      return {
        lead: formatUSD(spend.known_cost_usd),
        rest: `${COST_KIND_META[spend.cost_kind]?.label ?? spend.cost_kind}`,
      }
    }
    return { lead: "Unknown", rest: "" }
  }
  const winLabel = w.model || FRIENDLY_WINDOW_LABELS[w.id] || w.group || w.id
  if (w.kind === "balance") {
    return {
      lead: w.remaining != null ? formatValueWithUnit(w.remaining, w.unit) : "Unknown",
      rest: w.limit != null ? `left of ${formatValueWithUnit(w.limit, w.unit)} · balance` : "left · balance",
    }
  }
  if (w.kind === "spend") {
    return {
      lead: w.used != null ? formatValueWithUnit(w.used, w.unit) : "Unknown",
      rest: w.limit != null ? `of ${formatValueWithUnit(w.limit, w.unit)} · ${winLabel}` : `spent · ${winLabel}`,
    }
  }
  if (w.unit === "percent") {
    return {
      lead: w.used != null ? formatPct(w.used) : "Unknown",
      rest: `used · ${winLabel}`,
    }
  }
  return {
    lead: w.used != null ? formatValueWithUnit(w.used, w.unit) : "Unknown",
    rest: w.limit != null ? `of ${formatValueWithUnit(w.limit, w.unit)} · ${winLabel}` : winLabel,
  }
}

export function UsageNowView({
  data,
  filter = "all",
  onInspectSource,
  onOpenSettings,
}: {
  data: UsageNowPayload
  filter?: UsageFilterKind
  onInspectSource: (sourceId: string) => void
  onOpenSettings: () => void
}) {
  const [selectedId, setSelectedId] = useState<string | null>(null)

  const overviewRef = useRef<HTMLDivElement>(null)
  const [inlineDetails, setInlineDetails] = useState(false)
  const hasAccounts = Boolean(data.accounts?.length)
  useLayoutEffect(() => {
    const el = overviewRef.current
    if (!el) return
    const measure = () => setInlineDetails(el.clientWidth < 640)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(el)
    return () => observer.disconnect()
  }, [hasAccounts])

  const forfeitsByAccount = useMemo(() => {
    const map = new Map<string, UseItOrLoseItEntry>()
    for (const entry of data.use_it_or_lose_it ?? []) {
      if (!map.has(entry.account_id)) map.set(entry.account_id, entry)
    }
    return map
  }, [data.use_it_or_lose_it])

  const accounts = data.accounts ?? []

  const assessed = useMemo(() => {
    return accounts
      .map((acc) => ({ acc, info: assessAccount(acc, forfeitsByAccount) }))
      .sort((a, b) => a.info.priority - b.info.priority || a.acc.label.localeCompare(b.acc.label))
  }, [accounts, forfeitsByAccount])

  const visible = useMemo(() => {
    return assessed.filter(({ acc, info }) => {
      if (filter === "attention") return info.needsAttention
      if (filter === "subscription") return acc.kind === "subscription"
      if (filter === "api") return acc.kind === "api" || acc.kind === "credit"
      if (filter === "unknown") return info.statusLabel === "Unknown"
      return true
    })
  }, [assessed, filter])

  const selected = useMemo(() => visible.find((a) => a.acc.id === selectedId) ?? null, [visible, selectedId])

  // Synthesize plain-English executive summary from backend facts (05-usage-overview)
  const headline = useMemo(() => {
    const exhausted = assessed.filter((a) => a.info.statusLabel === "Exhausted")
    const expiring = assessed.find((a) => a.info.forfeitable && (a.info.forfeitable.forfeitable_percent ?? 0) >= 25)
    const parts: string[] = []
    if (exhausted.length > 0) {
      const first = exhausted[0]
      const reset = first.info.primaryWindow?.resets_at
        ? ` until ${formatLocalTimestamp(first.info.primaryWindow.resets_at)}`
        : ""
      parts.push(`${first.acc.label} is out${reset}.`)
    }
    if (expiring?.info.forfeitable) {
      const f = expiring.info.forfeitable
      parts.push(
        `${expiring.acc.label} has ${formatPct(f.forfeitable_percent)} unused, resetting ${f.resets_at ? formatCountdown(f.resets_at) : "soon"}.`,
      )
    }
    if (parts.length === 0) {
      const warnCount = assessed.filter(
        (a) => a.info.statusLabel === "Warning" || a.info.statusLabel === "Error",
      ).length
      if (warnCount > 0) return `${warnCount} ${warnCount === 1 ? "source needs" : "sources need"} attention.`
      if (assessed.length === 0) return "No usage sources configured yet."
      return `All ${assessed.length} monitored sources are within limits.`
    }
    return parts.join(" ")
  }, [assessed])

  const subhead = useMemo(() => {
    const warn = assessed.filter((a) => a.info.statusLabel === "Warning")
    const ok = assessed.filter((a) => a.info.statusLabel === "OK" && !a.info.needsAttention)
    const unknown = assessed.filter((a) => a.info.statusLabel === "Unknown")
    const bits: string[] = []
    if (warn.length > 0) bits.push(`Running low or stale: ${warn.map((w) => w.acc.label).join(", ")}.`)
    if (ok.length > 0) bits.push(`${ok.length} ${ok.length === 1 ? "source is" : "sources are"} fine.`)
    if (unknown.length > 0) bits.push(`${unknown.length} not collected yet.`)
    return bits.join(" ")
  }, [assessed])

  if (accounts.length === 0) {
    return (
      <Empty className="py-12">
        <EmptyHeader>
          <EmptyTitle>No usage sources configured</EmptyTitle>
          <EmptyDescription>
            Connect a subscription collector or gateway in Settings to track quotas, balances, and resets here.
          </EmptyDescription>
        </EmptyHeader>
        <Button size="sm" variant="outline" onClick={onOpenSettings}>
          Open settings
        </Button>
      </Empty>
    )
  }

  const detailBody = selected && (
    <div className="flex flex-col gap-4">
      {selected.info.advisory && (
        <CardWell edge tone={selected.info.advisory.tone} label={selected.info.advisory.label}>
          {selected.info.advisory.detail}
        </CardWell>
      )}

      {(selected.acc.windows ?? []).length > 0 && (
        <section className="flex flex-col gap-3" aria-label="Usage windows">
          <span className="type-label type-eyebrow text-muted-foreground">Windows</span>
          {(selected.acc.windows ?? []).map((w) => {
            const pct = windowPct(w)
            const exhausted = isWindowExhausted(w)
            const label = w.model || FRIENDLY_WINDOW_LABELS[w.id] || w.id
            const meterTone: SegmentedMeterTone = w.parent_blocked
              ? "neutral"
              : exhausted
                ? "destructive"
                : pct != null && pct >= 85
                  ? "warning"
                  : "neutral"
            return (
              <div key={w.id} className="flex flex-col gap-1.5">
                <div className="flex items-baseline justify-between gap-2">
                  <span className="truncate type-chrome text-foreground">{label}</span>
                  <span className="shrink-0 type-label text-foreground tabular-nums">
                    {pct != null
                      ? `${formatPct(pct)} used`
                      : w.remaining != null
                        ? `${formatValueWithUnit(w.remaining, w.unit)} left`
                        : "Unknown"}
                  </span>
                </div>
                {pct != null && (
                  <SegmentedMeter
                    size="bar"
                    done={Math.round((pct / 100) * 20)}
                    total={20}
                    tone={meterTone}
                    label={`${label}: ${formatPct(pct)}`}
                  />
                )}
                <div className="flex flex-wrap items-center gap-2 type-label text-muted-foreground tabular-nums">
                  {w.resets_at && (
                    <span>
                      Resets {formatLocalTimestamp(w.resets_at)} · {formatCountdown(w.resets_at)}
                    </span>
                  )}
                  {w.parent_blocked && (
                    <Badge size="xs" tone="warning" variant="outline">
                      Blocked by {w.blocked_by_window || "parent"}
                    </Badge>
                  )}
                </div>
              </div>
            )
          })}
        </section>
      )}

      {selected.acc.spend_by_cost_kind && selected.acc.spend_by_cost_kind.length > 0 && (
        <section className="flex flex-col gap-2" aria-label="Spend by cost kind">
          <span className="type-label type-eyebrow text-muted-foreground">Spend by cost kind</span>
          {selected.acc.spend_by_cost_kind.map((s) => (
            <div key={s.cost_kind} className="flex items-baseline justify-between gap-2 type-body">
              <span className="text-muted-foreground">{COST_KIND_META[s.cost_kind]?.label ?? s.cost_kind}</span>
              <span className="text-foreground tabular-nums">
                {s.known_cost_usd != null ? formatUSD(s.known_cost_usd) : "Unknown"}
              </span>
            </div>
          ))}
        </section>
      )}
    </div>
  )
  const detailActions = selected && (
    <div className="flex w-full items-center justify-between gap-2 type-label text-muted-foreground tabular-nums">
      <span>Collected {formatRelativeAge(selected.acc.collected_at)}</span>
      {selected.acc.source_id ? (
        <Button
          size="xs"
          variant="outline"
          onClick={() => {
            const sid = selected.acc.source_id
            setSelectedId(null)
            if (sid) onInspectSource(sid)
          }}
        >
          Inspect collector
        </Button>
      ) : (
        <Button size="xs" variant="outline" onClick={onOpenSettings}>
          Open settings
        </Button>
      )}
    </div>
  )

  return (
    <div
      ref={overviewRef}
      className="flex min-w-0 flex-col gap-5"
      style={selected && !inlineDetails ? { paddingInlineEnd: "min(50%, calc(400px + 1.5rem))" } : undefined}
    >
      {/* Executive plain-English summary (05-usage-overview) */}
      <div className="flex max-w-2xl flex-col gap-1.5">
        <h2 className="type-heading text-foreground">{headline}</h2>
        {subhead && <p className="type-body text-muted-foreground">{subhead}</p>}
      </div>

      {/* Responsive card grid (>=320px per column) so names and reset times never truncate */}
      {visible.length === 0 ? (
        <Empty className="py-10">
          <EmptyHeader>
            <EmptyTitle>No sources match this filter</EmptyTitle>
            <EmptyDescription>Switch Show back to All to see every configured source.</EmptyDescription>
          </EmptyHeader>
        </Empty>
      ) : (
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
          {visible.map(({ acc, info }) => {
            const metric = primaryMetricText(acc, info.primaryWindow)
            const isSelected = selectedId === acc.id
            const segmentsFilled = info.primaryPct != null ? Math.round((info.primaryPct / 100) * 20) : 0
            const hatchedCount =
              info.forfeitable && info.primaryPct != null
                ? Math.min(20 - segmentsFilled, Math.round(((info.forfeitable.forfeitable_percent ?? 0) / 100) * 20))
                : 0
            const resetText = info.primaryWindow?.resets_at
              ? `Resets ${formatCountdown(info.primaryWindow.resets_at)}`
              : acc.kind === "credit" || acc.kind === "api"
                ? "No reset · prepaid balance"
                : "Reset unknown"

            return (
              <Card
                key={acc.id}
                size="sm"
                interactive
                selected={isSelected}
                onClick={() => setSelectedId(isSelected ? null : acc.id)}
                className="cursor-pointer"
              >
                <CardHeader className="grid-cols-[auto_minmax(0,1fr)_auto] items-start gap-2.5">
                  <CardLead size="default" tone="neutral">
                    <Icon name={accountIcon(acc.kind)} size={15} />
                  </CardLead>
                  <div className="flex min-w-0 flex-col">
                    <CardTitle className="truncate">{acc.label}</CardTitle>
                    <div className="truncate type-label text-muted-foreground">
                      {accountKindLabel(acc.kind)} · <Identifier>{acc.id}</Identifier>
                    </div>
                  </div>
                  <Badge size="xs" tone={info.statusTone} variant="outline">
                    {info.statusLabel}
                  </Badge>
                </CardHeader>

                <CardContent className="flex flex-1 flex-col gap-2">
                  <div className="flex flex-wrap items-baseline gap-1.5">
                    <span className="type-title text-foreground tabular-nums">{metric.lead}</span>
                    {metric.rest && <span className="type-label text-muted-foreground">{metric.rest}</span>}
                  </div>

                  {info.primaryPct != null && (
                    <SegmentedMeter
                      size="bar"
                      done={segmentsFilled}
                      total={20}
                      hatched={hatchedCount}
                      tone={info.meterTone}
                      label={`${acc.label}: ${formatPct(info.primaryPct)} used`}
                    />
                  )}

                  {/* Exceptional well ONLY when the card needs words (G11) */}
                  {info.advisory ? (
                    <CardWell compact tone={info.advisory.tone} label={info.advisory.label}>
                      {info.advisory.detail}
                    </CardWell>
                  ) : info.statusLabel === "Unknown" ? (
                    <p className="type-label text-muted-foreground">
                      Not collected yet. Until it is, Surface cannot tell you when it runs out.
                    </p>
                  ) : null}
                </CardContent>

                <CardFooter className="justify-between gap-2 py-2" onClick={(e) => e.stopPropagation()}>
                  <span className="inline-flex min-w-0 items-center gap-1.5 truncate type-label text-muted-foreground tabular-nums">
                    <Icon name="clock" size={12} className="shrink-0" />
                    <span className="truncate">{resetText}</span>
                  </span>
                  <div className="flex shrink-0 items-center gap-1">
                    {info.statusLabel === "Unknown" ? (
                      <Button size="xs" variant="outline" onClick={onOpenSettings}>
                        Open settings
                      </Button>
                    ) : (
                      <>
                        <Button
                          size="xs"
                          variant={isSelected ? "default" : "outline"}
                          aria-expanded={isSelected}
                          onClick={() => setSelectedId(isSelected ? null : acc.id)}
                        >
                          Details
                        </Button>
                        {acc.source_id && (
                          <IconButton
                            variant="chrome-icon"
                            size="icon-xs"
                            label={`Inspect ${acc.label} collector`}
                            icon={<Icon name="sliders-horizontal" size={12} />}
                            onClick={() => {
                              if (acc.source_id) onInspectSource(acc.source_id)
                            }}
                          />
                        )}
                      </>
                    )}
                  </div>
                </CardFooter>
                {inlineDetails && isSelected && (
                  <CardContent onClick={(event) => event.stopPropagation()}>
                    <section aria-label={`${acc.label} details`} className="flex flex-col gap-4 py-3">
                      {detailBody}
                      {detailActions}
                    </section>
                  </CardContent>
                )}
              </Card>
            )
          })}
        </div>
      )}

      {filter === "all" && (
        <>
          <section aria-label="Expiring subscription capacity">
            <SectionLabel>Expiring subscription capacity</SectionLabel>
            {(data.use_it_or_lose_it ?? []).length ? (
              <ol>
                {data.use_it_or_lose_it.map((entry, index) => (
                  <li key={`${entry.account_id}:${entry.window_id}:${index}`}>
                    <Item size="dense">
                      <ItemContent>
                        <ItemTitle>
                          #{entry.rank} · {entry.account_label || entry.account_id} ·{" "}
                          {entry.model_group || entry.window_id}
                        </ItemTitle>
                        <ItemDescription>
                          {formatPct(entry.forfeitable_percent)} unused · resets{" "}
                          {formatCountdown(entry.resets_at, entry.seconds_to_reset)}
                          {entry.reset_kind && ` · ${entry.reset_kind} reset`}
                          {entry.urgency_score != null && ` · score ${entry.urgency_score}`}
                          {entry.gateway_models?.length ? ` · Route to ${entry.gateway_models.join(", ")}` : ""}
                        </ItemDescription>
                      </ItemContent>
                    </Item>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="type-label text-muted-foreground">No expiring capacity reported.</p>
            )}
          </section>
          <section aria-label="Upcoming window resets">
            <SectionLabel>Upcoming window resets</SectionLabel>
            {(data.next_resets ?? []).length ? (
              <ol>
                {data.next_resets.map((entry, index) => (
                  <li key={`${entry.account_id}:${entry.window_id}:${index}`}>
                    <Item size="dense">
                      <ItemContent>
                        <ItemTitle>
                          {entry.account_label || entry.account_id} · {entry.model || entry.group || entry.window_id}
                        </ItemTitle>
                        <ItemDescription>
                          {formatLocalTimestamp(entry.resets_at)} ·{" "}
                          {formatCountdown(entry.resets_at, entry.seconds_to_reset)}
                          {entry.partial_reset && " · Partial reset"}
                          {entry.parent_blocked && " · Parent window blocked"}
                          {entry.remaining != null &&
                            ` · ${formatValueWithUnit(entry.remaining, entry.unit)} remaining`}
                        </ItemDescription>
                      </ItemContent>
                    </Item>
                  </li>
                ))}
              </ol>
            ) : (
              <p className="type-label text-muted-foreground">No upcoming resets reported.</p>
            )}
          </section>
        </>
      )}
      {/* Floating right-hand Details OverlayPanel (G15) */}
      <OverlayPanel open={!inlineDetails && Boolean(selected)} onOpenChange={(open) => !open && setSelectedId(null)}>
        {!inlineDetails && selected && (
          <OverlayPanelContent side="right" width="md">
            <OverlayPanelHeader>
              <OverlayPanelTitle>
                <span className="inline-flex items-center gap-2">
                  <span>{selected.acc.label}</span>
                  <Badge size="xs" tone={selected.info.statusTone} variant="outline">
                    {selected.info.statusLabel}
                  </Badge>
                </span>
              </OverlayPanelTitle>
              <div className="type-label text-muted-foreground">
                {accountKindLabel(selected.acc.kind)} · <Identifier>{selected.acc.id}</Identifier>
                {selected.acc.plan ? ` · ${selected.acc.plan}` : ""}
              </div>
            </OverlayPanelHeader>

            <OverlayPanelBody>{detailBody}</OverlayPanelBody>

            <OverlayPanelFooter>{detailActions}</OverlayPanelFooter>
          </OverlayPanelContent>
        )}
      </OverlayPanel>
    </div>
  )
}
