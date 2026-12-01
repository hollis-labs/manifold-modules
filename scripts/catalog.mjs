import { execFileSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { tmpdir } from "node:os"
import ts from "typescript"
import { sdkSource } from "./sdk-source.mjs"

const root = process.cwd()
const modulePath = execFileSync("go", ["list", "-m"], { encoding: "utf8" }).trim()
const dirs = readdirSync("modules", { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name).sort()
const scratch = mkdtempSync(join(tmpdir(), "collection-catalog-"))
let ids
try {
  // Registration constructs manifests only; no module is started or provider called.
  const source = `package main
import (
  "encoding/json"
  "os"
  "reflect"
  "github.com/hollis-labs/surface/module"
  ${dirs.map((id) => `_ ${JSON.stringify(`${modulePath}/modules/${id}`)}`).join("\n")}
)
func main() {
  sources := map[string]string{}
  for _, id := range module.Registered() {
    m, _ := module.Lookup(id)
    t := reflect.TypeOf(m)
    for t.Kind() == reflect.Pointer { t = t.Elem() }
    sources[id] = t.PkgPath()
  }
  if err := json.NewEncoder(os.Stdout).Encode(sources); err != nil { panic(err) }
}
`
  const file = join(scratch, "main.go")
  writeFileSync(file, source)
  ids = JSON.parse(execFileSync("go", ["run", file], { encoding: "utf8" }))
} finally {
  rmSync(scratch, { recursive: true, force: true })
}

function registryItems(entry) {
  const items = new Set()
  const seen = new Set()
  function walk(file) {
    if (seen.has(file)) return
    seen.add(file)
    if (!file.startsWith(join(root, "modules") + "/")) throw new Error(`relative module import escaped modules/: ${file}`)
    const sf = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true)
    function visit(node) {
      let spec
      if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier)
        spec = node.moduleSpecifier.text
      if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (!ts.isStringLiteral(node.arguments[0])) throw new Error(`nonliteral dynamic import: ${file}`)
        spec = node.arguments[0].text
      }
      if (spec) {
        if (spec.startsWith("@/components/ui/")) items.add(spec.slice("@/components/ui/".length))
        else if (spec.startsWith(".")) {
          const target = resolve(dirname(file), spec)
          const found = [target, ...[".ts", ".tsx", ".js", ".jsx", "/index.ts", "/index.tsx"].map((s) => target + s)]
            .find((p) => existsSync(p) && !readdirSafe(p))
          if (!found) throw new Error(`cannot resolve ${spec} in ${file}`)
          walk(found)
        } else if (spec.startsWith("@/") || (spec.startsWith("@hollis-labs/surface-page") && spec !== "@hollis-labs/surface-page/sdk"))
          throw new Error(`private page import ${spec} in ${file}`)
      }
      ts.forEachChild(node, visit)
    }
    visit(sf)
  }
  walk(resolve(entry))
  return [...items].sort()
}
function readdirSafe(path) {
  try { readdirSync(path); return true } catch { return false }
}

const modules = dirs.map((id) => {
  const pkg = `${modulePath}/modules/${id}`
  if (ids[id] !== pkg) throw new Error(`module ${id} must register its own ID from ${pkg}`)
  const entry = `modules/${id}/web/index.tsx`
  const web = existsSync(entry) ? entry : ""
  return { id, package: pkg, web, registryItems: web ? registryItems(web) : [] }
})
const index = { surface: sdkSource().Version, modules }
writeFileSync("collection.json", JSON.stringify(index, null, 2) + "\n")
console.log(`indexed ${modules.length} registered modules and their relative frontend import closures`)
