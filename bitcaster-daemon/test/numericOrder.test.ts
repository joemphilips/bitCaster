import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { OrderDraftParams } from '../src/protocol.ts'
import {
  NUMERIC_D,
  numericRegistration,
  refusedNumericPreview,
} from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import {
  HI_MARKET_ID,
  LO_MARKET_ID,
  ORDER_ID,
  withNumericOrderBench,
  type NumericOrderBench,
} from './support/numericOrderBench.ts'

const draft = (change: Partial<OrderDraftParams> = {}): OrderDraftParams => ({
  marketId: HI_MARKET_ID,
  outcomeId: 'HI',
  side: 'Buy',
  amountSubunits: NUMERIC_D,
  timeInForce: 'FOK',
  ...change,
})

/** Preview the fees of the order and consent to them. */
async function consentTo(bench: NumericOrderBench, params: OrderDraftParams) {
  const preview = await bench.send({ method: 'order.fee-preview', params })
  assert.equal(preview.ok, true, preview.error)
  return { ...params, feeConsent: preview.result as never }
}

test('a numeric order reports the full purchase after a penalty', async (t) => {
  await withNumericOrderBench(t, { cash: [550_000] }, async (bench) => {
    bench.engine.score = 20
    const params = await consentTo(bench, draft())
    assert.equal((params.feeConsent as { purchaseScore: number }).purchaseScore, 102)
    const submitted = await bench.send({ method: 'order.submit', params })
    assert.equal(submitted.ok, false)
    assert.match(
      submitted.error!,
      /^insufficient Participation Score backing: have \d+ msat, need 102000 msat$/,
    )
    assert.equal(bench.engine.orders.length, 0)
    assert.equal(bench.recoveryWakes, 1)
    assert.equal((await bench.holdings()).locked.cash, 507_402)
    await bench.recoverAll()
    assert.deepEqual(await bench.journal(), ['terminal'])
    assert.deepEqual(await bench.holdings(), {
      available: { cash: 549_997, HI: 0, LO: 0 },
      locked: { cash: 0, HI: 0, LO: 0 },
    })
  })
})

const ENGINE_READS_OF_ONE_PREPARATION = [
  'GET /api/v1/markets/query',
  'GET /api/v1/markets/{condition}/registration',
  'GET /api/v1/settlement-capabilities/policy',
]

for (const { outcomeId = 'HI', side, price, limit, discovery } of [
  { side: 'Buy', price: undefined, limit: 507_400, discovery: NUMERIC_D - 1 },
  { side: 'Buy', price: 502_400, limit: 502_400, discovery: 502_400 },
  { side: 'Sell', price: undefined, limit: 497_400, discovery: 1 },
  { side: 'Sell', price: 480_000, limit: 480_000, discovery: 480_000 },
  { outcomeId: 'LO', side: 'Buy', price: undefined, limit: 507_400, discovery: NUMERIC_D - 1 },
  { outcomeId: 'LO', side: 'Sell', price: 480_000, limit: 480_000, discovery: 480_000 },
] as const)
  test(`the daemon ${side === 'Buy' ? 'buys' : 'sells'} two shares of ${outcomeId} of a numeric market ${price === undefined ? 'without a price' : `with the limit ${price}`}`, async (t) => {
    const marketId = outcomeId === 'HI' ? HI_MARKET_ID : LO_MARKET_ID
    const other = outcomeId === 'HI' ? 'LO' : 'HI'
    const held = { cash: [1_500_000], [outcomeId]: [3_000_000] }
    await withNumericOrderBench(t, held, async (bench) => {
      const { engine } = bench
      const params = draft({
        marketId,
        outcomeId,
        side,
        amountSubunits: 2 * NUMERIC_D,
        ...(price !== undefined && { price }),
      })
      const order = await consentTo(bench, params)
      assert.deepEqual(engine.previews, [
        {
          marketId,
          side,
          tokenSide: 'Outcome',
          price: discovery,
          faceAmountSubunits: 2 * NUMERIC_D,
        },
      ])
      const confirmed = {
        marketId,
        outcomeId,
        tokenSide: 'Outcome',
        side,
        price: limit,
        maxQuotePaymentSubunits: side === 'Buy' ? 2 * limit : null,
        minQuotePaymentSubunits: side === 'Sell' ? 2 * limit : null,
        amountSubunits: 2 * NUMERIC_D,
        minimumFillAmountSubunits: 2 * NUMERIC_D,
        timeInForce: 'FOK',
      }
      const consent = order.feeConsent as { request: unknown; feeFacts: Record<string, string> }
      assert.deepEqual(consent.request, { ...confirmed, consolidateProofs: false })

      const submitted = await bench.send({ method: 'order.submit', params: order })
      assert.equal(submitted.ok, true, submitted.error)
      assert.equal(engine.previews.length, 1, 'the submission asks for no other price')
      assert.equal(
        engine.requests.some((request) => request.includes('capacity')),
        false,
      )
      assert.deepEqual(
        [...new Set(engine.requests.slice(0, 6))].sort(),
        [...ENGINE_READS_OF_ONE_PREPARATION, 'POST /api/v1/orders/preview'].sort(),
      )
      assert.equal(engine.orders.length, 1)
      const { marketId: _, ...intent } = confirmed
      const admission = engine.orders[0]!.settlementCapabilityAdmission as Record<string, unknown>
      assert.equal(admission.marketId, marketId)
      assert.deepEqual(admission.orderIntent, {
        ...intent,
        baseAsset: 'sat',
        collateralUnit: 'msat',
        expiresAt: null,
      })
      assert.equal(engine.orders[0]!.comment, null)
      // The value of the daemon for each order: 300 seconds, at most 600 for this market.
      assert.equal(Number(engine.accepted!.artifact.expiry) * 1_000, Date.now() + 300_000)
      assert.deepEqual(await bench.journal(), ['order-submitted'])

      await bench.recoverAll()
      assert.deepEqual(await bench.journal(), ['terminal'])
      assert.equal(engine.orders.length, 1)
      const { feeFacts } = consent
      const fees =
        Number(feeFacts.settlementInputFeeSubunits) + Number(feeFacts.sourcePreparationFeeSubunits)
      const { available, locked } = await bench.holdings()
      assert.deepEqual(locked, { cash: 0, HI: 0, LO: 0 })
      const payment = 2 * engine.price
      assert.deepEqual(
        available,
        side === 'Buy'
          ? { cash: 1_500_000 - payment - fees, [outcomeId]: 5_000_000, [other]: 0 }
          : { cash: 1_500_000 + payment - fees, [outcomeId]: 1_000_000, [other]: 0 },
      )

      const status = await bench.send({
        method: 'order.status',
        params: { marketId, orderId: ORDER_ID },
      })
      assert.equal(status.ok, true, status.error)
      const { local } = status.result as { local: Record<string, unknown> }
      assert.equal(local.divisibility, NUMERIC_D)
      assert.equal(local.priceSubunits, limit)
      const history = await bench.send({ method: 'order.list' })
      assert.equal(history.ok, true, history.error)
      assert.match(JSON.stringify(history.result), new RegExp(ORDER_ID))
    })
  })

const FINAL_CODES = [
  { status: 403, code: 'numeric-market-ended' },
  { status: 409, code: 'numeric-near-bound' },
  { status: 409, code: 'numeric-position-limit' },
  { status: 409, code: 'numeric-order-too-small' },
] as const
const RESEND_CODES = [
  { status: 409, code: 'numeric-flow-limit' },
  { status: 503, code: 'order-price-unavailable' },
] as const

for (const answer of [...FINAL_CODES, ...RESEND_CODES])
  test(`a refusal with ${answer.code} keeps the proofs only until the authorization ends`, async (t) => {
    await withNumericOrderBench(t, { cash: [700_000] }, async (bench) => {
      const { engine } = bench
      const resend = RESEND_CODES.some(({ code }) => code === answer.code)
      const order = await consentTo(bench, draft())
      engine.answers = [answer]
      const refused = await bench.send({ method: 'order.submit', params: order })
      assert.equal(refused.ok, false)
      assert.equal(refused.code, answer.code)
      assert.equal(engine.orders.length, resend ? 30 : 1)
      for (const sent of engine.orders) assert.deepEqual(sent, engine.orders[0])
      assert.deepEqual(await bench.journal(), ['order-request-rejected'])
      assert.equal(bench.recoveryWakes, 1)
      const { locked } = await bench.holdings()
      // The input of the order: the bound of the purchase and its fee.
      assert.deepEqual(locked, { cash: 507_402, HI: 0, LO: 0 })

      const expiresAt = 1_800_000_300_000
      const { pending } = await bench.recover()
      assert.deepEqual(
        pending.map(({ retryAtMs }) => retryAtMs),
        [expiresAt + 1_000],
      )
      if (answer.code !== 'numeric-near-bound') return
      await bench.recoverAll()
      assert.deepEqual(await bench.journal(), ['terminal'])
      assert.deepEqual(await bench.holdings(), {
        available: { cash: 699_998 - 1, HI: 0, LO: 0 },
        locked: { cash: 0, HI: 0, LO: 0 },
      })
      assert.equal(engine.orders.length, 1, 'the recovery sends no order')
    })
  })

test('a lost read of the Score after the inputs are locked does not end the order', async (t) => {
  await withNumericOrderBench(t, { cash: [700_000] }, async (bench) => {
    const { engine } = bench
    const order = await consentTo(bench, draft())
    engine.lostScoreReads = 5
    const submitted = await bench.send({ method: 'order.submit', params: order })
    assert.equal(submitted.ok, true, submitted.error)
    assert.deepEqual([engine.lostScoreReads, engine.orders.length], [0, 1])
  })
})

test('the same order goes again after a refusal that can end, and the daemon sends nothing in the last 75 seconds', async (t) => {
  await withNumericOrderBench(t, { cash: [1_400_000] }, async (bench) => {
    const { engine } = bench
    const order = await consentTo(bench, draft())
    engine.answers = [...RESEND_CODES, 'accept']
    const submitted = await bench.send({ method: 'order.submit', params: order })
    assert.equal(submitted.ok, true, submitted.error)
    assert.equal(engine.orders.length, 3)
    assert.deepEqual(engine.orders[2], engine.orders[0])
    await bench.recoverAll()
    assert.equal((await bench.holdings()).available.HI, NUMERIC_D)

    // The authorization has 300 s, and the preparation takes 190 s of them. The attempts
    // start after 190 s and 210 s, not after 230 s.
    engine.accepted = null
    engine.orders.length = 0
    engine.answers = [RESEND_CODES[0]]
    bench.preparationMs = 190_000
    bench.waitMs = 20_000
    const late = await bench.send({
      method: 'order.submit',
      params: await consentTo(bench, draft()),
    })
    assert.equal(late.code, 'numeric-flow-limit')
    assert.equal(engine.orders.length, 2)
    assert.deepEqual(await bench.journal(), ['terminal', 'order-request-rejected'])
  })
})

for (const answer of ['accept-silently', 'no-answer'] as const)
  test(`the daemon only looks for an order without an answer (${answer})`, async (t) => {
    await withNumericOrderBench(t, { cash: [700_000] }, async (bench) => {
      const { engine } = bench
      const order = await consentTo(bench, draft())
      engine.answers = [answer]
      const unclear = await bench.send({ method: 'order.submit', params: order })
      assert.equal(unclear.code, 'order-submission-unconfirmed')
      assert.deepEqual(await bench.journal(), ['order-requested'])
      assert.equal(bench.recoveryWakes, 1)

      engine.answers = ['accept']
      await bench.recoverAll()
      assert.equal(engine.orders.length, 1, 'the recovery sends no order')
      assert.ok(
        engine.requests.includes('GET /api/v1/conditions/{condition}/orders/by-client-order-id'),
      )
      assert.deepEqual(await bench.journal(), ['terminal'])
      assert.deepEqual(await bench.holdings(), {
        available:
          answer === 'no-answer'
            ? { cash: 699_997, HI: 0, LO: 0 }
            : { cash: 700_000 - 502_400 - 3, HI: NUMERIC_D, LO: 0 },
        locked: { cash: 0, HI: 0, LO: 0 },
      })
    })
  })

test('a registration that differs from the mint in one fact locks no proof and sends no order', async (t) => {
  await withNumericOrderBench(t, { cash: [700_000], HI: [2_000_000] }, async (bench) => {
    const { engine, mint } = bench
    const orders = [
      await consentTo(bench, draft()),
      await consentTo(bench, draft({ side: 'Sell', price: 480_000 })),
    ]
    const before = await bench.holdings()
    const good = numericRegistration()
    const changed = (numeric: Partial<typeof good.numeric>) => ({
      ...good,
      numeric: { ...good.numeric, ...numeric },
    })
    const registrations: Array<[string, Record<string, unknown> | null]> = [
      ['no registration', null],
      ['another kind', { ...good, numeric: null }],
      ['condition', { ...good, conditionId: 'ab'.repeat(32) }],
      ['divisibility', { ...good, divisibility: 1_000 }],
      ['lower bound', changed({ lower: good.numeric.lower + 1 })],
      ['upper bound', changed({ upper: good.numeric.upper - 1 })],
      ['precision', changed({ precision: 1 })],
      ['unit', changed({ unit: 'msats/EUR' })],
      ['end', changed({ endsAt: new Date(Date.parse(good.numeric.endsAt) + 1_000).toISOString() })],
      ['oracle', changed({ oraclePubkey: 'cd'.repeat(32) })],
      ['event', changed({ oracleEventId: 'another-event' })],
    ]
    for (const [name, registration] of registrations) {
      engine.registration = registration
      const previews = engine.previews.length
      for (const order of orders) {
        const { feeConsent: _, ...params } = order
        assert.equal((await bench.send({ method: 'order.fee-preview', params })).ok, false, name)
        assert.equal((await bench.send({ method: 'order.submit', params: order })).ok, false, name)
      }
      // Without the facts of a numeric market, the daemon does not ask for a price.
      if (registration?.numeric == null) assert.equal(engine.previews.length, previews, name)
    }
    engine.registration = good
    await consentTo(bench, draft())
    assert.equal(engine.orders.length, 0)
    assert.deepEqual(await bench.journal(), [])
    assert.deepEqual(await bench.holdings(), before)
    assert.equal(
      mint.requests.some((request) => request.startsWith('POST')),
      false,
    )
  })
})

test('the daemon refuses what a numeric market does not take before it reads the mint', async (t) => {
  await withNumericOrderBench(t, { cash: [1_500_000] }, async (bench) => {
    const { engine, mint } = bench
    const params = draft({ amountSubunits: 2 * NUMERIC_D })
    const order = await consentTo(bench, params)
    const request = (order.feeConsent as { request: Record<string, unknown> }).request
    mint.requests.length = 0
    const comment = { content: 'hello', marketUrl: 'https://other.example/markets/x' }
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ tokenSide: 'Complement' }, /no Complement/],
      [{ minimumFillAmountSubunits: NUMERIC_D }, /no partial minimum/],
      [{ comment }, /no comment and no note/],
      [{ comment, nostrNote: { language: 'en' } }, /no comment and no note/],
      [{ nostrNote: { language: 'en' } }, /no comment and no note/],
      [{ price: NUMERIC_D }, /price must be an integer from 1 to 999999/],
      [{ amountSubunits: 1_500_000 }, /multiple of 1000000/],
    ]
    for (const [change, message] of cases) {
      const fees = await bench.send({
        method: 'order.fee-preview',
        params: { ...params, ...change } as never,
      })
      assert.equal(fees.ok, false)
      assert.match(fees.error!, message)
      const consented = Object.fromEntries(
        Object.entries(change).filter(([name]) => Object.hasOwn(request, name)),
      )
      const submitted = await bench.send({
        method: 'order.submit',
        params: {
          ...order,
          ...change,
          feeConsent: { ...order.feeConsent, request: { ...request, ...consented } },
        } as never,
      })
      assert.equal(submitted.ok, false)
      assert.match(submitted.error!, message)
    }
    assert.deepEqual(mint.requests, [])
    assert.equal(engine.previews.length, 1)
    assert.equal(engine.orders.length, 0)
    assert.deepEqual(await bench.journal(), [])
  })
})

test('the daemon makes no order from a preview that the market cannot fill', async (t) => {
  await withNumericOrderBench(t, { cash: [700_000], HI: [2_000_000] }, async (bench) => {
    const { engine, mint } = bench
    const refuses = async (params: OrderDraftParams) => {
      const fees = await bench.send({ method: 'order.fee-preview', params })
      assert.equal(fees.code, 'order-not-executable')
    }
    await refuses(draft({ price: 502_399 }))
    await refuses(draft({ side: 'Sell', price: 502_401 }))
    // A bound of the caller that is not the bound of the ticket.
    await refuses(draft({ price: 510_000, maxQuotePaymentSubunits: 502_400 }))
    engine.refusedPreview = refusedNumericPreview('market_unavailable', 'numeric-near-bound')
    await refuses(draft())
    await refuses(draft({ price: 510_000 }))
    assert.deepEqual(mint.requests, [])
  })
})

test('order.book refuses a numeric market and names the preview', async (t) => {
  await withNumericOrderBench(t, {}, async (bench) => {
    const book = () => bench.send({ method: 'order.book', params: { marketId: HI_MARKET_ID } })
    assert.deepEqual(await book(), {
      ok: false,
      code: 'numeric-market-no-book',
      error: 'A numeric market has no order book. Use `order preview` to see its price.',
    })
    // The names HI and LO do not make a market numeric.
    bench.engine.registration = { ...numericRegistration(), numeric: null }
    assert.deepEqual(await book(), {
      ok: true,
      result: { bids: [], asks: [], spread: 0, sequence: 0 },
    })
  })
})

test('a penalty after fee-preview requires a new approval before payment', async (t) => {
  await withNumericOrderBench(t, { cash: [900_000] }, async (bench) => {
    bench.engine.score = 101
    const params = await consentTo(bench, draft())
    assert.equal((params.feeConsent as { purchaseScore: number }).purchaseScore, 21)
    bench.engine.score -= 100
    const result = await bench.send({ method: 'order.submit', params })
    assert.equal(result.code, 'fee-consent-mismatch')
    assert.match(result.error!, /order fee-preview/)
    assert.equal(bench.recoveryWakes, 1)
    assert.equal(bench.engine.orders.length, 0)
  })
})

for (const penalty of [0, 100])
  test(`one approval pays once when a penalty of ${penalty} arrives during the payment`, async (t) => {
    await withNumericOrderBench(t, { cash: [900_000] }, async (bench) => {
      bench.engine.score = 20
      const params = await consentTo(bench, draft())
      bench.engine.penaltyDuringPayment = penalty
      const result = await bench.send({ method: 'order.submit', params })
      assert.equal(result.ok, penalty === 0, result.error)
      if (!result.ok) assert.equal(result.code, 'fee-consent-mismatch')
      assert.deepEqual(bench.engine.scorePayments, ['102000'])
      assert.equal(bench.engine.orders.length, penalty === 0 ? 1 : 0)
    })
  })

for (const balance of [101, 102])
  test(`a legacy approval permits no purchase at ${balance} Score`, async (t) => {
    await withNumericOrderBench(t, { cash: [700_000] }, async (bench) => {
      bench.engine.score = balance
      const params = await consentTo(bench, draft())
      delete (params.feeConsent as { purchaseScore?: number }).purchaseScore
      const result = await bench.send({ method: 'order.submit', params })
      assert.equal(result.ok, balance === 102, result.error)
      if (!result.ok) assert.equal(result.code, 'fee-consent-mismatch')
    })
  })
