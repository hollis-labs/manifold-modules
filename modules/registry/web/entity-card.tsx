import { createEntityCardRenderer, type EntityCardBodyProps } from "@hollis-labs/surface-page/sdk"
import { ArrowUpRightIcon, BoxesIcon } from "lucide-react"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { CardLead } from "@/components/ui/card"

export function EntityBody({ entity, onOpenEntity }: EntityCardBodyProps) {
  const kind = entity.entity_kind
  if (kind === "registry.record") {
    return (
      <div className="flex min-w-0 flex-col gap-2">
        <div className="flex items-start justify-between gap-2">
          <div className="flex min-w-0 items-center gap-2.5">
            <CardLead>
              <BoxesIcon />
            </CardLead>
            <div className="flex min-w-0 flex-col">
              <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                <span className="min-w-0 truncate type-title">{entity.title}</span>
                <Badge variant="outline" size="xs">
                  {entity.status ?? "active"}
                </Badge>
              </div>
              <span className="truncate type-identifier type-label text-muted-foreground">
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
        {entity.summary && <p className="type-body text-muted-foreground">{entity.summary}</p>}
        {entity.relations && entity.relations.length > 0 && (
          <div className="flex flex-wrap items-center gap-1 pt-0.5">
            {entity.relations.map((r) => (
              <Badge key={`${r.predicate}-${r.target}`} variant="outline" size="xs">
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
