import assert from 'node:assert/strict'
import { test } from 'node:test'
import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { taggedHash } from '../src/dlcTlv.ts'
import { BitcasterEngineClient, buildMarketsQueryString } from '../src/engineClient.ts'
import {
  readNumericMarketEntry,
  readNumericMarketStatusChanged,
  readNumericMarketTick,
  mergeNumericMarket,
  verifyNumericReceipt,
} from '../src/numericMarket.ts'
import {
  numericRegistration,
  numericPreviewRequest,
  OTHER_NUMERIC_MARKET as wide,
  OTHER_NUMERIC_CONDITION_ID as wideId,
} from './support/numericMarketFixture.ts'
import { readSeedRestoreCataloguePage } from '../src/seedPositionRestore.ts'

const { conditionId, numeric } = numericRegistration()
const print = { number: 8990000115, time: 1798000023001, index: 2450000 }
const end = { reason: 'knock-out', endedAt: new Date(print.time).toISOString(), print }
const index = { value: 2212400, readingTime: 1798000024612 }
const numericStatus = { end, resultValue: print.index, currentConditionId: '7a'.repeat(32), index }
const status = { conditionId, numericStatus }
const open = {
  conditionId,
  numericStatus: { end: null, resultValue: null, currentConditionId: null, index: null },
}
const entry = {
  ...numericRegistration(),
  state: 'closed',
  closedAt: end.endedAt,
  finalOutcome: null,
  latestConfirmedTrades: [],
  numericStatus,
}
const tick = {
  conditionId,
  readingNumber: 8990000123,
  readingTime: index.readingTime,
  index: index.value,
  hiBuy: 563000,
  hiSell: 553000,
  loBuy: 447000,
  loSell: 437000,
}
const baseUrl = 'https://engine.example'

function checkFields(value: Record<string, unknown>, read: (input: unknown) => unknown) {
  assert.ok(read({ ...value, extra: 42 }))
  for (const key of Object.keys(value)) {
    const { [key]: _, ...rest } = value
    assert.equal(read(rest), null, 'missing ' + key)
    for (const wrong of [false, {}, [], '123']) {
      if (wrong === '123' && typeof value[key] === 'string') continue
      assert.equal(read({ ...value, [key]: wrong }), null, 'wrong ' + key)
    }
  }
}

test('catalogue isolates bad numeric rows and opts in explicitly', async () => {
  const other = { conditionId: '11'.repeat(32), outcomes: ['YES', 'NO'] }
  const named = { ...other, conditionId: '22'.repeat(32), numeric: null, numericStatus: null }
  const bad = [
    { ...entry, numeric: null },
    { ...entry, numericStatus: {} },
    { ...entry, state: 'ended' },
    { ...entry, numeric: { ...numeric, upper: '2000000' } },
    { ...entry, closedAt: null },
    { ...entry, outcomes: ['LO', 'HI'] },
    { ...entry, outcomes: ['HI', 'LO', 'YES'] },
    { ...entry, divisibility: 1000 },
    { ...entry, latestConfirmedTrades: [{}] },
    { ...entry, finalOutcome: 'HI' },
  ]
  const client = new BitcasterEngineClient({
    baseUrl,
    fetchImpl: async (url) => {
      assert.equal(String(url), baseUrl + '/api/v1/markets/query?state=All&numeric=include')
      return Response.json({ markets: [...bad, other, named, entry], nextCursor: 'more' })
    },
  })
  assert.equal(buildMarketsQueryString({ numeric: 'exclude' }), '?numeric=exclude')
  assert.deepEqual(await client.queryMarkets({ state: 'All', numeric: 'include' }), {
    markets: [other, named, entry],
    nextCursor: 'more',
  })
  const page = await readSeedRestoreCataloguePage({
    engineBaseUrl: baseUrl,
    cursor: null,
    fetchImpl: async (url) =>
      Response.json({
        markets:
          new URL(String(url)).searchParams.get('numeric') === 'include' ? [other, entry] : [other],
      }),
  })
  assert.deepEqual(page.markets, [other, { conditionId, outcomes: ['HI', 'LO'] }])
})

test('getMarket finds a numeric condition by ID', async () => {
  const client = new BitcasterEngineClient({
    baseUrl,
    fetchImpl: async (input) => {
      const query = new URL(String(input)).searchParams
      const found = query.get('ids') === conditionId && query.get('numeric') === 'include'
      return Response.json({ markets: found ? [entry] : [] })
    },
  })
  assert.deepEqual(await client.getMarket(conditionId), entry)
})

test('entry reads facts with bounds, precision, key and date', () => {
  const endsAt = '2027-03-26T15:00:00+00:00'
  const closedAt = '2026-12-30T11:20:04.1234567+00:00'
  const status = { ...numericStatus, end: { ...end, endedAt: closedAt } }
  const row = { ...entry, closedAt, numericStatus: status, numeric: { ...numeric, endsAt } }
  assert.ok(readNumericMarketEntry(row))
  checkFields(numeric, (facts) => readNumericMarketEntry({ ...entry, numeric: facts }))
  for (const change of [
    { generation: 0 },
    { lower: -1 },
    { upper: numeric.lower },
    { precision: 0.5 },
    { oraclePubkey: 'x' },
    { endsAt: 'yesterday' },
  ])
    assert.equal(readNumericMarketEntry({ ...entry, numeric: { ...numeric, ...change } }), null)
  assert.ok(readNumericMarketEntry({ ...entry, ...open, state: 'open', closedAt: null, extra: 1 }))
  assert.ok(
    readNumericMarketEntry({
      ...entry,
      ...open,
      closedAt: null,
      numericStatus: { ...open.numericStatus, resultValue: 0 },
    }),
  )
})

test('status validates condition, end, print, result, successor and index', () => {
  checkFields(status, readNumericMarketStatusChanged)
  const read = (changes: object) => readNumericMarketStatusChanged({ ...status, ...changes })
  const nested = (changes: object) => read({ numericStatus: { ...numericStatus, ...changes } })
  checkFields(numericStatus, (value) => read({ numericStatus: value }))
  checkFields(end, (value) => nested({ end: value }))
  checkFields(print, (value) => nested({ end: { ...end, print: value } }))
  checkFields(index, (value) => nested({ index: value }))
  assert.equal(read({ conditionId: 'x' }), null)
  assert.equal(nested({ currentConditionId: 'X'.repeat(64) }), null)
  assert.equal(nested({ end: { ...end, endedAt: 'yesterday' } }), null)
  assert.equal(nested({ end: { ...end, reason: 'knockout' } }), null)
  for (const reason of ['outage', 'end-date', 'knock-out'])
    assert.ok(nested({ end: { ...end, reason } }))
  for (const resultValue of [-1, 0, 0xffffffff, null]) assert.ok(nested({ resultValue }))
  assert.ok(readNumericMarketStatusChanged(open))
  assert.equal(nested({ resultValue: Number.MAX_SAFE_INTEGER + 1 }), null)
})

test('tick accepts nulls and ignores extensions but refuses malformed fields', () => {
  checkFields(tick, readNumericMarketTick)
  const high = { ...tick, hiSell: null, loBuy: null }
  const low = { ...tick, hiBuy: null, loSell: null }
  assert.deepEqual(readNumericMarketTick(high), high)
  assert.deepEqual(readNumericMarketTick(low), low)
  assert.equal(readNumericMarketTick({ ...tick, conditionId: 'x' }), null)
  assert.equal(readNumericMarketTick({ ...tick, loBuy: 2 ** 31 }), null)
  assert.equal(readNumericMarketTick({ ...tick, readingNumber: 1.5 }), null)
  assert.ok(
    readNumericMarketTick({
      ...tick,
      index: null,
      hiBuy: null,
      hiSell: null,
      loBuy: null,
      loSell: null,
    }),
  )
})

test('merge keeps end and zero through crossing messages for one condition', () => {
  const ended = mergeNumericMarket(
    undefined,
    readNumericMarketStatusChanged({
      ...status,
      numericStatus: { ...numericStatus, resultValue: null },
    })!,
  )
  const resolved = mergeNumericMarket(ended, {
    ...open,
    numericStatus: { ...open.numericStatus, resultValue: 0 },
  })
  const stale = mergeNumericMarket(resolved, open)
  assert.deepEqual(stale.numericStatus, { ...open.numericStatus, end, resultValue: 0 })
  assert.deepEqual(
    mergeNumericMarket(stale, { ...open, conditionId: '12'.repeat(32) }).numericStatus,
    open.numericStatus,
  )
  assert.equal(ended.numericStatus?.resultValue, null)
})

test('merge ignores lower ticks and takes new prices at an equal number', () => {
  const initial = mergeNumericMarket(open, readNumericMarketTick({ ...tick, numericStatus: 123 })!)
  const next = mergeNumericMarket(initial, { ...tick, hiBuy: null })
  assert.equal(next.tick?.hiBuy, null)
  assert.deepEqual(mergeNumericMarket(next, { ...tick, readingNumber: 1 }), next)
  assert.deepEqual(
    mergeNumericMarket(next, { ...tick, readingNumber: tick.readingNumber + 1 }).tick?.hiBuy,
    tick.hiBuy,
  )
  assert.deepEqual(mergeNumericMarket(next, open).tick, next.tick)
  assert.deepEqual(next.numericStatus, open.numericStatus)
})

const key = new Uint8Array(32).fill(3)
const stream = bytesToHex(schnorr.getPublicKey(key))
const reading = {
  number: tick.readingNumber,
  time: tick.readingTime,
  index: index.value,
  move: 180,
  delay: 35,
}
const order = numericPreviewRequest({ faceAmountSubunits: 3000000 })
function sign(message: string) {
  const digest = taggedHash('bitcaster/oracle/stream/v1', new TextEncoder().encode(message))
  return { message, signature: bytesToHex(schnorr.sign(digest, key)) }
}
function signed(change: object = {}) {
  return sign(
    JSON.stringify(
      { type: 'reading', feed: numeric.feed, ...reading, markets: [], ...change },
      null,
      1,
    ),
  )
}
const receipt = {
  orderId: '0f8fad5b-d9cb-469f-a165-70867728950e',
  marketId: order.marketId,
  side: order.side,
  faceAmountSubunits: order.faceAmountSubunits,
  price: 563000,
  quotePaymentSubunits: 1689000,
  ruleVersion: 1,
  parameterRevision: 7,
  receivedAt: 1798000023410,
  waitMs: 1000,
  maximumDelayMs: 400,
  reading,
  skippedReadings: [{ number: 8990000122, reason: 'late' as const }],
  ...signed(),
}
function verify(change: object = {}, expected = order, pubkey = stream) {
  return verifyNumericReceipt({ ...receipt, ...change }, numeric, expected, pubkey)
}

test('receipt authenticates exact bytes with the caller stream key', () => {
  assert.equal(verify(), true)
  assert.throws(() => verify({ streamPubkey: stream }, order, '11'.repeat(32)), /signature/)
  assert.throws(() => verify({ streamPubkey: stream }, order, ''), /stream-key/)
  assert.throws(() => verify({ message: receipt.message + ' ' }), /signature/)
  assert.throws(() => verify({ signature: '00'.repeat(64) }), /signature/)
  assert.throws(() => verify({ message: '{' }), { message: 'invalid-signature' })
  assert.throws(() => verify(sign('{')), /message/)
  assert.throws(() => verify(signed({ type: 'other' })), /message/)
  assert.throws(() => verify(signed({ feed: 'other' })), /feed/)
})

test('fixed reading verifies against an independent tagged digest', () => {
  const message =
    '{"type":"reading","feed":"usd1","number":8990000123,"time":1798000024612,"index":2212400,"move":180,"delay":35,"markets":[]}'
  const digest = Buffer.from(
    '0c391ca9e2e0987ad07ff539a8516fa0450ba099eb990e338321a7f877595f8e',
    'hex',
  )
  assert.equal(verify({ message, signature: bytesToHex(schnorr.sign(digest, key)) }), true)
})

test('receipt binds all five signed fields and the reading clock', () => {
  for (const [field, value] of Object.entries(reading))
    assert.throws(
      () => verify({ reading: { ...reading, [field]: value + 1 } }),
      /reading-mismatch/,
      field,
    )
  const changed = { ...reading, number: reading.number + 1 }
  assert.throws(() => verify({ reading: changed, ...signed(changed) }), /reading-number/)
  assert.throws(() => verify({ receivedAt: reading.time - 999 }), /wait/)
  assert.equal(verify({ receivedAt: reading.time - 1000 }), true)
  for (const move of ['180', null])
    assert.throws(() => verify({ reading: { ...reading, move }, ...signed({ move }) }), /reading/)
})

test('a narrow market needs a known delay up to the maximum', () => {
  assert.throws(() => verify({ maximumDelayMs: 34 }), /delay/)
  assert.equal(verify({ maximumDelayMs: 35 }), true)
  const unknown = { reading: { ...reading, delay: null }, ...signed({ delay: null }) }
  assert.throws(() => verify(unknown), /delay/)
  assert.equal(verify({ reading: { ...reading, delay: -1 }, ...signed({ delay: -1 }) }), true)
})

test('wide vector verifies its own order with late or null delay', () => {
  const facts = {
    ...numeric,
    slot: 'w202703261500',
    generation: 1,
    lower: wide.lo_bound,
    upper: wide.hi_bound,
    unit: wide.unit,
    endsAt: new Date(wide.end * 1000).toISOString(),
    oracleEventId: wide.event_id,
  }
  const marketId = wideId + '-LO'
  const sent = { ...order, marketId }
  for (const delay of [reading.delay, null]) {
    const sample = { ...reading, delay }
    const proof = { ...receipt, marketId, maximumDelayMs: 1, reading: sample, ...signed({ delay }) }
    assert.equal(verifyNumericReceipt(proof, facts, sent, stream), true)
    assert.throws(() => verifyNumericReceipt(proof, numeric, sent, stream), /wrong-condition/)
  }
})

test('receipt binds registration, side, token and whole share count', () => {
  assert.throws(
    () => verifyNumericReceipt(receipt, { ...numeric, lower: 0 }, order, stream),
    /condition/,
  )
  assert.throws(() => verify({}, { ...order, side: 'Sell' }), /side/)
  assert.throws(() => verify({}, { ...order, marketId: conditionId + '-LO' }), /market/)
  assert.throws(() => verify({}, { ...order, tokenSide: 'Complement' }), /token/)
  assert.throws(() => verify({}, { ...order, faceAmountSubunits: 1000000 }), /size/)
  const lo = { ...order, marketId: conditionId + '-LO', side: 'Sell' as const }
  assert.equal(verify({ marketId: lo.marketId, side: lo.side }, lo), true)
  assert.throws(
    () =>
      verify(
        { faceAmountSubunits: 1500000, quotePaymentSubunits: 844500 },
        { ...order, faceAmountSubunits: 1500000 },
      ),
    /size/,
  )
})

test('receipt checks payment from the stated price without certifying the price', () => {
  assert.throws(() => verify({ quotePaymentSubunits: 1689001 }), /payment/)
  assert.throws(() => verify({ price: 0, quotePaymentSubunits: 0 }), /price/)
  assert.throws(() => verify({ price: 1000000, quotePaymentSubunits: 3000000 }), /price/)
  assert.equal(verify({ price: 1, quotePaymentSubunits: 3 }), true)
})

test('receipt accepts all six skipped reading reasons', () => {
  for (const reason of ['missing', 'invalid', 'clock', 'range', 'late', 'no-move'])
    assert.equal(verify({ skippedReadings: [{ number: reading.number - 1, reason }] }), true)
})

test('receipt GET uses authorization and binds the route', async () => {
  const { marketId, orderId } = receipt
  let response = Response.json(receipt)
  const client = new BitcasterEngineClient({
    baseUrl,
    authorization: () => 'Nostr auth',
    fetchImpl: async (url, init) => {
      assert.equal(
        String(url),
        baseUrl + '/api/v1/' + marketId + '/orders/' + orderId + '/numeric-receipt',
      )
      assert.equal(new Headers(init?.headers).get('authorization'), 'Nostr auth')
      return response
    },
  })
  const get = () => client.getNumericOrderReceipt(marketId, orderId)
  assert.deepEqual(await get(), receipt)
  for (const change of [
    { ruleVersion: '1' },
    { parameterRevision: null },
    { skippedReadings: [{ number: 1, reason: 'unknown' }] },
    { skippedReadings: null },
  ]) {
    response = Response.json({ ...receipt, ...change })
    await assert.rejects(get, /metadata/)
    assert.throws(() => verify(change), /metadata/)
  }
  response = Response.json({ ...receipt, marketId: conditionId + '-LO' })
  await assert.rejects(get)
  response = Response.json({ ...receipt, orderId: 'other' })
  await assert.rejects(get)
  response = new Response(null, { status: 404 })
  assert.equal(await get(), null)
  response = new Response(null, { status: 403 })
  await assert.rejects(get)
})

const point = { time: 1797999900000, index: 1011900 }
const feedHistory = {
  conditionId,
  feed: 'usd1',
  points: [point, { time: point.time + 300000, index: 100 }],
}
const historyPath = baseUrl + '/api/v1/markets/' + conditionId + '/index-history'
function historyClient(body: unknown, expected = '7d', signal?: AbortSignal) {
  return new BitcasterEngineClient({
    baseUrl,
    fetchImpl: async (url, init) => {
      assert.equal(String(url), historyPath + '?timeframe=' + expected)
      if (signal) assert.equal(init?.signal, signal)
      return Response.json(body)
    },
  })
}

test('index history uses the public route, default, timeframe and caller signal', async () => {
  assert.deepEqual(await historyClient(feedHistory).getMarketIndexHistory(conditionId), feedHistory)
  const signal = new AbortController().signal
  const empty = { ...feedHistory, feed: 'abcdefghijklmnop9999', points: [] }
  assert.deepEqual(
    await historyClient(empty, '24h', signal).getMarketIndexHistory(conditionId, '24h', signal),
    empty,
  )
  assert.equal(buildMarketsQueryString({ numeric: 'only' }), '?numeric=only')
  assert.equal(buildMarketsQueryString({}), '')
})

test('index history requires this condition and a valid feed', async () => {
  for (const body of [
    null,
    [],
    {},
    { ...feedHistory, conditionId: wideId },
    { ...feedHistory, conditionId: null },
    ...[
      undefined,
      1,
      ['usd1'],
      '',
      'USD1',
      'usd',
      'usd0',
      'usd01',
      'usd10000',
      'a'.repeat(17) + '1',
      'usd1-',
    ].map((feed) => ({ ...feedHistory, feed })),
  ])
    await assert.rejects(
      historyClient(body).getMarketIndexHistory(conditionId),
      /Invalid index history/,
    )
})

test('index history checks each time and value as safe integers', async () => {
  for (const field of ['time', 'index']) {
    for (const bad of [null, undefined, true, '1', 1.25, Number.MAX_SAFE_INTEGER + 1]) {
      const points = [{ ...point, [field]: bad }]
      await assert.rejects(
        historyClient({ ...feedHistory, points }).getMarketIndexHistory(conditionId),
        /Invalid index sample/,
      )
    }
  }
  for (const bad of [
    null,
    {},
    { ...point, time: -1 },
    { time: point.time + 300000, index: false },
  ]) {
    await assert.rejects(
      historyClient({ ...feedHistory, points: [point, bad] }).getMarketIndexHistory(conditionId),
      /Invalid index sample/,
    )
  }
})

test('index history checks order, distinct intervals and the point limit', async () => {
  const full = Array.from({ length: 500 }, (_, i) => ({ time: 300000 * i, index: 0 }))
  const page = { ...feedHistory, points: full }
  assert.deepEqual(await historyClient(page).getMarketIndexHistory(conditionId), page)
  for (const points of [
    undefined,
    {},
    'no',
    [...full, { time: 300000 * 500, index: 10 }],
    [point, point],
    [...feedHistory.points].reverse(),
    [point, { ...point, time: point.time + 1 }],
    [{ ...point, time: -1 }],
  ])
    await assert.rejects(
      historyClient({ ...page, points }).getMarketIndexHistory(conditionId),
      /Invalid index/,
    )
})
