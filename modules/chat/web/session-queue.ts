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
  const listeners = new Set<() => void>()
  const emit = () => {
    for (const listener of listeners) listener()
  }
  const flush = async () => {
    if (disposed || sending || !items.length) return
    sending = true
    const next = items[0]
    try {
      if (await store.send(next.text)) {
        items = items.filter((item) => item.id !== next.id)
        emit()
      }
    } finally {
      sending = false
    }
  }
  const unsubscribe = store.onRunEnd((run) => {
    if (completed.has(run)) return
    completed.add(run)
    // Run-end listeners fire before the store clears its active run.
    setTimeout(() => void flush(), 0)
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
