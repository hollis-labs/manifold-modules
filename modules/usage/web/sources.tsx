/**
 * Usage Monitor — View 4: SOURCES (`modules/usage/web/sources.tsx`).
 *
 * Implements Section 5.4 of `registry:document:architecture-usage-intelligence`:
 * - Read-only list of all accounts and collector sources, showing:
 *   - Collector type (`agy`, `claude`, `codex`, `billing`, `opencode`, `push`, `gateway`)
 *   - Health & freshness status (`ok`, `spend_only`, `stale`, `error`), with latest error separate from staleness
 *   - Last success / observed timestamp and collection sequence
 *   - Raw capture inspection modal (fetches `/api/m/usage/sources/{id}/raw` server-side)
 */
import { Icon } from "@hollis-labs/surface-page/sdk"
import { useCallback, useEffect, useMemo, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CodeOutput } from "@/components/ui/code-output"
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import { Identifier } from "@/components/ui/identifier"
import { Input } from "@/components/ui/input"
import { Markdown } from "@/components/ui/markdown"
import { Spinner } from "@/components/ui/spinner"
import { formatLocalTimestamp, formatRelativeAge, healthMeta, type UsageAccount, type UsageSourceItem } from "./types"

export function UsageSourcesView({
  sources,
  accounts,
  initialSourceId,
  onClearInitialSource,
}: {
  sources: UsageSourceItem[]
  accounts: UsageAccount[]
  initialSourceId?: string | null
  onClearInitialSource?: () => void
}) {
  const [search, setSearch] = useState("")
  const [rawSource, setRawSource] = useState<UsageSourceItem | null>(null)
  const [raw, setRaw] = useState({ text: "", json: false })
  const [rawLoading, setRawLoading] = useState(false)
  const [rawError, setRawError] = useState("")

  const inspectRaw = useCallback(async (src: UsageSourceItem) => {
    setRawSource(src)
    setRawLoading(true)
    setRawError("")
    setRaw({ text: "", json: false })
    try {
      const resp = await fetch(src.raw_url || `/api/m/usage/sources/${encodeURIComponent(src.id)}/raw`)
      const text = await resp.text()
      if (!resp.ok) {
        setRawError(`HTTP ${resp.status}: ${text}`)
      } else {
        try {
          setRaw({ text: JSON.stringify(JSON.parse(text), null, 2), json: true })
        } catch {
          setRaw({ text, json: false })
        }
      }
    } catch (e) {
      setRawError(e instanceof Error ? e.message : String(e))
    } finally {
      setRawLoading(false)
    }
  }, [])

  useEffect(() => {
    if (!initialSourceId) return
    const match = sources.find((s) => s.id === initialSourceId || s.account_id === initialSourceId)
    if (match) {
      void inspectRaw(match)
      onClearInitialSource?.()
    }
  }, [initialSourceId, sources, onClearInitialSource, inspectRaw])

  const filteredSources = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return sources
    return sources.filter((s) =>
      `${s.id} ${s.account_id} ${s.account_label ?? ""} ${s.provider ?? ""} ${s.collector} ${s.health}`
        .toLowerCase()
        .includes(q),
    )
  }, [sources, search])

  return (
    <div className="flex flex-col gap-4">
      <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-border/80 bg-card/65 px-3.5 py-2.5 type-chrome">
        <div className="flex items-center gap-2">
          <Icon name="database" size={14} className="text-primary" />
          <span className="font-semibold text-foreground">
            Station Usage Monitor Sources ({sources.length}) &amp; Accounts ({accounts.length})
          </span>
          <span className="text-muted-foreground">
            · Read-only collector health, freshness, and raw payload inspection
          </span>
        </div>
        <Input
          value={search}
          onChange={(e) => setSearch(e.target.value)}
          placeholder="Filter sources by id, account, collector, or health…"
          className="w-72"
          controlSize="xs"
        />
      </div>

      <div className="overflow-x-auto rounded-lg border border-border/80 bg-card/75">
        <table className="w-full border-collapse type-chrome">
          <thead className="border-b border-border bg-muted/50 type-meta text-muted-foreground uppercase">
            <tr>
              <th className="px-3 py-2 text-left">Source ID</th>
              <th className="px-3 py-2 text-left">Account</th>
              <th className="px-3 py-2 text-left">Collector</th>
              <th className="px-3 py-2 text-left">Health &amp; Freshness</th>
              <th className="px-3 py-2 text-left">Last Observation</th>
              <th className="px-3 py-2 text-right">Windows</th>
              <th className="px-3 py-2 text-right">Raw Capture</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-border/60">
            {filteredSources.map((src) => {
              const hm = healthMeta(src.health, src.stale)
              return (
                <tr key={src.id} className="hover:bg-muted/25">
                  <td className="px-3 py-2 font-semibold text-foreground">{src.id}</td>
                  <td className="px-3 py-2">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="font-medium text-foreground">{src.account_label || src.account_id}</span>
                      <span className="text-muted-foreground">
                        <Identifier>({src.account_id})</Identifier>
                      </span>
                    </div>
                  </td>
                  <td className="px-3 py-2">
                    <Badge variant="secondary" size="xs">
                      {src.collector || "push"}
                    </Badge>
                  </td>
                  <td className="px-3 py-2">
                    <div className="flex flex-col gap-1">
                      <Badge size="xs" tone={hm.tone} dot>
                        {hm.label}
                      </Badge>
                      {src.latest_error && (
                        <span className="type-body text-destructive">Error: {src.latest_error}</span>
                      )}
                    </div>
                  </td>
                  <td className="px-3 py-2 type-label text-muted-foreground">
                    {src.observed_at ? (
                      <span>
                        {formatRelativeAge(src.observed_at)} ({formatLocalTimestamp(src.observed_at)})
                      </span>
                    ) : (
                      "Unknown"
                    )}
                  </td>
                  <td className="px-3 py-2 text-right ">{src.window_count != null ? src.window_count : "Unknown"}</td>
                  <td className="px-3 py-2 text-right">
                    <Button variant="outline" size="xs" onClick={() => void inspectRaw(src)}>
                      <Icon name="eye" size={11} />
                      View Raw
                    </Button>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>

      {/* Raw Source Capture Inspector Modal */}
      <Dialog open={rawSource !== null} onOpenChange={(open) => !open && setRawSource(null)}>
        <DialogContent className="max-w-2xl">
          <DialogHeader>
            <DialogTitle className=" ">
              Raw Collector Capture · {rawSource?.id} ({rawSource?.account_id})
            </DialogTitle>
            <DialogDescription className=" ">
              Proxied server-side from /v1/sources/{rawSource?.id}/raw on Station Usage Monitor
            </DialogDescription>
          </DialogHeader>
          {rawLoading ? (
            <div className="flex items-center justify-center py-8">
              <Spinner />
            </div>
          ) : rawError ? (
            <div className="rounded-md border border-destructive/45 bg-destructive/10 p-3 text-destructive type-chrome">
              {rawError}
            </div>
          ) : raw.json ? (
            <Markdown>{`~~~json
${raw.text}
~~~`}</Markdown>
          ) : (
            <CodeOutput label="Raw collector capture">{raw.text || "No raw capture payload available."}</CodeOutput>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
