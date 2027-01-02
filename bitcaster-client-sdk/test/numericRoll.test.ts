import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  appliedRollResult,
  rollGoal,
  rollPriceAllowed,
  rollSize,
  rollTotals,
  previewRoll,
  runRoll,
  readRolls,
} from '../src/numericRoll.ts'
import { ctfNumericConditionId } from '../src/ctfNumericCondition.ts'
import { BitcasterEngineClient, EngineClientError } from '../src/engineClient.ts'
import { pricedNumericPreview, refusedNumericPreview } from './support/numericMarketFixture.ts'
import { mulberry32 } from './support/changedSample.ts'

const face = 1_000_000
const data = [
  [0, 200, 100, 0, 0, 500000, 500000],
  [0, 200, 100, 1, -1, 500000, 500000],
  [11, 111, 57, -19213, 1000000000, 460348, 460347],
  [0, 4294967294, 2147483647, 1, 1, 500000, 499999],
  [3, 333, 155, 102344, 900000000, 459235, 459234],
  [1, 444, 111, -50000, -100, 248307, 248306],
  [0, 100, 51, -200000, 31536000000, 612000, 612000],
]
test('carry boundaries from numericRollVectors.py include equality on each side', () => {
  for (const [lower, upper, readingIndex, carryRatePpm, d, up, down] of data) {
    const readingTime = 2e12
    const market = { lower, upper, endsAt: new Date(readingTime + d).toISOString() }
    const numeric = { readingTime, readingIndex, carryRatePpm, parameterRevision: 11 }
    for (const side of ['HI', 'LO']) {
      const check = (action, worstPrice) =>
        rollPriceAllowed(market, side, action, { numeric, worstPrice })
      const sell = (side === 'HI' ? up : face - down) - 10000
      const buy = (side === 'HI' ? down : face - up) + 10000
      assert.equal(check('Sell', sell), true)
      assert.equal(check('Sell', sell - 1), false)
      assert.equal(check('Buy', buy), true)
      assert.equal(check('Buy', buy + 1), false)
    }
  }
})

const terms = (upper) => ({ lower: 0, upper })
test('one ceiling over cumulative sales, with large products', () => {
  for (const [sold, old, next, expected] of [
    [3, 300, 200, 2],
    [1, 3, 2, 1],
    [5, 3, 4, 7],
    [100000000, 4294967294, 4294967295, 100000001],
  ])
    assert.equal(rollGoal(sold, terms(old), terms(next)), expected)
  const random = mulberry32(601)
  for (let i = 0; i < 2000; i++) {
    const [q, w, n] = [1e8, 4e9, 4e9].map((x) => 1 + Math.floor(x * random()))
    const g = BigInt(rollGoal(q, terms(w), terms(n)))
    const exact = BigInt(q) * BigInt(n)
    assert.ok((g - 1n) * BigInt(w) < exact && exact <= g * BigInt(w))
  }
})

const fees = {
  sourcePreparationAsset: { kind: 'regular' },
  sourcePreparationFeeSubunits: '7',
  consolidationFeeSubunits: '3',
  settlementInputFeeSubunits: '8',
}
test('net cash uses applied proofs, change and actual fees exactly once', () => {
  const sale = { kind: 'sale', operationId: 'a' },
    purchase = { kind: 'purchase', operationId: 'b' }
  const credit = appliedRollResult(sale, 3 * face, 4 * face, 1234578, face, fees)
  const debit = appliedRollResult(purchase, face, 456789, face, 12, fees)
  assert.deepEqual(credit, { shares: 3, cash: 1234568 })
  assert.deepEqual(debit, { shares: 1, cash: 456787 })
  const row = { shares: 3, orders: [sale, purchase] }
  const sum = (orders, results) => rollTotals({ ...row, orders }, results, terms(300), terms(200))
  assert.deepEqual(sum(row.orders, [credit, debit]), {
    sold: 3,
    bought: 1,
    cash: 777781,
    goal: 2,
    recovering: false,
  })
  assert.equal(sum(row.orders, [credit, 'released']).cash, credit.cash)
  assert.throws(() => sum([sale, sale], [credit, 'released']))
  assert.throws(() => sum(row.orders, ['pending', debit]))
  assert.throws(() => sum(row.orders, [credit, { ...debit, cash: credit.cash + 1 }]))
  assert.throws(() => sum(row.orders, [credit, { ...debit, shares: 3 }]))
  assert.throws(() => sum([sale], [{ ...credit, shares: 4 }]))
  assert.throws(() => sum([sale], []))
  assert.throws(() => sum([sale], [{ ...credit, shares: 0 }]))
  assert.throws(() => sum([sale], [{ ...credit, cash: -1 }]))
})

test('sale and purchase sizes respect every bound', () => {
  assert.equal(rollSize(1e9, 2e9), 1e8)
  assert.equal(rollSize(1e9, 2e9, 5e14), 1e8)
  assert.equal(rollSize(15, 30, 8 * face), 8)
  assert.equal(rollSize(15, 9), 9)
  assert.equal(rollSize(7, 9), 7)
})

function wallet(names = ['w209103251500-000001', 'w209203251500-000001'], uppers = [200, 200]) {
  const markets = names.map((name, n) => {
    const i = n + 1
    const oracleEventId = 'usd1-' + name,
      oraclePubkey = 'ab'.repeat(32)
    const numeric = {
      ...terms(uppers[n]),
      oracleEventId,
      oraclePubkey,
      precision: 2,
      unit: 'usd',
      slot: oracleEventId.split('-')[1],
      endsAt: '209' + i + '-03-25T15:00:00Z',
      feed: 'usd1',
    }
    const conditionId = ctfNumericConditionId(
      { eventId: oracleEventId, oraclePublicKey: oraclePubkey },
      { loBound: 0, hiBound: uppers[n], precision: 2 },
    )
    return { numeric, conditionId, numericStatus: { end: null, resultValue: null } }
  })
  const [old, next] = markets
  for (const m of markets) m.numericStatus.currentConditionId = next.conditionId
  let row
  const results = [],
    orders = []
  const a = {
    mint: 'mint',
    score: async () => ({ enabled: true, balance: 1000 }),
    held: async () => 5,
    market: async (id) => markets.find((m) => m.conditionId === id),
    rows: async () => (row ? [row] : []),
    result: async (_, l) => results[Number(l.operationId)],
    start: async (r) => (row = { ...r, revision: r.revision + 1, stopReason: null }),
    stop: async (r, stopReason) => {
      return (row = { ...r, stopReason, revision: r.revision + 1 })
    },
    preview: async (r) => {
      if (r.faceAmountSubunits > 3 * face) {
        const p = refusedNumericPreview('insufficient_liquidity', 'numeric-position-limit')
        p.numeric.maxFaceAmountSubunits = 3 * face
        return p
      }
      const p = pricedNumericPreview(r, 500000)
      Object.assign(p.numeric, { readingIndex: 100, carryRatePpm: 0 })
      return p
    },
    fees: async () => ({ fees, headroom: 5 }),
    place: async (r, o) => {
      const { request } = o.ticket
      const sell = request.side === 'Sell',
        shares = request.amountSubunits / face
      const link = { kind: sell ? 'sale' : 'purchase', operationId: String(results.length) }
      row = { ...r, revision: r.revision + 1, orders: [...r.orders, link] }
      orders.push([request.side, shares, request.price, o.bound])
      results.push({ shares, cash: shares * 500000 + (sell ? -10 : 10) })
      return null
    },
  }
  const preview = () => previewRoll(a, old.conditionId + '-HI')
  return { a, orders, results, old, next, preview, run: async () => runRoll(a, await preview()) }
}

test('each ticket has its own tolerance, maximum, cash, goal and fees', async () => {
  const { run, orders } = wallet()
  const p = await run()
  assert.deepEqual(orders, [
    ['Sell', 3, 495000, 1484982],
    ['Buy', 2, 505000, 1010023],
    ['Sell', 2, 495000, 989982],
    ['Buy', 2, 505000, 1010023],
  ])
  assert.deepEqual([p.sold, p.bought, p.goal, p.cash, p.status], [5, 4, 5, 499960, 'done'])
})
for (const shares of [2, 5]) {
  test(`a settled sale stops before another sale or completion with ${shares} shares`, async () => {
    const { a, run, orders, results, preview } = wallet()
    a.held = async () => shares
    a.fees = async () => ({ fees, headroom: orders.length ? 1_000_000 : 5 })
    const p = await run()
    assert.deepEqual(
      [p.status, p.stopReason, p.bought, p.canContinue],
      ['stopped', 'too-small', 0, true],
    )
    assert.equal(orders.length, 1)
    assert.equal(p.cash, results[0].cash)
    await assert.rejects(preview(), { reason: 'too-small' })
    a.fees = async () => ({ fees, headroom: 5 })
    await run()
    assert.equal(orders[1][0], 'Buy')
  })
}

for (const shares of [2, 5]) {
  test(`a released purchase does not end a move of ${shares} shares after its sale`, async () => {
    const { a, run, orders, results } = wallet()
    a.held = async () => shares
    const place = a.place
    a.place = async (r, o) => {
      const reason = await place(r, o)
      if (orders.length === 2) results[1] = 'released'
      return reason
    }
    const p = await run()
    assert.deepEqual([p.status, p.stopReason, p.bought], ['stopped', 'failed', 0])
    a.fees = async () => ({ fees, headroom: 1_000_000 })
    assert.equal((await readRolls(a))[0].status, 'stopped')
    await assert.rejects(run(), { reason: 'too-small' })
    assert.equal(orders.length, 2)
    a.fees = async () => ({ fees, headroom: 5 })
    assert.equal((await run()).status, 'done')
    assert.equal(orders[2][0], 'Buy')
  })
}

test('a sale with no net proceeds is too small even for the last part', async () => {
  const { a, run, results } = wallet()
  a.held = async () => 2
  const place = a.place
  a.place = async (r, o) => {
    await place(r, o)
    results[0].cash = 0
    return null
  }
  assert.equal((await run()).stopReason, 'too-small')
})

test('a sale must pay for one share after fees and headroom', async () => {
  for (const extra of [0, 1]) {
    const { a, preview, orders } = wallet()
    a.held = async () => 2
    a.fees = async () => ({ fees, headroom: 484964 + extra })
    if (extra) await assert.rejects(preview(), /too-small/)
    else assert.ok((await preview()).order)
    assert.equal(orders.length, 0)
  }
})
test('uncertain refusal blocks a second call, late application buys first', async () => {
  const { a, run, orders, results } = wallet()
  const place = a.place
  a.place = async (r, o) => {
    await place(r, o)
    results[0] = 'pending'
    return 'refused'
  }
  assert.equal((await run()).status, 'recovering')
  assert.equal((await run()).status, 'recovering')
  assert.equal(orders.length, 1)
  results[0] = { shares: 3, cash: 1200000 }
  assert.equal((await readRolls(a))[0].sold, 3)
  assert.equal(orders.length, 1)
  a.place = place
  await run()
  assert.deepEqual(orders[1].slice(0, 2), ['Buy', 2])
})
for (const [from, to, moves] of [
  ['n10-000008', 'n10-000009', true],
  ['n20-000099', 'n20-000100', true],
  ['n10-000008', 'n20-000009', false],
  ['n10-000008', 'w209203251500-000001', false],
  ['w209103251500-000001', 'n10-000009', false],
  ['n10-000009', 'n10-000008', false],
  ['w209203251500-000001', 'w209103251500-000001', false],
])
  test(`a position ${moves ? 'moves' : 'does not move'} from ${from} to ${to}`, async () => {
    const f = wallet([from, to])
    if (moves) assert.equal((await f.run()).status, 'done')
    else await assert.rejects(f.run(), { reason: 'market' })
  })

for (const [name, change] of [
  ['feed', { feed: 'usd2', oracleEventId: 'usd2-n10-000009' }],
  ['oracle key', { oraclePubkey: 'cd'.repeat(32) }],
  ['unit', { unit: 'eur' }],
  ['precision', { precision: 1 }],
  ['end date', { endsAt: '2091-03-25T15:00:00Z' }],
] as const)
  test(`a position does not move to a market with another ${name}`, async () => {
    const f = wallet(['n10-000008', 'n10-000009'])
    const { next, old } = f
    // The same end date is no later market.
    Object.assign(next.numeric, change)
    const { oracleEventId: eventId, oraclePubkey, precision } = next.numeric
    next.conditionId = ctfNumericConditionId(
      { eventId, oraclePublicKey: oraclePubkey },
      { loBound: 0, hiBound: 200, precision },
    )
    for (const m of [old, next]) m.numericStatus.currentConditionId = next.conditionId
    await assert.rejects(f.run(), { reason: 'market' })
    assert.equal(f.orders.length, 0)
  })

test('a target that ends while the Score is read gets no sale', async () => {
  const { a, preview, next, orders } = wallet()
  const p = await preview()
  const score = a.score
  a.score = async () => {
    next.numericStatus.end = { reason: 'knock-out' }
    return score()
  }
  assert.equal((await runRoll(a, p)).stopReason, 'market')
  assert.equal(orders.length, 0)
})

test('a move stops when its target ends after a sale', async () => {
  const { a, preview, next, orders } = wallet()
  const p = await preview()
  const place = a.place
  a.place = async (...order) => {
    const stop = await place(...order)
    next.numericStatus.end = { reason: 'knock-out' }
    return stop
  }
  const stopped = await runRoll(a, p)
  assert.deepEqual([stopped.stopReason, stopped.canContinue], ['market', false])
  assert.deepEqual(
    orders.map(([side]) => side),
    ['Sell'],
  )
})

test('a preview names both markets', async () => {
  const { preview, old, next } = wallet()
  const p = await preview()
  assert.deepEqual([p.source, p.target], [old.numeric, next.numeric])
})

test('the target cannot change between preview and start', async () => {
  const { a, preview, old, orders } = wallet()
  const p = await preview()
  old.numericStatus.currentConditionId = old.conditionId
  const stopped = await runRoll(a, p)
  assert.equal(stopped.stopReason, 'market')
  assert.equal(stopped.canContinue, false)
  assert.equal(orders.length, 0)
})

/** The error of the real client when `fetch` fails, or when the connection ends in the answer. */
function lostConnection(t: TestContext, inAnswer = false) {
  const body = () => new ReadableStream({ start: (c) => c.error(new TypeError('terminated')) })
  t.mock.method(globalThis, 'fetch', async () => {
    if (inAnswer) return new Response(body())
    throw new TypeError('Failed to fetch')
  })
  return new BitcasterEngineClient({ baseUrl: 'http://engine.test' }).getParticipationScore()
}

for (const [name, refuse] of [
  ['no price', () => refusedNumericPreview('temporarily_unavailable', 'order-price-unavailable')],
  ['a fault of the engine', () => Promise.reject(new EngineClientError(502, ''))],
  ['a lost connection', lostConnection],
  ['a connection that ends in the answer', (t: TestContext) => lostConnection(t, true)],
] as const)
  test(`${name} after the sale does not end a move`, { timeout: 5000 }, async (t) => {
    const { a, preview, orders } = wallet()
    const p = await preview()
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2e12 })
    t.mock.method(performance, 'now', () => Date.now())
    const { preview: price, market, score, fees } = a
    const faults = [0, 0, 0, 0]
    // Two faults of each read directly after the first sale.
    const fault = <T>(read: number, answer: T) => {
      if (orders.length !== 1 || ++faults[read] > 2) return answer
      setImmediate(() => t.mock.timers.tick(2000))
      return refuse(t) as T
    }
    a.preview = async (r) => {
      const answer = await price(r)
      answer.numeric.readingNumber += faults[0]
      return fault(0, answer)
    }
    if (name !== 'no price') {
      a.market = async (id) => fault(1, await market(id))
      a.score = async () => fault(2, await score())
      a.fees = async () => fault(3, await fees())
    }
    const place = a.place
    a.place = async (r, o, end) => {
      // The wait for a price takes no time from the order.
      assert.equal(end - Date.now(), 60_000)
      return place(r, o)
    }
    assert.equal((await runRoll(a, p)).status, 'done')
    assert.equal(Math.min(...(name === 'no price' ? [faults[0]] : faults)) > 2, true)
  })

test('a lost connection that does not come back stops the move', { timeout: 5000 }, async (t) => {
  const { a, preview, orders } = wallet()
  const p = await preview()
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let reads = 0
  a.preview = async () => {
    reads++
    setImmediate(() => t.mock.timers.tick(1000))
    return lostConnection(t) as never
  }
  assert.equal((await runRoll(a, p)).stopReason, 'interrupted')
  assert.deepEqual([reads, orders.length], [6, 0])
  await new Promise(setImmediate)
})

test(
  'flow retry waits for a later reading and does not retry a price failure',
  { timeout: 5000 },
  async (t) => {
    const { a, preview, orders } = wallet()
    const p = await preview()
    a.held = async () => 1
    t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2e12 })
    t.mock.method(performance, 'now', () => Date.now())
    const normal = a.preview
    let attempts = 0
    a.preview = async (r) => {
      if (r.side === 'Buy') return normal(r)
      attempts++
      if (attempts <= 2) {
        setImmediate(() => t.mock.timers.tick(attempts === 1 ? 1000 : 2000))
        if (attempts === 1)
          return refusedNumericPreview('insufficient_liquidity', 'numeric-flow-limit')
        const price = pricedNumericPreview(r, 500000)
        Object.assign(price.numeric, { readingIndex: 100, carryRatePpm: 0 })
        return price
      }
      return refusedNumericPreview('market_unavailable', 'numeric-near-bound')
    }
    assert.equal((await runRoll(a, p)).stopReason, 'price')
    assert.equal(attempts, 3)
    assert.equal(orders.length, 0)
  },
)

test('a release after refusal stops the part and contributes no shares or cash', async () => {
  const { a, run, orders, results } = wallet()
  const place = a.place
  a.place = async (r, o) => {
    await place(r, o)
    results[0] = 'released'
    return 'refused'
  }
  const p = await run()
  assert.deepEqual(
    [p.status, p.stopReason, p.sold, p.cash, p.canContinue],
    ['stopped', 'refused', 0, 0, true],
  )
  assert.equal(orders.length, 1)
})

test('both legs must meet the price rule before a sale', async () => {
  for (const leg of ['Sell', 'Buy']) {
    const { a, preview, orders } = wallet()
    const normal = a.preview
    a.preview = async (r) => {
      const p = await normal(r)
      if (r.side === leg && p.fullFillAvailable) p.numeric.readingIndex = leg === 'Sell' ? 180 : 30
      return p
    }
    await assert.rejects(preview(), /price/)
    assert.equal(orders.length, 0)
  }
})

test('a preview waits when the engine gets too many requests', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const { a, preview } = wallet()
  const normal = a.preview
  let busy = 0,
    waits = 0
  a.preview = async (r) => {
    if (busy-- <= 0) return normal(r)
    setImmediate(() => {
      waits++
      t.mock.timers.tick(2000)
    })
    throw new EngineClientError(429, '', 'rate_limited', undefined, 2)
  }
  busy = 5
  assert.ok((await preview()).order)
  assert.equal(waits, 5)
  busy = 6
  assert.equal((await preview()).order, null)
  await new Promise(setImmediate)
  a.preview = async () => {
    throw new EngineClientError(400, 'bad request')
  }
  await assert.rejects(preview(), /bad request/)
})

test('no preview follows the end of an attempt that waits', { timeout: 5000 }, async (t) => {
  const { a, preview } = wallet()
  const p = await preview()
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2e12 })
  t.mock.method(performance, 'now', () => Date.now())
  let previews = 0
  a.preview = async () => {
    // An attempt has 30 seconds.
    const time = ++previews === 1 ? 29_000 : 1_000
    setImmediate(() => t.mock.timers.tick(time))
    throw new EngineClientError(429, '', 'rate_limited', undefined, 2)
  }
  assert.equal((await runRoll(a, p)).stopReason, 'interrupted')
  const sent = previews
  t.mock.timers.tick(5_000)
  await new Promise(setImmediate)
  assert.equal(previews, sent)
})

test('a prepared order can retry only once per later reading', async () => {
  const { a, preview } = wallet()
  const { order } = await preview()
  assert.equal(await order.retryReady(), false)
  const normal = a.preview
  a.preview = async (r) => {
    const price = await normal(r)
    price.numeric.readingNumber++
    return price
  }
  assert.equal(await order.retryReady(), true)
  assert.equal(await order.retryReady(), false)
  a.preview = async () => {
    const none = refusedNumericPreview('temporarily_unavailable', 'order-price-unavailable')
    none.numeric.readingNumber = null
    return none
  }
  assert.equal(await order.retryReady(), false)
})

test('random one-year carry prices bracket the exact threshold', () => {
  const random = mulberry32(611)
  const market = { lower: 0, upper: 100000, endsAt: new Date(31536000000).toISOString() }
  for (let i = 0; i < 2000; i++) {
    const readingIndex = 10000 + Math.floor(random() * 70000)
    const carryRatePpm = Math.floor(random() * 400001) - 200000
    const numeric = { readingTime: 0, readingIndex, carryRatePpm, parameterRevision: 2 }
    const hi = readingIndex * (1000000 - carryRatePpm)
    const side = i % 2 ? 'LO' : 'HI'
    const value = side === 'HI' ? hi : 1e11 - hi
    const price = Math.floor(value / 100000) + 10000
    for (const worstPrice of [price, price + 1])
      assert.equal(
        rollPriceAllowed(market, side, 'Buy', { numeric, worstPrice }),
        worstPrice === price,
      )
  }
})

test('explicit shares must match the open roll', async () => {
  const { a, preview, old } = wallet()
  await a.start((await preview()).row)
  await assert.rejects(
    previewRoll(a, old.conditionId + '-HI', 1),
    /open roll has 5 shares.*without --shares/i,
  )
  assert.equal((await preview()).row.shares, 5)
})

test('flow retry rechecks the target after the later preview', async () => {
  const { a, next, preview } = wallet()
  const { order } = await preview()
  const normal = a.preview
  a.preview = async (r) => {
    const p = await normal(r)
    next.numericStatus.end = {}
    p.numeric.readingNumber++
    return p
  }
  await assert.rejects(order.retryReady(), /market/)
})

test('unspent cash cannot reopen a completed roll when prices fall', async () => {
  const { a, run } = wallet()
  assert.equal((await run()).status, 'done')
  let calls = 0
  a.preview = async (r) => {
    calls++
    const p = pricedNumericPreview(r, 490000)
    Object.assign(p.numeric, { readingIndex: 100, carryRatePpm: 0 })
    return p
  }
  const [p] = await readRolls(a)
  assert.deepEqual([p.status, p.stopReason, p.canContinue, calls], ['done', null, false, 0])
  assert.equal((await a.rows())[0].stopReason, 'done')
})

for (const side of ['Buy', 'Sell'])
  for (const failure of ['price', 'near-bound', 'no-fill']) {
    test(`smaller ${side} after ${failure}`, async () => {
      const { a, run, orders } = wallet()
      const normal = a.preview
      a.preview = async (r) => {
        const p = await normal(r)
        if (r.side === side && p.fullFillAvailable && r.faceAmountSubunits === 3 * face) {
          if (failure === 'near-bound')
            return refusedNumericPreview('insufficient_liquidity', 'numeric-near-bound')
          if (failure === 'price') p.numeric.readingIndex = side === 'Buy' ? 90 : 110
          else p.fullFillAvailable = false
        }
        return p
      }
      const result = await run()
      assert.equal(result.status, 'done')
      assert.deepEqual(orders.find((o) => o[0] === side).slice(0, 2), [side, 2])
    })
  }

test('unexpected wallet failure interrupts a roll', async () => {
  const { a, preview } = wallet()
  const plan = await preview()
  a.place = async () => {
    throw Error('storage')
  }
  assert.equal((await runRoll(a, plan)).stopReason, 'interrupted')
})

test('a Score stop survives a fresh preview and permits continuation', async () => {
  const { a, run, preview } = wallet()
  a.place = async () => 'score'
  assert.equal((await run()).stopReason, 'score')
  assert.equal((await preview()).progress.stopReason, 'score')
})

test('a missing sale fee is a funds stop', async () => {
  const { a, preview } = wallet()
  const plan = await preview()
  a.fees = async () => null
  assert.equal((await runRoll(a, plan)).stopReason, 'funds')
})

test('a later order without Score for its deposit stops before its preparation', async () => {
  const { a, run, orders } = wallet()
  let balance = 120
  let placed = 0
  a.score = async () => ({ enabled: true, balance })
  const place = a.place
  a.place = async (...args) => {
    placed++
    balance = 100
    return place(...args)
  }
  const stopped = await run()
  assert.deepEqual([stopped.stopReason, stopped.purchaseScore, orders.length], ['score', 40, 1])
  assert.equal(placed, 1)
})

test('a run starts only with Score for one deposit and ten orders', async () => {
  const { a, run, preview, orders } = wallet()
  let balance = 119
  a.score = async () => ({ enabled: true, balance })
  assert.equal((await preview()).progress.purchaseScore, 21)
  const stopped = await run()
  assert.deepEqual([stopped.stopReason, stopped.purchaseScore, orders.length], ['score', 21, 0])
  assert.equal((await readRolls(a))[0].stopReason, 'score')
  balance = 120
  assert.equal((await preview()).progress.purchaseScore, undefined)
  const place = a.place
  a.place = async (...args) => {
    balance -= 2
    return orders.length === 2 ? 'score' : place(...args)
  }
  const later = await run()
  assert.deepEqual([later.stopReason, later.purchaseScore, orders.length], ['score', 26, 2])
  a.place = place
  a.score = async () => ({ enabled: false, balance: 0 })
  assert.equal((await run()).status, 'done')
})

test('the deposit before a sale covers the larger purchase after it', async () => {
  const { a, run, preview, orders } = wallet(undefined, [200, 220])
  let balance = 294
  a.score = async () => ({ enabled: true, balance })
  a.held = async () => 100
  a.preview = async (r) => {
    const p = pricedNumericPreview(r, 500000)
    const readingIndex = r.side === 'Sell' ? 100 : 110
    Object.assign(p.numeric, { readingIndex, carryRatePpm: 0, maxFaceAmountSubunits: 400 * face })
    return p
  }
  const short = await preview()
  assert.deepEqual([short.deposit, short.progress.purchaseScore], [275, 21])
  assert.deepEqual([(await run()).stopReason, orders.length], ['score', 0])
  balance = 295
  assert.equal((await preview()).progress.purchaseScore, undefined)
  await run()
  assert.deepEqual([orders[0].slice(0, 2), orders[1][0]], [['Sell', 100], 'Buy'])
})

test('a later sale starts only with the tariff of its purchase', async () => {
  const { a, run, orders } = wallet()
  let balance = 120
  a.score = async () => ({ enabled: true, balance })
  const place = a.place
  a.place = async (...args) => {
    if (orders.length === 1) balance = 109
    return place(...args)
  }
  const stopped = await run()
  assert.deepEqual([stopped.stopReason, stopped.purchaseScore, orders.length], ['score', 31, 2])
  balance = 120
  a.place = async (...args) => {
    balance = 110
    return place(...args)
  }
  assert.equal((await run()).status, 'done')
})
