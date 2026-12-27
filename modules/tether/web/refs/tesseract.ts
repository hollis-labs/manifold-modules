import type { RefHit, RefKind } from "@hollis-labs/surface-page/sdk"
import { isWordChar, matches, trimTrailing } from "@hollis-labs/surface-page/sdk"

// Item ids are ULIDs: 26 Crockford base32 characters, first one 0-7.
const ULID = /[0-7][0-9A-HJKMNP-TV-Z]{25}/g

// A namespace starts with one of Tesseract's roots (app, org, project, session, system, user,
// and the older agent, shared and global) and, but for system, the scope's id. That keeps
// `issue#12`, `C#`, `owner/repo#12` and `app#41` out, and matches the server (tether/cite.go).
const NAMESPACE =
  "(?:system(?:\\/[A-Za-z0-9_.-]{1,64}){0,10}|(?:app|org|project|session|user|agent|shared|global)(?:\\/[A-Za-z0-9_.-]{1,64}){1,10})"
const KEY = "[A-Za-z0-9_.:-]{1,160}"
// A key as written: `[domain@]namespace#key`, bare or after `tesseract:` or `tesseract.key:`. The
// domain is part of its identity (workspace@… is not the knowledge item of the same name), so a
// canonical key read again is the same key, as the server reads it.
const KEYREF = new RegExp(`(?:tesseract(?:\\.key)?:)?(?:[a-z]{3,16}@)?${NAMESPACE}#${KEY}`, "g")
// The handoff form agents write for a workspace item: "workspace NAMESPACE, key KEY".
const HANDOFF = new RegExp(`workspace\\s+(${NAMESPACE}),?\\s+key\\s+(${KEY})`, "gi")
// `tesseract:<ULID>` and the kind-qualified `tesseract.item:<ULID>`.
const EXPLICIT_ULID = /tesseract(?:\.item)?:([0-7][0-9A-HJKMNP-TV-Z]{25})/gi

function isUlid(s: string): boolean {
  return /\d/.test(s) && /[A-Z]/.test(s)
}

export const TESSERACT_ITEM_KIND = "tesseract.item"
export const TESSERACT_KEY_KIND = "tesseract.key"

/** `[domain@]namespace#key`: the canonical form for a memory key. */
export function tesseractKeyCanonical(namespace: string, key: string, domain?: string): string {
  return `${domain ? `${domain}@` : ""}${namespace}#${key}`
}

export function parseTesseractKey(canonical: string): { domain?: string; namespace: string; key: string } | null {
  const m = /^(?:([a-z]{3,16})@)?([^#@]+)#(.+)$/.exec(canonical)
  return m ? { domain: m[1], namespace: m[2], key: m[3] } : null
}

function keyHit(text: string, start: number, end: number): RefHit | null {
  const before = text[start - 1]
  if (isWordChar(before) || before === "/" || before === "." || before === "-" || before === "@") return null
  const e = trimTrailing(text, start, end)
  const raw = text.slice(start, e).replace(/^tesseract(?:\.key)?:/, "")
  if (!parseTesseractKey(raw)) return null
  return { start, end: e, canonical: raw }
}

export function createTesseractKinds(): RefKind[] {
  const item: RefKind = {
    id: TESSERACT_ITEM_KIND,
    parseTach: (service, id) =>
      ["tesseract", "tess", "memory"].includes(service) && /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(id.toUpperCase())
        ? id.toUpperCase()
        : null,
    label: "Tesseract item",
    icon: "memory",
    priority: 70,
    scan(text) {
      const hits: RefHit[] = []
      for (const m of matches(EXPLICIT_ULID, text)) {
        const before = text[m.index - 1]
        if (isWordChar(before)) continue
        if (isWordChar(text[m.index + m[0].length])) continue
        hits.push({ start: m.index, end: m.index + m[0].length, canonical: m[1].toUpperCase() })
      }
      for (const m of matches(ULID, text)) {
        const start = m.index
        const end = start + m[0].length
        const before = text[start - 1]
        const after = text[end]
        if (isWordChar(before) || before === "-" || before === "/" || before === ":") continue
        if (isWordChar(after) || after === "-" || after === "/") continue
        if (!isUlid(m[0])) continue
        hits.push({ start, end, canonical: m[0] })
      }
      return hits
    },
    chipLabel: (ref) => `${ref.canonical.slice(0, 4)}…${ref.canonical.slice(-4)}`,
    open: () => ({ type: "none" }),
  }

  const key: RefKind = {
    id: TESSERACT_KEY_KIND,
    parseTach: (service, id) =>
      ["tesseract", "tess", "memory"].includes(service) && parseTesseractKey(id) ? id : null,
    label: "Tesseract key",
    icon: "memory",
    priority: 90,
    scan(text) {
      const hits: RefHit[] = []
      for (const m of matches(KEYREF, text)) {
        const h = keyHit(text, m.index, m.index + m[0].length)
        if (h) hits.push(h)
      }
      for (const m of matches(HANDOFF, text)) {
        if (isWordChar(text[m.index - 1])) continue
        const end = trimTrailing(text, m.index, m.index + m[0].length)
        const key = m[2].slice(0, m[2].length - (m.index + m[0].length - end))
        if (!key) continue
        hits.push({ start: m.index, end, canonical: tesseractKeyCanonical(m[1], key, "workspace") })
      }
      return hits
    },
    chipLabel: (ref) => parseTesseractKey(ref.canonical)?.key ?? ref.canonical,
    open: () => ({ type: "none" }),
  }

  return [item, key]
}
