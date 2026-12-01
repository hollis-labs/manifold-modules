import { createEntityCardRenderer, type EntityCardBodyProps } from "@hollis-labs/surface-page/sdk"
import { ArrowUpRightIcon, CheckCircle2Icon, ListChecksIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

export function EntityBody({ entity, onOpenEntity }: EntityCardBodyProps) {
  const kind = entity.entity_kind
  if (kind === "tracker.item" || kind === "tracker.list") {
    const done = entity.status === "done" || entity.status === "completed"
    return (
      <div className="flex flex-col gap-2 rounded-md border border-border/80 bg-card/70 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <div className="flex size-8 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
              {done ? <CheckCircle2Icon className="size-4 text-success" /> : <ListChecksIcon className="size-4" />}
            </div>
            <div className="flex min-w-0 flex-col">
              <div className="flex items-center gap-1.5">
                <span className="truncate font-semibold text-foreground text-xs">{entity.title}</span>
                <Badge variant="outline" className="h-4 px-1 font-mono text-[9px] uppercase">
                  {entity.status ?? "in_progress"}
                </Badge>
              </div>
              {entity.subtitle && (
                <span className="truncate font-mono text-[10px] text-muted-foreground">{entity.subtitle}</span>
              )}
            </div>
          </div>
          {onOpenEntity && (
            <Button size="icon-xs" variant="ghost" onClick={() => onOpenEntity(entity)} title="Open in Trackers">
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>
        {entity.summary && <p className="text-xs text-muted-foreground">{entity.summary}</p>}
        {entity.tags && entity.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {entity.tags.map((t) => (
              <Badge key={t} variant="secondary" className="h-4 px-1.5 font-mono text-[9.5px]">
                #{t}
              </Badge>
            ))}
          </div>
        )}
      </div>
    )
  }

  return null
}

export const EntityCard = createEntityCardRenderer({
  body: EntityBody,
  open(e) {
    return { command: "trackers.open", args: { id: (e.ref || e.id).replace(/^tracker:/, "") } }
  },
  match(ref) {
    if (ref.toLowerCase().startsWith("tracker")) return "tracker.item"
  },
})
