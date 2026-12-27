/**
 * The Cite detection corpus (./corpus.json) through the page as Tachyon composes it: Surface's
 * own kinds and detector (core/detect.ts) and Markdown transform (remark.ts), from the Surface
 * source go.mod selects, with the scanners of the collection's modules Tachyon selects (tether, chat,
 * registry, ops, usage). SURFACE_SOURCE=<checkout> runs it against another Surface source.
 *
 * The Markdown here is read by a small stand-in for the page's parser (paragraphs, inline code
 * and links), enough for the corpus's cases; cases with other Markdown are checked by the
 * detector only. Surface runs the whole corpus through its real Markdown renderer.
 *
 * A case marked after-cite-4 is a todo until the Cite 4 kinds land.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { registerHooks } from "node:module"
import { join, resolve } from "node:path"
import { describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { sdkSource } from "../../scripts/sdk-source.mjs"

const here = import.meta.dirname
const surface = process.env.SURFACE_SOURCE ? resolve(process.env.SURFACE_SOURCE) : sdkSource(join(here, "../..")).Dir
const core = join(surface, "web/src/cite/core")
// The scanners import the page SDK; its scanning helpers are framework-free, so they are read
// from the same Surface source rather than the built package.
const sdk = `data:text/javascript,${encodeURIComponent(
  [
    `export * from ${JSON.stringify(pathToFileURL(join(core, "scan-utils.ts")).href)}`,
    `export * from ${JSON.stringify(pathToFileURL(join(core, "prefix.ts")).href)}`,
  ].join("\n"),
)}`
registerHooks({
  resolve: (specifier, context, next) =>
    specifier === "@hollis-labs/surface-page/sdk" ? { url: sdk, shortCircuit: true } : next(specifier, context),
})

/** [kind, canonical], and "if-found" for a chip only once it resolves. */
type Ref = [kind: string, canonical: string, condition?: "if-found"]
interface Case {
  id: string
  text: string
  refs: Ref[]
  remark?: Ref[]
  status?: "after-cite-4" | "undetected"
  reason?: string
}
interface MdNode {
  type: string
  value?: string
  url?: string
  children?: MdNode[]
  data?: { hProperties?: Record<string, string> }
}

const cite = await import(pathToFileURL(join(core, "index.ts")).href)
const { citeTransform } = await import(pathToFileURL(join(surface, "web/src/cite/remark.ts")).href)
const modules = await Promise.all(
  ["tether", "registry", "ops", "usage", "chat"].map((id) => import(`../../modules/${id}/web/refs.ts`)),
)

const corpus = JSON.parse(readFileSync(join(here, "corpus.json"), "utf8"))
const s = corpus.settings
const machines = () => cite.parseMachines(s.machines, s.thisMachine)
const registry = cite.createDefaultRefRegistry({
  repoShortcuts: () => s.repoShortcuts,
  machines,
  artifacts: () => ({ url: s.artifactsUrl, previewDomain: s.previewDomain }),
})
for (const m of modules) for (const kind of m.citeKinds()) registry.register(kind)

const detected = (text: string): Ref[] =>
  cite.detectRefs(text, registry).map((r: { kind: string; canonical: string }) => [r.kind, r.canonical])

/** Paragraphs of text, `inline code` and [labelled](links): the Markdown the stand-in reads. */
const LITE = /`([^`\n]+)`|\[([^\]\n]+)\]\(([^)\s]+)\)/g
function liteTree(md: string): MdNode {
  const children: MdNode[] = []
  let at = 0
  for (const m of md.matchAll(LITE)) {
    if (m.index > at) children.push({ type: "text", value: md.slice(at, m.index) })
    children.push(
      m[1] !== undefined
        ? { type: "inlineCode", value: m[1] }
        : { type: "link", url: m[3], children: [{ type: "text", value: m[2] }] },
    )
    at = m.index + m[0].length
  }
  if (at < md.length) children.push({ type: "text", value: md.slice(at) })
  return { type: "root", children: [{ type: "paragraph", children }] }
}
const liteReads = (md: string) => !/[*_<>|]|^\s*[-#>]/m.test(md)

function remarked(md: string): Ref[] {
  const tree = liteTree(md)
  citeTransform(registry, tree, { machines })
  const out: Ref[] = []
  const walk = (n: MdNode) => {
    const p = n.data?.hProperties
    if (n.type === "cite" && p)
      out.push(p.dataCiteVerify ? [p.dataCiteKind, p.dataCiteId, "if-found"] : [p.dataCiteKind, p.dataCiteId])
    for (const c of n.children ?? []) walk(c)
  }
  walk(tree)
  return out
}

// What the selected Surface's Markdown transform reads in code: an id wholly in a code span,
// and a code span's file reference with its lines. Older sources read neither; their cases that
// need them are todos until the pin moves.
const readsCode =
  remarked("`CW-20990101-0018`").length === 1 &&
  remarked("`studio:/data/example/a.md:3`")[0]?.[1] === "studio:/data/example/a.md#L3"
const CODE_TODO = "the selected Surface source predates ids and cited lines in code spans (Cite 6)"
// A run paired with a given Surface source (SURFACE_SOURCE, or CITE_CORPUS_CODE=required) expects
// code spans read, so a regression there fails instead of turning the cases into todos.
const codeRequired = Boolean(process.env.SURFACE_SOURCE) || process.env.CITE_CORPUS_CODE === "required"

// Whether the selected Surface's Markdown transform verifies a bare ULID in prose (a chip only once
// it resolves, if-found) as it does in code. Older sources chip it unconditionally; the cases that
// expect if-found in prose are todos until the pin moves to a Surface that does (Surface #211).
const verifiesProse = remarked("Item 07ZZZZZZZZZZZZZZZZZZZZZZZ1 holds it.")[0]?.[2] === "if-found"
const PROSE_TODO = "the selected Surface source chips a bare ULID in prose without a lookup (before Surface #211)"
// Paired with a given Surface source (SURFACE_SOURCE, or CITE_CORPUS_PROSE=required), prose must be verified.
const proseRequired = Boolean(process.env.SURFACE_SOURCE) || process.env.CITE_CORPUS_PROSE === "required"
/** A case expecting an if-found reference in its prose (not in a code span). */
const ifFoundInProse = (c: Case) => !c.text.includes("`") && (c.remark ?? []).some((r) => r[2] === "if-found")

describe("the Cite detection corpus, as Tachyon's page reads it", () => {
  const cases = corpus.cases as Case[]
  for (const c of cases) {
    const todo = c.status === "after-cite-4" ? (c.reason ?? true) : undefined
    it(`detect: ${c.id}`, { todo }, () => assert.deepEqual(detected(c.text), c.refs, c.text))
    if (!liteReads(c.text)) continue
    const code = c.remark?.length && c.text.includes("`") && !readsCode && !codeRequired ? CODE_TODO : undefined
    const prose = ifFoundInProse(c) && !verifiesProse && !proseRequired ? PROSE_TODO : undefined
    it(`remark: ${c.id}`, { todo: todo ?? code ?? prose }, () =>
      assert.deepEqual(remarked(c.text), c.remark ?? c.refs, c.text),
    )
  }
})
