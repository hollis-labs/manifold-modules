import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join, resolve } from "node:path"
import { test } from "node:test"
import { appGoSources, collectionModule, surfaceModule, resolutionProof } from "./consumer-source.mjs"

test("app source lookup follows the loaded graph's transitive version selection", () => {
  const parent = resolve(".prep")
  mkdirSync(parent, { recursive: true })
  const dir = mkdtempSync(join(parent, "source-graph-test-"))
  const put = (name, file, body) => {
    mkdirSync(join(dir, name), { recursive: true })
    writeFileSync(join(dir, name, file), body)
  }
  try {
    for (const name of ["old", "selected"]) {
      put(name, "go.mod", `module ${collectionModule}\n\ngo 1.16\n`)
      put(name, "module.go", "package collection\n")
    }
    put("sdk", "go.mod", `module ${surfaceModule}\n\ngo 1.16\n`)
    put("sdk", "sdk.go", "package sdk\n")
    put("bridge", "go.mod", `module example.com/bridge\n\ngo 1.16\nrequire ${collectionModule} v0.2.0\n`)
    put("bridge", "bridge.go", `package bridge\nimport _ "${collectionModule}"\n`)
    put("app", "go.mod", `module example.com/consumer\n\ngo 1.16\nrequire (
${collectionModule} v0.1.0
${surfaceModule} v0.1.0
example.com/bridge v0.1.0
)
replace ${collectionModule} v0.1.0 => ../old
replace ${collectionModule} v0.2.0 => ../selected
replace ${surfaceModule} => ../sdk
replace example.com/bridge => ../bridge
`)
    put("app", "main.go", `package main\nimport ( _ "example.com/bridge"; _ "${surfaceModule}" )\nfunc main() {}\n`)
    const env = { ...process.env, GOPROXY: "off", GOSUMDB: "off", GOWORK: "off" }
    // Prepare a valid app manifest using Go's own MVS, wholly offline. The reader
    // must then honor the selected replacement rather than the old source beside it.
    execFileSync("go", ["mod", "tidy"], { cwd: join(dir, "app"), env, stdio: "pipe" })
    const actual = appGoSources(join(dir, "app"), env)
    assert.equal(actual.collection.Version, "v0.2.0")
    assert.equal(actual.collection.Dir, join(dir, "selected"))
    assert.equal(actual.collection.Replace.Dir, join(dir, "selected"))
    assert.equal(actual.surface.Dir, join(dir, "sdk"))

    // A broken app graph must fail, rather than report source from a nearby checkout.
    put("app", "main.go", 'package main\nimport _ "example.invalid/missing"\nfunc main() {}\n')
    assert.throws(() => appGoSources(join(dir, "app"), env))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("the graph observer rejects copied implementations and dependencies outside the app", () => {
  const parent = resolve(".prep")
  mkdirSync(parent, { recursive: true })
  const dir = mkdtempSync(join(parent, "resolution-test-"))
  try {
    const source = join(dir, "collection"), app = join(dir, "app")
    const file = (path) => {
      mkdirSync(resolve(path, ".."), { recursive: true })
      writeFileSync(path, "export {}\n")
      return path
    }
    const entry = file(join(source, "modules/notes/web/index.tsx"))
    const registry = file(join(app, "web/src/components/ui/button.tsx"))
    const dependency = file(join(app, "node_modules/react/index.js"))
    let proof
    const plugin = resolutionProof({ app, source, entries: [entry], external: true, record: (p) => { proof = p } })
    const run = (files) => plugin.generateBundle.call({ getModuleIds: () => files })
    run([entry, registry, dependency])
    assert.deepEqual(proof.sourceFiles, [entry])
    assert.throws(() => run([registry, dependency]), /did not load the selected source entry/)
    const copy = file(join(app, "modules/notes/web/index.tsx"))
    assert.throws(() => run([entry, registry, dependency, copy]), /copied module implementation/)
    const leaked = file(join(source, "node_modules/react/index.js"))
    assert.throws(() => run([entry, registry, leaked]), /dependency resolved outside the app/)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
