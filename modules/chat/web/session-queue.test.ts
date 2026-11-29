import assert from "node:assert/strict"
import { test } from "node:test"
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
