import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { readFileSync, readdirSync, realpathSync } from "node:fs"
import { isAbsolute, join, relative, sep } from "node:path"

export const collectionModule = "github.com/hollis-labs/manifold-modules"
export const surfaceModule = "github.com/hollis-labs/surface"
export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex")
export const within = (root, file) => {
  const path = relative(root, file)
  return path === "" || (!isAbsolute(path) && path !== ".." && !path.startsWith(`..${sep}`))
}

// go list -json emits a stream of objects. Braces inside JSON strings are inert.
function jsonObjects(text) {
  let depth = 0, start = 0, quoted = false, escaped = false
  const values = []
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (escaped) escaped = false
      else if (c === "\\") escaped = true
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = true
    else if (c === "{") { if (depth++ === 0) start = i }
    else if (c === "}" && --depth === 0) values.push(JSON.parse(text.slice(start, i + 1)))
  }
  if (depth || quoted || !values.length) throw new Error("invalid go list JSON stream")
  return values
}

// Read the app's actual selected build graph, not the collection's own go.mod.
// -mod=readonly prevents repairing an incomplete app manifest behind the caller.
export function appGoSources(app, env = process.env) {
  const run = (args) => execFileSync("go", args, { cwd: app, env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], maxBuffer: 32 * 1024 * 1024 })
  run(["list", "-mod=readonly", "-deps", "./..."])
  const graph = jsonObjects(run(["list", "-mod=readonly", "-m", "-json", "all"]))
  const selected = (path) => {
    const module = graph.find((m) => m.Path === path)
    if (!module?.Dir) throw new Error(`app graph has no downloaded source for ${path}`)
    return module
  }
  return { app: realpathSync(app), collection: selected(collectionModule), surface: selected(surfaceModule) }
}

export function gitIdentity(directory) {
  const git = (args) => execFileSync("git", ["-C", directory, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
  try {
    // A source nested inside the worker checkout is not that checkout's revision.
    if (realpathSync(git(["rev-parse", "--show-toplevel"])) !== realpathSync(directory)) return null
    return { commit: git(["rev-parse", "HEAD"]), tree: git(["rev-parse", "HEAD^{tree}"]), dirty: Boolean(git(["status", "--porcelain"])) }
  } catch { return null }
}

export function treeDigest(directory) {
  const hash = createHash("sha256")
  function walk(dir) {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const file = join(dir, entry.name)
      if (entry.isSymbolicLink()) throw new Error(`source proof does not follow symlinks: ${file}`)
      if (entry.isDirectory()) walk(file)
      else hash.update(JSON.stringify([relative(directory, file), sha256(readFileSync(file))]) + "\n")
    }
  }
  walk(directory)
  return hash.digest("hex")
}

export function collectionIdentity(directory, goSource) {
  return {
    directory, module: collectionModule, go: goSource ?? null, git: gitIdentity(directory),
    modulesSha256: treeDigest(join(directory, "modules")),
    indexSha256: sha256(readFileSync(join(directory, "collection.json"))),
    goModSha256: sha256(readFileSync(join(directory, "go.mod"))),
  }
}

// An observer only: never resolves, aliases, transforms or substitutes source.
export function resolutionProof({ app, source, entries, external, record }) {
  return {
    name: "collection-resolution-proof",
    generateBundle() {
      const files = [...this.getModuleIds()].filter((id) => isAbsolute(id.split("?")[0]))
        .map((id) => realpathSync(id.split("?")[0]))
      const loaded = new Set(files)
      for (const entry of entries)
        if (!loaded.has(realpathSync(entry))) throw new Error(`Vite did not load the selected source entry: ${entry}`)
      const dependencies = files.filter((f) => f.includes(`${sep}node_modules${sep}`))
      for (const file of dependencies)
        if (!within(join(app, "node_modules"), file)) throw new Error(`dependency resolved outside the app: ${file}`)
      const sourceFiles = files.filter((f) => within(join(source, "modules"), f))
      if (external && files.some((f) => within(join(app, "modules"), f) && !within(join(app, "modules/consumer-probe"), f)))
        throw new Error("external production bundle loaded a copied module implementation")
      const registryFiles = files.filter((f) => within(join(app, "web/src/components"), f))
      if (!registryFiles.length || !dependencies.length) throw new Error("bundle did not exercise app-owned registry and dependencies")
      record({ entries: entries.map((entry) => realpathSync(entry)), sourceFiles: [...new Set(sourceFiles)].sort(),
        registryFiles: [...new Set(registryFiles)].sort(), dependencyFiles: [...new Set(dependencies)].sort() })
    },
  }
}
