import type { RefHit, RefKind } from "@hollis-labs/surface-page/sdk"
import { isWordChar, matches } from "@hollis-labs/surface-page/sdk"

// A Tether session id, as Tether writes it: `<seat>.<14 lower-case letters and digits>`
// (`worker.mz0aaaa1bbbb2c`), also after `tether.session:`, `tether:session/` or `session:`, as the
// server reads it (../../sessionref). The part after the seat holds both a letter and a digit, and
// the id stands alone: not inside a path (either separator), a file name or a longer dotted word.
const SESSION = /(?:tether\.session:|tether:session\/|session:)?([a-z][a-z0-9-]{0,62}\.[0-9a-z]{14})/g

export const TETHER_SESSION_KIND = "tether.session"

/** Is a session id's tail a Tether one: letters and digits, both present? */
const mixed = (tail: string) => /\d/.test(tail) && /[a-z]/.test(tail)

export function createSessionKind(): RefKind {
  return {
    id: TETHER_SESSION_KIND,
    label: "Tether session",
    icon: "terminal",
    priority: 86,
    parseTach: (service, id) =>
      ["session", "tether.session"].includes(service) &&
      /^[a-z][a-z0-9-]{0,62}\.[0-9a-z]{14}$/.test(id) &&
      mixed(id.slice(id.lastIndexOf(".") + 1))
        ? id
        : null,
    chipLabel: (ref) => ref.canonical,
    open: () => ({ type: "none" }),
    scan(text) {
      const hits: RefHit[] = []
      for (const m of matches(SESSION, text)) {
        const start = m.index
        const end = start + m[0].length
        const before = text[start - 1]
        // A path's last part, with either separator, is not a session (`C:\runs\worker.mz…`).
        if (
          isWordChar(before) ||
          before === "/" ||
          before === "\\" ||
          before === "." ||
          before === "-" ||
          before === "@" ||
          before === ":"
        )
          continue
        const after = text[end]
        if (isWordChar(after) || after === "/" || after === "\\" || after === "-" || after === "@") continue
        // `seat.<id>.md`: a file name.
        if (after === "." && isWordChar(text[end + 1])) continue
        const id = m[1]
        if (!mixed(id.slice(id.lastIndexOf(".") + 1))) continue
        hits.push({ start, end, canonical: id })
      }
      return hits
    },
  }
}

export const citeKinds = () => [createSessionKind()]
