import { readdirSync } from "node:fs"
import { join } from "node:path"
import { spawnSync } from "node:child_process"

function tests(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    return entry.isDirectory() ? tests(path) : /\.test\.ts$/.test(path) ? [path] : []
  })
}
const result = spawnSync(process.execPath, ["--test", ...tests("modules")], { stdio: "inherit" })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
