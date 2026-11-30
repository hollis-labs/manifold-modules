import type { QueueStorage } from "@hollis-labs/surface-chat"

/**
 * The messages typed while the agent works, owned by the session (never by a window or a
 * composer mount): they go, in order, one per run end. With `storage` they survive a reload.
 */
export function createSessionQueue(
  store: {
    send(text: string): Promise<boolean>
    onRunEnd(fn: (run: string) => void): () => void
  },
  storage?: QueueStorage,
) {
  let nextId = 0
  let items: { id: number; text: string }[] = (storage?.load() ?? []).map((text) => ({ id: nextId++, text }))
  let disposed = false
  let sending = false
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
  const emit = () => {
    storage?.save(items.map((item) => item.text))
    for (const listener of listeners) listener()
  }
  const flush = async () => {
    if (disposed || sending) return
    if (!items.length) {
      pendingRuns.clear()
      return
    }
    // A manual retry also consumes an already scheduled completion. A completion arriving
    // during the POST remains pending until that POST confirms which message was accepted.
    const pending = pendingRuns.values().next().value
    if (pending !== undefined) pendingRuns.delete(pending)
    sending = true
    let accepted = false
    const next = items[0]
    try {
      accepted = await store.send(next.text)
      if (accepted) {
        items = items.filter((item) => item.id !== next.id)
        emit()
      }
    } finally {
      sending = false
      if (accepted && pendingRuns.size) schedule()
      // Refusal needs an explicit retry or a new run-end, never an automatic retry loop.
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
    enqueue: (text: string) => {
      items = [...items, { id: nextId++, text }]
      emit()
    },
    remove: (id: number) => {
      items = items.filter((item) => item.id !== id)
      emit()
    },
    flush,
    dispose: () => {
      disposed = true
      unsubscribe()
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
    has: (key: string) => entries.has(key),
  }
}
