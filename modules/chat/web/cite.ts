import type { CiteTemplate } from "@hollis-labs/surface-page/sdk"

const field = (entity: Parameters<CiteTemplate>[1], label: string) =>
  entity?.fields?.find((f) => f.label.toLowerCase() === label.toLowerCase())?.value

/** A Tether session's card: its state, where it runs and when it was last active. */
export const sessionTemplate: CiteTemplate = (_ref, entity) => {
  const where = [field(entity, "Host"), field(entity, "Last activity")].filter(Boolean).join(" · ")
  return {
    lead: entity?.subtitle,
    visual: entity?.status
      ? { type: "state", label: entity.status.label, detail: where || undefined, tone: entity.status.tone }
      : undefined,
    facts: entity?.fields,
    excerpt: entity?.description,
  }
}
