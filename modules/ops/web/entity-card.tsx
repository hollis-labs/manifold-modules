import { CiteRef, CiteText, createEntityCardRenderer, type EntityCardBodyProps } from "@hollis-labs/surface-page/sdk"
import { ActivityIcon, ArrowUpRightIcon, BotIcon, CpuIcon, HardDriveIcon, LayersIcon, ServerIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

export function EntityBody({ entity, onOpenEntity }: EntityCardBodyProps) {
  const kind = entity.entity_kind
  if (kind === "ops.agent") {
    const awake = entity.status === "awake" || entity.status === "working" || entity.status === "active"
    return (
      <div className="flex flex-col gap-2.5 rounded-md border border-border/80 bg-card/70 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
              <BotIcon className="size-4" />
            </div>
            <div className="flex min-w-0 flex-col">
              <div className="flex items-center gap-1.5">
                <span
                  className={`size-2 rounded-full ${awake ? "bg-success shadow-[0_0_6px_var(--color-success)]" : "bg-muted-foreground"}`}
                />
                <span className="truncate font-semibold text-foreground text-xs">{entity.title}</span>
                <Badge variant="outline" className="h-4 px-1 font-mono text-[9px] uppercase">
                  {entity.status ?? "awake"}
                </Badge>
              </div>
              <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                {entity.model ?? "claude-opus"} {entity.host ? `· host:${entity.host}` : ""}
              </span>
            </div>
          </div>
          {onOpenEntity && (
            <Button size="icon-xs" variant="ghost" onClick={() => onOpenEntity(entity)} title="Inspect Agent Session">
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>

        {(entity.summary || entity.latest_activity) && (
          <p className="line-clamp-2 rounded-sm border-l-2 border-primary/50 bg-muted/35 px-2 py-1 text-xs text-foreground/90">
            <CiteText text={entity.latest_activity || entity.summary || ""} />
          </p>
        )}

        <div className="grid grid-cols-3 gap-1.5 font-mono text-[10.5px]">
          <div className="rounded-sm border border-border/60 bg-background/60 px-2 py-1">
            <span className="text-[9px] text-muted-foreground uppercase">Task Seat</span>
            <p className="truncate font-medium text-foreground">{entity.task_id ?? "Interactive"}</p>
          </div>
          <div className="rounded-sm border border-border/60 bg-background/60 px-2 py-1">
            <span className="text-[9px] text-muted-foreground uppercase">Placement</span>
            <p className="truncate font-medium text-foreground">{entity.host ?? "example-host"}</p>
          </div>
          <div className="rounded-sm border border-border/60 bg-background/60 px-2 py-1">
            <span className="text-[9px] text-muted-foreground uppercase">Context Load</span>
            <p className="truncate font-medium text-primary">{entity.telemetry?.tokens_pct ?? 34}% window</p>
          </div>
        </div>
      </div>
    )
  }

  if (kind === "ops.host") {
    const cpu = entity.telemetry?.cpu_pct ?? 28
    const mem = entity.telemetry?.mem_pct ?? 54
    const disk = entity.telemetry?.disk_pct ?? 39
    return (
      <div className="flex flex-col gap-2.5 rounded-md border border-border/80 bg-card/70 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
              <ServerIcon className="size-4" />
            </div>
            <div className="flex min-w-0 flex-col">
              <div className="flex items-center gap-1.5">
                <span className="size-2 rounded-full bg-success shadow-[0_0_6px_var(--color-success)]" />
                <span className="truncate font-mono font-semibold text-foreground text-xs">{entity.title}</span>
                <Badge variant="secondary" className="h-4 px-1 font-mono text-[9px]">
                  {entity.telemetry?.uptime ?? "UP 48d 14h"}
                </Badge>
              </div>
              <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                {entity.subtitle || entity.summary || "Cerberus Fleet Compute Node"}
              </span>
            </div>
          </div>
          {onOpenEntity && (
            <Button size="icon-xs" variant="ghost" onClick={() => onOpenEntity(entity)} title="Open in Ops Fleet">
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>

        <div className="grid grid-cols-3 gap-2 font-mono text-xs">
          <div className="flex flex-col gap-1 rounded-sm border border-border/70 bg-background/60 p-2">
            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <CpuIcon className="size-3 text-primary" /> CPU
              </span>
              <span className="font-semibold text-foreground">{cpu}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-primary" style={{ width: `${cpu}%` }} />
            </div>
          </div>
          <div className="flex flex-col gap-1 rounded-sm border border-border/70 bg-background/60 p-2">
            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <ActivityIcon className="size-3 text-success" /> MEM
              </span>
              <span className="font-semibold text-foreground">{mem}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-success" style={{ width: `${mem}%` }} />
            </div>
          </div>
          <div className="flex flex-col gap-1 rounded-sm border border-border/70 bg-background/60 p-2">
            <div className="flex items-center justify-between text-[10px] text-muted-foreground">
              <span className="inline-flex items-center gap-1">
                <HardDriveIcon className="size-3 text-warning" /> DISK
              </span>
              <span className="font-semibold text-foreground">{disk}%</span>
            </div>
            <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
              <div className="h-full bg-warning" style={{ width: `${disk}%` }} />
            </div>
          </div>
        </div>
      </div>
    )
  }

  // Default: Ops Kanban Workstream Card
  const doneUnits = entity.progress?.done ?? 3
  const totalUnits = Math.max(1, entity.progress?.total ?? 5)
  const pct = Math.min(100, Math.round((doneUnits / totalUnits) * 100))

  return (
    <div className="flex flex-col gap-2.5 rounded-md border border-border/80 bg-card/75 p-3 shadow-2xs">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-1 items-start gap-2">
          <div className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
            <LayersIcon className="size-3.5" />
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-0.5">
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="truncate font-semibold text-foreground text-xs">{entity.title}</span>
              <Badge
                variant="outline"
                className="h-4 border-primary/40 bg-primary/10 px-1.5 font-mono text-[9.5px] text-primary"
              >
                {entity.stage ?? entity.status ?? "in_flight"}
              </Badge>
            </div>
            {entity.ref && (
              <span className="font-mono text-[10px] text-muted-foreground">
                <CiteRef
                  refId={{ kind: "ops.workstream", canonical: entity.ref.replace(/^ops:/, "") }}
                  raw={entity.ref}
                  mono
                />
              </span>
            )}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">
          {onOpenEntity && (
            <Button
              size="icon-xs"
              variant="ghost"
              onClick={() => onOpenEntity(entity)}
              title="Open Workstream Detail"
              aria-label="Open Workstream Detail"
            >
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>
      </div>

      {/* Progress Bar & Unit Count */}
      <div className="flex items-center gap-2">
        <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-muted">
          <div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} />
        </div>
        <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
          {doneUnits}/{totalUnits} units
        </span>
      </div>

      {(entity.purpose || entity.summary) && (
        <p className="line-clamp-2 text-xs text-muted-foreground leading-snug">
          <CiteText text={entity.purpose || entity.summary || ""} />
        </p>
      )}

      {entity.latest_activity && (
        <div className="flex items-center gap-1.5 rounded-sm border border-border/60 bg-muted/35 px-2 py-1 text-[11px] text-foreground/90">
          <ActivityIcon className="size-3 shrink-0 text-primary" />
          <span className="min-w-0 flex-1 truncate">
            <CiteText text={entity.latest_activity} />
          </span>
        </div>
      )}
    </div>
  )
}

export const EntityCard = createEntityCardRenderer({
  body: EntityBody,
  open(e) {
    if (e.entity_kind === "ops.workstream")
      return { command: "ops.open", args: { id: (e.ref || e.id).replace(/^ops:/, "") } }
    if (e.entity_kind === "ops.agent") return { command: "ops.open", args: { layout: "agents" } }
    if (e.entity_kind === "ops.host")
      return { command: "ops.open", args: { layout: "fleet", host: (e.ref || e.id).replace(/^host:/, "") } }
  },
  match(ref) {
    const k = ref.toLowerCase()
    if (k.startsWith("ops.agent") || k.startsWith("agent:") || k.includes("session")) return "ops.agent"
    if (k.startsWith("ops.host") || k.startsWith("host:") || k.startsWith("cerberus")) return "ops.host"
    if (k.startsWith("ops.followup") || k.startsWith("followup:")) return "ops.followup"
    if (k.startsWith("ops:") || k === "ops.workstream") return "ops.workstream"
  },
})
