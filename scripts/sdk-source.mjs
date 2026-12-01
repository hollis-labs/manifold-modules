import { execFileSync } from "node:child_process"

// The Go dependency is the only source pin for shared development policy.
export function sdkSource(root = process.cwd()) {
  const run = (args) => JSON.parse(execFileSync("go", args, { cwd: root, encoding: "utf8" }))
  const graph = execFileSync("go", ["list", "-mod=readonly", "-m", "all"], { cwd: root, encoding: "utf8" })
  const selected = graph.split("\n").find((line) => line.startsWith("github.com/hollis-labs/surface "))?.split(/\s+/)[1]
  let source = run(["list", "-m", "-json", "github.com/hollis-labs/surface"])
  if (!selected || selected !== source.Version) throw new Error(`Surface requirement differs from effective graph (${source.Version} vs ${selected}); align the direct pin explicitly`)
  if (source.Replace) throw new Error("development policy requires the pinned Surface source, without a replacement")
  if (!source.Dir) source = run(["mod", "download", "-json", `github.com/hollis-labs/surface@${source.Version}`])
  if (!source.Dir || source.Error) throw new Error(source.Error || "Surface source unavailable")
  return source
}
