import type { RefKind } from "@hollis-labs/surface-page/sdk"
import { isWordChar, matches } from "@hollis-labs/surface-page/sdk"

// Torque ids look like `CW-20990107-0101`: PREFIX-YYYYMMDD-NNNN.
const ID = /(CW|EP|PRJ|SP|PL)-\d{8}-\d{4}/g

interface TorqueEntity {
  id: string
  prefix: string
  label: string
  icon: string
}

export const TORQUE_ENTITIES: TorqueEntity[] = [
  { id: "torque.task", prefix: "CW", label: "Torque task", icon: "task" },
  { id: "torque.epic", prefix: "EP", label: "Torque epic", icon: "epic" },
  { id: "torque.project", prefix: "PRJ", label: "Torque project", icon: "project" },
  { id: "torque.sprint", prefix: "SP", label: "Torque sprint", icon: "sprint" },
  { id: "torque.plan", prefix: "PL", label: "Torque plan", icon: "plan" },
]

const ID_AT = /^(?:CW|EP|PRJ|SP|PL)-\d{8}-\d{4}/
const ID_BEFORE = /(?:^|[^\w/.#-])(?:CW|EP|PRJ|SP|PL)-\d{8}-\d{4}$/

/**
 * Does a token end at `i`, not run on into a longer token, path or file name? Sentence
 * punctuation ends it; `CW-20990107-0101-foo`, `CW-20990107-0101.md` and `CW-…/x` continue it.
 */
function endsAt(text: string, i: number): boolean {
  const c = text[i]
  if (isWordChar(c) || c === "/" || c === "\\") return false
  return !((c === "-" || c === ".") && isWordChar(text[i + 1]))
}

/**
 * Is the id standing on its own, not inside a longer token, path or file name? Two written
 * forms are read as well: an issue tracker's `#CW-…` (the # at the start of a word), and a
 * pair of ids `CW-…/CW-…`, the slash only between two ids that both end there.
 */
function standalone(text: string, start: number, end: number): boolean {
  const before = text[start - 1]
  const hashed = before === "#" && !isWordChar(text[start - 2]) && text[start - 2] !== "/" && text[start - 2] !== "#"
  const paired = before === "/" && ID_BEFORE.test(text.slice(Math.max(0, start - 20), start - 1))
  if (
    !hashed &&
    !paired &&
    (isWordChar(before) || before === "-" || before === "/" || before === "\\" || before === "." || before === "#")
  )
    return false
  if (text[end] === "/") {
    // Only a pair: the id after the slash must itself end there (`CW-…/CW-….md` is a file).
    const next = ID_AT.exec(text.slice(end + 1, end + 18))
    return next !== null && endsAt(text, end + 1 + next[0].length)
  }
  return endsAt(text, end)
}

/** One kind per Torque entity so each resolves and caches on its own. */
export function createTorqueKinds(): RefKind[] {
  return TORQUE_ENTITIES.map((e) => ({
    id: e.id,
    parseTach: (service, id) =>
      ["torque", "task", "tasks"].includes(service) && new RegExp(`^${e.prefix}-\\d{8}-\\d{4}$`).test(id.toUpperCase())
        ? id.toUpperCase()
        : null,
    label: e.label,
    icon: e.icon,
    priority: 80,
    // Tasks resolve in one batch; a container is one read each, so it waits for hover, focus or a click.
    ...(e.id === "torque.task" ? {} : { resolveOn: "hover" as const }),
    scan(text) {
      const hits = []
      for (const m of matches(ID, text)) {
        if (m[1] !== e.prefix) continue
        const start = m.index
        const end = start + m[0].length
        if (!standalone(text, start, end)) continue
        hits.push({ start, end, canonical: m[0] })
      }
      return hits
    },
    // The record window shows it (the server has the record; Torque has no page here).
    open: () => ({ type: "none" }),
  }))
}
