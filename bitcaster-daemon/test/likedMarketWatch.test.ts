import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BitcasterEngineClient } from '@bitcaster-market/client-sdk/engineClient'
import type { ObservedMarketState } from '@bitcaster-market/client-sdk/likedMarketClose'
import { createMarketWatch } from '../src/marketWatch.ts'
import { createLikedMarketWatch } from '../src/likedMarketWatch.ts'
import { validateDaemonWatchCommand, type DaemonWatchEvent } from '../src/protocol.ts'

const BINARY = 'ab'.repeat(32)
const CATEGORY = 'cd'.repeat(32)
const NUMERIC = ['1f'.repeat(32), '2f'.repeat(32)]

test('the selection is the engine list at watch start; a bookmark change applies on watch restart', async () => {
  await fixture([BINARY, CATEGORY], async (f) => {
    f.setLiked(CATEGORY, false)
    const reader = f.liked.watch(f.controller.signal)
    const selection = (await reader.next()).value!
    assert.deepEqual(selection.data, {
      conditionIds: [BINARY],
      state: 'selected',
      selection: 'captured-at-start',
      restartAfterBookmarkEdit: true,
    })
    assert.equal(f.calls.length, 0)
    await reader.next()
    await reader.next()
    f.setLiked(BINARY, false)
    f.setLiked(CATEGORY, true)
    f.states.set(BINARY, 'closed')
    f.marketWatch.invalidate(CATEGORY)
    f.marketWatch.invalidate(BINARY)
    assert.equal(((await reader.next()).value!.data as { conditionId: string }).conditionId, BINARY)
    assert.equal((await reader.next()).value!.event, 'market.closed')
    await reader.return()
    const reopened = f.liked.watch(f.controller.signal)
    assert.deepEqual(
      ((await reopened.next()).value!.data as { conditionIds: string[] }).conditionIds,
      [CATEGORY],
    )
    await reopened.next()
    assert.equal(
      ((await reopened.next()).value!.data as { conditionId: string }).conditionId,
      CATEGORY,
    )
    await reopened.return()
    assert.equal(f.owners.size, 0)
    assert.equal(f.released(), 2)
  })
})

test('a disconnected signer refuses before the list read; an empty list completes without hub work', async () => {
  await fixture([], async (f) => {
    const refused = createLikedMarketWatch({
      marketWatch: f.marketWatch,
      readBookmarks: f.readBookmarks,
      assertCanWatch: () => {
        throw new Error('disconnected')
      },
    })
    await assert.rejects(refused.watch(f.controller.signal).next(), /disconnected/)
    assert.equal(f.bookmarkReads(), 0)
    const reader = f.liked.watch(f.controller.signal)
    const selection = (await reader.next()).value!
    assert.equal(selection.event, 'market.liked.selection')
    assert.deepEqual(selection.data, {
      conditionIds: [],
      state: 'empty',
      selection: 'captured-at-start',
      restartAfterBookmarkEdit: true,
    })
    assert.equal((await reader.next()).done, true)
    assert.equal(f.calls.length, 0)
    assert.equal(f.owners.size, 0)
  })
})

test('more than 200 bookmarks: the watch follows the newest 200 and names the count once', async () => {
  const ids = Array.from({ length: 201 }, (_, index) => index.toString(16).padStart(64, '0'))
  await fixture(ids, async (f) => {
    const reader = f.liked.watch(f.controller.signal)
    const selection = (await reader.next()).value!
    assert.deepEqual(selection.data, {
      conditionIds: ids.slice(0, 200),
      state: 'selected',
      selection: 'captured-at-start',
      restartAfterBookmarkEdit: true,
      bookmarkCount: 201,
      warning: 'The account has 201 bookmarks. This watch follows the newest 200.',
    })
    await reader.next()
    const routes = [...f.owners.values()].flat()
    assert.deepEqual(new Set(routes.map((route) => route.slice(0, 64))), new Set(ids.slice(0, 200)))
    await reader.return()
  })
})

test('liked watch refreshes on reconnect, emits one observed closure, and ignores repeated closed snapshots', async () => {
  await fixture([BINARY], async (f) => {
    const reader = f.liked.watch(f.controller.signal)
    await reader.next()
    await reader.next()
    const open = (await reader.next()).value!
    assert.equal((open.data as { market: { state: string } }).market.state, 'open')
    f.marketWatch.disconnected()
    assert.deepEqual((await reader.next()).value!.data, { state: 'reconnecting' })
    const before = f.calls.length
    const connecting = reader.next()
    f.marketWatch.invalidate(BINARY)
    await tick()
    assert.equal(f.calls.length, before)
    f.states.set(BINARY, 'closed')
    f.marketWatch.reconnected()
    assert.deepEqual((await connecting).value!.data, { state: 'connected' })
    const refreshed = (await reader.next()).value!
    assert.equal((refreshed.data as { market: { state: string } }).market.state, 'closed')
    assert.equal(f.calls.length, before + 3)
    const close = (await reader.next()).value!
    assert.equal(close.event, 'market.closed')
    assert.deepEqual(close.data, { conditionId: BINARY, previousState: 'open', state: 'closed' })
    f.marketWatch.invalidate(BINARY)
    assert.equal((await reader.next()).value!.event, 'market.snapshot')
    const repeatedReconnect = reader.next()
    f.marketWatch.reconnected()
    assert.equal((await repeatedReconnect).value!.event, 'market.connection')
    assert.equal((await reader.next()).value!.event, 'market.snapshot')
    const idle = reader.next()
    const cancelled = assert.rejects(idle, /aborted/)
    await tick()
    f.controller.abort()
    await cancelled
    assert.equal(f.owners.size, 0)
    assert.equal(f.released(), 1)
  })
})

test('first already-closed observation is silent; paused output coalesces invalidations without an event buffer', async () => {
  await fixture([BINARY], async (f) => {
    f.states.set(BINARY, 'closed')
    const reader = f.liked.watch(f.controller.signal)
    await reader.next()
    await reader.next()
    assert.equal((await reader.next()).value!.event, 'market.snapshot')
    const before = f.calls.length
    for (let index = 0; index < 1_000; index++) f.marketWatch.invalidate(BINARY)
    assert.equal(f.calls.length, before)
    assert.equal((await reader.next()).value!.event, 'market.snapshot')
    assert.equal(f.calls.length, before + 3)
    const idle = reader.next()
    const cancelled = assert.rejects(idle, /aborted/)
    await tick()
    f.controller.abort()
    await cancelled
    assert.equal(f.released(), 1)
  })
})

test('source revision passes through closure output; missing catalogue rows do not erase an observed open state', async () => {
  let returned = 0
  const snapshots: DaemonWatchEvent[] = [
    {
      type: 'event',
      event: 'market.snapshot',
      data: { conditionId: BINARY, market: { conditionId: BINARY, state: 'open' } },
    },
    { type: 'event', event: 'market.snapshot', data: { conditionId: BINARY, market: null } },
    {
      type: 'event',
      event: 'market.snapshot',
      sourceRevision: 'lifecycle-2',
      data: { conditionId: BINARY, market: { conditionId: BINARY, state: 'closed' } },
    },
  ]
  const liked = createLikedMarketWatch({
    readBookmarks: async () => [BINARY],
    marketWatch: {
      async *watch() {
        try {
          yield* snapshots
        } finally {
          returned++
        }
      },
    },
  })
  const events = []
  for await (const event of liked.watch(new AbortController().signal)) events.push(event)
  const closed = events.filter((event) => event.event === 'market.closed')
  assert.equal(closed.length, 1)
  assert.equal(closed[0]!.sourceRevision, 'lifecycle-2')
  assert.equal(returned, 1)
})

test('malformed catalogue lifecycle or condition binding fails closed and returns the existing stream', async () => {
  for (const market of [
    { conditionId: BINARY, state: 'Closed' },
    { conditionId: CATEGORY, state: 'closed' },
  ]) {
    let returned = 0
    const liked = createLikedMarketWatch({
      readBookmarks: async () => [BINARY],
      marketWatch: {
        async *watch() {
          try {
            yield {
              type: 'event',
              event: 'market.snapshot',
              data: { conditionId: BINARY, market },
            } as const
          } finally {
            returned++
          }
        },
      },
    })
    const reader = liked.watch(new AbortController().signal)
    await reader.next()
    await assert.rejects(reader.next(), /invalid/)
    assert.equal(returned, 1)
  }
})

test('selection-read cancellation and consumer return after selection or snapshot release only owned resources', async () => {
  await fixture([BINARY], async (f) => {
    const blocked = new Promise<string[]>(() => {})
    const selecting = createLikedMarketWatch({
      marketWatch: f.marketWatch,
      readBookmarks: () => blocked,
    }).watch(f.controller.signal)
    const rejected = assert.rejects(selecting.next(), /aborted/)
    f.controller.abort()
    await rejected
    assert.equal(f.owners.size, 0)
    for (const snapshots of [0, 1]) {
      const reader = f.liked.watch(new AbortController().signal)
      await reader.next()
      if (snapshots > 0) {
        await reader.next()
        await reader.next()
      }
      await reader.return()
      assert.equal(f.owners.size, 0)
    }
    assert.equal(f.released(), 1)
  })
})

test('the liked watch leaves numeric markets out with one warning line', async () => {
  await fixture([NUMERIC[0]!, BINARY, NUMERIC[1]!], async (f) => {
    const reader = f.liked.watch(f.controller.signal)
    assert.equal((await reader.next()).value!.event, 'market.liked.selection')
    assert.deepEqual((await reader.next()).value, {
      type: 'event',
      event: 'market.liked.left-out',
      data: { conditionIds: NUMERIC, warning: 'This watch does not follow numeric markets.' },
    })
    assert.equal((await reader.next()).value!.event, 'market.connection')
    const snapshot = (await reader.next()).value!
    assert.equal((snapshot.data as { conditionId: string }).conditionId, BINARY)
    assert.deepEqual([...f.owners.values()], [[`${BINARY}-YES`, `${BINARY}-NO`]])
    f.marketWatch.invalidate(NUMERIC[0]!)
    f.marketWatch.invalidate(BINARY)
    const next = (await reader.next()).value!
    assert.equal((next.data as { conditionId: string }).conditionId, BINARY)
    await reader.return()
  })
  // With numeric markets only, the watch ends. It does not wait for events that never come.
  await fixture([...NUMERIC], async (f) => {
    const reader = f.liked.watch(f.controller.signal)
    await reader.next()
    assert.equal((await reader.next()).value!.event, 'market.liked.left-out')
    assert.equal((await reader.next()).done, true)
    assert.equal(f.owners.size, 0)
    assert.equal(f.calls.length, 2)
  })
})

test('typed watch selector accepts liked only and rejects mixed, false, or unknown selector fields', () => {
  assert.deepEqual(
    validateDaemonWatchCommand({ method: 'market.watch', params: { liked: true } }),
    { method: 'market.watch', params: { liked: true } },
  )
  for (const params of [
    { liked: false },
    { liked: true, conditionIds: [BINARY] },
    { liked: true, extra: 1 },
    {},
    [],
  ])
    assert.throws(
      () => validateDaemonWatchCommand({ method: 'market.watch', params }),
      /invalid daemon watch command/,
    )
})

async function fixture(
  ids: string[],
  run: (f: {
    controller: AbortController
    calls: string[]
    states: Map<string, ObservedMarketState>
    owners: Map<object, readonly string[]>
    released: () => number
    marketWatch: ReturnType<typeof createMarketWatch>
    liked: ReturnType<typeof createLikedMarketWatch>
    readBookmarks: (signal: AbortSignal) => Promise<string[]>
    bookmarkReads: () => number
    setLiked: (id: string, liked: boolean) => void
  }) => Promise<void>,
) {
  const controller = new AbortController()
  // The engine bookmarks of the account (ADR-059 decision 1), newest first.
  const bookmarks = [...ids]
  let bookmarkReads = 0
  const calls: string[] = []
  const owners = new Map<object, readonly string[]>()
  const states = new Map<string, ObservedMarketState>([
    [BINARY, 'open'],
    [CATEGORY, 'closed'],
  ])
  let released = 0
  const engine = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: async (input) => {
      const url = new URL(String(input))
      if (url.pathname === '/api/v1/account/bookmarks') {
        bookmarkReads++
        return Response.json({ conditionIds: bookmarks })
      }
      calls.push(url.pathname + url.search)
      if (url.pathname.endsWith('/registration'))
        return Response.json({
          ...(NUMERIC.includes(url.pathname.split('/').at(-2)!) && { numeric: { feed: 'usd1' } }),
          conditionId: url.pathname.split('/').at(-2),
          outcomes: ['YES', 'NO'],
          baseAsset: 'sat',
          divisibility: 1000,
        })
      if (url.pathname.endsWith('/query')) {
        const conditionId = url.searchParams.get('ids')!
        return Response.json({
          markets: [{ conditionId, state: states.get(conditionId) }],
          nextCursor: null,
        })
      }
      return Response.json({ marketId: url.pathname.split('/').at(-2), bids: [], asks: [] })
    },
  })
  const marketWatch = createMarketWatch({
    engine,
    hub: {
      start: async () => {},
      isConnected: () => true,
      setMarkets: async (owner, routes) => {
        owners.set(owner, routes)
      },
      releaseMarkets: async (owner) => {
        owners.delete(owner)
        released++
      },
    },
  })
  const readBookmarks = (signal: AbortSignal) => engine.listAccountBookmarks(signal)
  try {
    await run({
      controller,
      calls,
      states,
      owners,
      marketWatch,
      liked: createLikedMarketWatch({ marketWatch, readBookmarks }),
      readBookmarks,
      bookmarkReads: () => bookmarkReads,
      released: () => released,
      setLiked: (id, liked) => {
        const index = bookmarks.indexOf(id)
        if (index >= 0) bookmarks.splice(index, 1)
        if (liked) bookmarks.unshift(id)
      },
    })
  } finally {
    controller.abort()
  }
}

function tick(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve))
}
