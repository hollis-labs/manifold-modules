/** Owned by the chat window, never by a responsive composer mount. */
export function createSessionQueue(store: {
  send(text: string): Promise<boolean>
  onRunEnd(fn: (run: string) => void): () => void
}) {
  let items: { id: number; text: string }[] = []
  let nextId = 0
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

/** Multiple chat windows share one sender per session, with reference-counted ownership. */
export function createSessionRuntimeRegistry<T>(dispose: (runtime: T) => void) {
  const entries = new Map<string, { runtime: T; owners: number }>()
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
      if (--entry.owners === 0) {
        entries.delete(key)
        dispose(entry.runtime)
      }
    },
  }
}
