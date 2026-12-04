import type { CiteTemplate } from "@hollis-labs/surface-page/sdk"

function findField(entity: Parameters<CiteTemplate>[1], label: string): string | undefined {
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

export const workstreamTemplate: CiteTemplate = (_ref, entity) => {
  const unitsField =
    findField(entity, "Units") ?? findField(entity, "Progress") ?? entity?.subtitle ?? entity?.description
  const frac = parseFraction(unitsField)
  const stage = findField(entity, "Stage")
  const owner = findField(entity, "Owner") ?? findField(entity, "Agent")
  const distinctStage =
    stage && stage.trim().toLowerCase() !== entity?.status?.label?.trim().toLowerCase() ? stage : undefined
  const lead = [distinctStage, owner].filter(Boolean).join(" · ") || entity?.subtitle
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
}
