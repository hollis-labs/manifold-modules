/**
 * Usage Monitor — View 3: INTELLIGENCE (`modules/usage/web/intelligence.tsx`).
 *
 * Implements Section 5.3 of `registry:document:architecture-usage-intelligence`:
 * 1. Actionable Recommendations with expandable numeric basis & evidence drill-down
 *    (Forfeit soon, Blocked by parent, Low runway top-up, Plan fit, Human re-login, Collector broken).
 * 2. Window Burn & Exhaustion Forecasts (`projected_at_reset`, `projected_exhaustion_at`,
 *    `forfeit_forecast`, `will_run_out` flag) — all computed by the backend, never in the UI.
 * 3. Per-Subscription Value Matrix (`monthly_price_usd`, `utilization_percent`,
 *    `left_on_table_usd`, `exhaustion_share_percent`, `plan_fit`).
 * 4. Spend Anomalies & Overage Watch (daily spend spikes > max(2×median, median+3σ) and
 *    extra-usage accrued while base window was exhausted).
 */
import { CiteText, Icon } from "@hollis-labs/surface-page/sdk"
import { useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import {
  Card,
  CardAction,
  CardContent,
  CardDescription,
  CardFooter,
  CardHeader,
  CardTitle,
  CardWell,
} from "@/components/ui/card"
import { Identifier } from "@/components/ui/identifier"
import {
  COST_KIND_META,
  formatCountdown,
  formatLocalTimestamp,
  formatNum,
  formatPct,
  formatUSD,
  type InsightRecommendation,
  type UsageIntelligencePayload,
} from "./types"

function RecommendationCard({ rec }: { rec: InsightRecommendation }) {
  const [openEvidence, setOpenEvidence] = useState(false)

  const tone = rec.severity === "critical" ? "destructive" : rec.severity === "warning" ? "warning" : "info"
  const basis = Object.entries(rec.basis ?? {})
  const hasEvidence = basis.length > 0 || Boolean(rec.evidence?.length)

  return (
    <Card size="sm" className="min-w-0">
      <CardHeader>
        <CardTitle>{rec.title}</CardTitle>
        <CardDescription>
          {rec.kind.replace(/_/g, " ")}
          {rec.account_label && ` · ${rec.account_label}`}
          {rec.window_id && (
            <>
              {" "}
              · <Identifier>{rec.window_id}</Identifier>
            </>
          )}
        </CardDescription>
        <CardAction>
          <Badge variant="outline" size="xs" tone={tone}>
            {rec.severity}
          </Badge>
        </CardAction>
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-2">
        <CardWell compact>
          <CiteText text={rec.summary} />
        </CardWell>
        {rec.action && <p className="type-body">{rec.action}</p>}
        {openEvidence && (
          <CardWell compact label="Evidence and basis">
            {basis.length > 0 && (
              <dl className="flex flex-col gap-1">
                {basis.map(([key, value]) => (
                  <div key={key} className="flex flex-wrap justify-between gap-2">
                    <dt>{key}</dt>
                    <dd className="tabular-nums">{value == null ? "Unknown" : String(value)}</dd>
                  </div>
                ))}
              </dl>
            )}
            {rec.evidence && rec.evidence.length > 0 && (
              <ul className="list-disc pl-4">
                {rec.evidence.map((ev) => (
                  <li key={ev}>
                    <CiteText text={ev} />
                  </li>
                ))}
              </ul>
            )}
          </CardWell>
        )}
      </CardContent>
      {hasEvidence && (
        <CardFooter>
          <Button
            size="xs"
            variant="outline"
            aria-expanded={openEvidence}
            onClick={() => setOpenEvidence(!openEvidence)}
          >
            {openEvidence ? "Hide evidence" : "Evidence & basis"}
          </Button>
        </CardFooter>
      )}
    </Card>
  )
}

export function UsageIntelligenceView({ data }: { data: UsageIntelligencePayload }) {
  return (
    <div className="flex min-w-0 flex-col gap-5">
      {/* Top Provenance Banner */}
      <div className="flex flex-wrap items-center justify-between gap-2 type-chrome">
        <span className="text-muted-foreground">
          All forecasts, forfeit percentages, runway estimates, and recommendations are computed by the usage-monitor
          intelligence engine so UI, alerts, and the model broker always agree.
        </span>
        <div className="flex items-center gap-1.5 type-meta">
          <Badge variant="outline">/v1/insights: {data.insights_source}</Badge>
          <Badge variant="outline">/v1/resets: {data.resets_source}</Badge>
        </div>
      </div>

      {/* ==================== 1. RECOMMENDATIONS WITH EVIDENCE ==================== */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1.5">
          <div className="flex items-center gap-2">
            <Icon name="sparkles" size={14} className="text-primary" />
            <h3 className="type-title">Recommendations ({data.recommendations.length})</h3>
          </div>
          <span className="type-label text-muted-foreground">
            Rule-based guidance backed by window observations and historical rollups
          </span>
        </div>
        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
          {data.recommendations.map((rec) => (
            <RecommendationCard key={rec.id} rec={rec} />
          ))}
        </div>
      </section>

      {/* ==================== 2. PER-SUBSCRIPTION VALUE & PLAN FIT ==================== */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1.5">
          <div className="flex items-center gap-2">
            <Icon name="wallet" size={14} className="text-muted-foreground" />
            <h3 className="type-title">Subscription value and plan fit ({data.subscription_value.length})</h3>
          </div>
          <span className="type-label text-muted-foreground">
            Left on the table = monthly price × mean forfeited % across completed periods
          </span>
        </div>

        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
          {data.subscription_value.map((sub) => {
            const tone =
              sub.plan_fit === "over_provisioned"
                ? "warning"
                : sub.plan_fit === "under_provisioned"
                  ? "destructive"
                  : "neutral"
            return (
              <Card key={sub.account_id} size="sm" className="min-w-0">
                <CardHeader>
                  <CardTitle>{sub.account_label}</CardTitle>
                  <CardDescription>
                    {sub.plan && <>{sub.plan} · </>}
                    <Identifier>
                      {sub.provider} · {sub.account_id}
                    </Identifier>
                  </CardDescription>
                  <CardAction>
                    <Badge size="xs" variant="outline" tone={tone}>
                      {sub.plan_fit.replace(/_/g, " ")}
                    </Badge>
                  </CardAction>
                </CardHeader>
                <CardContent className="flex flex-1 flex-col gap-2">
                  <dl className="grid grid-cols-3 gap-2">
                    <div>
                      <dt className="type-label text-muted-foreground">Monthly price</dt>
                      <dd className="tabular-nums">{formatUSD(sub.monthly_price_usd)}</dd>
                    </div>
                    <div>
                      <dt className="type-label text-muted-foreground">Utilization</dt>
                      <dd className="tabular-nums">{formatPct(sub.utilization_percent)}</dd>
                    </div>
                    <div>
                      <dt className="type-label text-muted-foreground">Left on table</dt>
                      <dd className="tabular-nums">{formatUSD(sub.left_on_table_usd)}</dd>
                    </div>
                  </dl>
                  {sub.fit_reason && <CardWell compact>{sub.fit_reason}</CardWell>}
                </CardContent>
                <CardFooter className="flex-wrap gap-2">
                  <span>Forfeited avg: {formatPct(sub.forfeited_percent)}</span>
                  {sub.overage_spend_usd != null && sub.overage_spend_usd > 0 && (
                    <span>Extra usage: {formatUSD(sub.overage_spend_usd)}</span>
                  )}
                  {sub.periods_analyzed != null && <span>{sub.periods_analyzed} periods</span>}
                </CardFooter>
              </Card>
            )
          })}
        </div>
      </section>

      {/* ==================== 3. WINDOW FORECASTS (PROJECTED AT RESET & EXHAUSTION) ==================== */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1.5">
          <div className="flex items-center gap-2">
            <Icon name="trending-up" size={14} className="text-muted-foreground" />
            <h3 className="type-title">Window burn and exhaustion forecasts ({data.forecasts.length})</h3>
          </div>
          <span className="type-label text-muted-foreground">Lookback L = clamp(25% of window_seconds, 1h, 24h)</span>
        </div>

        <div className="overflow-x-auto rounded-lg border border-border/80 bg-card/75">
          <table className="w-full border-collapse type-chrome">
            <thead className="border-b border-border bg-muted/50 type-meta text-muted-foreground uppercase">
              <tr>
                <th className="px-3 py-2 text-left">Account / Window</th>
                <th className="px-3 py-2 text-right">Current Used</th>
                <th className="px-3 py-2 text-right">Burn / hr (7d Typical)</th>
                <th className="px-3 py-2 text-right">Projected at Reset</th>
                <th className="px-3 py-2 text-right">Forfeit Forecast</th>
                <th className="px-3 py-2 text-right">Exhaustion / Reset</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border/60 ">
              {data.forecasts.map((f) => (
                <tr key={`${f.account_id}:${f.window_id}`} className="hover:bg-muted/25">
                  <td className="px-3 py-2 ">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-semibold text-foreground">{f.account_label || f.account_id}</span>
                      <span className="text-muted-foreground">·</span>
                      <span className="text-primary">{f.model || f.window_id}</span>
                      {f.group && (
                        <Badge variant="outline" size="xs">
                          {f.group}
                        </Badge>
                      )}
                      {f.parent_blocked && (
                        <Badge variant="outline" size="xs" tone="warning">
                          parent-blocked
                        </Badge>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 text-right">{formatPct(f.used_percent)}</td>
                  <td className="px-3 py-2 text-right text-muted-foreground">
                    {f.burn_rate_per_hour != null ? `${formatNum(f.burn_rate_per_hour, 2)}%/h` : "Unknown"}
                    {f.typical_burn_per_hour != null ? ` (${formatNum(f.typical_burn_per_hour, 2)}%/h)` : ""}
                  </td>
                  <td className="px-3 py-2 text-right font-semibold text-foreground">
                    {formatPct(f.projected_at_reset)}
                  </td>
                  <td
                    className={`px-3 py-2 text-right font-semibold ${
                      f.forfeit_forecast != null && f.forfeit_forecast >= 30 ? "text-warning" : "text-foreground"
                    }`}
                  >
                    {formatPct(f.forfeit_forecast)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    {f.will_run_out ? (
                      <Badge variant="destructive" size="xs">
                        Will run out {f.projected_exhaustion_at ? formatCountdown(f.projected_exhaustion_at) : "early"}
                      </Badge>
                    ) : (
                      <span className="text-muted-foreground">
                        Resets {formatCountdown(f.resets_at, f.seconds_to_reset)}
                      </span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </section>

      {/* ==================== 4. SPEND ANOMALIES & OVERAGE WATCH ==================== */}
      <section className="flex flex-col gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-2 border-b pb-1.5">
          <div className="flex items-center gap-2">
            <Icon name="triangle-exclamation-point" size={14} className="text-muted-foreground" />
            <h3 className="type-title">Spend anomalies and overages ({data.anomalies.length})</h3>
          </div>
          <span className="type-label text-muted-foreground">
            Daily spend &gt; max(2× trailing 28d median, median + 3σ) or extra_usage while base window exhausted
          </span>
        </div>

        <div className="grid grid-cols-[repeat(auto-fill,minmax(min(20rem,100%),1fr))] gap-3">
          {data.anomalies.map((an) => {
            const ckMeta = COST_KIND_META[an.cost_kind || "unclassified"] ?? COST_KIND_META.unclassified
            return (
              <Card key={an.id} size="sm" className="min-w-0">
                <CardHeader>
                  <CardAction>
                    <Badge variant="outline" size="xs" tone="warning">
                      {an.kind.replace(/_/g, " ")}
                    </Badge>
                  </CardAction>
                  <CardTitle>{an.account_label || an.account_id}</CardTitle>
                  <CardDescription>
                    {an.model && (
                      <>
                        <Identifier>{an.model}</Identifier> ·{" "}
                      </>
                    )}
                    {ckMeta.shortLabel} · {formatLocalTimestamp(an.observed_at)}
                  </CardDescription>
                </CardHeader>
                <CardContent className="flex flex-col gap-2">
                  <CardWell compact>{an.summary}</CardWell>
                  <div className="flex flex-wrap items-center gap-3 type-label text-muted-foreground">
                    <span>
                      Observed: <strong className="text-foreground">{formatUSD(an.daily_spend_usd)}</strong>
                    </span>
                    {an.trailing_median_usd != null && <span>28d median: {formatUSD(an.trailing_median_usd)}</span>}
                    {an.threshold_usd != null && <span>Threshold: {formatUSD(an.threshold_usd)}</span>}
                    {an.window_caused_by && (
                      <span>
                        Caused by window: <Identifier>{an.window_caused_by}</Identifier>
                      </span>
                    )}
                  </div>
                </CardContent>
              </Card>
            )
          })}
        </div>
      </section>
    </div>
  )
}
