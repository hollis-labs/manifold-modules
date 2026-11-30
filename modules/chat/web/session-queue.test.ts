import assert from "node:assert/strict"
import { test } from "node:test"
import { localQueueStorage, queuedSessions } from "../../../packages/chat/src/queue-storage.ts"
import { createSessionQueue, createSessionRuntimeRegistry } from "./session-queue.ts"

const tick = () => new Promise((resolve) => setTimeout(resolve, 5))
function fixture() {
  const sent: string[] = []
  let end: (run: string) => void = () => {}
  let accepted = true
  const queue = createSessionQueue({
    send: async (text) => {
      sent.push(text)
      return accepted
    },
    onRunEnd: (fn) => {
      end = fn
      return () => {
        end = () => {}
      }
    },
  })
  return {
    queue,
    sent,
    end: (run: string) => end(run),
    reject: () => {
      accepted = false
    },
  }
}

test("queue survives composer unsubscribe/remount and drains once per completed run", async () => {
  const f = fixture()
  const unmount = f.queue.subscribe(() => {})
  f.queue.enqueue("first")
  f.queue.enqueue("second")
  unmount()
  assert.deepEqual(
    f.queue.get().map((i) => i.text),
    ["first", "second"],
  )
  const remount = f.queue.subscribe(() => {})
  f.end("run-1")
  f.end("run-1")
  await tick()
  assert.deepEqual(f.sent, ["first"])
  f.end("run-1")
  await tick()
  assert.deepEqual(f.sent, ["first"])
  f.end("run-2")
  await tick()
  assert.deepEqual(f.sent, ["first", "second"])
  assert.equal(f.queue.get().length, 0)
  remount()
  f.queue.dispose()
})

test("a rejected send keeps the message and disposal cancels scheduled sends", async () => {
  const f = fixture()
  f.reject()
  f.queue.enqueue("keep me")
  await f.queue.flush()
  assert.equal(f.queue.get()[0].text, "keep me")
  f.end("run")
  f.queue.dispose()
  await tick()
  assert.deepEqual(f.sent, ["keep me"])
})

test("independent sessions never share queued messages", async () => {
  const a = fixture(),
    b = fixture()
  a.queue.enqueue("A")
  b.queue.enqueue("B")
  a.end("one")
  await tick()
  assert.deepEqual(a.sent, ["A"])
  assert.deepEqual(b.sent, [])
  assert.equal(b.queue.get()[0].text, "B")
  a.queue.dispose()
  b.queue.dispose()
})

test("two windows acquire one sender and the last owner disposes it", async () => {
  let disposed = 0
  const registry = createSessionRuntimeRegistry<ReturnType<typeof fixture>>((f) => {
    disposed++
    f.queue.dispose()
  })
  const a = registry.acquire("session", fixture)
  const b = registry.acquire("session", fixture)
  assert.equal(a, b)
  a.queue.enqueue("once")
  registry.release("session")
  assert.equal(disposed, 0)
  b.end("run")
  b.end("run")
  await tick()
  assert.deepEqual(a.sent, ["once"])
  registry.release("session")
  assert.equal(disposed, 1)
})

function deferredFixture() {
  let finish!: (accepted: boolean) => void
  let end: (run: string) => void = () => {}
  const sent: string[] = []
  const queue = createSessionQueue({
    send: (text) => {
      sent.push(text)
      return sent.length === 1
        ? new Promise<boolean>((resolve) => {
            finish = resolve
          })
        : Promise.resolve(true)
    },
    onRunEnd: (fn) => {
      end = fn
      return () => {}
    },
  })
  queue.enqueue("first")
  queue.enqueue("second")
  return { queue, sent, end: (run: string) => end(run), finish: (accepted: boolean) => finish(accepted) }
}

test("run completion during a pending send advances after acceptance, exactly once", async () => {
  const f = deferredFixture()
  const first = f.queue.flush()
  f.end("fast-run")
  f.end("fast-run")
  await tick() // The completion timer runs while POST is still pending.
  assert.deepEqual(f.sent, ["first"])
  f.finish(true)
  await first
  await tick()
  assert.deepEqual(f.sent, ["first", "second"])
  assert.equal(f.queue.get().length, 0)
  f.end("fast-run")
  await tick()
  assert.deepEqual(f.sent, ["first", "second"])
  f.queue.dispose()
})

test("pending completion does not spin after a refused send and explicit retry remains usable", async () => {
  const f = deferredFixture()
  const first = f.queue.flush()
  f.end("completed-before-refusal")
  await tick()
  f.finish(false)
  await first
  await tick()
  f.end("completed-before-refusal")
  await tick()
  assert.deepEqual(f.sent, ["first"])
  assert.deepEqual(
    f.queue.get().map((item) => item.text),
    ["first", "second"],
  )
  await f.queue.flush()
  await tick()
  assert.deepEqual(f.sent, ["first", "first"])
  f.end("retried-run")
  await tick()
  assert.deepEqual(f.sent, ["first", "first", "second"])
  assert.equal(f.queue.get().length, 0)
  f.queue.dispose()
})

test("a refused send cancels completion work whose timer has not fired yet", async () => {
  const f = deferredFixture()
  const first = f.queue.flush()
  f.end("before-refusal")
  f.finish(false)
  await first
  await tick()
  assert.deepEqual(f.sent, ["first"])
  assert.equal(f.queue.get().length, 2)
  f.queue.dispose()
})

test("a queued message outlives the last chat window and still goes when the run ends", async () => {
  let disposed = 0
  const registry = createSessionRuntimeRegistry<ReturnType<typeof fixture>>(
    (f) => {
      disposed++
      f.queue.dispose()
    },
    (f) => f.queue.get().length > 0,
  )
  const window1 = registry.acquire("session", fixture)
  window1.queue.enqueue("typed while the agent worked")
  // Another window comes to the front: the chat view unmounts.
  registry.release("session")
  assert.equal(disposed, 0)
  assert.equal(registry.has("session"), true)
  // Back to the chat window before the run ends: the same queue, the message still there.
  const window2 = registry.acquire("session", fixture)
  assert.equal(window2, window1)
  assert.deepEqual(
    window2.queue.get().map((i) => i.text),
    ["typed while the agent worked"],
  )
  registry.release("session")
  // The run ends with no chat window open: the message goes once, then the runtime can go.
  window1.end("run")
  await tick()
  assert.deepEqual(window1.sent, ["typed while the agent worked"])
  registry.settle("session")
  assert.equal(disposed, 1)
  assert.equal(registry.has("session"), false)
})

function memoryStorage() {
  const m = new Map<string, string>()
  return {
    get length() {
      return m.size
    },
    key: (i: number) => [...m.keys()][i] ?? null,
    getItem: (k: string) => m.get(k) ?? null,
    setItem: (k: string, v: string) => void m.set(k, v),
    removeItem: (k: string) => void m.delete(k),
    map: m,
  }
}

test("a queue kept in storage comes back after a reload and is cleared once sent", async () => {
  const ls = memoryStorage()
  const at = { base: "/api/m/chat/h/chat/v1", session: "seat-1", historyRuns: 13 }
  let end: (run: string) => void = () => {}
  const sent: string[] = []
  const store = {
    send: async (text: string) => {
      sent.push(text)
      return true
    },
    onRunEnd: (fn: (run: string) => void) => {
      end = fn
      return () => {}
    },
  }
  const before = createSessionQueue(store, localQueueStorage(at, ls))
  before.enqueue("one")
  before.enqueue("two")
  before.dispose()
  assert.deepEqual(queuedSessions(ls), [at])
  // The page reloads: a new queue for the same session reads what was kept.
  const after = createSessionQueue(store, localQueueStorage(at, ls))
  assert.deepEqual(
    after.get().map((i) => i.text),
    ["one", "two"],
  )
  await after.flush()
  end("run")
  await tick()
  assert.deepEqual(sent, ["one", "two"])
  assert.equal(ls.map.size, 0)
  assert.deepEqual(queuedSessions(ls), [])
  after.dispose()
})

/** One host that takes a turn only while no run is going, and tabs that share one storage. */
function twoTabs(locks?: { request<T>(name: string, fn: () => Promise<T>): Promise<T> }) {
  const ls = memoryStorage()
  const at = { base: "/b", session: "s", historyRuns: 1 }
  const accepted: string[] = []
  const attempts: string[] = []
  let running = false
  const ends = new Set<(run: string) => void>()
  const watchers = new Set<() => void>()
  const tab = (name: string) => {
    const kept = localQueueStorage(at, ls, locks)
    const storage = {
      ...kept,
      // localStorage tells the other tabs, never the one that wrote.
      save: (items: { id: string; text: string }[]) => {
        const ok = kept.save(items)
        for (const w of watchers) if (w !== watch) w()
        return ok
      },
      watch: (fn: () => void) => {
        watch = fn
        watchers.add(fn)
        return () => watchers.delete(fn)
      },
    }
    let watch: () => void = () => {}
    const queue = createSessionQueue(
      {
        send: async (text) => {
          attempts.push(`${name}:${text}`)
          await tick()
          if (running) return false // 409: a run is going (the other tab's turn)
          running = true
          accepted.push(`${name}:${text}`)
          return true
        },
        onRunEnd: (fn) => {
          ends.add(fn)
          return () => ends.delete(fn)
        },
      },
      storage,
    )
    return queue
  }
  const endRun = (run: string) => {
    running = false
    for (const fn of ends) fn(run)
  }
  return { tab, endRun, accepted, attempts, ls }
}

for (const locked of [true, false]) {
  test(`two tabs show one queue and send each message once (${locked ? "with" : "without"} Web Locks)`, async () => {
    let chain = Promise.resolve<unknown>(undefined)
    const locks = {
      request: <T>(_: string, fn: () => Promise<T>) => {
        const run = chain.then(fn)
        chain = run.catch(() => undefined)
        return run
      },
    }
    const t = twoTabs(locked ? locks : undefined)
    const a = t.tab("A")
    a.enqueue("first")
    const b = t.tab("B") // B loads after A queued: it reads the kept queue
    assert.deepEqual(
      b.get().map((i) => i.text),
      ["first"],
    )
    a.enqueue("second")
    assert.deepEqual(
      b.get().map((i) => i.text),
      ["first", "second"],
    )
    t.endRun("run-1")
    await tick()
    await tick()
    t.endRun("run-2")
    await tick()
    await tick()
    t.endRun("run-3")
    await tick()
    await tick()
    t.endRun("run-4")
    await tick()
    await tick()
    assert.deepEqual(
      t.accepted.map((s) => s.slice(2)),
      ["first", "second"],
    )
    // With Web Locks, the tab that waited sees the run end already used and never tries a turn
    // the host would refuse. Without them, both may try; the host takes one.
    if (locked) assert.equal(t.attempts.length, 2, t.attempts.join(","))
    assert.equal(a.get().length, 0)
    assert.equal(b.get().length, 0)
    assert.equal(t.ls.map.size, 0)
    a.dispose()
    b.dispose()
  })
}

test("a message that could not be stored is kept in the page, not dropped by another tab's queue", async () => {
  const full = {
    ...memoryStorage(),
    setItem: () => {
      throw new Error("QuotaExceededError")
    },
  }
  const sent: string[] = []
  const q = createSessionQueue(
    {
      send: async (text) => {
        sent.push(text)
        return true
      },
      onRunEnd: () => () => {},
    },
    localQueueStorage({ base: "/b", session: "s", historyRuns: 1 }, full),
  )
  q.enqueue("only in memory")
  assert.equal(q.get().length, 1)
  await q.flush()
  assert.deepEqual(sent, ["only in memory"])
  q.dispose()
})

test("with the input held by one tab, a quick reply's run end still sends the next message, once", async () => {
  // The host gives the input to the tab whose turn it took, refuses other tabs (403) and a turn
  // while a run goes (409), and the reply's run ends just after the POST is answered.
  const ls = memoryStorage()
  const at = { base: "/b", session: "s", historyRuns: 1 }
  let chain = Promise.resolve<unknown>(undefined)
  const locks = {
    request: <T>(_: string, fn: () => Promise<T>) => {
      const run = chain.then(fn)
      chain = run.catch(() => undefined)
      return run
    },
  }
  let holder = ""
  let running = false
  let runs = 0
  const accepted: string[] = []
  const attempts: string[] = []
  const ends = new Set<(run: string) => void>()
  const endRun = () => {
    running = false
    const run = `run-${runs++}`
    // The other tab hears it first.
    for (const fn of [...ends].reverse()) fn(run)
  }
  const watchers = new Map<string, () => void>()
  const tab = (name: string) =>
    createSessionQueue(
      {
        send: async (text) => {
          attempts.push(`${name}:${text}`)
          await tick()
          if ((holder && holder !== name) || running) return false
          holder = name
          running = true
          accepted.push(text)
          setTimeout(endRun, 15) // the reply ends its run just after the POST is answered
          await tick()
          return true
        },
        onRunEnd: (fn) => {
          ends.add(fn)
          return () => ends.delete(fn)
        },
        inputElsewhere: () => !!holder && holder !== name,
      },
      {
        ...localQueueStorage(at, ls, locks),
        save: (items) => {
          const ok = localQueueStorage(at, ls, locks).save(items)
          for (const [other, fn] of watchers) if (other !== name) fn()
          return ok
        },
        watch: (fn) => {
          watchers.set(name, fn)
          return () => watchers.delete(name)
        },
      },
      20,
    )
  const a = tab("A")
  a.enqueue("first")
  const b = tab("B")
  a.enqueue("second")
  holder = "A" // tab A typed last
  running = true
  endRun()
  await new Promise((r) => setTimeout(r, 300))
  assert.deepEqual(accepted, ["first", "second"])
  assert.equal(a.get().length, 0)
  assert.equal(b.get().length, 0)
  assert.deepEqual(attempts, ["A:first", "A:second"])
  a.dispose()
  b.dispose()
})
