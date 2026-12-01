import type { CiteTemplate } from "@hollis-labs/surface-page/sdk"

function findField(entity: Parameters<CiteTemplate>[1], label: string): string | undefined {
  return entity?.fields?.find((f) => f.label.toLowerCase() === label.toLowerCase())?.value
}

export const workItemTemplate: CiteTemplate = (_ref, entity) => {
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
          tone: entity?.status?.tone ?? "info",
        }
      : undefined,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
}
