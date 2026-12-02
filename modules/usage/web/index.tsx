/**
 * Surface Usage Monitor Module Web UI (`modules/usage/web/index.tsx`).
 *
 * Implements the 05-usage-overview design:
 * - Compact single-line ViewHeader (G2): Usage · Updated summary · Show filter · Refresh · menu
 *   preserving Now (overview), Trends, Intelligence, and Sources views.
 * - OverlayRegion hosting the floating right-hand provider Details OverlayPanel (G15).
 */
import { Icon, type ModuleWeb, useEvent, type ViewProps } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useState } from "react"
import { Button } from "@/components/ui/button"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import { IconButton } from "@/components/ui/icon-button"
import { MessageNotice } from "@/components/ui/message"
import { Spinner } from "@/components/ui/spinner"
import { ViewHeader } from "@/components/ui/view-header"
import { OverlayRegion } from "@/components/ui/window-scope"
import { UsageIntelligenceView } from "./intelligence"
import { type UsageFilterKind, UsageNowView } from "./now"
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

const TAB_LABELS: Record<UsageTabId, string> = {
  now: "Usage",
  trends: "Trends",
  intelligence: "Intelligence",
  sources: "Sources",
}

const FILTER_LABELS: Record<UsageFilterKind, string> = {
  all: "All",
  attention: "Needs attention",
  subscription: "Subscriptions",
  api: "API & Credits",
  unknown: "Unknown",
}

export function UsageMonitorView({ win, desk, api }: ViewProps) {
  const argTab = typeof win?.args?.tab === "string" ? (win.args.tab as UsageTabId) : undefined
  const [tab, setTab] = useState<UsageTabId>(argTab && argTab in TAB_LABELS ? argTab : "now")
  const [filter, setFilter] = useState<UsageFilterKind>("all")
  const [inspectSourceId, setInspectSourceId] = useState<string | null>(null)

  const [nowData, setNowData] = useState<UsageNowPayload | null>(null)
  const [trendsData, setTrendsData] = useState<UsageTrendsPayload | null>(null)
  const [intelData, setIntelData] = useState<UsageIntelligencePayload | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState("")

  useEffect(() => {
    if (argTab && argTab in TAB_LABELS) setTab(argTab)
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

  const accountCount = nowData?.accounts?.length ?? 0
  const summary = nowData
    ? `Updated ${formatRelativeAge(nowData.fetched_at)}${accountCount > 0 ? ` · ${accountCount} sources` : ""}`
    : undefined

  return (
    <div className="flex h-full min-h-0 flex-col bg-background">
      <ViewHeader
        compact
        title={tab === "now" ? "Usage" : `Usage · ${TAB_LABELS[tab]}`}
        summary={summary}
        trailing={
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <IconButton
                  variant="chrome-icon"
                  size="icon-sm"
                  label="Usage views and tools"
                  icon={<Icon name="ellipsis" size={14} />}
                />
              }
            />
            <DropdownMenuContent align="end">
              <DropdownMenuLabel>Usage views</DropdownMenuLabel>
              <DropdownMenuItem onClick={() => selectTab("now")}>Overview (Now)</DropdownMenuItem>
              <DropdownMenuItem onClick={() => selectTab("trends")}>Trends</DropdownMenuItem>
              <DropdownMenuItem onClick={() => selectTab("intelligence")}>Intelligence</DropdownMenuItem>
              <DropdownMenuItem onClick={() => selectTab("sources")}>Sources & Collectors</DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem onClick={() => void desk.open("surface.settings", { args: { section: "modules" } })}>
                Usage settings
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        }
      >
        {tab === "now" ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              render={
                <Button size="sm" variant="outline">
                  <span className="text-muted-foreground">Show</span>
                  <span>{FILTER_LABELS[filter]}</span>
                  <Icon name="chevron-down" size={12} />
                </Button>
              }
            />
            <DropdownMenuContent align="end">
              {(Object.keys(FILTER_LABELS) as UsageFilterKind[]).map((k) => (
                <DropdownMenuItem key={k} onClick={() => setFilter(k)}>
                  {FILTER_LABELS[k]}
                </DropdownMenuItem>
              ))}
            </DropdownMenuContent>
          </DropdownMenu>
        ) : (
          <Button size="sm" variant="outline" onClick={() => selectTab("now")}>
            Back to Overview
          </Button>
        )}
        <Button size="sm" variant="outline" disabled={busy} onClick={() => void loadAll(true)}>
          {busy ? <Spinner className="size-3.5" /> : <Icon name="refresh-cw" size={13} />}
          Refresh
        </Button>
      </ViewHeader>

      {(error || nowData?.error) && (
        <div
          role="alert"
          className="flex shrink-0 items-center justify-between gap-2 border-b border-border bg-destructive/10 px-4 py-1.5"
        >
          <MessageNotice tone="error">{error || nowData?.error}</MessageNotice>
          <Button variant="outline" size="xs" onClick={() => void loadAll(true)}>
            Retry
          </Button>
        </div>
      )}

      <OverlayRegion className="flex min-h-0 flex-1 flex-col">
        <main className="min-h-0 flex-1 overflow-y-auto p-4">
          {!nowData && busy && (
            <div className="flex items-center justify-center py-12">
              <Spinner />
            </div>
          )}

          {tab === "now" && nowData && (
            <UsageNowView
              data={nowData}
              filter={filter}
              onInspectSource={(sourceId) => {
                setInspectSourceId(sourceId)
                selectTab("sources")
              }}
              onOpenSettings={() => void desk.open("surface.settings", { args: { section: "modules" } })}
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
        </main>
      </OverlayRegion>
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
