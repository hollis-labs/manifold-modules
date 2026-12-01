// Consumer proof tooling. All installs, edits and locks belong to the disposable app.
import { execFileSync } from "node:child_process"
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { pathToFileURL } from "node:url"
import { sdkSource } from "./sdk-source.mjs"
import { appGoSources, collectionIdentity, resolutionProof, sha256, treeDigest, within } from "./consumer-source.mjs"

const root = process.cwd()
const args = process.argv.slice(2)
const flags = new Set(["--tarballs", "--registry", "--modules", "--external-source", "--go-app", "--artifact-kind", "--registry-ref"])
const options = new Map()
for (let i = 0; i < args.length; i += 2) {
  if (!flags.has(args[i]) || !args[i + 1] || args[i + 1].startsWith("--") || options.has(args[i]))
    throw new Error(`invalid or repeated option: ${args[i]}`)
  options.set(args[i], args[i + 1])
}
const option = (name) => options.get(name)
if (!option("--tarballs") || !option("--registry"))
  throw new Error("usage: node scripts/check-consumer.mjs --tarballs DIR --registry DIR [--modules scratch,notes|all] [--external-source DIR] [--go-app DIR] [--artifact-kind candidate|published] [--registry-ref REF]")
const artifactKind = option("--artifact-kind") ?? "candidate"
if (!["candidate", "published"].includes(artifactKind)) throw new Error("artifact kind must be candidate or published")
const external = Boolean(option("--external-source") || option("--go-app"))
const tarballs = realpathSync(resolve(option("--tarballs")))
const registry = realpathSync(resolve(option("--registry")))
mkdirSync(".prep", { recursive: true })
const dir = realpathSync(mkdtempSync(join(root, ".prep/consumer-")))
mkdirSync(join(dir, "home"))
const goEnv = (name) => execFileSync("go", ["env", name], { encoding: "utf8" }).trim()
// The caches contain build inputs, while app and browser config/home stay disposable.
const env = { ...process.env, GOMODCACHE: goEnv("GOMODCACHE"), GOCACHE: goEnv("GOCACHE"),
  HOME: join(dir, "home"), XDG_CONFIG_HOME: join(dir, "home/config"), XDG_DATA_HOME: join(dir, "home/data") }
const run = (cmd, argv) => execFileSync(cmd, argv, { cwd: dir, env, stdio: "inherit" })
const graph = option("--go-app") ? appGoSources(resolve(option("--go-app")), env) : null
const collection = realpathSync(graph?.collection.Dir ?? resolve(option("--external-source") ?? root))
if (option("--external-source") && collection !== realpathSync(resolve(option("--external-source"))))
  throw new Error("--external-source does not match the collection selected by the app's loaded Go graph")
if (external && within(dir, collection)) throw new Error("external collection source must be outside the disposable consumer")
const before = collectionIdentity(collection, graph?.collection)
const sdk = graph?.surface ?? sdkSource(root)
const index = JSON.parse(readFileSync(join(collection, "collection.json"), "utf8"))
const requested = option("--modules") === "all" ? index.modules.map((m) => m.id) : (option("--modules") ?? "scratch,notes").split(",")
if (new Set(requested).size !== requested.length) throw new Error("repeated module selection")
const selected = requested.map((id) => {
  const module = index.modules.find((m) => m.id === id)
  if (!module) throw new Error(`unknown module ${id}`)
  if (module.web && !within(collection, realpathSync(resolve(collection, module.web))))
    throw new Error(`entry escapes collection source: ${module.web}`)
  return module
})
const dev = JSON.parse(readFileSync(join(root, "package.json"), "utf8")).devDependencies
writeFileSync(join(dir, "package.json"), JSON.stringify({ private: true, type: "module", devDependencies: dev }, null, 2))
if (!external) {
  cpSync(join(collection, "modules"), join(dir, "modules"), { recursive: true })
  mkdirSync(join(dir, "scripts"))
  cpSync(join(root, "scripts/test-web.mjs"), join(dir, "scripts/test-web.mjs"))
  cpSync(join(sdk.Dir, "scripts/rendered-browser.mjs"), join(dir, "scripts/rendered-browser.mjs"))
}
const source = external ? collection : dir
const packs = readdirSync(tarballs).filter((p) => p.endsWith(".tgz")).sort().map((p) => join(tarballs, p))
if (packs.length !== 6) throw new Error("supply exactly the six Surface SDK tarballs")
const packIdentities = packs.map((file) => ({ file, sha256: sha256(readFileSync(file)) }))
run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", ...packs])
const ui = join(dir, "node_modules/.bin/surface-ui")
run(ui, ["init", "--dir", "web/src/components/ui", "--registry", registry])
const page = join(dir, "node_modules/@hollis-labs/surface-page")
const pageItems = JSON.parse(readFileSync(join(page, "dist/registry-items.json"), "utf8"))
const wanted = [...new Set(["theme", ...pageItems, ...selected.flatMap((m) => m.registryItems)])].sort()
run(ui, ["add", ...wanted, "--registry", registry])
const lock = JSON.parse(readFileSync(join(dir, "ui.lock.json"), "utf8"))
const deps = new Set(Object.keys(lock.items).flatMap((name) => JSON.parse(readFileSync(join(registry, `${name}.json`), "utf8")).dependencies ?? []))
const have = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"))
const missing = [...deps].filter((spec) => !{ ...have.dependencies, ...have.devDependencies }[spec.replace(/(?<=.)@[^/]+$/, "")])
if (missing.length) run("npm", ["install", "--ignore-scripts", "--no-audit", "--no-fund", "--save-exact", ...missing])
run(ui, ["verify", "--registry", registry])

const entries = selected.filter((m) => m.web)
const sources = Object.fromEntries(entries.map((m) => [`@collection/${m.id}`, { directory: source, path: m.web }]))
const entryPaths = entries.map((m) => realpathSync(resolve(source, m.web)))
const probe = join(dir, "modules/consumer-probe/web/index.tsx")
const probeSource = (marker) => `import type { ModuleWeb } from "@hollis-labs/surface-page/sdk"\nimport { Button } from "@/components/ui/button"\nexport default { views: { "consumer-probe/main": () => <Button>${marker}</Button> } } satisfies ModuleWeb\n`
if (external) {
  mkdirSync(join(dir, "modules/consumer-probe/web"), { recursive: true })
  writeFileSync(probe, probeSource("consumer-owned-initial-probe"))
}
const entry = join(dir, "entry.tsx")
const assemblyEntries = [...entries.map((m, i) => `${JSON.stringify(m.id)}: m${i}`), ...(external ? ['"consumer-probe": probe'] : [])]
writeFileSync(entry, `import "./web/src/components/surface.css"\nimport { mountPage } from "@hollis-labs/surface-page"\n${entries.map((m, i) => `import m${i} from "@collection/${m.id}"`).join("\n")}\n${external ? 'import probe from "./modules/consumer-probe/web/index.tsx"' : ""}\nmountPage({ modules: { ${assemblyEntries.join(", ")} } })\n`)

// These are TypeScript-only mappings. Runtime source resolution is exclusively the
// shipped surfacePage plugin below, with no source aliases or fallback resolver.
const paths = { "@/*": ["web/src/*"], "*": ["node_modules/@types/*", "node_modules/*"] }
for (const [specifier, source] of Object.entries(sources)) paths[specifier] = [resolve(source.directory, source.path)]
const npmSDK = {}
for (const name of ["chat", "cards", "genui", "theme", "page", "ui"]) {
  const pkg = JSON.parse(readFileSync(join(dir, `node_modules/@hollis-labs/surface-${name}/package.json`), "utf8"))
  npmSDK[pkg.name] = pkg.version
  for (const [subpath, target] of Object.entries(pkg.exports ?? {})) {
    if (target?.types) paths[pkg.name + (subpath === "." ? "" : subpath.slice(1))] = [`node_modules/${pkg.name}/${target.types}`]
  }
}
writeFileSync(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: {
  target: "ES2022", lib: ["ES2022", "DOM", "DOM.Iterable"], module: "ESNext", moduleResolution: "bundler",
  jsx: "react-jsx", strict: true, noEmit: true, esModuleInterop: true, skipLibCheck: true,
  allowImportingTsExtensions: true, types: ["vite/client"], baseUrl: ".", paths,
}, files: ["entry.tsx"] }, null, 2))
run(join(dir, "node_modules/.bin/tsc"), ["--noEmit"])

const { build } = await import(pathToFileURL(join(dir, "node_modules/vite/dist/node/index.js")))
const { surfacePage } = await import(pathToFileURL(join(page, "vite.js")))
const resolutions = []
const buildOptions = (moduleSources = sources) => ({
  configFile: false, root: dir,
  plugins: [surfacePage({ theme: "web/src/components/surface.css", moduleSources }),
    resolutionProof({ app: dir, source, entries: entryPaths, external, record: (proof) => resolutions.push(proof) })],
  resolve: { alias: { "@": join(dir, "web/src") } },
  build: { outDir: "dist", rollupOptions: { input: entry } }, logLevel: "warn",
})
const code = (result) => (Array.isArray(result) ? result : [result]).flatMap((r) => r.output).filter((o) => o.type === "chunk").map((o) => o.code).join("\n")
const initial = code(await build(buildOptions()))
let editProbe = null
if (external) {
  if (!initial.includes("consumer-owned-initial-probe")) throw new Error("app-owned probe was not bundled")
  writeFileSync(probe, probeSource("consumer-owned-edited-probe"))
  const edited = code(await build(buildOptions()))
  if (!edited.includes("consumer-owned-edited-probe") || edited.includes("consumer-owned-initial-probe"))
    throw new Error("app-owned edit did not replace the initial probe in the production bundle")
  editProbe = "app-owned frontend module"
} else if (requested.includes("scratch")) {
  const file = join(dir, "modules/scratch/web/index.tsx")
  writeFileSync(file, readFileSync(file, "utf8") + '\nconsole.info("collection-local-edit-probe")\n')
  if (!code(await build(buildOptions())).includes("collection-local-edit-probe")) throw new Error("copied module-local edit did not reach the bundle")
  editProbe = "copied Scratch fixture"
}
// Behavior check: an unavailable dependency entry must fail, never find a local copy.
let missingEntryRejected = false
if (external && entries.length) {
  const specifier = `@collection/${entries[0].id}`
  const broken = { ...sources, [specifier]: { ...sources[specifier], path: `${entries[0].web}.missing-proof-entry` } }
  try { await build(buildOptions(broken)) }
  catch (error) {
    if (!String(error).includes("missing entry or path outside")) throw error
    missingEntryRejected = true
  }
  if (!missingEntryRejected) throw new Error("missing external source entry unexpectedly resolved")
}
const moduleTests = !external && selected.length === index.modules.length
if (moduleTests) run(process.execPath, ["scripts/test-web.mjs"])
const after = collectionIdentity(collection, graph?.collection)
if (["modulesSha256", "indexSha256", "goModSha256"].some((key) => before[key] !== after[key]))
  throw new Error("collection source changed during consumer proof")
writeFileSync(join(dir, "evidence.json"), JSON.stringify({
  mode: external ? "external-source" : "copied-fixture", selected: requested,
  publication: { claim: artifactKind, basis: "caller supplied; no publication inferred from package versions" },
  collection: before, collectionSourceUnchanged: true, appGoGraph: graph,
  surfaceGo: sdk, collectionDeclaredSurface: index.surface, npmSDK, tarballs: packIdentities,
  registry: { directory: registry, suppliedRef: option("--registry-ref") ?? null, refVerified: false, sha256: treeDigest(registry) },
  requestedRegistryItems: wanted, installedRegistryItems: Object.keys(lock.items).sort(),
  typecheck: true, editProbe, missingEntryRejected, resolutions,
  moduleFrontendTests: moduleTests ? "ran copied-fixture suite" : "not run in this mode/selection",
}, null, 2))
console.log(`Consumer ${external ? "external-source" : "copied-fixture"} proof passed (${artifactKind} supplied artifacts); evidence: ${join(dir, "evidence.json")}`)
