import { mkdtempSync, mkdirSync, copyFileSync, rmSync, symlinkSync } from "node:fs"
import { join } from "node:path"
import { tmpdir } from "node:os"
import { pathToFileURL } from "node:url"
import { sdkSource } from "./sdk-source.mjs"

const root = process.cwd()
const source = sdkSource(root)
const scratch = mkdtempSync(join(tmpdir(), "collection-style-"))
try {
  mkdirSync(join(scratch, "scripts"))
  symlinkSync(join(root, "node_modules"), join(scratch, "node_modules"), "dir")
  for (const name of ["style-check.mjs", "style-relocations.mjs"])
    copyFileSync(join(source.Dir, "scripts", name), join(scratch, "scripts", name))
  const { run } = await import(pathToFileURL(join(scratch, "scripts/style-check.mjs")))
  const args = process.argv.slice(2)
  if (args.length && (args.length !== 2 || args[0] !== "--base"))
    throw new Error("usage: npm run style:check -- [--base <reviewed-commit>]")
  const result = run(root, { base: args[1] })
  console.log(`Surface ${source.Version}: ${result.findings} inherited findings in ${result.files} files; no growth`)
} finally {
  rmSync(scratch, { recursive: true, force: true })
}
