/**
 * The roster's width is kept only when the owner resizes it. RosterSplit (the chat window's own
 * component, on the registry's resizable panels) is bundled with esbuild and driven in Chrome:
 * opening the window, narrowing the browser to a phone's width (which clamps the roster) and
 * widening it again must save nothing; a drag of the divider and its arrow keys must each save.
 *
 * The checks need Chrome or Chromium (CHROME=<path>, else the usual places); without one they
 * are skipped, saying so. (Node cannot load the .tsx itself, so all of it runs in the page.)
 */
import assert from "node:assert/strict"
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs"
import { createServer, type Server } from "node:http"
import { homedir, tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { after, before, describe, it } from "node:test"
import { pathToFileURL } from "node:url"
import { build } from "esbuild"

const here = import.meta.dirname
const repo = resolve(here, "../../..")
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))
// The fixture keeps a width this long after the owner stops; the test waits a little more.
const KEEP_MS = 100
const SETTLE_MS = 400

function chromePath(): string | undefined {
  if (process.env.CHROME) return process.env.CHROME
  const known = [
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
  ]
  const found = known.find((p) => existsSync(p))
  if (found) return found
  const cache = join(homedir(), ".cache/ms-playwright")
  if (!existsSync(cache)) return undefined
  for (const dir of readdirSync(cache)
    .filter((d) => d.startsWith("chromium-"))
    .sort()
    .reverse()) {
    const p = join(cache, dir, "chrome-linux64/chrome")
    if (existsSync(p)) return p
  }
  return undefined
}

// The page: the window's split at the full width of the viewport, recording what it keeps.
const ENTRY = `
import { createElement } from "react"
import { createRoot } from "react-dom/client"
import { RosterSplit, rosterStartWidth } from "./roster-split.tsx"
window.kept = []
window.rosterStartWidth = rosterStartWidth
createRoot(document.getElementById("root")).render(
  createElement(RosterSplit, {
    roster: createElement("div", null, "roster"),
    thread: createElement("div", null, "thread"),
    collapsed: false,
    width: 256,
    keepAfterMs: ${KEEP_MS},
    onKeep: (px) => window.kept.push(px),
  }),
)
`

describe("the roster's width is the owner's (in Chrome)", () => {
  const chrome = chromePath()
  let server: Server | undefined
  let browser: ReturnType<typeof spawn> | undefined
  let page:
    | {
        navigate: (url: string) => Promise<void>
        evaluate: (expr: string) => Promise<unknown>
        send: (m: string, p?: Record<string, unknown>) => Promise<unknown>
        close: () => void
      }
    | undefined
  const profile = mkdtempSync(join(tmpdir(), "roster-split-test-"))
  const ev = async <T>(expr: string) => {
    assert.ok(page, "the page is open")
    return (await page.evaluate(expr)) as T
  }
  const kept = () => ev<number[]>("window.kept")
  const rosterWidth = () =>
    ev<number>(
      `Math.round(document.querySelector('[data-slot="resizable-panel"]#roster').getBoundingClientRect().width)`,
    )
  const viewport = async (width: number, height: number) => {
    await page?.send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false })
    await sleep(SETTLE_MS)
  }

  before(async () => {
    if (!chrome) return
    const dir = join(repo, "node_modules/.cache/surface-roster-split-test")
    mkdirSync(dir, { recursive: true })
    const out = join(dir, "fixture.browser.js")
    await build({
      stdin: { contents: ENTRY, resolveDir: here, loader: "tsx", sourcefile: "fixture.tsx" },
      bundle: true,
      platform: "browser",
      format: "iife",
      jsx: "automatic",
      outfile: out,
      logLevel: "error",
      alias: { "@": join(repo, "web/src") },
      define: { "process.env.NODE_ENV": '"production"' },
    })
    const js = readFileSync(out)
    server = createServer((req, res) => {
      if (req.url === "/f.js") {
        res.setHeader("content-type", "text/javascript")
        res.end(js)
        return
      }
      res.setHeader("content-type", "text/html")
      // Without the page's stylesheet: the group's flex row, and a divider wide enough to grab.
      res.end(`<!doctype html><meta charset="utf-8"><style>body{margin:0}
        #root{height:400px;width:100vw}[data-slot=resizable-panel-group]{display:flex;width:100%;height:100%}
        [data-slot=resizable-handle]{width:6px;background:gray}</style>
        <div id="root"></div><script src="/f.js"></script>`)
    })
    await new Promise<void>((r) => server?.listen(0, "127.0.0.1", r))
    const port = (server.address() as { port: number }).port
    const { freePort, openPage } = await import(pathToFileURL(join(repo, "scripts/rendered-browser.mjs")).href)
    const cdp = await freePort()
    browser = spawn(
      chrome,
      [
        "--headless=new",
        "--no-sandbox",
        "--disable-gpu",
        `--remote-debugging-port=${cdp}`,
        `--user-data-dir=${profile}`,
        "about:blank",
      ],
      { stdio: "ignore", detached: true },
    )
    // A busy runner (other test files start their own Chrome) can take longer than openPage's
    // own wait to bring up the DevTools endpoint: give it up to 60s first.
    for (let i = 0; i < 600; i++) {
      if (
        await fetch(`http://127.0.0.1:${cdp}/json/version`).then(
          (r) => r.ok,
          () => false,
        )
      )
        break
      if (browser.exitCode !== null) throw new Error(`Chrome exited (${browser.exitCode}) before it answered`)
      await sleep(100)
    }
    page = await openPage(cdp)
    // Navigate the attached page explicitly. On first run Chrome may have opened
    // a different page by the time the debugger lists its targets.
    await page?.send("Page.enable")
    await page?.navigate(`http://127.0.0.1:${port}/`)
    await viewport(1280, 900)
    for (let i = 0; i < 100; i++) {
      if (await page?.evaluate(`!!document.querySelector('[data-slot="resizable-handle"]')`)) return
      await sleep(50)
    }
    throw new Error("The roster fixture did not mount")
  })
  after(async () => {
    await page?.send("Browser.close").catch(() => {})
    page?.close()
    const b = browser
    if (b?.pid && b.exitCode === null && b.signalCode === null) {
      const exited = new Promise((r) => b.once("exit", r))
      const stop = (signal: NodeJS.Signals) => {
        try {
          process.kill(-(b.pid as number), signal)
        } catch {
          // Already gone.
        }
      }
      if (!(await Promise.race([exited.then(() => true), sleep(2000).then(() => false)]))) {
        stop("SIGTERM")
        if (!(await Promise.race([exited.then(() => true), sleep(3000).then(() => false)]))) stop("SIGKILL")
      }
      await Promise.race([exited, sleep(2000)])
    }
    server?.close()
    for (let i = 0; ; i++) {
      try {
        rmSync(profile, { recursive: true, force: true })
        break
      } catch (err) {
        if (i >= 50) throw err
        await sleep(100)
      }
    }
  })

  it("opens at the saved width within its bounds, else the default", async (t) => {
    if (!chrome) return t.skip("no Chrome or Chromium found (set CHROME)")
    assert.deepEqual(
      await ev(`[300, 900, 150, undefined, "x"].map((v) => window.rosterStartWidth(v))`),
      // A width below the minimum (a clamp saved before this was fixed) is not reused.
      [300, 480, 256, 256, 256],
    )
  })

  it("saves nothing when the window opens, narrows to a phone's width and widens again", async (t) => {
    if (!chrome) return t.skip("no Chrome or Chromium found (set CHROME)")
    assert.equal(await rosterWidth(), 256, "opens at the given width")
    await viewport(390, 844)
    assert.ok((await rosterWidth()) < 176, "the narrow window clamps the roster below its minimum")
    await viewport(1280, 900)
    assert.deepEqual(await kept(), [], "neither the mount, the narrowing nor the clamp is saved")
  })

  it("saves the width the owner drags the divider to, once, after the drag", async (t) => {
    if (!chrome) return t.skip("no Chrome or Chromium found (set CHROME)")
    const start = await kept()
    const r = await ev<{ x: number; y: number }>(
      `(() => { const b = document.querySelector('[data-slot="resizable-handle"]').getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 } })()`,
    )
    const mouse = (type: string, x: number, buttons = 1) =>
      page?.send("Input.dispatchMouseEvent", { type, x, y: r.y, button: "left", buttons, clickCount: 1 })
    await mouse("mousePressed", r.x)
    for (let dx = 10; dx <= 100; dx += 10) await mouse("mouseMoved", r.x + dx)
    await mouse("mouseReleased", r.x + 100, 0)
    await sleep(SETTLE_MS)
    const width = await rosterWidth()
    assert.ok(Math.abs(width - 356) <= 2, `dragged to about 356px (is ${width})`)
    assert.deepEqual((await kept()).slice(start.length), [width], "one save, with the dragged width")
  })

  it("saves the width the owner sets with the divider's arrow keys", async (t) => {
    if (!chrome) return t.skip("no Chrome or Chromium found (set CHROME)")
    const start = await kept()
    const before = await rosterWidth()
    await ev(`document.querySelector('[data-slot="resizable-handle"]').focus()`)
    await page?.send("Input.dispatchKeyEvent", {
      type: "keyDown",
      key: "ArrowLeft",
      code: "ArrowLeft",
      windowsVirtualKeyCode: 37,
    })
    await page?.send("Input.dispatchKeyEvent", {
      type: "keyUp",
      key: "ArrowLeft",
      code: "ArrowLeft",
      windowsVirtualKeyCode: 37,
    })
    await sleep(SETTLE_MS)
    const width = await rosterWidth()
    assert.ok(width < before, `the key narrowed the roster (${before} to ${width})`)
    assert.deepEqual((await kept()).slice(start.length), [width])
  })
})
