// Assemble an isolated consumer of the exact registry selected by the parent.
import { execFileSync } from "node:child_process"
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"
import { sdkSource } from "../../../scripts/sdk-source.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = resolve(here, "../../..")
const sdk = sdkSource(root)
const registry = join(sdk.Dir, "registry/r")
const tmp = join(root, ".prep/control")
const read = (path) => JSON.parse(readFileSync(path, "utf8"))
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: tmp, stdio: "inherit" })
const items = ["theme", "button", "card", "badge", "sheet", "input", "table", "select"]
const deps = read(join(sdk.Dir, "package.json"))
const version = sdk.Version.slice(1)
const dev = read(join(root, "package.json")).devDependencies
mkdirSync(tmp, { recursive: true })
const packages = {
  private: true,
  type: "module",
  dependencies: {
    ...dev,
    react: deps.dependencies.react,
    "react-dom": deps.dependencies["react-dom"],
    "@hollis-labs/surface-ui": version,
    "@hollis-labs/surface-theme": version,
    tailwindcss: deps.devDependencies.tailwindcss,
    "@tailwindcss/vite": deps.devDependencies["@tailwindcss/vite"],
  },
}
const seen = new Set()
function include(name) {
  if (seen.has(name)) return
  seen.add(name)
  const item = read(join(registry, `${name}.json`))
  for (const dep of item.dependencies ?? []) {
    const i = dep.lastIndexOf("@")
    if (i <= 0) throw new Error(`Expected pinned dependency ${dep}`)
    packages.dependencies[dep.slice(0, i)] = dep.slice(i + 1)
  }
  for (const sub of item.registryDependencies ?? []) include(sub.replace("@surface/", ""))
}
items.forEach(include)
writeFileSync(join(tmp, "package.json"), JSON.stringify(packages, null, 2))
run("npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-offline")
const ui = join(tmp, "node_modules/.bin/surface-ui")
if (!existsSync(join(tmp, "ui.lock.json"))) run(ui, "init", "--dir", "src/components/ui", "--registry", registry)
run(ui, "add", ...items, "--registry", registry)
run(ui, "verify", "--registry", registry)
cpSync(join(here, "web"), tmp, { recursive: true })
run("node_modules/.bin/tsc", "--noEmit")
run("node_modules/.bin/vite", "build", "--outDir", join(here, "dist"), "--emptyOutDir")
