import assert from 'node:assert/strict'
import { test } from 'node:test'
import type {
  MarketChatMessage,
  MarketChatRoomResponse,
} from '@bitcaster-market/client-sdk/marketChat'
import { followMarketChat, type MarketChatFollowHub } from '../src/marketChatCommands.ts'

const CONDITION = 'ab'.repeat(32)
const WAIT_MS = 5_000

const message = (n: number): MarketChatMessage => ({
  messageId: `00000000-0000-4000-8000-00000000000${n}`,
  clientMessageId: `10000000-0000-4000-8000-00000000000${n}`,
  authorSubject: 'cd'.repeat(32),
  text: `message ${n}`,
  acceptedAt: `2026-12-05T10:00:0${n}Z`,
  operatorBadge: false,
})

const room = (messages: MarketChatMessage[]): MarketChatRoomResponse => ({
  conditionId: CONDITION,
  messages,
  pins: [],
  operatorSubjects: [],
})

class FakeHub implements MarketChatFollowHub {
  readonly invocations: [string, unknown[]][] = []
  private readonly handlers = new Map<string, Set<(payload: unknown) => void>>()
  private reconnected: (() => void) | null = null
  close!: (error?: Error) => void
  readonly closed = new Promise<Error | undefined>((resolve) => (this.close = resolve))

  async invoke(methodName: string, ...args: unknown[]): Promise<unknown> {
    this.invocations.push([methodName, args])
    return undefined
  }
  on(methodName: string, handler: (payload: unknown) => void): void {
    const set = this.handlers.get(methodName) ?? new Set()
    set.add(handler)
    this.handlers.set(methodName, set)
  }
  off(methodName: string, handler: (payload: unknown) => void): void {
    this.handlers.get(methodName)?.delete(handler)
  }
  onReconnected(callback: () => void): void {
    this.reconnected = callback
  }
  reconnect(): void {
    this.reconnected!()
  }
  batch(payload: unknown): void {
    for (const handler of this.handlers.get('MarketChatBatch') ?? []) handler(payload)
  }
}

/** Collects the printed JSON lines. `next(n)` resolves when n lines exist. */
function output() {
  const lines: unknown[] = []
  const waiters: { count: number; resolve: () => void }[] = []
  return {
    lines,
    write(text: string) {
      assert.ok(text.endsWith('\n') && !text.slice(0, -1).includes('\n'))
      lines.push(JSON.parse(text))
      for (const waiter of waiters.filter((entry) => lines.length >= entry.count)) waiter.resolve()
    },
    next(count: number): Promise<void> {
      if (lines.length >= count) return Promise.resolve()
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`expected ${count} lines`)), WAIT_MS)
        waiters.push({ count, resolve: () => (clearTimeout(timer), resolve()) })
      })
    },
  }
}

/** Start one follow with a fake hub. Each room read returns `read()`. */
function follow(read: () => Promise<MarketChatRoomResponse>) {
  const hub = new FakeHub()
  const out = output()
  const controller = new AbortController()
  const following = followMarketChat({
    conditionId: CONDITION,
    client: { getMarketChat: read },
    hub,
    signal: controller.signal,
    write: out.write,
  })
  return { hub, out, controller, following }
}

test('follow prints the room, then each new message, hide, and pin change, and leaves on abort', async () => {
  const { hub, out, controller, following } = follow(async () => room([message(1)]))
  await out.next(2)
  assert.deepEqual(out.lines, [
    { type: 'message', message: message(1) },
    { type: 'pins', pins: [] },
  ])
  assert.deepEqual(hub.invocations, [['JoinMarketChat', [CONDITION]]])

  const batch = { conditionId: CONDITION, messages: [], hiddenMessageIds: [], pins: null }
  hub.batch({ ...batch, messages: [message(1), message(2)] })
  hub.batch({ ...batch, conditionId: 'other', messages: [message(3)] })
  hub.batch({ ...batch, hiddenMessageIds: [message(1).messageId], pins: [message(2)] })
  assert.deepEqual(out.lines.slice(2), [
    { type: 'message', message: message(2) },
    { type: 'hidden', messageId: message(1).messageId },
    { type: 'pins', pins: [message(2)] },
  ])

  controller.abort()
  await following
  assert.deepEqual(hub.invocations.at(-1), ['LeaveMarketChat', [CONDITION]])
})

test('follow reads the room again after a reconnect and prints only new messages', async () => {
  let current = room([message(1)])
  const { hub, out, controller, following } = follow(async () => current)
  await out.next(2)
  current = room([message(1), message(2)])
  hub.reconnect()
  await out.next(3)
  assert.deepEqual(out.lines.slice(2), [{ type: 'message', message: message(2) }])
  assert.equal(hub.invocations.filter(([name]) => name === 'JoinMarketChat').length, 2)
  controller.abort()
  await following
})

test('follow fails when the connection closes for good', async () => {
  const { hub, out, following } = follow(async () => room([]))
  await out.next(1)
  hub.close(new Error('server gone'))
  await assert.rejects(following, /chat connection closed: server gone/)
})

test('an abort before the first room read ends follow cleanly and prints nothing', async () => {
  let releaseRead!: (value: MarketChatRoomResponse) => void
  let readStarted!: () => void
  const reading = new Promise<void>((resolve) => (readStarted = resolve))
  const { hub, out, controller, following } = follow(() => {
    readStarted()
    return new Promise((resolve) => (releaseRead = resolve))
  })
  await reading
  controller.abort()
  await following
  releaseRead(room([message(1)]))
  // The released read continues in microtasks; setImmediate runs after all of them.
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(out.lines, [])
  assert.deepEqual(hub.invocations.at(-1), ['LeaveMarketChat', [CONDITION]])
})
