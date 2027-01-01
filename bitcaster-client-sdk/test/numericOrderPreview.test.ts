import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BitcasterEngineClient } from '../src/engineClient.ts'
import {
  decodePreviewFokOrderResponse,
  decodePreviewNumericOrderResponse,
  type PreviewFokOrderRequest,
} from '../src/fokOrderPreview.ts'
import { validateOrderIntent } from '../src/orderValidation.ts'
import {
  buildNumericTradeTicket,
  NUMERIC_PRICE_TOLERANCE_SUBUNITS,
  numericPriceLimit,
  TradeTicketError,
} from '../src/tradeTicket.ts'
import { mulberry32 } from './support/changedSample.ts'
import {
  NUMERIC_CONDITION_ID,
  NUMERIC_D,
  numericPreviewRequest,
  pricedNumericPreview,
  refusedNumericPreview,
} from './support/numericMarketFixture.ts'

const D = NUMERIC_D
const buy = numericPreviewRequest()
const sell = numericPreviewRequest({ side: 'Sell', price: 1 })

/** The example of the plan: five shares at 502,400. */
function example() {
  return pricedNumericPreview(buy, 502_400)
}

function refusesAnswer(answer: unknown, request: PreviewFokOrderRequest = buy) {
  assert.throws(() => decodePreviewNumericOrderResponse(answer, request))
  assert.throws(
    () => buildNumericTradeTicket({ previewRequest: request, previewResponse: answer }),
    (error) => error instanceof TradeTicketError && error.code === 'invalid-preview',
  )
}

test('the reader accepts the example answer and returns its facts', () => {
  const answer = example()
  assert.equal(answer.quotePaymentSubunits, 2_512_000)
  assert.deepEqual(decodePreviewNumericOrderResponse(answer, buy), answer)
})

test('the reader refuses each missing key and each key that the contract does not have', () => {
  const answer = example()
  for (const key of Object.keys(answer)) {
    const { [key as keyof typeof answer]: _, ...rest } = answer
    refusesAnswer(rest)
  }
  for (const key of Object.keys(answer.numeric)) {
    const { [key as keyof typeof answer.numeric]: _, ...numeric } = answer.numeric
    refusesAnswer({ ...answer, numeric })
  }
  refusesAnswer({ ...answer, indexValue: 2_222_222 })
  refusesAnswer({ ...answer, numeric: { ...answer.numeric, indexValue: 2_222_222 } })
})

test('the reader refuses each key with a value of a wrong type', () => {
  const answer = example()
  const wrong: Record<string, readonly unknown[]> = {
    fullFillAvailable: ['true', 1, null],
    reason: ['unknown', 1, null],
    previewRevision: [1, {}, ''],
    quotePaymentSubunits: ['2512000', 2_512_000.5, -2_512_000],
    averagePrice: ['502400', 502_400.5, 0],
    worstPrice: ['502400', 502_400.5, 0, D],
    currentLatestTradePrice: [502_400, 'null', 0],
    projectedFinalPrice: ['502400', 502_400.5, 0],
    priceDenominator: [1_000, '1000000', null],
    subsidyMayHelp: [true, 'false', null],
    numeric: [null, [], 'numeric'],
  }
  assert.deepEqual(Object.keys(wrong), Object.keys(answer))
  for (const [key, values] of Object.entries(wrong))
    for (const value of values) refusesAnswer({ ...answer, [key]: value })
  const wrongFacts: Record<string, readonly unknown[]> = {
    readingNumber: ['81234567', 1.5, -1],
    readingTime: ['1', 1.5, -1],
    readingIndex: [null, 0, -1, 1.5, 2 ** 53],
    carryRatePpm: [null, '0', -200_001, 200_001, 0.5],
    parameterRevision: [null, 0, -1, 2 ** 31, 1.5],
    maxFaceAmountSubunits: ['40000000', 40 * D + 1, -D],
    refusal: ['unknown', 'numeric-order-too-small', 1, false],
  }
  assert.deepEqual(Object.keys(wrongFacts), Object.keys(answer.numeric))
  for (const [key, values] of Object.entries(wrongFacts))
    for (const value of values)
      refusesAnswer({ ...answer, numeric: { ...answer.numeric, [key]: value } })
})

test('each of the two readers refuses the answer of the other one', () => {
  const { numeric: _, ...tenKeys } = example()
  const categorical = { ...tenKeys, currentLatestTradePrice: 500_000 }
  const request = numericPreviewRequest({ marketId: 'condition-YES' })
  assert.equal(decodePreviewFokOrderResponse(categorical, request).reason, 'fillable')
  assert.throws(() => decodePreviewNumericOrderResponse(categorical, request))
  assert.throws(() => decodePreviewNumericOrderResponse(tenKeys, buy))
  assert.throws(() => decodePreviewFokOrderResponse(example(), buy))
})

test('each row of the answer table gives its reason, its refusal and its price fields', () => {
  for (const request of [buy, sell]) {
    const fillable = decodePreviewNumericOrderResponse(
      pricedNumericPreview(request, 502_400),
      request,
    )
    assert.deepEqual(
      [fillable.fullFillAvailable, fillable.reason, fillable.numeric.refusal, fillable.worstPrice],
      [true, 'fillable', null, 502_400],
    )
  }
  for (const request of [
    numericPreviewRequest({ price: 502_399 }),
    numericPreviewRequest({ side: 'Sell', price: 502_401 }),
  ]) {
    const outside = decodePreviewNumericOrderResponse(
      pricedNumericPreview(request, 502_400),
      request,
    )
    assert.deepEqual(
      [outside.fullFillAvailable, outside.reason, outside.numeric.refusal, outside.worstPrice],
      [false, 'price_limit', null, 502_400],
    )
  }
  const rows = [
    ['insufficient_liquidity', 'numeric-position-limit'],
    ['insufficient_liquidity', 'numeric-flow-limit'],
    ['market_unavailable', 'numeric-near-bound'],
    ['market_unavailable', 'numeric-market-ended'],
    ['temporarily_unavailable', 'order-price-unavailable'],
  ] as const
  const reasons = ['insufficient_liquidity', 'market_unavailable', 'temporarily_unavailable']
  for (const [reason, refusal] of rows) {
    const refused = decodePreviewNumericOrderResponse(refusedNumericPreview(reason, refusal), buy)
    assert.deepEqual(
      [refused.fullFillAvailable, refused.reason, refused.numeric.refusal],
      [false, reason, refusal],
    )
    assert.deepEqual(
      [refused.quotePaymentSubunits, refused.averagePrice, refused.worstPrice],
      [null, null, null],
    )
    for (const other of [...reasons, 'fillable', 'price_limit', 'request_too_large'])
      if (other !== reason) refusesAnswer(refusedNumericPreview(other, refusal))
    refusesAnswer({ ...refusedNumericPreview(reason, refusal), fullFillAvailable: true })
    refusesAnswer({
      ...pricedNumericPreview(buy, 502_400),
      fullFillAvailable: false,
      reason,
      numeric: { ...example().numeric, refusal },
    })
  }
  // The preview does not ask custody, so it never names this refusal of an order.
  for (const reason of reasons) {
    refusesAnswer(refusedNumericPreview(reason, 'numeric-order-too-small'))
    refusesAnswer(refusedNumericPreview(reason, 'a-code-of-tomorrow'))
  }
  const noReading = refusedNumericPreview('temporarily_unavailable', 'order-price-unavailable')
  noReading.numeric.readingNumber = noReading.numeric.readingTime = null
  noReading.numeric.readingIndex =
    noReading.numeric.carryRatePpm =
    noReading.numeric.parameterRevision =
      null
  noReading.numeric.maxFaceAmountSubunits = null
  assert.equal(decodePreviewNumericOrderResponse(noReading, buy).numeric.readingNumber, null)
})

test('the reader refuses an answer whose facts disagree', () => {
  const answer = example()
  refusesAnswer({ ...answer, quotePaymentSubunits: answer.quotePaymentSubunits + 1 })
  refusesAnswer({ ...answer, quotePaymentSubunits: answer.quotePaymentSubunits - 1 })
  refusesAnswer({ ...answer, quotePaymentSubunits: 5 * buy.price })
  refusesAnswer({ ...answer, quotePaymentSubunits: null })
  refusesAnswer({ ...answer, averagePrice: 502_399 })
  refusesAnswer({ ...answer, projectedFinalPrice: 502_401 })
  refusesAnswer({ ...answer, worstPrice: null, averagePrice: null, projectedFinalPrice: null })
  refusesAnswer({ ...answer, fullFillAvailable: false })
  refusesAnswer({ ...answer, reason: 'price_limit' })
  refusesAnswer({ ...answer, numeric: { ...answer.numeric, readingNumber: null } })
  refusesAnswer({ ...answer, numeric: { ...answer.numeric, readingTime: null } })
  refusesAnswer({
    ...answer,
    numeric: { ...answer.numeric, readingNumber: null, readingTime: null },
  })
  refusesAnswer({ ...answer, numeric: { ...answer.numeric, maxFaceAmountSubunits: null } })
  // The order is larger than the largest size that the risk limits permit.
  refusesAnswer({ ...answer, numeric: { ...answer.numeric, maxFaceAmountSubunits: 4 * D } })
  assert.equal(
    decodePreviewNumericOrderResponse(
      { ...answer, numeric: { ...answer.numeric, maxFaceAmountSubunits: 5 * D } },
      buy,
    ).numeric.maxFaceAmountSubunits,
    5 * D,
  )
})

test('the reader refuses a request that a numeric market does not have', () => {
  const answer = example()
  refusesAnswer(answer, numericPreviewRequest({ tokenSide: 'Complement' }))
  refusesAnswer(
    { ...answer, quotePaymentSubunits: 502_400 * 5.5 },
    numericPreviewRequest({ faceAmountSubunits: 5.5 * D }),
  )
  refusesAnswer(answer, numericPreviewRequest({ faceAmountSubunits: 5_000 }))
  refusesAnswer(answer, numericPreviewRequest({ price: D }))
})

test('the payment is the number of shares times the price, and the fill flag follows the limit', () => {
  const random = mulberry32(20261228)
  for (let run = 0; run < 2_000; run += 1) {
    const side = random() < 0.5 ? 'Buy' : 'Sell'
    const shares = 1 + Math.floor(random() * 40)
    const price = 1 + Math.floor(random() * (D - 1))
    // Half of the limits are near the price.
    const limit =
      random() < 0.5
        ? Math.min(D - 1, Math.max(1, price + Math.floor(random() * 5) - 2))
        : 1 + Math.floor(random() * (D - 1))
    const request = numericPreviewRequest({ side, price: limit, faceAmountSubunits: shares * D })
    const answer = pricedNumericPreview(request, price)
    const inside = side === 'Buy' ? price <= limit : price >= limit
    const read = decodePreviewNumericOrderResponse(answer, request)
    assert.equal(read.fullFillAvailable, inside)
    assert.equal(read.quotePaymentSubunits, shares * price)
    assert.throws(() =>
      decodePreviewNumericOrderResponse({ ...answer, fullFillAvailable: !inside }, request),
    )
    const wrongPayment = answer.quotePaymentSubunits + (random() < 0.5 ? 1 : -1)
    assert.throws(() =>
      decodePreviewNumericOrderResponse({ ...answer, quotePaymentSubunits: wrongPayment }, request),
    )
  }
})

test('the ticket of the example has the limit of the price rule and the bound of the whole order', () => {
  const bought = buildNumericTradeTicket({ previewRequest: buy, previewResponse: example() })
  assert.deepEqual(bought, {
    marketId: `${NUMERIC_CONDITION_ID}-HI`,
    request: {
      outcomeId: 'HI',
      tokenSide: 'Outcome',
      side: 'Buy',
      price: 507_400,
      maxQuotePaymentSubunits: 5 * 507_400,
      minQuotePaymentSubunits: null,
      amountSubunits: 5 * D,
      minimumFillAmountSubunits: 5 * D,
      timeInForce: 'FOK',
    },
  })
  const lo = numericPreviewRequest({
    marketId: `${NUMERIC_CONDITION_ID}-LO`,
    side: 'Sell',
    price: 1,
  })
  const sold = buildNumericTradeTicket({
    previewRequest: lo,
    previewResponse: pricedNumericPreview(lo, 502_400),
  })
  assert.deepEqual(sold, {
    marketId: `${NUMERIC_CONDITION_ID}-LO`,
    request: {
      outcomeId: 'LO',
      tokenSide: 'Outcome',
      side: 'Sell',
      price: 497_400,
      maxQuotePaymentSubunits: null,
      minQuotePaymentSubunits: 5 * 497_400,
      amountSubunits: 5 * D,
      minimumFillAmountSubunits: 5 * D,
      timeInForce: 'FOK',
    },
  })
})

test('the limit of a ticket stays inside the prices of one share', () => {
  const limitOf = (request: PreviewFokOrderRequest, price: number) =>
    buildNumericTradeTicket({
      previewRequest: request,
      previewResponse: pricedNumericPreview(request, price),
    }).request
  assert.equal(limitOf(buy, D - 1 - NUMERIC_PRICE_TOLERANCE_SUBUNITS).price, D - 1)
  assert.equal(limitOf(buy, D - NUMERIC_PRICE_TOLERANCE_SUBUNITS).price, D - 1)
  assert.equal(limitOf(buy, D - 1).price, D - 1)
  assert.equal(limitOf(buy, D - 1).maxQuotePaymentSubunits, 5 * (D - 1))
  assert.equal(limitOf(sell, 1 + NUMERIC_PRICE_TOLERANCE_SUBUNITS).price, 1)
  assert.equal(limitOf(sell, NUMERIC_PRICE_TOLERANCE_SUBUNITS).price, 1)
  assert.equal(limitOf(sell, 1).price, 1)
  assert.equal(limitOf(sell, 1).minQuotePaymentSubunits, 5)
  // The same rule without a ticket, for a form that states a sum before the preview.
  assert.equal(numericPriceLimit('Buy', 508_000), 513_000)
  assert.equal(numericPriceLimit('Buy', D - 1), D - 1)
  assert.equal(numericPriceLimit('Sell', 508_000), 503_000)
  assert.equal(numericPriceLimit('Sell', 1), 1)
})

test('for each price, size and side the ticket has the limit for each share and the bound for all', () => {
  const random = mulberry32(61)
  for (let run = 0; run < 2_000; run += 1) {
    const side = random() < 0.5 ? 'Buy' : 'Sell'
    const shares = 1 + Math.floor(random() * 1_000)
    const edge = Math.floor(random() * 3 * NUMERIC_PRICE_TOLERANCE_SUBUNITS)
    const price =
      run % 3 === 0 ? 1 + edge : run % 3 === 1 ? D - 1 - edge : 1 + Math.floor(random() * (D - 1))
    const request = numericPreviewRequest({
      side,
      price: side === 'Buy' ? D - 1 : 1,
      faceAmountSubunits: shares * D,
    })
    const answer = pricedNumericPreview(request, price)
    answer.numeric.maxFaceAmountSubunits = shares * D
    const ticket = buildNumericTradeTicket({ previewRequest: request, previewResponse: answer })
    const limit = side === 'Buy' ? Math.min(price + 5_000, 999_999) : Math.max(price - 5_000, 1)
    assert.equal(ticket.request.price, limit)
    assert.equal(numericPriceLimit(side, price), limit)
    assert.equal(
      side === 'Buy'
        ? ticket.request.maxQuotePaymentSubunits
        : ticket.request.minQuotePaymentSubunits,
      shares * limit,
    )
    assert.equal(
      side === 'Buy'
        ? ticket.request.minQuotePaymentSubunits
        : ticket.request.maxQuotePaymentSubunits,
      null,
    )
    assert.equal(ticket.request.amountSubunits, shares * D)
    assert.equal(ticket.request.minimumFillAmountSubunits, shares * D)
  }
})

test('a price of the user is the limit, and only the price of the preview request is accepted', () => {
  const request = numericPreviewRequest({ price: 510_000 })
  const answer = pricedNumericPreview(request, 502_400)
  const ticket = buildNumericTradeTicket({
    previewRequest: request,
    previewResponse: answer,
    limitPrice: 510_000,
  })
  assert.equal(ticket.request.price, 510_000)
  assert.equal(ticket.request.maxQuotePaymentSubunits, 5 * 510_000)
  for (const limitPrice of [509_999, 510_001, 507_400])
    assert.throws(
      () =>
        buildNumericTradeTicket({ previewRequest: request, previewResponse: answer, limitPrice }),
      (error) => error instanceof TradeTicketError && error.code === 'invalid-preview',
    )
  const sale = numericPreviewRequest({ side: 'Sell', price: 500_000 })
  const sold = buildNumericTradeTicket({
    previewRequest: sale,
    previewResponse: pricedNumericPreview(sale, 502_400),
    limitPrice: 500_000,
  })
  assert.equal(sold.request.price, 500_000)
  assert.equal(sold.request.minQuotePaymentSubunits, 5 * 500_000)
})

test('no ticket exists for a refusal, for a price outside the limit or for a size above the maximum', () => {
  const noTicket = (request: PreviewFokOrderRequest, answer: unknown) =>
    assert.throws(
      () => buildNumericTradeTicket({ previewRequest: request, previewResponse: answer }),
      (error) => error instanceof TradeTicketError && error.code === 'invalid-preview',
    )
  for (const [reason, refusal] of [
    ['insufficient_liquidity', 'numeric-position-limit'],
    ['insufficient_liquidity', 'numeric-flow-limit'],
    ['market_unavailable', 'numeric-near-bound'],
    ['market_unavailable', 'numeric-market-ended'],
    ['temporarily_unavailable', 'order-price-unavailable'],
  ] as const)
    noTicket(buy, refusedNumericPreview(reason, refusal))
  const low = numericPreviewRequest({ price: 502_399 })
  noTicket(low, pricedNumericPreview(low, 502_400))
  const high = numericPreviewRequest({ side: 'Sell', price: 502_401 })
  noTicket(high, pricedNumericPreview(high, 502_400))
  const large = numericPreviewRequest({ faceAmountSubunits: 41 * D })
  noTicket(large, pricedNumericPreview(large, 502_400))
  noTicket(numericPreviewRequest({ tokenSide: 'Complement' }), example())
})

test('previewNumericOrder sends the request of today to the same route and reads the numeric answer', async () => {
  const calls: { url: string; body: unknown }[] = []
  let answer: unknown = example()
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: async (input, init) => {
      calls.push({ url: String(input), body: JSON.parse(String(init?.body)) })
      return new Response(JSON.stringify(answer), { status: 200 })
    },
  })
  assert.deepEqual(await client.previewNumericOrder(buy), example())
  assert.deepEqual(calls, [{ url: 'https://engine.example/api/v1/orders/preview', body: buy }])
  await assert.rejects(client.previewFokOrder(buy))
  const { numeric: _, ...tenKeys } = example()
  answer = tenKeys
  await assert.rejects(client.previewNumericOrder(buy))
})

test('previewNumericOrder ends when its caller stops it and the signer never answers', async () => {
  let fetchCalls = 0
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: () => new Promise<string>(() => {}),
    fetchImpl: async () => {
      fetchCalls += 1
      return new Response(JSON.stringify(example()), { status: 200 })
    },
  })
  const controller = new AbortController()
  const preview = client.previewNumericOrder(buy, controller.signal)
  const stopped = new Error('stopped')
  controller.abort(stopped)
  await assert.rejects(preview, (error) => error === stopped)
  assert.equal(fetchCalls, 0)
})

test('the order of a numeric market has no Complement, no comment and no note', () => {
  const order = {
    marketId: `${NUMERIC_CONDITION_ID}-HI`,
    outcomeId: 'HI',
    tokenSide: 'Outcome',
    side: 'Buy',
    price: 507_400,
    amountSubunits: 5 * D,
    baseAsset: 'sat',
    divisibility: D,
    timeInForce: 'FOK',
  }
  assert.deepEqual(validateOrderIntent(order), { valid: true })
  assert.deepEqual(validateOrderIntent({ ...order, comment: null, nostrNote: null }), {
    valid: true,
  })
  for (const [change, text] of [
    [{ tokenSide: 'Complement' }, /no Complement/],
    [{ comment: 'a comment' }, /no comment and no note/],
    [{ nostrNote: { content: 'a note' } }, /no comment and no note/],
  ] as const) {
    const result = validateOrderIntent({ ...order, ...change })
    assert.equal(result.valid, false)
    assert.match(result.valid ? '' : result.message, text)
    // Each other market keeps the rules of today.
    assert.deepEqual(
      validateOrderIntent({
        ...order,
        ...change,
        marketId: 'condition-HI',
        price: 507,
        amountSubunits: 5_000,
        divisibility: 1_000,
      }),
      { valid: true },
    )
  }
})
