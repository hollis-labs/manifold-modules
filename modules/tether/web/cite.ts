import type { CiteTemplate, CiteVisual } from "@hollis-labs/surface-page/sdk"
import * as sdk from "@hollis-labs/surface-page/sdk"
import { noteTab, noteText } from "./note-body.ts"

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

// Surface's Cite 2 cards draw Markdown (a "markdown" visual); a page SDK with its action slot
// (registerCiteAction) has them. An earlier one shows the same lines as Markdown source.
const drawsMarkdown = "registerCiteAction" in sdk

type Fields = { label: string; value: string; mono?: boolean }[] | undefined
const field = (fields: Fields, label: string) => fields?.find((f) => f.label === label)?.value

/**
 * A Tesseract note's card: the start of its Markdown body (the preview's lines), with its facts. Its
 * record has the note under its kind's name (Handoff, Design…) and its History: one row per
 * revision, when and by whom (the record's "Revision" fields, newest first).
 */
export const tesseractTemplate: CiteTemplate = (_ref, entity, record) => {
  // The card's title is drawn above: a first heading saying the same is not drawn twice.
  const body = noteText(entity?.preview?.kind === "text" ? (entity.preview.lines ?? []) : [], entity?.title)
  const text = entity?.preview?.truncated ? `${body}\n…` : body
  const fields = (record?.fields ?? entity?.fields) as Fields
  const facts = fields?.filter((f) => f.label !== "Revision")
  const card = {
    lead: entity?.subtitle,
    visual: !body
      ? undefined
      : drawsMarkdown
        ? ({ type: "markdown", text } as unknown as CiteVisual)
        : ({ type: "code", code: text, lang: "markdown" } as CiteVisual),
    facts,
    excerpt: body ? undefined : entity?.description,
  }
  if (!record) return card
  const revs = fields?.filter((f) => f.label === "Revision") ?? []
  const history = {
    id: "history",
    title: "History",
    ...(revs.length
      ? { rows: revs.map((f, i) => ({ id: `r${revs.length - i}`, label: `r${revs.length - i}`, meta: f.value })) }
      : { markdown: "No earlier revisions: a workspace item keeps only its current value." }),
  }
  if (!drawsMarkdown) return { ...card, sections: [history] }
  // Cite 2's record draws tabs in place of the preview: the note itself (always), then its History.
  const tabs = [noteTab(record.body, record.title ?? entity?.title, field(fields, "Kind")), history]
  return { ...card, tabs } as unknown as ReturnType<CiteTemplate>
}
