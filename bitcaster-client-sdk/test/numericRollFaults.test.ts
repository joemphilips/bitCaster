import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import * as engine from '../src/engineClient.ts'
import * as roll from '../src/numericRoll.ts'
import { ctfNumericConditionId } from '../src/ctfNumericCondition.ts'
import { mulberry32 } from './support/changedSample.ts'
import * as fixture from './support/numericMarketFixture.ts'

const face = fixture.NUMERIC_D
const answer = {
  status: 'filled',
  remainingAmountSubunits: 0,
  fills: [],
  baseAsset: 'sat',
  divisibility: face,
  activeSettlementGroup: null,
}
const regular = { kind: 'regular', unit: 'msat' } as const
const fees = {
  settlementInputFeeSubunits: '8',
  sourcePreparationFeeSubunits: '7',
  consolidationFeeSubunits: '3',
  sourceMode: 'wallet-send',
  sourcePreparationAsset: regular,
  settlementAsset: regular,
  consolidationAsset: regular,
} as const

/** One move with random faults, then its continuation without faults. */
async function rollOnce(t: TestContext, seed: number) {
  const random = mulberry32(seed)
  const draw = (n: number) => Math.floor(random() * n)
  const shares = 1 + draw(12)
  const start = Date.now()
  const end = start + 3600000
  const markets = [0, 1].map((i) => {
    const lower = i * 400,
      upper = 1000 + i * 600
    const eventId = 'usd1-n10-00000' + (i + 1)
    const numeric = {
      ...fixture.numericRegistration().numeric,
      lower,
      upper,
      oracleEventId: eventId,
      endsAt: new Date(end + i * 3600000).toISOString(),
    }
    const conditionId = ctfNumericConditionId(
      { eventId, oraclePublicKey: numeric.oraclePubkey },
      { loBound: lower, hiBound: upper, precision: 0 },
    )
    return { conditionId, numeric }
  })
  const market = markets[0].conditionId + '-HI'
  const goal = (sold: number) => Math.ceil((sold * 6) / 5)
  let row: roll.Roll
  const results: roll.RollResult[] = []
  let sold = 0,
    bought = 0
  // An unresolved buy keeps its reserve locked.
  const wallet = { cash: 0, locked: 0 }
  let settle: (() => void) | undefined
  let faults = false,
    // This fault can end the first run before the move is done.
    mayStop = false
  // runRoll catches adapter errors, so check the recorded violations outside it.
  const violations: string[] = []
  const check = (ok: boolean, what: string) => ok || violations.push(what)
  const fault = (n: number) => (faults ? draw(n) : -1)
  // One failure passes with its repeat. A longer outage can end the run.
  let failedLast = false,
    offline = 0
  function read<T>(value: T) {
    if (faults && offline === 0 && fault(150) === 0) {
      mayStop = true
      offline = 3 + draw(30)
    }
    if (faults && offline > 0) {
      offline--
      throw new engine.EngineFetchError()
    }
    const f = failedLast ? -1 : fault(25)
    failedLast = f >= 0 && f < 3
    if (f === 0) throw new engine.EngineFetchError()
    if (f === 1) throw new engine.EngineClientError(502, '')
    if (f === 2) throw new engine.EngineClientError(429, '', 'rate_limited', undefined, 1 + draw(3))
    if (f === 3) t.mock.timers.tick(1 + draw(1500))
    return value
  }
  const readings = new Map<string, number>()
  const price = (sell: boolean, n: number) => (sell ? 700000 : 250000) + (n % 5) * 1000
  const currentConditionId = markets[1].conditionId
  const adapter: roll.RollAdapter = {
    mint: 'mint',
    rows: async () => {
      if (faults && !mayStop && (settle || fault(40) === 0)) throw 'crash'
      return row ? [row] : []
    },
    result: async (_, link) => results[Number(link.operationId)],
    start: async (r) => (row = { ...r, revision: r.revision + 1, stopReason: null }),
    stop: async (r, stopReason) => (row = { ...r, revision: r.revision + 1, stopReason }),
    held: async () => shares - sold,
    market: async (id) => {
      read(null)
      if (Date.now() < end && fault(220) === 0) t.mock.timers.setTime(end)
      const numericStatus = { end: null, resultValue: null, index: null, currentConditionId }
      return { ...markets.find((m) => m.conditionId === id)!, numericStatus }
    },
    score: async () => read({ enabled: true, balance: 200 }),
    fees: async () => read({ fees, headroom: 5 }),
    preview: async (r) => {
      read(null)
      const n = Math.floor((Date.now() - start) / 2000)
      const flow = 7 + (n % 5),
        size = 6 + (((seed >>> 0) + sold + bought) % 6)
      const f = fault(18)
      const noPrice = f === 0,
        noFlow = f === 1
      const max = noPrice || noFlow ? 0 : Math.min(flow, size) * face
      const limit = noFlow || flow < size ? 'numeric-flow-limit' : 'numeric-position-limit'
      const reason = noPrice ? 'temporarily_unavailable' : 'insufficient_liquidity'
      const p =
        r.faceAmountSubunits > max
          ? fixture.refusedNumericPreview(reason, noPrice ? 'order-price-unavailable' : limit)
          : fixture.pricedNumericPreview(r, price(r.side === 'Sell', n))
      Object.assign(p.numeric, {
        readingNumber: n,
        readingTime: Date.now(),
        readingIndex: 700 + (n % 5),
        carryRatePpm: 0,
        maxFaceAmountSubunits: max,
      })
      readings.set(r.marketId, p.fullFillAvailable ? n : -1)
      return p as Awaited<ReturnType<roll.RollAdapter['preview']>>
    },
    async place(r, { ticket, retryReady, bound }, deadline) {
      const { marketId, request } = ticket
      const sell = request.side === 'Sell',
        q = request.amountSubunits / face
      const operationId = String(results.length)
      check(deadline === Date.now() + 60000, 'shortened send window')
      check(!settle && r.revision === row.revision, 'unresolved operation')
      check(sell ? sold + q <= shares : bought + q <= goal(sold), 'share limit')
      const debit = q * request.price + 18
      check(sell || (debit <= bound && bound <= wallet.cash), 'cash limit')
      const kind = sell ? 'sale' : 'purchase'
      row = { ...r, revision: r.revision + 1, orders: [...r.orders, { operationId, kind }] }
      results.push('pending')
      wallet.locked = sell ? 0 : bound
      wallet.cash -= wallet.locked
      let last = -1,
        unknown = false,
        filled = false,
        payment = 0
      const body = { ...request, operationId } as unknown as engine.SubmitOrderRequest
      const expected = JSON.stringify(body)
      const client = new engine.BitcasterEngineClient({
        baseUrl: 'https://engine.test',
        authorization: ({ url }) => {
          if (url.endsWith('/orders') && fault(60) === 0) {
            mayStop = true
            t.mock.timers.setTime(deadline + 1)
          }
          return 'test'
        },
        fetchImpl: async (url, init) => {
          if (String(url).endsWith('/automatic')) return new Response()
          check(String(url).endsWith('/' + marketId + '/orders'), 'wrong market')
          const n = readings.get(marketId)!
          check(!unknown && init?.body === expected, 'unsafe resend')
          check(Date.now() < deadline && n > last, 'late or stale send')
          last = n
          const f = fault(12)
          if (f === 0) throw new engine.EngineClientError(503, '', 'order-price-unavailable')
          if (f === 1) throw new engine.EngineClientError(409, '', 'numeric-flow-limit')
          payment = q * price(sell, n)
          if (f === 2 || f === 3) {
            mayStop = unknown = true
            filled = f === 2
            if (draw(3) === 0) throw new engine.EngineClientError(502, '')
            if (draw(2) === 0) throw new engine.EngineFetchError()
            t.mock.timers.tick(30001)
            throw new Error('timeout')
          }
          filled = true
          return Response.json({ ...answer, orderId: crypto.randomUUID() })
        },
      })
      // submitOrder runs runOrderQuoteRefreshRetry with isOrderAdmissionResendableError.
      const quoteRefreshRetry = {
        authorizationExpiresAtUnixSeconds: Math.ceil(Date.now() / 1000) + 300,
        divisibility: face,
        rollDeadline: deadline,
        retryReady,
      }
      const ok = await client.submitOrder(marketId, body, { quoteRefreshRetry }).catch(() => null)
      settle = () => {
        wallet.cash += wallet.locked
        wallet.locked = 0
        results[+operationId] = 'released'
        if (filled) {
          if (sell) sold += q
          else bought += q
          wallet.cash += (sell ? payment : -payment) - 18
          results[+operationId] = { shares: q, cash: payment + (sell ? -18 : 18) }
        }
        settle = undefined
      }
      if (!unknown && fault(24) !== 0) settle()
      return ok ? null : 'interrupted'
    },
  }
  const resume = async () => roll.runRoll(adapter, await roll.previewRoll(adapter, market))
  const preview = await roll.previewRoll(adapter, market)
  faults = true
  let p = await roll.runRoll(adapter, preview).catch((e) => {
    if (e !== 'crash' && !(e instanceof engine.EngineFetchError)) throw e
    faults = false
    mayStop = true
    return roll.readRolls(adapter).then((rows) => rows[0])
  })
  faults = false
  function verify() {
    assert.deepEqual(violations, [])
    assert.ok(wallet.cash >= 0 && sold <= shares && bought <= goal(sold))
    assert.deepEqual([p.sold, p.bought, p.cash], [sold, bought, wallet.cash + wallet.locked])
  }
  verify()
  if (!mayStop && Date.now() < end) assert.equal(p.status, 'done', p.stopReason ?? '')
  if (settle) {
    assert.equal(p.status, 'recovering')
    p = await resume()
    verify()
    assert.equal(p.status, 'recovering')
    settle()
    p = (await roll.readRolls(adapter))[0]
    verify()
  }
  if (p.status === 'stopped' && Date.now() < end) {
    assert.ok(p.canContinue)
    p = await resume()
    verify()
  }
  if (p.status === 'done') assert.deepEqual([sold, bought], [shares, goal(shares)])
  else assert.ok(Date.now() >= end && p.stopReason === 'market' && !p.canContinue)
}

test('a move survives random faults and restarts', { timeout: 60_000 }, async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2e12 })
  t.mock.method(performance, 'now', () => Date.now())
  const base = Number(process.env.ROLL_SEED ?? 1),
    count = Number(process.env.ROLL_SEEDS ?? 300)
  assert.ok(Number.isSafeInteger(base + count) && Number.isSafeInteger(count) && count > 0)
  const tick = () => {
    t.mock.timers.tick(1000)
    timer = setImmediate(tick)
  }
  let timer = setImmediate(tick)
  t.after(() => clearImmediate(timer))
  for (let seed = base; seed < base + count; seed++) {
    await rollOnce(t, seed).catch((cause) => {
      throw new Error('seed ' + seed, { cause })
    })
  }
})
