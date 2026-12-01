/**
 * Reusable Object Actions registry & hooks (P6, P11).
 *
 * Any referenceable object in Surface (a cited record, workstream, task, note, draft, file,
 * design job, registry record, or URL) exposes the shared action menu with:
 * - Fixed group order: Open, Copy, Share, Organize, Save, custom (the kind's own), danger last.
 * - Four Copy actions with fixed meanings: Copy (readable content), Copy raw (stored record),
 *   Copy link (in-app deep link), Copy id (reference as written).
 * - Quick row of up to three icon actions beside the menu trigger.
 * - Stored Pins and Bookmarks (persisted in surface.objects_pinned / surface.objects_bookmarks).
 */
import { useSyncExternalStore } from "react"
import { agentSession } from "../agent"
import { citeConfig } from "../cite/store"
import { desk } from "../desk/store"
import { addMark } from "./marks"
import { call, getSetting, onEvent, setSetting } from "./runtime"

export interface ObjectRef {
  /** Cite or module kind, e.g. "ops.workstream", "torque.task", "notes.note", "files.file". */
  kind: string
  /** Canonical identifier within the kind (or full ref). */
  id: string
  /** Human-readable title when known. */
  title?: string
  /** Optional subtitle or summary. */
  subtitle?: string
  /** Optional external or raw download URL. */
  url?: string
  /** Optional text/markdown body for export or forwarding. */
  body?: string
  /** Where the original bytes are, for a file: what Download gets. Absent: no Download. */
  download?: string
  /** Optional file place & path when backed by Files. */
  place?: string
  path?: string
  /** Arbitrary metadata for module callbacks. */
  meta?: Record<string, unknown>
}

export type ObjectActionGroup =
  | "open"
  | "copy"
  | "share"
  | "context"
  | "organize"
  | "save"
  | "send"
  | "download"
  | "custom"
  | "danger"

export type CanonicalActionGroup = "open" | "copy" | "share" | "organize" | "save" | "custom" | "danger"

export function normalizeActionGroup(group?: ObjectActionGroup, danger?: boolean): CanonicalActionGroup {
  if (danger || group === "danger") return "danger"
  switch (group) {
    case "open":
      return "open"
    case "copy":
      return "copy"
    case "share":
    case "context":
      return "share"
    case "organize":
      return "organize"
    case "save":
    case "send":
    case "download":
      return "save"
    default:
      return "custom"
  }
}

export interface ObjectActionContext {
  /** Send a prompt to the embedded agent and open the agent panel. */
  askAgent: (prompt: string) => Promise<void>
  /** Open a desk view. */
  openView: typeof desk.open
  /** Run a desk command. */
  runCommand: typeof desk.run
  /** Show a transient status toast/feedback message. */
  notify: (message: string) => void
}

export interface ObjectActionDef {
  id: string
  label: string
  icon?: string
  group?: ObjectActionGroup
  shortcut?: string
  /** Lower numbers appear first within their group. Default: 50. */
  order?: number
  /** Show in the quick icon action row beside the menu button (at most 3 shown). */
  quick?: boolean
  /** Mark as a destructive action (placed in the final group and styled destructive). */
  danger?: boolean
  /** Toggle check state (for Pin / Bookmark). */
  checked?: boolean
  /** Submenu items when an action expands into destinations (e.g. "Save as"). */
  children?: {
    id: string
    label: string
    icon?: string
    when?: (obj: ObjectRef) => boolean
    run: (obj: ObjectRef, ctx: ObjectActionContext) => void | Promise<void>
  }[]
  /** Predicate to control whether the action applies to `obj`. */
  when?: (obj: ObjectRef) => boolean
  /** Callback invoked when the action is triggered. */
  run?: (obj: ObjectRef, ctx: ObjectActionContext) => void | Promise<void>
}

export interface SavedObjectItem {
  ref: string
  kind: string
  id: string
  title: string
  subtitle?: string
  savedAt: string
}

const PINNED_SETTING_KEY = "surface.objects_pinned"
const BOOKMARKS_SETTING_KEY = "surface.objects_bookmarks"
const LEGACY_PINNED_KEY = "surface.objects.pinned"
const LEGACY_BOOKMARKS_KEY = "surface.objects.bookmarks"

const customActions = new Map<string, ObjectActionDef>()
let version = 0
const listeners = new Set<() => void>()

function emit() {
  version++
  for (const fn of listeners) fn()
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

let eventsBound = false
function ensureEvents() {
  if (eventsBound) return
  eventsBound = true
  try {
    onEvent("config.changed", () => emit())
  } catch {
    // Standalone / test environment without runtime bus
  }
}

/** Format an ObjectRef into its canonical reference string (`kind:id` or raw id if already prefixed). */
export function formatObjectRef(obj: ObjectRef): string {
  if (obj.kind === "url") return obj.url || obj.id
  if (obj.id.includes("://") || obj.id.startsWith(`${obj.kind}:`)) return obj.id
  const prefixMap: Record<string, string> = {
    "ops.workstream": "ops:",
    "torque.task": "",
    "torque.epic": "",
    "torque.plan": "",
    "torque.project": "",
    "torque.sprint": "",
    "registry.record": "registry:",
    "work.item": "work:",
    "notes.note": "notes:",
    "drafts.draft": "drafts:",
    "design.job": "design:",
    "align.proposal": "align:",
    "align.droppad": "droppad:",
    "tracker.list": "tracker:",
    "tracker.item": "tracker.item:",
  }
  const prefix = prefixMap[obj.kind] ?? `${obj.kind}:`
  return `${prefix}${obj.id}`
}

function parseSavedList(raw: unknown): SavedObjectItem[] | null {
  if (Array.isArray(raw)) return raw as SavedObjectItem[]
  if (typeof raw === "string" && raw.trim().startsWith("[")) {
    try {
      const parsed = JSON.parse(raw)
      return Array.isArray(parsed) ? (parsed as SavedObjectItem[]) : null
    } catch {
      return null
    }
  }
  return null
}

function readList(settingKey: string, legacyKey: string): SavedObjectItem[] {
  ensureEvents()
  try {
    const fromSetting = parseSavedList(getSetting(settingKey))
    if (fromSetting) return fromSetting
    const fromLegacySetting = parseSavedList(getSetting(legacyKey))
    if (fromLegacySetting) return fromLegacySetting
    if (typeof localStorage !== "undefined") {
      const raw = localStorage.getItem(settingKey) ?? localStorage.getItem(legacyKey)
      const parsed = parseSavedList(raw)
      if (parsed) return parsed
    }
  } catch {}
  return []
}

function writeList(settingKey: string, legacyKey: string, items: SavedObjectItem[]) {
  const serialized = JSON.stringify(items)
  try {
    if (typeof localStorage !== "undefined") {
      localStorage.setItem(settingKey, serialized)
      localStorage.setItem(legacyKey, serialized)
    }
    void setSetting(settingKey, serialized).catch(() => {})
  } catch {
    // Private browsing fallback
  }
  emit()
}

export function isObjectPinned(obj: ObjectRef): boolean {
  const ref = formatObjectRef(obj)
  return readList(PINNED_SETTING_KEY, LEGACY_PINNED_KEY).some((i) => i.ref === ref)
}

export function isObjectBookmarked(obj: ObjectRef): boolean {
  const ref = formatObjectRef(obj)
  return readList(BOOKMARKS_SETTING_KEY, LEGACY_BOOKMARKS_KEY).some((i) => i.ref === ref)
}

export function toggleObjectPin(obj: ObjectRef): boolean {
  const ref = formatObjectRef(obj)
  const list = readList(PINNED_SETTING_KEY, LEGACY_PINNED_KEY)
  const exists = list.some((i) => i.ref === ref)
  const next = exists
    ? list.filter((i) => i.ref !== ref)
    : [
        {
          ref,
          kind: obj.kind,
          id: obj.id,
          title: obj.title || obj.id,
          subtitle: obj.subtitle,
          savedAt: new Date().toISOString(),
        },
        ...list,
      ]
  writeList(PINNED_SETTING_KEY, LEGACY_PINNED_KEY, next)
  return !exists
}

export function toggleObjectBookmark(obj: ObjectRef): boolean {
  const ref = formatObjectRef(obj)
  const list = readList(BOOKMARKS_SETTING_KEY, LEGACY_BOOKMARKS_KEY)
  const exists = list.some((i) => i.ref === ref)
  const next = exists
    ? list.filter((i) => i.ref !== ref)
    : [
        {
          ref,
          kind: obj.kind,
          id: obj.id,
          title: obj.title || obj.id,
          subtitle: obj.subtitle,
          savedAt: new Date().toISOString(),
        },
        ...list,
      ]
  writeList(BOOKMARKS_SETTING_KEY, LEGACY_BOOKMARKS_KEY, next)
  return !exists
}

export function listPinnedObjects(): SavedObjectItem[] {
  return readList(PINNED_SETTING_KEY, LEGACY_PINNED_KEY)
}

export function listBookmarkedObjects(): SavedObjectItem[] {
  return readList(BOOKMARKS_SETTING_KEY, LEGACY_BOOKMARKS_KEY)
}

const savedSnapshotCache = { at: -1, pinned: [] as SavedObjectItem[], bookmarks: [] as SavedObjectItem[] }
export function useSavedObjects(): { pinned: SavedObjectItem[]; bookmarks: SavedObjectItem[] } {
  return useSyncExternalStore(subscribe, () => {
    if (savedSnapshotCache.at !== version) {
      savedSnapshotCache.at = version
      savedSnapshotCache.pinned = listPinnedObjects()
      savedSnapshotCache.bookmarks = listBookmarkedObjects()
    }
    return savedSnapshotCache
  })
}

// ---------- In-app Mark / Note dialog request hook (replaces window.prompt) ----------
export interface MarkPromptRequest {
  obj: ObjectRef
  ref: string
  onSaved: () => void
}
let activeMarkPrompt: MarkPromptRequest | null = null
const markPromptListeners = new Set<() => void>()

export function requestMarkPrompt(req: MarkPromptRequest | null) {
  activeMarkPrompt = req
  for (const fn of markPromptListeners) fn()
}

export function useMarkPrompt(): MarkPromptRequest | null {
  return useSyncExternalStore(
    (fn) => {
      markPromptListeners.add(fn)
      return () => markPromptListeners.delete(fn)
    },
    () => activeMarkPrompt,
  )
}

export async function submitObjectMark(ref: string, body: string): Promise<void> {
  await addMark({ ref, body: body.trim() })
}

/**
 * Register a custom object action from a module or plugin.
 * Returns an unregister callback.
 */
export function registerObjectAction(action: ObjectActionDef): () => void {
  customActions.set(action.id, action)
  emit()
  return () => {
    if (customActions.delete(action.id)) emit()
  }
}

/** Where an object's original bytes are, if it has any: a file in Files, or a file's own link. */
export function originalBytes(obj: ObjectRef): string | undefined {
  if (obj.download) return obj.download
  if (obj.place && obj.path)
    return `/api/m/files/raw?place=${encodeURIComponent(obj.place)}&path=${encodeURIComponent(obj.path)}&download=1`
  return undefined
}

/** Download: the original bytes, never a rendering of them. */
function downloadObject(obj: ObjectRef) {
  const href = originalBytes(obj)
  if (!href) return
  const a = document.createElement("a")
  a.href = href
  a.download = (obj.path ?? obj.title ?? obj.id).split("/").pop() || obj.id
  a.rel = "noopener"
  a.click()
}

/** Export: what is shown of the object, as a Markdown file. Not the original bytes. */
function exportObject(obj: ObjectRef) {
  const content =
    obj.body ||
    `# ${obj.title || obj.id}\n\nReference: ${formatObjectRef(obj)}\nKind: ${obj.kind}\nID: ${obj.id}\n${obj.subtitle ? `Summary: ${obj.subtitle}\n` : ""}`
  const blob = new Blob([content], { type: "text/markdown;charset=utf-8" })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  const safeName =
    (obj.title || obj.id)
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .slice(0, 60) || "object"
  a.href = url
  a.download = `${safeName}.md`
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** A reference to a file (a path, or an artifact): its id is a reference, not its contents. */
const isFileRef = (obj: ObjectRef) => obj.kind === "path" || obj.kind === "artifact" || obj.kind === "files.file"

/** Built-in default actions available on every referenceable object. */
function builtinActions(obj: ObjectRef): ObjectActionDef[] {
  const ref = formatObjectRef(obj)
  const pinned = isObjectPinned(obj)
  const bookmarked = isObjectBookmarked(obj)

  return [
    // ---- Group 1: Open ----
    {
      id: "builtin.open-new-window",
      label: "Open in new window",
      icon: "external-link",
      group: "open",
      order: 20,
      run: async (_, ctx) => {
        if (obj.url && (obj.kind === "url" || obj.kind.startsWith("forge."))) {
          window.open(obj.url, "_blank", "noopener")
          ctx.notify("Opened in new tab")
          return
        }
        await desk.open("surface.cite", {
          key: `${obj.kind}:${obj.id}:${Date.now()}`,
          title: obj.title || ref,
          args: { kind: obj.kind, id: obj.id },
        })
        ctx.notify(`Opened ${ref} in new window`)
      },
    },

    // ---- Group 2: Copy (4 fixed meanings: Copy, Copy raw, Copy link, Copy id) ----
    {
      id: "builtin.copy-content",
      label: isFileRef(obj) ? "Copy text" : "Copy",
      icon: "file-text",
      group: "copy",
      order: 10,
      run: async (_, ctx) => {
        const readable =
          obj.body?.trim() ||
          [obj.title, obj.subtitle, obj.url || ref]
            .map((s) => s?.trim())
            .filter(Boolean)
            .join("\n")
        await copyText(readable || ref)
        ctx.notify("Copied content")
      },
    },
    {
      id: "builtin.copy-raw",
      label: "Copy raw",
      icon: "braces",
      group: "copy",
      order: 20,
      run: async (_, ctx) => {
        let rawText = ""
        try {
          const rec = await call<Record<string, unknown>>(
            "GET",
            `/api/cite/record?kind=${encodeURIComponent(obj.kind)}&id=${encodeURIComponent(obj.id)}`,
          )
          rawText =
            typeof rec.body === "string" && rec.body.trim().startsWith("{") ? rec.body : JSON.stringify(rec, null, 2)
        } catch {
          rawText = JSON.stringify(obj, null, 2)
        }
        await copyText(rawText)
        ctx.notify("Copied raw record")
      },
    },
    {
      id: "builtin.copy-link",
      label: "Copy link",
      icon: "link",
      group: "copy",
      order: 30,
      run: async (_, ctx) => {
        const link =
          obj.url && /^https?:\/\//i.test(obj.url)
            ? obj.url
            : typeof window !== "undefined"
              ? `${window.location.origin}/?cite=${encodeURIComponent(ref)}`
              : `tach:${obj.kind}/${obj.id}`
        await copyText(link)
        ctx.notify("Copied link")
      },
    },
    {
      id: "builtin.copy-ref",
      // For a file the id is its reference (machine, path and cited lines), not the file.
      label: isFileRef(obj) ? "Copy reference" : "Copy id",
      icon: "copy",
      group: "copy",
      order: 40,
      quick: true,
      run: async (_, ctx) => {
        await copyText(ref)
        ctx.notify(`Copied ${ref}`)
      },
    },

    // ---- Group 3: Share ----
    {
      id: "builtin.add-to-context",
      label: "Add to agent context",
      icon: "sparkles",
      group: "share",
      order: 10,
      quick: true,
      run: async (_, ctx) => {
        await attachAgentContext([{ ref, title: obj.title || obj.id }])
        ctx.notify(`Added ${ref} to agent context`)
      },
    },
    {
      id: "builtin.send-droppad",
      label: "Send to Drop Pad",
      icon: "folder-input",
      group: "share",
      order: 15,
      quick: true,
      run: async (_, ctx) => {
        if (typeof window !== "undefined") {
          window.dispatchEvent(
            new CustomEvent("surface:droppad-add", {
              detail: {
                kind: obj.kind === "files.file" || obj.kind === "path" ? "file" : "ref",
                ref_or_path: obj.path || ref,
                label: obj.title || obj.id,
              },
            }),
          )
        }
        ctx.notify(`Added ${obj.title || ref} to Drop Pad`)
      },
    },
    {
      id: "builtin.forward",
      label: "Forward to agent…",
      icon: "forward",
      group: "share",
      order: 20,
      children: [
        {
          id: "forward.agent",
          label: "Send to Agent chat",
          icon: "bot",
          run: async (_, ctx) => {
            await ctx.askAgent(`Look at ${ref}${obj.title ? ` (“${obj.title}”)` : ""}:`)
          },
        },
        {
          id: "forward.request-status",
          label: "Request status update",
          icon: "radar",
          when: (o) => o.kind.startsWith("ops.") || o.kind.startsWith("torque.") || o.kind.startsWith("work."),
          run: async (_, ctx) => {
            await ctx.askAgent(
              `Request a current status check on ${ref}${obj.title ? ` (“${obj.title}”)` : ""} — summarize active tasks, blockers, and recent progress.`,
            )
          },
        },
      ],
    },

    // ---- Group 4: Organize ----
    {
      id: "builtin.pin",
      label: pinned ? "Pinned" : "Pin",
      icon: "pin",
      group: "organize",
      order: 10,
      checked: pinned,
      run: (_, ctx) => {
        const nowPinned = toggleObjectPin(obj)
        ctx.notify(nowPinned ? `Pinned ${ref}` : `Unpinned ${ref}`)
      },
    },
    {
      id: "builtin.bookmark",
      label: bookmarked ? "Bookmarked" : "Bookmark",
      icon: "bookmark",
      group: "organize",
      order: 20,
      checked: bookmarked,
      run: (_, ctx) => {
        const nowBookmarked = toggleObjectBookmark(obj)
        ctx.notify(nowBookmarked ? `Bookmarked ${ref}` : `Removed bookmark`)
      },
    },
    {
      id: "builtin.mark",
      label: "Add note…",
      icon: "message-square-quote",
      group: "organize",
      order: 30,
      run: (_, ctx) => {
        requestMarkPrompt({
          obj,
          ref,
          onSaved: () => ctx.notify("Note saved to Marks"),
        })
      },
    },

    // ---- Group 5: Save ----
    {
      id: "builtin.send-to",
      label: "Save as…",
      icon: "send",
      group: "save",
      order: 10,
      children: [
        {
          id: "send.scratch",
          label: "Append to Scratchpad",
          icon: "sticky-note",
          run: async (_, ctx) => {
            const snippet = `\n- **${obj.title || ref}** (\`${ref}\`)${obj.subtitle ? ` — ${obj.subtitle}` : ""}\n`
            await call<{ text?: string }>("GET", "/api/m/scratch/pad").then((cur) =>
              call("PUT", "/api/m/scratch/pad", { text: `${(cur.text ?? "").replace(/\s+$/, "")}\n${snippet}` }),
            )
            void desk.open("scratch")
            ctx.notify("Sent to Scratchpad")
          },
        },
        {
          id: "send.frag",
          label: "Send to Frag Capture",
          icon: "zap",
          run: async (_, ctx) => {
            const line = `${obj.title ? `${obj.title} — ` : ""}${ref}${obj.subtitle ? `\n${obj.subtitle}` : ""}`
            await call("PUT", "/api/m/frag/draft", { content: line, tags: obj.kind.split(".")[0] })
            void desk.open("frag")
            ctx.notify("Sent to Frag Capture")
          },
        },
        {
          id: "send.notes",
          label: "Save as Note",
          icon: "notebook-pen",
          run: async (_, ctx) => {
            const title = obj.title || obj.id
            await desk.run("notes.new", {
              title,
              text: `# ${title}\n\nSource: ${ref}\n\n${obj.body || obj.subtitle || ""}\n`,
            })
            ctx.notify("Saved as Note")
          },
        },
        {
          id: "send.drafts",
          label: "Create Draft from object",
          icon: "file-pen",
          run: async (_, ctx) => {
            const title = obj.title || obj.id
            await desk.run("drafts.new", {
              title,
              body: `# ${title}\n\nReference: ${ref}\n\n${obj.body || obj.subtitle || ""}\n`,
            })
            ctx.notify("Created Draft")
          },
        },
      ],
    },
    {
      id: "builtin.download",
      label: "Download",
      icon: "download",
      group: "save",
      order: 20,
      // Only what has original bytes: a file. Anything else is exported, not downloaded.
      when: (o) => Boolean(originalBytes(o)),
      run: (_, ctx) => {
        downloadObject(obj)
        ctx.notify("Downloading the file")
      },
    },
    {
      id: "builtin.export",
      label: "Export as Markdown",
      icon: "file-down",
      group: "save",
      order: 25,
      run: (_, ctx) => {
        exportObject(obj)
        ctx.notify("Exported as Markdown")
      },
    },
    {
      id: "builtin.publish",
      label: "Publish to artifacts…",
      icon: "upload",
      group: "save",
      order: 30,
      // A file Files reads (here or on a remote place), when the app can publish.
      when: (o) =>
        Boolean(o.place && o.path) &&
        Boolean(citeConfig().artifacts_url) &&
        Boolean(getSetting("surface.artifacts_token_file")),
      run: () => requestPublish({ obj }),
    },
  ]
}

// ---- Publish to artifacts: the dialog that says exactly what is sent where, then sends it ----

export interface PublishRequest {
  obj: ObjectRef
}

let publishReq: PublishRequest | null = null
const publishListeners = new Set<() => void>()

export function requestPublish(req: PublishRequest | null) {
  publishReq = req
  for (const fn of publishListeners) fn()
}

export function usePublishRequest(): PublishRequest | null {
  return useSyncExternalStore(
    (fn) => {
      publishListeners.add(fn)
      return () => publishListeners.delete(fn)
    },
    () => publishReq,
  )
}

/** What a publish would send and where (files.publish's dry run), and where it went. */
export interface PublishPlan {
  source: string
  machine?: string
  path: string
  filename: string
  size: number
  service: string
  seat: string
  slug: string
  artifact: string
  published?: { id: string; version: number; url: string; latest_url?: string; size?: number }
}

export async function planPublish(obj: ObjectRef, run: boolean): Promise<PublishPlan> {
  const out = await call<{ result: PublishPlan }>("POST", "/api/commands/files.publish", {
    args: { place: obj.place, path: obj.path, dry_run: !run },
  })
  return out.result
}

/** Resolve all applicable actions (built-in + module-registered) for `obj`, sorted by group and order. */
export function getObjectActions(obj: ObjectRef): ObjectActionDef[] {
  const all = [...builtinActions(obj), ...customActions.values()]
  return all.filter((a) => (a.when ? a.when(obj) : true)).sort((a, b) => (a.order ?? 50) - (b.order ?? 50))
}

/** Reactive hook returning the actions for `obj`, updating whenever actions or pin/bookmark states change. */
export function useObjectActions(obj: ObjectRef): ObjectActionDef[] {
  useSyncExternalStore(subscribe, () => version)
  return getObjectActions(obj)
}

export function createObjectActionContext(notify: (msg: string) => void = () => {}): ObjectActionContext {
  return {
    askAgent: async (prompt: string) => {
      void desk.run("agent.toggle", { open: true })
      await agentSession().send(prompt)
    },
    openView: desk.open,
    runCommand: desk.run,
    notify,
  }
}

async function copyText(text: string): Promise<void> {
  if (!navigator.clipboard) throw new Error("Clipboard is unavailable.")
  await navigator.clipboard.writeText(text)
}

/** Open the receiving composer and wait for it to accept each reference. */
export async function attachAgentContext(items: { ref: string; title?: string }[]): Promise<void> {
  await desk.run("agent.toggle", { open: true })
  for (const item of items) {
    let accepted = false
    for (let attempt = 0; attempt < 20 && !accepted; attempt++) {
      const event = new CustomEvent("surface:add-to-context", { detail: item, cancelable: true })
      window.dispatchEvent(event)
      accepted = event.defaultPrevented
      if (!accepted) await new Promise((resolve) => setTimeout(resolve, 50))
    }
    if (!accepted) throw new Error("The agent composer did not accept the reference. Open it and try again.")
  }
}
