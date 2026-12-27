import type { QueuedMessage as BaseMessage, QueueStorage } from "@hollis-labs/surface-chat"

type QueuedMessage = BaseMessage & { quick?: boolean }

/** A queued message id, unique across tabs. */
const queuedMessageId = () =>
  typeof crypto !== "undefined" && "randomUUID" in crypto
    ? crypto.randomUUID()
    : `q${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`

/** What became of a send, as the queue needs it: a boolean, or the store's outcome with its reason. */
export type QueueSendResult = boolean | { ok: boolean; reason?: string; message?: string }

/**
 * Why the queued messages are not going yet, when it is not simply that the agent is working:
 * - "elsewhere": another window (maybe another tab or browser) has the input
 * - "busy": the host is still finishing a run this page thought was over; it goes at the next run end
 * - "unreachable": the seat host is not answering
 * - "unsupported": Send now was refused: the agent cannot take a message while it works; it waits
 * - "refused": the host refused it for another reason, given in `message`
 */
export interface QueueRefusal {
  reason: "elsewhere" | "busy" | "unreachable" | "unsupported" | "refused"
  message: string
}

/** A refusal from a send's outcome; null when the message simply waits (a run is going, the page is connecting). */
function refusalOf(result: QueueSendResult): QueueRefusal | null {
  if (typeof result === "boolean" || result.ok) return null
  const message = result.message ?? ""
  switch (result.reason) {
    case "running":
    case "connecting":
    case "empty":
      return null
    case "elsewhere":
    case "watching":
      return { reason: "elsewhere", message }
    case "busy":
      return { reason: "busy", message }
    case "unreachable":
      return { reason: "unreachable", message }
    case "unsupported":
      return { reason: "unsupported", message }
    default:
      return { reason: "refused", message }
  }
}

/**
 * The messages typed while the agent works, owned by the session (never by a window or a
 * composer mount): they go, in order, one per run end. With `storage` they survive a reload,
 * and every tab of the app shows the same queue and sends each message once.
 */
export function createSessionQueue(
  store: {
    /** `id` is the queued message's, so what the page keeps with it can go with it. */
    send(text: string, quick?: boolean, id?: string): Promise<QueueSendResult>
    /** Send into the running run without stopping it ("send now"), where the host can. */
    sendNow?(text: string, id?: string): Promise<QueueSendResult>
    onRunEnd(fn: (run: string) => void): () => void
    /** Another window (maybe another tab) holds the input: let it send first. */
    inputElsewhere?(): boolean
  },
  storage?: QueueStorage,
  /** How long a tab without the input waits for the tab with it to send for a run end. */
  deferMs = 1500,
) {
  let items: QueuedMessage[] = storage?.load() ?? []
  /** Ids this tab has seen kept: one missing from storage later was sent or removed elsewhere. */
  const kept = new Set(items.map((item) => item.id))
  let disposed = false
  let sending = false
  /** The message whose send is in flight: Edit cannot take it back. */
  let inFlight: string | undefined
  /** Why the queue is held, after this tab's last send was refused; null while it simply waits. */
  let refusal: QueueRefusal | null = null
  const completed = new Set<string>()
  const pendingRuns = new Set<string>()
  let scheduled: ReturnType<typeof setTimeout> | undefined
  const schedule = () => {
    if (disposed || scheduled !== undefined) return
    // Run-end listeners fire before the store clears its active run.
    scheduled = setTimeout(() => {
      scheduled = undefined
      if (pendingRuns.size) void flush()
    }, 0)
  }
  const listeners = new Set<() => void>()
  const notify = () => {
    // Nothing left to send: nothing is held.
    if (!items.length) refusal = null
    for (const listener of listeners) listener()
  }
  const save = () => {
    if (storage?.save(items)) for (const item of items) kept.add(item.id)
  }
  const emit = () => {
    save()
    notify()
  }
  /**
   * Take in what other tabs did: drop what they sent or removed, add what they queued, keep
   * what this tab queued but could not store.
   */
  const reconcile = () => {
    const stored = storage?.load()
    if (!stored) return
    const inStore = new Set(stored.map((item) => item.id))
    const unkept = items.filter((item) => !inStore.has(item.id) && !kept.has(item.id))
    const next = [...stored, ...unkept]
    for (const item of stored) kept.add(item.id)
    const changed = next.length !== items.length || next.some((item, n) => item.id !== items[n]?.id)
    items = next
    if (unkept.length) save()
    if (changed) notify()
  }
  const unwatch = storage?.watch?.(() => {
    if (!disposed && !sending) reconcile()
  })
  const exclusive = storage?.exclusive ?? (<T>(fn: () => Promise<T>) => fn())
  /** Send one message; out of the queue when the host took it, else the reason it is held. */
  const sendOne = async (
    item: QueuedMessage,
    send: (text: string, quick?: boolean, id?: string) => Promise<QueueSendResult>,
    /** Before the queue is kept without it (a run end's claim goes first). */
    took?: () => void,
  ) => {
    inFlight = item.id
    const result = await send(item.text, item.quick, item.id).finally(() => {
      inFlight = undefined
    })
    const ok = typeof result === "boolean" ? result : result.ok
    const held = refusalOf(result)
    const changed = held?.reason !== refusal?.reason || held?.message !== refusal?.message
    refusal = held
    if (ok) {
      took?.()
      items = items.filter((i) => i.id !== item.id)
      emit()
    } else if (changed) notify()
    return ok
  }
  /**
   * Send one queued message now, into the run that is going, without stopping it (where the
   * host can). It leaves the queue once the host took it; refused, it stays with its reason.
   * Run ends are not used up: one heard meanwhile still sends the next message.
   */
  const sendNow = async (id: string): Promise<boolean> => {
    const now = store.sendNow
    if (disposed || sending || !now) return false
    sending = true
    try {
      return await exclusive(async () => {
        if (disposed) return false
        reconcile()
        const item = items.find((i) => i.id === id)
        return item && !item.quick ? sendOne(item, (text, _quick, id) => now(text, id)) : false
      })
    } finally {
      sending = false
      if (pendingRuns.size) schedule()
    }
  }
  const flush = async () => {
    if (disposed || sending) return
    sending = true
    let accepted = false
    try {
      // Every tab hears a run end. The tab holding the input sends for it; another tab waits a
      // moment, then sends only if none has (the input may be held in another browser, and
      // then the refusal says so).
      if (pendingRuns.size && store.inputElsewhere?.()) await new Promise((r) => setTimeout(r, deferMs))
      if (disposed) return
      // One tab sends at a time; the next one re-reads the queue first.
      accepted = await exclusive(async () => {
        if (disposed) return false
        reconcile()
        if (!items.length) return false
        // A manual retry also consumes an already scheduled completion. A completion arriving
        // during the POST remains pending until that POST confirms which message was accepted.
        const pending = pendingRuns.values().next().value
        if (pending !== undefined) {
          pendingRuns.delete(pending)
          // Another tab already sent for this run end.
          if (storage?.claimed?.(pending)) return false
        }
        const next = items[0]
        // Only a message the host took uses up the run end: a refused tab leaves it to another.
        return sendOne(next, store.send, () => {
          if (pending !== undefined) storage?.claim?.(pending)
        })
      })
    } finally {
      sending = false
      if (accepted && pendingRuns.size) schedule()
      // Refusal (or nothing to send) needs an explicit retry or a new run-end, never an
      // automatic retry loop.
      if (!accepted) pendingRuns.clear()
    }
  }
  const unsubscribe = store.onRunEnd((run) => {
    if (completed.has(run)) return
    completed.add(run)
    pendingRuns.add(run)
    schedule()
  })
  return {
    get: () => items,
    subscribe: (fn: () => void) => {
      listeners.add(fn)
      return () => {
        listeners.delete(fn)
      }
    },
    /** Queue a message; its id. */
    enqueue: (text: string, quick = false): string => {
      const id = queuedMessageId()
      items = [...items, { id, text, ...(quick ? { quick: true } : {}) }]
      emit()
      return id
    },
    remove: (id: string) => {
      items = items.filter((item) => item.id !== id)
      emit()
    },
    /** Take a message out of the queue to edit it: its text, or undefined when it already went. */
    take: (id: string): string | undefined => {
      if (!sending) reconcile()
      const item = items.find((i) => i.id === id)
      // Already on its way: taking it back would both send it and put it in the composer.
      if (!item || item.id === inFlight) return undefined
      items = items.filter((i) => i.id !== id)
      emit()
      return item.text
    },
    /** Why the queue is held after a refused send; null while its messages simply wait for the run to end. */
    refusal: () => refusal,
    flush,
    sendNow,
    dispose: () => {
      disposed = true
      unsubscribe()
      unwatch?.()
      clearTimeout(scheduled)
      pendingRuns.clear()
      listeners.clear()
    },
  }
}
export type SessionQueue = ReturnType<typeof createSessionQueue>

/**
 * Multiple chat windows share one sender per session, with reference-counted ownership. A
 * runtime that `keep` says still has work (a queued message) outlives its last window and
 * goes when `settle` finds it done.
 */
export function createSessionRuntimeRegistry<T>(
  dispose: (runtime: T) => void,
  keep: (runtime: T) => boolean = () => false,
) {
  const entries = new Map<string, { runtime: T; owners: number }>()
  const settle = (key: string) => {
    const entry = entries.get(key)
    if (!entry || entry.owners > 0 || keep(entry.runtime)) return
    entries.delete(key)
    dispose(entry.runtime)
  }
  return {
    acquire(key: string, create: () => T): T {
      let entry = entries.get(key)
      if (!entry) {
        entry = { runtime: create(), owners: 0 }
        entries.set(key, entry)
      }
      entry.owners++
      return entry.runtime
    },
    release(key: string) {
      const entry = entries.get(key)
      if (!entry) return
      entry.owners = Math.max(0, entry.owners - 1)
      settle(key)
    },
    /** Dispose a runtime no window holds once it has nothing left to do. */
    settle,
    // A disconnected service no longer authorizes streams, even for queued
    // sessions. Disposal leaves the durable queue in its original namespace.
    disconnect(matches: (runtime: T) => boolean) {
      for (const [key, entry] of entries) {
        if (!matches(entry.runtime)) continue
        entries.delete(key)
        dispose(entry.runtime)
      }
    },
    has: (key: string) => entries.has(key),
  }
}
