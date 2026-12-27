import assert from "node:assert/strict"
import { test } from "node:test"
import {
  type ConversationApi,
  createConversationStore,
  HostError,
  localQueueStorage,
  queuedSessions,
  type StreamEvent,
} from "@hollis-labs/surface-chat"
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

/** A queue whose sends answer what the test says, as the conversation store's trySend does. */
function reasonFixture() {
  const sent: string[] = []
  let end: (run: string) => void = () => {}
  let answer: { ok: boolean; reason?: string; message?: string } = { ok: true }
  let told = 0
  const queue = createSessionQueue({
    send: async (text) => {
      sent.push(text)
      return answer
    },
    onRunEnd: (fn) => {
      end = fn
      return () => {
        end = () => {}
      }
    },
  })
  queue.subscribe(() => told++)
  return {
    queue,
    sent,
    told: () => told,
    end: (run: string) => end(run),
    answer: (a: typeof answer) => {
      answer = a
    },
  }
}

test("a refused send says why, and a message that only waits for the run says nothing more", async () => {
  const f = reasonFixture()
  f.queue.enqueue("hello")
  const cases: [Record<string, string>, unknown][] = [
    [{ reason: "running" }, null],
    [{ reason: "connecting" }, null],
    [
      { reason: "elsewhere", message: "m" },
      { reason: "elsewhere", message: "m" },
    ],
    [
      { reason: "watching", message: "m" },
      { reason: "elsewhere", message: "m" },
    ],
    [
      { reason: "busy", message: "a run is going" },
      { reason: "busy", message: "a run is going" },
    ],
    [
      { reason: "unreachable", message: "" },
      { reason: "unreachable", message: "" },
    ],
    [
      { reason: "refused", message: "too long" },
      { reason: "refused", message: "too long" },
    ],
  ]
  for (const [outcome, refusal] of cases) {
    f.answer({ ok: false, ...outcome })
    const before = f.told()
    await f.queue.flush()
    assert.deepEqual(f.queue.refusal(), refusal, outcome.reason)
    if (refusal) assert.ok(f.told() > before || f.queue.refusal() !== null, "the composer is told")
    assert.deepEqual(
      f.queue.get().map((i) => i.text),
      ["hello"],
      `${outcome.reason}: the message stays queued`,
    )
  }
  // Retry, and it goes: nothing is held any more.
  f.answer({ ok: true })
  await f.queue.flush()
  assert.equal(f.queue.refusal(), null)
  assert.equal(f.queue.get().length, 0)
  f.queue.dispose()
})

test("a host still finishing a run: the message goes by itself at the next run end", async () => {
  const f = reasonFixture()
  f.queue.enqueue("after the hidden run")
  f.answer({ ok: false, reason: "busy", message: "a run is going" })
  await f.queue.flush()
  assert.equal(f.queue.refusal()?.reason, "busy")
  f.answer({ ok: true })
  f.end("the run the page did not see")
  await tick()
  assert.deepEqual(f.sent, ["after the hidden run", "after the hidden run"])
  assert.equal(f.queue.get().length, 0)
  assert.equal(f.queue.refusal(), null)
  f.queue.dispose()
})

test("Edit takes a message out of the queue without sending it; removing the last clears a refusal", async () => {
  const f = reasonFixture()
  f.queue.enqueue("first")
  f.queue.enqueue("second")
  const [first, second] = f.queue.get()
  assert.equal(f.queue.take(first.id), "first")
  assert.equal(f.queue.take(first.id), undefined, "already taken")
  assert.deepEqual(
    f.queue.get().map((i) => i.text),
    ["second"],
  )
  assert.deepEqual(f.sent, [], "Edit sends nothing")
  f.answer({ ok: false, reason: "unreachable", message: "" })
  await f.queue.flush()
  assert.equal(f.queue.refusal()?.reason, "unreachable")
  f.queue.remove(second.id)
  assert.equal(f.queue.refusal(), null, "nothing queued, nothing held")
  f.queue.dispose()
})

test("Edit in one tab takes the message out of every tab's queue", async () => {
  const ls = memoryStorage()
  const at = { base: "/b", session: "s", historyRuns: 1 }
  const store = { send: async () => true, onRunEnd: () => () => {} }
  const a = createSessionQueue(store, localQueueStorage(at, ls))
  a.enqueue("edit me")
  const b = createSessionQueue(store, localQueueStorage(at, ls))
  assert.equal(b.get().length, 1)
  assert.equal(b.take(b.get()[0].id), "edit me")
  // Tab A hears of it before it would send.
  await a.flush()
  assert.equal(a.get().length, 0)
  a.dispose()
  b.dispose()
})

test("Send, then Enter on a second message at once: the second waits for the first's run and is never refused", async () => {
  // The real store on a wire that answers 202 before the run's first event, as a host may.
  let onEvent: (ev: StreamEvent) => void = () => {}
  let seq = 0
  const submitted: string[] = []
  let runs = 0
  let active = ""
  const api = {
    open: async () => ({ conversation_id: "c1", head: 0 }),
    attach: async () => ({ attachment_id: "a1", head: 0 }),
    detach: async () => undefined,
    follow: (_i: string, _a: string, _s: unknown, fn: (ev: StreamEvent) => void, signal: AbortSignal) => {
      onEvent = fn
      return new Promise<void>((done) => signal.addEventListener("abort", () => done()))
    },
    submit: async (_id: string, turn: { text: string }) => {
      submitted.push(turn.text)
      await tick()
      // The host is busy from acceptance: a second turn now would be refused.
      if (active) throw new HostError(409, "a run is active", "run_active")
      active = `r${++runs}`
      return { run_id: active, cursor: seq }
    },
  } as unknown as ConversationApi
  const emit = (ev: Omit<StreamEvent, "seq">) => onEvent({ ...ev, seq: ++seq } as StreamEvent)
  const store = createConversationStore({ agent: "s", api, schedule: (fn) => fn(), historyRuns: 0 })
  await store.start()
  const queue = createSessionQueue({ send: (text) => store.trySend(text, { queued: true }), onRunEnd: store.onRunEnd })
  // What the composer does on Enter.
  const enter = (text: string) => {
    queue.enqueue(text)
    if (!store.get().run) void queue.flush()
  }
  enter("one")
  enter("two") // the same tick: the first POST is still out
  await tick()
  await tick()
  enter("three") // after the 202, before the run's first event
  await tick()
  assert.deepEqual(submitted, ["one"])
  assert.deepEqual(
    queue.get().map((i) => i.text),
    ["two", "three"],
  )
  assert.equal(queue.refusal(), null, "waiting, not refused")
  assert.equal(store.get().error, "")
  const finish = () => {
    const run = active
    active = ""
    emit({ verb: "run.start", run_id: run })
    emit({ verb: "run.finish", run_id: run })
  }
  finish()
  await tick()
  await tick()
  finish()
  await tick()
  await tick()
  assert.deepEqual(submitted, ["one", "two", "three"], "each once, in order, none refused")
  assert.equal(queue.get().length, 0)
  queue.dispose()
  store.dispose()
})

test("Edit cannot take back a message whose send is in flight", async () => {
  let answer!: (ok: boolean) => void
  const sent: string[] = []
  const queue = createSessionQueue({
    send: (text) => {
      sent.push(text)
      return new Promise<boolean>((resolve) => {
        answer = resolve
      })
    },
    onRunEnd: () => () => {},
  })
  queue.enqueue("on its way")
  queue.enqueue("still waiting")
  const [first, second] = queue.get()
  const flushing = queue.flush()
  await tick()
  assert.deepEqual(sent, ["on its way"])
  assert.equal(queue.take(first.id), undefined)
  assert.equal(queue.take(second.id), "still waiting")
  answer(true)
  await flushing
  assert.equal(queue.get().length, 0)
  // A refused send leaves the message free to edit again.
  queue.enqueue("refused")
  const flushing2 = queue.flush()
  await tick()
  answer(false)
  await flushing2
  assert.equal(queue.take(queue.get()[0].id), "refused")
  queue.dispose()
})

test("Send now takes one queued message into the running run; refused, it stays with its reason", async () => {
  const sent: string[] = []
  const now: string[] = []
  let end: (run: string) => void = () => {}
  let answerNow: { ok: boolean; reason?: string; message?: string } = { ok: true }
  let release: () => void = () => {}
  const queue = createSessionQueue({
    send: async (text) => {
      sent.push(text)
      return true
    },
    sendNow: async (text) => {
      now.push(text)
      await new Promise<void>((r) => {
        release = r
      })
      return answerNow
    },
    onRunEnd: (fn) => {
      end = fn
      return () => {}
    },
  })
  const first = queue.enqueue("first")
  const second = queue.enqueue("second")
  // Send now on the second: it goes now, out of order, and the first keeps its place.
  const going = queue.sendNow(second)
  await tick()
  // The run ends while that POST is out: the run end is not lost.
  end("run-1")
  await tick()
  release()
  assert.equal(await going, true)
  await tick()
  await tick()
  assert.deepEqual(now, ["second"])
  assert.deepEqual(sent, ["first"], "the run end still sent the head of the queue")
  assert.equal(queue.get().length, 0)
  // Refused (the host cannot take it now): it stays, with its reason.
  const third = queue.enqueue("third")
  answerNow = { ok: false, reason: "unsupported", message: "cannot" }
  const refused = queue.sendNow(third)
  await tick()
  release()
  assert.equal(await refused, false)
  assert.deepEqual(queue.refusal(), { reason: "unsupported", message: "cannot" })
  assert.deepEqual(
    queue.get().map((i) => i.text),
    ["third"],
  )
  assert.equal(queue.take(first), undefined, "the first went long ago")
  queue.dispose()
})

test("without send now on the store, a queue never sends now", async () => {
  const sent: string[] = []
  const queue = createSessionQueue({
    send: async (text) => {
      sent.push(text)
      return true
    },
    onRunEnd: () => () => {},
  })
  const id = queue.enqueue("waits")
  assert.equal(await queue.sendNow(id), false)
  assert.deepEqual(sent, [])
  assert.equal(queue.get().length, 1)
  queue.dispose()
})

test("disconnect disposes a queued connection without closing another host's matching session", () => {
  const disposed: string[] = []
  const registry = createSessionRuntimeRegistry<string>(
    (s) => disposed.push(s),
    () => true,
  )
  registry.acquire("first:same", () => "first")
  registry.acquire("second:same", () => "second")
  registry.release("first:same")
  registry.disconnect((host) => host === "first")
  assert.deepEqual(disposed, ["first"])
  assert.equal(registry.has("second:same"), true)
  assert.equal(registry.has("first:same"), false)
})

test("quick replies stay text-only across a queue and cannot steer an active tool run", async () => {
  let end = (_run: string) => {}
  const modes: boolean[] = []
  const queue = createSessionQueue({
    send: async (_text, quick) => {
      modes.push(!!quick)
      return true
    },
    sendNow: async () => {
      throw new Error("steered a tool run")
    },
    onRunEnd: (fn) => {
      end = fn
      return () => {}
    },
  })
  const id = queue.enqueue("first", true)
  queue.enqueue("second", false)
  assert.equal(await queue.sendNow(id), false)
  end("one")
  await tick()
  end("two")
  await tick()
  assert.deepEqual(modes, [true, false])
  queue.dispose()
})

test("a queued message's id goes with its send and its Send now, so what the page keeps with it can follow", async () => {
  const seen: [string, string | undefined][] = []
  const runEnd = new Set<(run: string) => void>()
  const queue = createSessionQueue({
    send: async (text, _quick, id) => {
      seen.push([text, id])
      return true
    },
    sendNow: async (text, id) => {
      seen.push([`now:${text}`, id])
      return true
    },
    onRunEnd: (fn) => {
      runEnd.add(fn)
      return () => runEnd.delete(fn)
    },
  })
  const first = queue.enqueue("first")
  await queue.flush()
  const second = queue.enqueue("second")
  await queue.sendNow(second)
  assert.deepEqual(seen, [
    ["first", first],
    ["now:second", second],
  ])
  queue.dispose()
})
