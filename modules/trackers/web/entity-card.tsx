import { createEntityCardRenderer, type EntityCardBodyProps } from "@hollis-labs/surface-page/sdk"
import { ArrowUpRightIcon, ListChecksIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardLead } from "@/components/ui/card"

export function EntityBody({ entity, onOpenEntity }: EntityCardBodyProps) {
  const kind = entity.entity_kind
  if (kind === "tracker.item" || kind === "tracker.list") {
    const done = entity.status === "done" || entity.status === "completed"
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2">
            <CardLead>
              <ListChecksIcon />
            </CardLead>
            <div className="flex min-w-0 flex-col">
              <div className="flex items-center gap-1.5">
                <span className="truncate type-title">{entity.title}</span>
                <Badge
                  variant="outline"
                  size="xs"
                  tone={
                    done
                      ? "success"
                      : entity.status === "blocked"
                        ? "warning"
                        : entity.status === "review"
                          ? "attention"
                          : entity.status === "in_progress"
                            ? "info"
                            : "neutral"
                  }
                >
                  {entity.status ?? "in_progress"}
                </Badge>
              </div>
              {entity.subtitle && <span className="truncate type-label text-muted-foreground">{entity.subtitle}</span>}
            </div>
          </div>
          {onOpenEntity && (
            <Button size="icon-xs" variant="ghost" onClick={() => onOpenEntity(entity)} title="Open in Trackers">
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>
        {entity.summary && <p className="type-body text-muted-foreground">{entity.summary}</p>}
        {entity.tags && entity.tags.length > 0 && (
          <div className="flex flex-wrap gap-1">
            {entity.tags.map((t) => (
              <Badge key={t} variant="secondary" size="xs">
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
