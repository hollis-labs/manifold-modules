/**
 * Cite Template Registry & Fixed-Slot Components (P8).
 *
 * Every Cite kind fills fixed slots so hover previews and detail headers share one consistent frame:
 * - lead: single-line context under the title
 * - visual: at most one of meter, code excerpt, live state, or thumbnail
 * - facts: up to 3 in the hover preview; all in the detail summary strip
 * - excerpt: up to 3 lines in the hover preview; full body in the detail view
 * - sections: detail-only tabs (where lists render as structured rows and Raw is always last)
 */
import { type ReactNode, useState } from "react"
import { Badge } from "@/components/ui/badge"
import { CiteStatus, type CiteTone } from "@/components/ui/cite-card"
import { Markdown } from "@/components/ui/markdown"
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs"
import { ARTIFACT_KIND, FORGE_COMMIT_KIND, FORGE_PR_KIND, type RefEntity, type RefIdentity } from "./core/index.ts"
import { previewCode } from "./preview-code.ts"
import type { CiteRecord } from "./store.ts"
import { fenced } from "./structured.ts"

export type CiteVisual =
  | {
      type: "meter"
      value: number
      max: number
      label: string
      tone?: CiteTone
    }
  | {
      type: "code"
      code: string
      lang?: string
    }
  | {
      type: "state"
      label: string
      detail?: string
      tone?: CiteTone
    }
  | {
      type: "thumbnail"
      src: string
      alt?: string
    }

export interface CiteRowItem {
  id: string
  label: string
  status?: { label: string; tone?: CiteTone }
  meta?: string
}

export interface CiteDetailSection {
  id: string
  title: string
  rows?: CiteRowItem[]
  markdown?: string
}

export interface CiteSlotData {
  lead?: string
  visual?: CiteVisual
  facts?: { label: string; value: string; mono?: boolean }[]
  excerpt?: string
  sections?: CiteDetailSection[]
}

export type CiteTemplate = (ref: RefIdentity, entity: RefEntity | undefined, record?: CiteRecord | null) => CiteSlotData

const templates = new Map<string, CiteTemplate>()

/** Register a slot template for a reference kind. Returns an unregister callback. */
export function registerCiteTemplate(kind: string, template: CiteTemplate): () => void {
  templates.set(kind, template)
  return () => {
    if (templates.get(kind) === template) templates.delete(kind)
  }
}

export function getCiteTemplate(kind: string): CiteTemplate | undefined {
  return templates.get(kind)
}

function findField(entity: RefEntity | undefined, label: string): string | undefined {
  return entity?.fields?.find((f) => f.label.toLowerCase() === label.toLowerCase())?.value
}

function parseFraction(text?: string): { done: number; total: number } | null {
  if (!text) return null
  const m = /(\d+)\s*(?:\/|of)\s*(\d+)/i.exec(text)
  if (!m) return null
  const done = Number(m[1])
  const total = Number(m[2])
  return total > 0 ? { done, total } : null
}

// ---- Built-in kind templates ----

// 1. Operations Workstream: progress meter visual from units x/y
registerCiteTemplate("ops.workstream", (_ref, entity) => {
  const unitsField =
    findField(entity, "Units") ?? findField(entity, "Progress") ?? entity?.subtitle ?? entity?.description
  const frac = parseFraction(unitsField)
  const stage = findField(entity, "Stage") ?? entity?.status?.label
  const owner = findField(entity, "Owner") ?? findField(entity, "Agent")
  const lead = [stage, owner].filter(Boolean).join(" · ") || entity?.subtitle
  return {
    lead,
    visual: frac
      ? {
          type: "meter",
          value: frac.done,
          max: frac.total,
          label: `${frac.done} of ${frac.total} units complete`,
          tone: frac.done >= frac.total ? "success" : "info",
        }
      : undefined,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
})

// 2. Planner / Work Item: stage state visual
registerCiteTemplate("work.item", (_ref, entity) => {
  const workspace = findField(entity, "Workspace")
  const kind = findField(entity, "Kind")
  const stage = entity?.status?.label ?? findField(entity, "Stage")
  return {
    lead: [workspace, kind].filter(Boolean).join(" · ") || entity?.subtitle,
    visual: stage
      ? {
          type: "state",
          label: stage,
          detail: findField(entity, "Words") ? `${findField(entity, "Words")} words` : undefined,
          tone: (entity?.status?.tone as CiteTone | undefined) ?? "info",
        }
      : undefined,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
})

// 3. Files / Path and artifacts: the file's own preview (cited lines marked, or an image)

/** The visual for a file's preview: its image, or its lines. */
export function previewVisual(entity: RefEntity | undefined, alt: string): CiteVisual | undefined {
  const p = entity?.preview
  if (p?.kind === "image" && p.image) return { type: "thumbnail", src: p.image, alt }
  if (p?.kind === "text" && p.lines?.length) return { type: "code", code: previewCode(p) }
  return undefined
}

function pathTemplate(ref: RefIdentity, entity: RefEntity | undefined, record?: CiteRecord | null): CiteSlotData {
  const isFolder = entity?.subtitle?.toLowerCase().startsWith("folder")
  return {
    lead: entity?.subtitle,
    visual: isFolder ? undefined : previewVisual(record ?? entity, entity?.title || ref.canonical),
    facts: entity?.fields,
    excerpt: isFolder || !entity?.preview ? entity?.description : undefined,
  }
}
registerCiteTemplate("path", pathTemplate)
registerCiteTemplate(ARTIFACT_KIND, (ref, entity, record) => ({
  lead: entity?.subtitle,
  visual: previewVisual(record ?? entity, entity?.title || ref.canonical),
  facts: entity?.fields,
  excerpt: entity?.preview ? undefined : entity?.description,
}))
registerCiteTemplate("path.relative", pathTemplate)

// 4. Tether Agent: live state visual
registerCiteTemplate("tether.agent", (_ref, entity) => {
  const status = entity?.status?.label ?? "registered"
  return {
    lead: entity?.subtitle,
    visual: {
      type: "state",
      label: status,
      detail: findField(entity, "Host") ?? findField(entity, "Harness"),
      tone: (entity?.status?.tone as CiteTone | undefined) ?? "info",
    },
    facts: entity?.fields,
    excerpt: entity?.description,
  }
})

// 5. Git Pull Request & Commit
registerCiteTemplate(FORGE_PR_KIND, (_ref, entity) => {
  const author = findField(entity, "Author")
  const branch = findField(entity, "Branch")
  return {
    lead: [author, branch].filter(Boolean).join(" · ") || entity?.subtitle,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
})

registerCiteTemplate(FORGE_COMMIT_KIND, (_ref, entity) => {
  const author = findField(entity, "Author")
  const sha = findField(entity, "SHA")
  return {
    lead: [author, sha].filter(Boolean).join(" · ") || entity?.subtitle,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
})

/** Resolve fixed-slot data for any reference, falling back to the default card mapping. */
export function resolveCiteSlots(
  ref: RefIdentity,
  entity: RefEntity | undefined,
  record?: CiteRecord | null,
): CiteSlotData {
  const tmpl = templates.get(ref.kind)
  if (tmpl) return tmpl(ref, entity, record)
  return {
    lead: record?.subtitle ?? entity?.subtitle,
    facts: record?.fields ?? entity?.fields,
    excerpt: record?.description ?? entity?.description,
  }
}

/** Draws the single visual slot (meter, code excerpt, live state, or thumbnail) inside a CiteCard or CiteRecordHeader. */
export function CiteSlotVisual({ visual }: { visual?: CiteVisual }): ReactNode {
  if (!visual) return null
  switch (visual.type) {
    case "meter": {
      const pct = visual.max > 0 ? Math.min(100, Math.max(0, Math.round((visual.value / visual.max) * 100))) : 0
      const barTone =
        visual.tone === "success"
          ? "bg-success"
          : visual.tone === "danger"
            ? "bg-destructive"
            : visual.tone === "warning"
              ? "bg-warning"
              : "bg-primary"
      return (
        <div className="flex flex-col gap-1 rounded-sm border border-border/70 bg-muted/30 px-2.5 py-1.5">
          <div className="flex items-center justify-between font-mono text-[11px]">
            <span className="text-foreground/90">{visual.label}</span>
            <span className="text-muted-foreground">{pct}%</span>
          </div>
          <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
            <div className={`h-full transition-all ${barTone}`} style={{ width: `${pct}%` }} />
          </div>
        </div>
      )
    }
    case "code":
      return (
        <pre className="max-h-24 overflow-hidden rounded-sm border border-border/70 bg-muted/40 px-2.5 py-1.5 font-mono text-[11px] leading-snug text-foreground/90">
          <code>{visual.code}</code>
        </pre>
      )
    case "state": {
      const dotTone =
        visual.tone === "success"
          ? "bg-success"
          : visual.tone === "danger"
            ? "bg-destructive"
            : visual.tone === "warning"
              ? "bg-warning"
              : "bg-primary"
      return (
        <div className="flex items-center justify-between gap-2 rounded-sm border border-border/70 bg-muted/30 px-2.5 py-1 font-mono text-[11px]">
          <span className="flex items-center gap-1.5 font-medium text-foreground">
            <span className={`size-2 rounded-full ${dotTone}`} />
            {visual.label}
          </span>
          {visual.detail && <span className="truncate text-muted-foreground">{visual.detail}</span>}
        </div>
      )
    }
    case "thumbnail":
      return (
        <div className="overflow-hidden rounded-sm border border-border/70 bg-muted/20">
          <img src={visual.src} alt={visual.alt ?? ""} className="max-h-32 w-full object-cover" />
        </div>
      )
  }
}

/**
 * Detail sections tab view for CiteRecordView and CiteDrawer:
 * - Lists render as structured rows.
 * - Raw is always the last tab when rawBody is present.
 */
export function CiteDetailSections({
  sections,
  rawBody,
  children,
}: {
  sections?: CiteDetailSection[]
  rawBody?: string
  children: ReactNode
}) {
  const hasSections = (sections && sections.length > 0) || Boolean(rawBody)
  const [tab, setTab] = useState("overview")
  if (!hasSections) return <>{children}</>

  return (
    <Tabs value={tab} onValueChange={(v) => setTab(String(v))} className="flex flex-col gap-3">
      <TabsList variant="line" className="w-full justify-start border-b border-border pb-1">
        <TabsTrigger value="overview">Overview</TabsTrigger>
        {(sections ?? []).map((sec) => (
          <TabsTrigger key={sec.id} value={sec.id}>
            {sec.title}
            {sec.rows && (
              <Badge variant="secondary" className="ml-1 h-4 px-1 font-mono text-[9.5px]">
                {sec.rows.length}
              </Badge>
            )}
          </TabsTrigger>
        ))}
        {rawBody && <TabsTrigger value="raw">Raw</TabsTrigger>}
      </TabsList>

      <TabsContent value="overview">{children}</TabsContent>

      {(sections ?? []).map((sec) => (
        <TabsContent key={sec.id} value={sec.id}>
          {sec.rows ? (
            <div className="flex flex-col divide-y divide-border/60 rounded-md border border-border/80 bg-card/40">
              {sec.rows.map((row) => (
                <div key={row.id} className="flex items-center justify-between gap-2 px-3 py-2 text-xs">
                  <span className="min-w-0 flex-1 truncate font-medium text-foreground">{row.label}</span>
                  {row.meta && <span className="font-mono text-[11px] text-muted-foreground">{row.meta}</span>}
                  {row.status && <CiteStatus label={row.status.label} tone={row.status.tone} />}
                </div>
              ))}
            </div>
          ) : sec.markdown ? (
            <Markdown>{sec.markdown}</Markdown>
          ) : null}
        </TabsContent>
      ))}

      {rawBody && (
        <TabsContent value="raw">
          <Markdown>{fenced(rawBody.trim(), rawBody.trim().startsWith("{") ? "json" : "markdown")}</Markdown>
        </TabsContent>
      )}
    </Tabs>
  )
}
