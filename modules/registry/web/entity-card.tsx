import { createEntityCardRenderer, type EntityCardBodyProps } from "@hollis-labs/surface-page/sdk"
import { ArrowUpRightIcon, BoxesIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"

export function EntityBody({ entity, onOpenEntity }: EntityCardBodyProps) {
  const kind = entity.entity_kind
  if (kind === "registry.record") {
    return (
      <div className="flex flex-col gap-2 rounded-md border border-border/80 bg-card/70 p-3">
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <div className="flex size-9 shrink-0 items-center justify-center rounded-sm border border-primary/30 bg-primary/10 text-primary">
              <BoxesIcon className="size-4" />
            </div>
            <div className="flex min-w-0 flex-col">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="truncate font-semibold text-foreground text-xs">{entity.title}</span>
                <Badge variant="outline" className="h-4 px-1 font-mono text-[9px]">
                  {entity.status ?? "active"}
                </Badge>
              </div>
              <span className="truncate font-mono text-[10.5px] text-muted-foreground">
                {entity.ref} {entity.owner ? `· Owner: ${entity.owner}` : ""}
              </span>
            </div>
          </div>
          {onOpenEntity && (
            <Button size="icon-xs" variant="ghost" onClick={() => onOpenEntity(entity)} title="Open in Registry Wiki">
              <ArrowUpRightIcon className="size-3.5" />
            </Button>
          )}
        </div>
        {entity.summary && <p className="text-xs text-muted-foreground leading-relaxed">{entity.summary}</p>}
        {entity.relations && entity.relations.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {entity.relations.map((r) => (
              <Badge key={`${r.predicate}-${r.target}`} variant="outline" className="font-mono text-[10px]">
                {r.predicate}: {r.target}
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
    return { command: "registry.open", args: { id: (e.ref || e.id).replace(/^registry:/, "") } }
  },
  match(ref) {
    if (/^(registry|(?:project|agency|service|correlation|document|skill|tool|config):)/i.test(ref))
      return "registry.record"
  },
})
