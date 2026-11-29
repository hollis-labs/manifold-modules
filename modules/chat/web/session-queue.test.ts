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
