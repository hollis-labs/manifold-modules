import type { CiteTemplate } from "@hollis-labs/surface-page/sdk"

// 4. Tether Agent: live state visual
export const agentTemplate: CiteTemplate = (_ref, entity) => {
  const status = entity?.status?.label ?? "registered"
  return {
    lead: entity?.subtitle,
    visual: {
      type: "state",
      label: status,
      detail:
        entity?.fields?.find((f) => f.label.toLowerCase() === "host")?.value ??
        entity?.fields?.find((f) => f.label.toLowerCase() === "harness")?.value,
      tone: entity?.status?.tone ?? "info",
    },
    facts: entity?.fields,
    excerpt: entity?.description,
  }
}

// A Tesseract note's card: the start of its Markdown body (the preview's lines), with its facts.
export const tesseractTemplate: CiteTemplate = (_ref, entity) => {
  const lines = entity?.preview?.kind === "text" ? (entity.preview.lines ?? []) : []
  const body = lines.join("\n").trim()
  return {
    lead: entity?.subtitle,
    visual: body
      ? { type: "code", code: entity?.preview?.truncated ? `${body}\n…` : body, lang: "markdown" }
      : undefined,
    facts: entity?.fields,
    excerpt: body ? undefined : entity?.description,
  }
}
