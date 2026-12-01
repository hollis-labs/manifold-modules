import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { sdkSource } from "./sdk-source.mjs"

const source = sdkSource()
const result = spawnSync("python3", [join(source.Dir, "scripts/scan-public"), "--repo", process.cwd(), ...process.argv.slice(2)], { stdio: "inherit" })
if (result.error) throw result.error
process.exitCode = result.status ?? 1
