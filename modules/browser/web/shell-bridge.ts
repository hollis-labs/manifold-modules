export const shellEvent = "surface:shell"

export type HelperKind = "os" | "chromium"

export interface HostDescription {
  kind: HelperKind
  platform: "macos" | "windows" | "linux"
  presentation: "overlay" | "window"
  operations: string[]
  handoff: HelperKind[]
}

export interface ShellFrame {
  x: number
  y: number
  w: number
  h: number
  visible: boolean
}

export interface TabState {
  id: string
  url: string
  title: string
  loading: boolean
  progress: number
  back: boolean
  forward: boolean
  visible: boolean
}

export interface ShellRequest {
  version: 1
  op: string
  id?: string
  args?: Record<string, unknown>
}

export interface ShellEvent {
  version: 1
  type: string
  id?: string
  data?: unknown
}

export interface ShellBridge {
  version: 1
  describe(): Promise<HostDescription>
  request(input: ShellRequest): Promise<
    | { ok: true; result: unknown }
    | {
        ok: false
        error: { code: string; message: string }
      }
  >
}

export interface ShellHost {
  bridge: ShellBridge
  description: HostDescription
}

export async function detectShell(page: Window): Promise<ShellHost | null> {
  const bridge = (page as Window & { surfaceShellBridge?: ShellBridge }).surfaceShellBridge
  if (bridge?.version !== 1 || typeof bridge.request !== "function" || typeof bridge.describe !== "function")
    return null
  const description = await bridge.describe()
  if (
    !["os", "chromium"].includes(description?.kind) ||
    !["macos", "windows", "linux"].includes(description.platform) ||
    !["overlay", "window"].includes(description.presentation) ||
    !Array.isArray(description.operations) ||
    !description.operations.includes("open") ||
    !description.operations.includes("close") ||
    (description.presentation === "overlay" && !description.operations.includes("frame")) ||
    !Array.isArray(description.handoff)
  )
    return null
  return { bridge, description }
}

export function helperPreference(
  url: string,
  defaultHelper: "auto" | HelperKind | "web",
  chromiumOrigins: string,
  chromiumFeatures: boolean,
): "auto" | HelperKind | "web" {
  const origin = httpOrigin(url)
  if (chromiumFeatures || (origin && chromiumOrigins.split(/\s*,\s*/).some((item) => httpOrigin(item) === origin))) {
    return "chromium"
  }
  return defaultHelper
}

function httpOrigin(value: string): string | undefined {
  try {
    const url = new URL(value)
    if (url.protocol === "http:" || url.protocol === "https:") return url.origin
  } catch {
    // Empty and invalid origins cannot match.
  }
}

export async function shellRequest<T>(
  host: ShellHost,
  op: string,
  id?: string,
  args?: Record<string, unknown>,
): Promise<T> {
  if (!host.description.operations.includes(op)) throw new Error(`The helper does not support ${op}`)
  const reply = await host.bridge.request({ version: 1, op, id, args })
  if (!reply.ok) throw new Error(reply.error.message)
  return reply.result as T
}
