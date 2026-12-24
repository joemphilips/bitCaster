import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  ACCOUNT_BOOKMARKS_MAX,
  accountBookmarkBackfillConditionIds,
  runAccountBookmarkBackfillOnce,
  type AccountBookmarkBackfillPosition,
} from '../src/accountData.ts'
import { BitcasterEngineClient } from '../src/engineClient.ts'

// ADR-059 decision 1: the automatic bookmark after an accepted order and the one-time backfill.

const ENGINE = 'https://engine.example'
const SUBJECT = 'a'.repeat(64)
const CONDITION = 'b'.repeat(64)
const MARKET_ID = `${CONDITION}-YES`
const ORDER = {
  orderId: '22222222-2222-4222-8222-222222222222',
  status: 'filled',
  remainingAmountSubunits: 0,
  fills: [],
  baseAsset: 'sat',
  divisibility: 1_000,
  activeSettlementGroup: null,
} as const
const ORDER_REQUEST = { comment: null } as never

const ok = (body: unknown) =>
  new Response(JSON.stringify(body), { headers: { 'content-type': 'application/json' } })
const noContent = () => new Response(null, { status: 204 })
const problem = (status: number, code: string) =>
  new Response(JSON.stringify({ type: `/errors/${code}`, status, code }), {
    status,
    headers: { 'content-type': 'application/problem+json' },
  })

function engine(
  responses: Response[],
  options: { signed?: boolean } = {},
): { client: BitcasterEngineClient; requests: string[] } {
  const requests: string[] = []
  const client = new BitcasterEngineClient({
    baseUrl: ENGINE,
    ...(options.signed === false ? {} : { authorization: () => 'Nostr signed' }),
    fetchImpl: async (input, init) => {
      const path = String(input).slice(ENGINE.length)
      const body = path.endsWith('/bookmark-backfill') ? ` ${String(init?.body)}` : ''
      requests.push(`${init?.method ?? 'GET'} ${path}${body}`)
      const next = responses.shift()
      if (next === undefined) throw new Error('unexpected request')
      return next
    },
  })
  return { client, requests }
}

const ORDER_PATH = `POST /api/v1/${encodeURIComponent(MARKET_ID)}/orders`
const AUTOMATIC_PATH = `PUT /api/v1/account/bookmarks/${CONDITION}/automatic`

test('an accepted order sends one automatic bookmark add for its market', async () => {
  const { client, requests } = engine([ok(ORDER), noContent(), ok(ORDER), noContent()])

  assert.equal((await client.submitOrder(MARKET_ID, ORDER_REQUEST)).orderId, ORDER.orderId)
  await client.automaticBookmarksSettled()
  // The next accepted order in the market sends the add again, so a removed bookmark comes back.
  await client.submitOrder(MARKET_ID, ORDER_REQUEST)
  await client.automaticBookmarksSettled()

  assert.deepEqual(requests, [ORDER_PATH, AUTOMATIC_PATH, ORDER_PATH, AUTOMATIC_PATH])
})

test('the in-flow resend sends the add once, after the accepted attempt', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { client, requests } = engine([problem(409, 'order-book-conflict'), ok(ORDER), noContent()])

  await client.submitOrder(MARKET_ID, ORDER_REQUEST, {
    quoteRefreshRetry: {
      authorizationExpiresAtUnixSeconds: Math.floor(Date.now() / 1_000) + 300,
      onWaiting: () => queueMicrotask(() => t.mock.timers.tick(1_000)),
    },
  })
  await client.automaticBookmarksSettled()

  assert.deepEqual(requests, [ORDER_PATH, ORDER_PATH, AUTOMATIC_PATH])
})

test('a refused order and an unsigned client send no add', async () => {
  const refused = engine([problem(400, 'order-invalid')])
  await assert.rejects(refused.client.submitOrder(MARKET_ID, ORDER_REQUEST))
  await refused.client.automaticBookmarksSettled()
  assert.deepEqual(refused.requests, [ORDER_PATH])

  const unsigned = engine([ok(ORDER)], { signed: false })
  await unsigned.client.submitOrder(MARKET_ID, ORDER_REQUEST)
  await unsigned.client.automaticBookmarksSettled()
  assert.deepEqual(unsigned.requests, [ORDER_PATH])
})

test('a failed add never changes the order and never rejects', async () => {
  for (const failure of [problem(429, 'rate-limited'), problem(409, 'account-list-full')]) {
    const { client, requests } = engine([ok(ORDER), failure])
    assert.equal((await client.submitOrder(MARKET_ID, ORDER_REQUEST)).orderId, ORDER.orderId)
    await client.automaticBookmarksSettled()
    assert.deepEqual(requests, [ORDER_PATH, AUTOMATIC_PATH])
  }
  const { client } = engine([ok(ORDER)])
  // The fetch of the add throws.
  await client.submitOrder(MARKET_ID, ORDER_REQUEST)
  await client.automaticBookmarksSettled()
})

test('the backfill markets are the held markets, newest position first, up to the cap', () => {
  const id = (index: number) => index.toString(16).padStart(64, '0')
  const positions: AccountBookmarkBackfillPosition[] = [
    { conditionId: null, receivedAtMs: 9_999_999 },
    { conditionId: 'not-a-condition', receivedAtMs: 9_999_998 },
    // The newest proof of a market dates the market.
    { conditionId: id(1), receivedAtMs: 10 },
    { conditionId: id(1), receivedAtMs: 500 },
    ...Array.from({ length: ACCOUNT_BOOKMARKS_MAX + 1 }, (_, index) => ({
      conditionId: id(index + 2),
      receivedAtMs: index + 100,
    })),
  ]

  const ids = accountBookmarkBackfillConditionIds(positions)

  assert.equal(ids.length, ACCOUNT_BOOKMARKS_MAX)
  assert.deepEqual(ids.slice(0, 2), [id(ACCOUNT_BOOKMARKS_MAX + 2), id(ACCOUNT_BOOKMARKS_MAX + 1)])
  // By its newest proof, id(1) is newer than id(2) and id(3), so the cap drops those two.
  assert.ok(ids.includes(id(1)))
  assert.ok(!ids.includes(id(2)) && !ids.includes(id(3)) && ids.includes(id(4)))
})

function memoryStorage() {
  const items = new Map<string, string>()
  return {
    items,
    getItem: (key: string) => items.get(key) ?? null,
    setItem: (key: string, value: string) => void items.set(key, value),
  }
}

test('the backfill runs once for an account that holds a position', async () => {
  const storage = memoryStorage()
  const { client, requests } = engine([noContent()])
  let reads = 0
  const input = {
    subject: SUBJECT,
    storage,
    readPositions: async () => {
      reads += 1
      return [
        { conditionId: 'c'.repeat(64), receivedAtMs: 1 },
        { conditionId: CONDITION, receivedAtMs: 2 },
      ]
    },
    backfill: (ids: readonly string[], signal?: AbortSignal) =>
      client.backfillAccountBookmarks(ids, signal),
  }

  assert.equal(await runAccountBookmarkBackfillOnce(input), 'sent')
  assert.equal(await runAccountBookmarkBackfillOnce(input), 'done-before')
  // Another account of the same browser runs its own backfill.
  assert.equal(
    await runAccountBookmarkBackfillOnce({
      ...input,
      subject: 'd'.repeat(64),
      backfill: async () => {},
    }),
    'sent',
  )

  assert.equal(reads, 2)
  assert.deepEqual(requests, [
    `POST /api/v1/account/bookmark-backfill {"conditionIds":["${CONDITION}","${'c'.repeat(64)}"]}`,
  ])
})

test('an empty wallet does not run the backfill, and a failed backfill runs again', async () => {
  const storage = memoryStorage()
  const sent: string[][] = []
  let positions: AccountBookmarkBackfillPosition[] = [{ conditionId: null, receivedAtMs: 1 }]
  const input = {
    subject: SUBJECT,
    storage,
    readPositions: async () => positions,
    backfill: async (ids: readonly string[]) => {
      sent.push([...ids])
      if (sent.length === 1) throw new Error('offline')
    },
  }

  assert.equal(await runAccountBookmarkBackfillOnce(input), 'no-position')
  assert.deepEqual(sent, [])
  assert.equal(storage.items.size, 0)

  positions = [{ conditionId: CONDITION, receivedAtMs: 1 }]
  assert.equal(await runAccountBookmarkBackfillOnce(input), 'failed')
  assert.equal(await runAccountBookmarkBackfillOnce(input), 'sent')
  assert.equal(await runAccountBookmarkBackfillOnce(input), 'done-before')
  assert.deepEqual(sent, [[CONDITION], [CONDITION]])
})
