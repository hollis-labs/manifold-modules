/**
 * Surface Usage Monitor Module Web UI (`modules/usage/web/index.tsx`).
 *
 * Implements the four Usage Monitor views specified in `registry:document:architecture-usage-intelligence`:
 * - `Now`: Use-it-or-lose-it strip, next resets countdown rail, subscription window cards with
 *   parent-blocked shading, balance & credit accounts with runway, spend-only gateway accounts.
 * - `Trends`: Per-window usage curves with previous-period overlays, captured vs forfeited bars,
 *   spend stacked by provider/model split strictly by `cost_kind`, and balance burn-down.
 * - `Intelligence`: Actionable recommendations with evidence drill-down, burn & exhaustion forecasts,
 *   per-subscription value matrix, and spend anomalies / overage watch.
 * - `Sources`: Read-only collector health, freshness, last success/error, and raw capture viewer.
 */
import { Icon, type ModuleWeb, useEvent, type ViewProps } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { MetaLine } from "@/components/ui/meta-line"
import { Spinner } from "@/components/ui/spinner"
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ViewHeader } from "@/components/ui/view-header"
import { UsageIntelligenceView } from "./intelligence"
import { UsageNowView } from "./now"
import { citeKinds } from "./refs.ts"
import { UsageSourcesView } from "./sources"
import { UsageTrendsView } from "./trends"
import {
  formatRelativeAge,
  type UsageIntelligencePayload,
  type UsageNowPayload,
  type UsageTrendsPayload,
} from "./types"

type UsageTabId = "now" | "trends" | "intelligence" | "sources"

const TABS: { id: UsageTabId; label: string; icon: string; subtitle: string }[] = [
  {
    id: "now",
    label: "Now",
    icon: "flame",
    subtitle: "Use-it-or-lose-it expiring capacity, reset countdowns, and all monitored accounts",
  },
  {
    id: "trends",
    label: "Trends",
    icon: "trending-up",
    subtitle: "Period overlays, captured vs. forfeited capacity, spend by cost_kind, and burn-down",
  },
  {
    id: "intelligence",
    label: "Intelligence",
    icon: "sparkles",
    subtitle: "Recommendations with evidence, exhaustion forecasts, anomalies, and subscription value",
  },
  {
    id: "sources",
    label: "Sources",
    icon: "database",
    subtitle: "Read-only collector health, freshness, latest errors, and raw captures",
  },
]

export function UsageMonitorView({ win, desk, api }: ViewProps) {
  const argTab = typeof win?.args?.tab === "string" ? (win.args.tab as UsageTabId) : undefined
  const [tab, setTab] = useState<UsageTabId>(argTab && TABS.some((t) => t.id === argTab) ? argTab : "now")
  const [inspectSourceId, setInspectSourceId] = useState<string | null>(null)

  const [nowData, setNowData] = useState<UsageNowPayload | null>(null)
  const [trendsData, setTrendsData] = useState<UsageTrendsPayload | null>(null)
  const [intelData, setIntelData] = useState<UsageIntelligencePayload | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (argTab && TABS.some((t) => t.id === argTab)) {
      setTab(argTab)
    }
  }, [argTab])

  const selectTab = (next: UsageTabId) => {
    setTab(next)
    if (win?.id) {
      void desk.setArgs(win.id, { ...win.args, tab: next })
    }
  }

  const loadAll = useCallback(
    async (refresh = false) => {
      setBusy(true)
      setError("")
      try {
        const q = refresh ? "?refresh=1" : ""
        const [n, tr, intel] = await Promise.all([
          api.get<UsageNowPayload>(`/now${q}`),
          api.get<UsageTrendsPayload>(`/trends${q}`),
          api.get<UsageIntelligencePayload>(`/intelligence${q}`),
        ])
        setNowData(n)
        setTrendsData(tr)
        setIntelData(intel)
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e))
      } finally {
        setBusy(false)
      }
    },
    [api],
  )

  useEffect(() => {
    void loadAll(false)
  }, [loadAll])

  useEvent("usage.changed", () => void loadAll(false))

  const activeMeta = TABS.find((t) => t.id === tab) ?? TABS[0]

  return (
    <div className="flex h-full min-h-0 flex-col bg-background type-chrome">
      <ViewHeader
        title={
          <>
            Usage Monitor{" "}
            <Badge size="xs" tone={nowData?.live ? "success" : "info"}>
              {nowData?.live ? "Station v1 · Live" : "Station v1"}
            </Badge>
          </>
        }
        description={activeMeta.subtitle}
        icon={<Icon name="gauge" size={16} />}
        actions={[
          {
            id: "refresh",
            label: "Refresh usage",
            icon: <Icon name="refresh-cw" size={14} />,
            onSelect: () => void loadAll(true),
            disabled: busy,
            pending: busy,
          },
        ]}
      >
        <Tabs
          value={tab}
          onValueChange={(value) => selectTab(value as UsageTabId)}
          className="min-w-0 max-w-full overflow-x-auto"
        >
          <TabsList aria-label="Usage Monitor views">
            {TABS.map((t) => (
              <TabsTrigger key={t.id} value={t.id}>
                <Icon name={t.icon} size={12} />
                {t.label}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        {nowData && (
          <MetaLine
            wrap
            items={[`${nowData.accounts.length} accounts`, `synced ${formatRelativeAge(nowData.fetched_at)}`]}
          />
        )}
      </ViewHeader>

      {/* Main Scrollable Content Area */}
      <main className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="mx-auto flex w-full max-w-6xl flex-col gap-4">
          {(error || nowData?.error) && (
            <div
              role="alert"
              className="flex items-center justify-between gap-2 rounded-md border border-destructive/45 bg-destructive/10 px-3.5 py-2 text-destructive type-chrome"
            >
              <span>{error || nowData?.error}</span>
              <Button variant="outline" size="xs" onClick={() => void loadAll(true)}>
                Retry
              </Button>
            </div>
          )}

          {!nowData && busy && (
            <div className="flex items-center justify-center py-12">
              <Spinner />
            </div>
          )}

          {tab === "now" && nowData && (
            <UsageNowView
              data={nowData}
              onInspectSource={(sourceId) => {
                setInspectSourceId(sourceId)
                selectTab("sources")
              }}
            />
          )}

          {tab === "trends" && trendsData && <UsageTrendsView data={trendsData} />}

          {tab === "intelligence" && intelData && <UsageIntelligenceView data={intelData} />}

          {tab === "sources" && nowData && (
            <UsageSourcesView
              sources={nowData.sources}
              accounts={nowData.accounts}
              initialSourceId={inspectSourceId}
              onClearInitialSource={() => setInspectSourceId(null)}
            />
          )}
        </div>
      </main>
    </div>
  )
}

export const web: ModuleWeb = {
  citeKinds,
  views: {
    "usage/main": UsageMonitorView,
  },
}
export default web
