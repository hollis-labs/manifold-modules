/**
 * The review card's logic, without drawing: reading the items from the card's payload, turning
 * what the owner set on each item into the answer (`data.items`), and the receipt's counts.
 * The module checks the answer again against what it kept from Gatecrasher (cards.go); this
 * only keeps the page from sending one that cannot count.
 */

export type ItemOutcome = "approved" | "denied"
/** A proposed value a decider may edit: a JSON scalar or a list of strings. */
export type FieldValue = string | number | boolean | string[] | null

export interface ReviewFact {
  label: string
  value: string
}

export interface ReviewItem {
  id: string
  title: string
  summary: string
  facts: ReviewFact[]
  flags: string[]
  fields: Record<string, FieldValue>
}

/** What the owner set on one item: the decision, the edit inputs' raw values, a note. */
export interface ItemState {
  outcome?: ItemOutcome
  /** By field key: a checkbox's boolean, or an input's text. */
  raw?: Record<string, string | boolean>
  note?: string
}

/** One item's decision as the module takes it (data.items[]). */
export interface ItemDecision {
  id: string
  outcome: ItemOutcome
  edits?: Record<string, FieldValue>
  note?: string
}

export interface ReviewCounts {
  approved: number
  edited: number
  rejected: number
}

const str = (v: unknown) => (typeof v === "string" ? v : "")

function fieldValue(v: unknown): FieldValue | undefined {
  if (v === null || typeof v === "string" || typeof v === "boolean") return v
  if (typeof v === "number" && Number.isFinite(v)) return v
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v as string[]
  return undefined
}

/** The items of a review card's payload; anything malformed is left out. */
export function readItems(payload: unknown): ReviewItem[] {
  const p = (payload ?? {}) as Record<string, unknown>
  if (!Array.isArray(p.items)) return []
  const out: ReviewItem[] = []
  for (const raw of p.items) {
    if (!raw || typeof raw !== "object") continue
    const it = raw as Record<string, unknown>
    const id = str(it.id)
    if (!id) continue
    const fields: Record<string, FieldValue> = {}
    if (it.fields && typeof it.fields === "object" && !Array.isArray(it.fields)) {
      for (const [k, v] of Object.entries(it.fields as Record<string, unknown>)) {
        const fv = fieldValue(v)
        if (fv !== undefined) fields[k] = fv
      }
    }
    out.push({
      id,
      title: str(it.title) || id,
      summary: str(it.summary),
      facts: Array.isArray(it.facts)
        ? it.facts
            .filter((f): f is Record<string, unknown> => Boolean(f) && typeof f === "object")
            .map((f) => ({ label: str(f.label), value: str(f.value) }))
        : [],
      flags: Array.isArray(it.flags) ? it.flags.filter((f): f is string => typeof f === "string") : [],
      fields,
    })
  }
  return out
}

/** The kind of control a field is edited with, by its proposed value. */
export function fieldKind(v: FieldValue): "boolean" | "number" | "list" | "text" {
  if (typeof v === "boolean") return "boolean"
  if (typeof v === "number") return "number"
  if (Array.isArray(v)) return "list"
  return "text"
}

/** The edit control's starting value for a proposed value. */
export function rawOf(v: FieldValue): string | boolean {
  if (typeof v === "boolean") return v
  if (Array.isArray(v)) return v.join(", ")
  if (v === null) return ""
  return String(v)
}

/** A comma-separated list as a list of strings, blanks dropped. */
export function parseList(text: string): string[] {
  return text
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
}

/** An edit control's raw value as the proposed value's type; undefined when it is not one. */
export function coerce(proposed: FieldValue, raw: string | boolean): FieldValue | undefined {
  switch (fieldKind(proposed)) {
    case "boolean":
      return typeof raw === "boolean" ? raw : undefined
    case "number": {
      if (typeof raw !== "string" || raw.trim() === "") return undefined
      const n = Number(raw)
      return Number.isFinite(n) ? n : undefined
    }
    case "list":
      return typeof raw === "string" ? parseList(raw) : undefined
    default:
      return typeof raw === "string" ? raw : undefined
  }
}

export function sameValue(a: FieldValue, b: FieldValue): boolean {
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => x === b[i])
  }
  return a === b
}

/** An item's edits that differ from the proposed values, and the keys whose input is not valid. */
export function itemEdits(
  item: ReviewItem,
  state: ItemState | undefined,
): { edits: Record<string, FieldValue>; invalid: string[] } {
  const edits: Record<string, FieldValue> = {}
  const invalid: string[] = []
  for (const [key, raw] of Object.entries(state?.raw ?? {})) {
    if (!(key in item.fields)) continue
    const proposed = item.fields[key] ?? null
    const v = coerce(proposed, raw)
    if (v === undefined) invalid.push(key)
    else if (!sameValue(proposed, v)) edits[key] = v
  }
  return { edits, invalid }
}

export type Assembled =
  | { ok: true; items: ItemDecision[]; counts: ReviewCounts }
  | { ok: false; undecided: string[]; invalid: { id: string; key: string }[] }

/**
 * The answer: every item once, in the review's order. Not ready while an item is undecided or
 * an approved item has an edit that is not of its field's type. Edits go only with approved
 * items, and only those that differ from the proposed value.
 */
export function assembleReview(items: ReviewItem[], states: Record<string, ItemState>): Assembled {
  const undecided: string[] = []
  const invalid: { id: string; key: string }[] = []
  const out: ItemDecision[] = []
  const counts: ReviewCounts = { approved: 0, edited: 0, rejected: 0 }
  for (const item of items) {
    const s = states[item.id]
    if (!s?.outcome) {
      undecided.push(item.id)
      continue
    }
    const d: ItemDecision = { id: item.id, outcome: s.outcome }
    const note = s.note?.trim()
    if (note) d.note = note
    if (s.outcome === "approved") {
      counts.approved++
      const e = itemEdits(item, s)
      for (const key of e.invalid) invalid.push({ id: item.id, key })
      if (Object.keys(e.edits).length > 0) {
        d.edits = e.edits
        counts.edited++
      }
    } else {
      counts.rejected++
    }
    out.push(d)
  }
  if (undecided.length > 0 || invalid.length > 0) return { ok: false, undecided, invalid }
  return { ok: true, items: out, counts }
}

/** Every item set to one outcome (Approve all / Reject all), keeping edits and notes. */
export function setAll(
  items: ReviewItem[],
  states: Record<string, ItemState>,
  outcome: ItemOutcome,
): Record<string, ItemState> {
  const next = { ...states }
  for (const item of items) next[item.id] = { ...next[item.id], outcome }
  return next
}

export type DecisionFilter = "all" | "undecided" | "approved" | "denied" | "edited"

/** The items a filter shows: by flag (empty for any) and by where the owner's decision stands. */
export function filterItems(
  items: ReviewItem[],
  states: Record<string, ItemState>,
  flag: string,
  decided: DecisionFilter,
): ReviewItem[] {
  return items.filter((item) => {
    if (flag && !item.flags.includes(flag)) return false
    const s = states[item.id]
    switch (decided) {
      case "undecided":
        return !s?.outcome
      case "approved":
      case "denied":
        return s?.outcome === decided
      case "edited":
        return s?.outcome === "approved" && Object.keys(itemEdits(item, s).edits).length > 0
      default:
        return true
    }
  })
}

/** Every flag on the items, once, in order of first appearance. */
export function allFlags(items: ReviewItem[]): string[] {
  return [...new Set(items.flatMap((i) => i.flags))]
}

/** The counts of an answer as the card's outcome has it (data.items). */
export function countDecisions(data: unknown): ReviewCounts | undefined {
  const list = (data as { items?: unknown } | undefined)?.items
  if (!Array.isArray(list)) return undefined
  const counts: ReviewCounts = { approved: 0, edited: 0, rejected: 0 }
  for (const d of list) {
    const x = (d ?? {}) as { outcome?: unknown; edits?: unknown }
    if (x.outcome === "approved") {
      counts.approved++
      if (x.edits && typeof x.edits === "object" && Object.keys(x.edits).length > 0) counts.edited++
    } else if (x.outcome === "denied") counts.rejected++
  }
  return counts
}

/** "3 approved (1 edited), 2 rejected". */
export function receiptText(c: ReviewCounts): string {
  const approved = c.edited > 0 ? `${c.approved} approved (${c.edited} edited)` : `${c.approved} approved`
  return `${approved}, ${c.rejected} rejected`
}
