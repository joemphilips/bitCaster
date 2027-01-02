import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import {
  ctfRangeOrderLookupDelayMs,
  CtfRangeOrderLookupSchedule,
  projectCtfRangeOrderAdmissionResponse,
  recoverCtfRangeOrderRequest,
  type CtfRangeOrderAdmissionIdentity,
} from '../src/ctfRangeOrderAdmission.ts'
import {
  assertCtfRangeOrderPreparationTransition,
  type CtfRangeOrderPreparationLifecycle,
} from '../src/ctfRangeOrderJournal.ts'
import {
  BitcasterEngineClient,
  classifyOrderSubmissionFailure,
  classifyPublicOrderStatus,
  isOrderAdmissionResendableError,
  OrderQuoteRefreshWaitStopped,
  publicOrderBlocksRefund,
  publicOrderCanStillSettle,
  type CreateSettlementCapabilityRequest,
  type OrderLifecycleStatus,
} from '../src/engineClient.ts'
import { NUMERIC_ORDER_SEND_MARGIN_SECONDS } from '../src/orderQuoteRefreshRetry.ts'
import { NUMERIC_CONDITION_ID, NUMERIC_D } from './support/numericMarketFixture.ts'

const START_MS = 1_900_000_000_000
const MARKET_ID = `${NUMERIC_CONDITION_ID}-HI`
const ORDER_URL = `https://engine.example/api/v1/${MARKET_ID}/orders`
const LOOKUP_URL = `https://engine.example/api/v1/conditions/${NUMERIC_CONDITION_ID}/orders/by-client-order-id?clientOrderId=client-1`
const ORDER_ID = '22222222-2222-4222-8222-222222222222'

const ADMISSION: CreateSettlementCapabilityRequest = {
  stageIdempotencyKey: 'authorization-1',
  clientOrderId: 'client-1',
  marketId: MARKET_ID,
  orderIntent: {
    outcomeId: 'HI',
    tokenSide: 'Outcome',
    side: 'Buy',
    price: 507_400,
    maxQuotePaymentSubunits: 5 * 507_400,
    minQuotePaymentSubunits: null,
    amountSubunits: 5 * NUMERIC_D,
    minimumFillAmountSubunits: 5 * NUMERIC_D,
    baseAsset: 'sat',
    collateralUnit: 'msat',
    timeInForce: 'FOK',
    expiresAt: null,
  },
  artifact: 'Y2Fub25pY2FsLWFydGlmYWN0',
}
const BODY = { settlementCapabilityAdmission: ADMISSION, comment: null }

function identity(lifetimeSeconds: number): CtfRangeOrderAdmissionIdentity {
  return {
    rangeOperationId: 'range-1',
    conditionId: NUMERIC_CONDITION_ID,
    clientOrderId: 'client-1',
    marketId: MARKET_ID,
    artifactDigest: 'c'.repeat(64),
    authorizationExpiresAtUnixSeconds: START_MS / 1_000 + lifetimeSeconds,
  }
}

type Answer = (init: RequestInit | undefined, t: TestContext) => Response | Promise<Response>

function accepted(status: OrderLifecycleStatus, capability = true): Answer {
  return () =>
    Response.json({
      orderId: ORDER_ID,
      status,
      remainingAmountSubunits: status === 'filled' ? 0 : 5 * NUMERIC_D,
      fills: [],
      baseAsset: 'sat',
      divisibility: NUMERIC_D,
      activeSettlementGroup: null,
      ...(capability
        ? {
            settlementCapability: {
              reference: {
                artifactId: '11111111-1111-4111-8111-111111111111',
                bindingDigest: 'b'.repeat(64),
              },
              orderId: ORDER_ID,
              clientOrderId: 'client-1',
              marketId: MARKET_ID,
              artifactDigest: 'c'.repeat(64),
              state: 'bound',
              version: 1,
              authorizationExpiresAt: '2030-03-17T17:51:40.000Z',
              stageExpiresAt: '2030-03-17T17:52:40.000Z',
              settlementGroup: null,
            },
          }
        : {}),
    })
}

function problemResponse(status: number, code: string | null): Response {
  return new Response(
    JSON.stringify({
      type: `/errors/${code ?? 'unknown'}`,
      title: 'refused',
      status,
      ...(code === null ? {} : { code }),
      detail: 'refused',
    }),
    { status, headers: { 'content-type': 'application/problem+json' } },
  )
}

function problem(status: number, code: string | null): Answer {
  return () => problemResponse(status, code)
}

const noAnswer: Answer = () => Promise.reject(new TypeError('fetch failed'))
/** The request stays open until the time limit of one request. */
const neverAnswers: Answer = (init, t) => {
  setImmediate(() => t.mock.timers.tick(30_000))
  return new Promise((_, reject) =>
    init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true }),
  )
}

/**
 * One send of the wallet, as the app and the daemon do it: the loop of the SDK,
 * then the journal state from the answer. The last answer repeats.
 */
async function send(
  t: TestContext,
  answers: readonly Answer[],
  options: {
    retryReady?: () => Promise<boolean>
    sign?: () => void
    rollDeadline?: number
    lifetimeSeconds?: number
    divisibility?: number | null
  } = {},
) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS })
  t.mock.method(performance, 'now', () => Date.now())
  const lifetimeSeconds = options.lifetimeSeconds ?? 300
  const bodies: string[] = []
  const startSeconds: number[] = []
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: options.sign
      ? () => {
          options.sign!()
          return 'test'
        }
      : undefined,
    fetchImpl: async (input, init) => {
      assert.equal(String(input), ORDER_URL)
      assert.equal(init?.method, 'POST')
      bodies.push(String(init?.body))
      startSeconds.push((Date.now() - START_MS) / 1_000)
      return answers[Math.min(bodies.length, answers.length) - 1]!(init, t)
    },
  })
  let journal: CtfRangeOrderPreparationLifecycle = 'order-requested'
  let code: string | null | undefined
  let status: OrderLifecycleStatus | undefined
  let error: unknown
  try {
    const response = await client.submitOrder(MARKET_ID, BODY, {
      quoteRefreshRetry: {
        rollDeadline: options.rollDeadline,
        retryReady: options.retryReady,
        authorizationExpiresAtUnixSeconds: START_MS / 1_000 + lifetimeSeconds,
        // Null: a caller of today, which does not name the kind of the market.
        ...(options.divisibility === null
          ? {}
          : { divisibility: options.divisibility ?? NUMERIC_D }),
        onWaiting: ({ attempt }) =>
          queueMicrotask(() => t.mock.timers.tick(attempt === 1 ? 1_000 : 2_000)),
      },
    })
    // It throws for an answer without the capability of this order.
    projectCtfRangeOrderAdmissionResponse(response, identity(lifetimeSeconds))
    journal = 'order-submitted'
    status = response.status
  } catch (caught) {
    error = caught
    const failure = classifyOrderSubmissionFailure(caught)
    if (failure.kind === 'rejected') {
      assertCtfRangeOrderPreparationTransition(journal, 'order-request-rejected')
      journal = 'order-request-rejected'
      code = failure.code
    }
  }
  assert.equal(new Set(bodies).size <= 1, true, 'a resend changed the bytes')
  if (bodies.length > 0) assert.equal(bodies[0], JSON.stringify(BODY))
  return { journal, code, status, error, sends: bodies.length, startSeconds }
}

const POST_ROWS: readonly {
  readonly name: string
  readonly answers: readonly Answer[]
  readonly journal: CtfRangeOrderPreparationLifecycle
  readonly sends: number
  readonly code?: string | null
  readonly status?: OrderLifecycleStatus
}[] = [
  {
    name: '200 matched',
    answers: [accepted('matched')],
    journal: 'order-submitted',
    sends: 1,
    status: 'matched',
  },
  {
    name: '200 filled',
    answers: [accepted('filled')],
    journal: 'order-submitted',
    sends: 1,
    status: 'filled',
  },
  {
    name: '200 cancelled (killed)',
    answers: [accepted('cancelled')],
    journal: 'order-submitted',
    sends: 1,
    status: 'cancelled',
  },
  {
    name: '200 failed (refused at the fill)',
    answers: [accepted('failed')],
    journal: 'order-submitted',
    sends: 1,
    status: 'failed',
  },
  {
    name: '200 without the capability of the order',
    answers: [accepted('matched', false)],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: '503 order-price-unavailable two times, then 200',
    answers: [
      problem(503, 'order-price-unavailable'),
      problem(503, 'order-price-unavailable'),
      accepted('matched'),
    ],
    journal: 'order-submitted',
    sends: 3,
    status: 'matched',
  },
  {
    name: '409 numeric-flow-limit, then 200',
    answers: [problem(409, 'numeric-flow-limit'), accepted('filled')],
    journal: 'order-submitted',
    sends: 2,
    status: 'filled',
  },
  {
    name: '403 numeric-market-ended',
    answers: [problem(403, 'numeric-market-ended')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'numeric-market-ended',
  },
  {
    name: '409 numeric-near-bound',
    answers: [problem(409, 'numeric-near-bound')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'numeric-near-bound',
  },
  {
    name: '409 numeric-position-limit',
    answers: [problem(409, 'numeric-position-limit')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'numeric-position-limit',
  },
  {
    name: '409 numeric-order-too-small',
    answers: [problem(409, 'numeric-order-too-small')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'numeric-order-too-small',
  },
  {
    name: '400 order-invalid-request',
    answers: [problem(400, 'order-invalid-request')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'order-invalid-request',
  },
  {
    name: '402 of the Score tariff',
    answers: [problem(402, 'participation-score-insufficient')],
    journal: 'order-request-rejected',
    sends: 1,
    code: 'participation-score-insufficient',
  },
  {
    name: 'a resend, then a refusal',
    answers: [problem(503, 'order-price-unavailable'), problem(409, 'numeric-position-limit')],
    journal: 'order-request-rejected',
    sends: 2,
    code: 'numeric-position-limit',
  },
  {
    name: '503 order-processing-unavailable (accepted and not finished)',
    answers: [problem(503, 'order-processing-unavailable')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: 'another 409',
    answers: [problem(409, 'order-capability-not-current')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: 'a 409 without a code',
    answers: [problem(409, null)],
    journal: 'order-requested',
    sends: 1,
  },
  { name: '500', answers: [problem(500, 'internal')], journal: 'order-requested', sends: 1 },
  { name: 'no answer', answers: [noAnswer], journal: 'order-requested', sends: 1 },
  {
    name: 'the time limit of the request',
    answers: [neverAnswers],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: 'an unknown body',
    answers: [() => Response.json({ accepted: true })],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: 'a body that is no JSON',
    answers: [() => new Response('ok')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: 'a resend, then an answer that is not clear',
    answers: [problem(409, 'numeric-flow-limit'), problem(503, 'order-processing-unavailable')],
    journal: 'order-requested',
    sends: 2,
  },
  {
    name: 'a resend, then no answer',
    answers: [problem(503, 'order-price-unavailable'), noAnswer],
    journal: 'order-requested',
    sends: 2,
  },
  // A code counts only with its own status.
  {
    name: '409 order-price-unavailable',
    answers: [problem(409, 'order-price-unavailable')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: '503 numeric-flow-limit',
    answers: [problem(503, 'numeric-flow-limit')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: '409 numeric-market-ended',
    answers: [problem(409, 'numeric-market-ended')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: '403 numeric-position-limit',
    answers: [problem(403, 'numeric-position-limit')],
    journal: 'order-requested',
    sends: 1,
  },
  {
    name: '503 numeric-near-bound',
    answers: [problem(503, 'numeric-near-bound')],
    journal: 'order-requested',
    sends: 1,
  },
]

for (const row of POST_ROWS)
  test(`answer to the order: ${row.name} gives the journal state ${row.journal}`, async (t) => {
    const result = await send(t, row.answers)
    assert.equal(result.journal, row.journal)
    assert.equal(result.sends, row.sends)
    assert.equal(result.code, row.code)
    assert.equal(result.status, row.status)
  })

test('the class of each answer is final, resend or unclear, and only the exact pairs are resent', async () => {
  const statuses = [400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504]
  const codes = [
    'order-price-unavailable',
    'numeric-flow-limit',
    'numeric-market-ended',
    'numeric-near-bound',
    'numeric-position-limit',
    'numeric-order-too-small',
    'order-book-conflict',
    'order-quotes-refreshing',
    'order-processing-unavailable',
    'order-processing-conflict',
    'order-market-closed',
    'order-market-not-found',
    'settlement-capability-not-found',
    'settlement-capability-conflict',
    'settlement-capability-market-unavailable',
    'order-capability-not-current',
    'order-invalid-request',
    'a-code-of-tomorrow',
    null,
  ]
  const resent: Record<number, readonly string[]> = {
    409: ['order-book-conflict', 'numeric-flow-limit'],
    503: ['order-quotes-refreshing', 'order-price-unavailable'],
  }
  const finalByCode: Record<number, readonly string[]> = {
    403: ['numeric-market-ended'],
    404: ['order-market-not-found', 'settlement-capability-not-found'],
    409: [
      'order-processing-conflict',
      'order-market-closed',
      'settlement-capability-conflict',
      'settlement-capability-market-unavailable',
      'numeric-near-bound',
      'numeric-position-limit',
      'numeric-order-too-small',
    ],
  }
  // These refuse before any write, with each code.
  const finalByStatus = [400, 402, 413, 429]
  let answer = problemResponse(500, null)
  let sends = 0
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: async () => {
      sends += 1
      return answer
    },
  })
  const classes = new Set<string>()
  for (const status of statuses)
    for (const code of codes) {
      answer = problemResponse(status, code)
      const error = await client.submitOrder(MARKET_ID, BODY).catch((caught: unknown) => caught)
      const resend = isOrderAdmissionResendableError(error)
      const failure = classifyOrderSubmissionFailure(error)
      const name = `${status} ${code}`
      assert.equal(resend, code !== null && (resent[status]?.includes(code) ?? false), name)
      const final =
        finalByStatus.includes(status) ||
        (code !== null && (finalByCode[status]?.includes(code) ?? false))
      assert.deepEqual(failure, final ? { kind: 'rejected', code } : { kind: 'uncertain' }, name)
      assert.equal(resend && final, false, name)
      classes.add(resend ? 'resend' : final ? 'final' : 'unclear')
    }
  assert.equal(sends, statuses.length * codes.length)
  assert.deepEqual([...classes].sort(), ['final', 'resend', 'unclear'])
})

test('the resend of a numeric order ends 75 seconds before the real expiry', async (t) => {
  const result = await send(t, [problem(503, 'order-price-unavailable')], { lifetimeSeconds: 100 })
  // 1 s after the first refusal, then 2 s after each. No attempt starts at 25 s or later.
  assert.deepEqual(result.startSeconds, [0, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19, 21, 23])
  assert.ok(result.startSeconds.every((start) => 100 - start > NUMERIC_ORDER_SEND_MARGIN_SECONDS))
  assert.ok(result.error instanceof OrderQuoteRefreshWaitStopped)
  assert.equal(result.error.reason, 'expired')
  assert.equal(result.error.allAttemptsRefused, true)
  // The engine stored nothing, so the order is refused and the wallet stops.
  assert.equal(result.journal, 'order-request-rejected')
  assert.equal(result.code, 'order-price-unavailable')
})

test('the resend of a numeric order ends after 60 seconds when the expiry is far', async (t) => {
  const result = await send(t, [problem(409, 'numeric-flow-limit')], { lifetimeSeconds: 300 })
  assert.equal(result.sends, 30)
  assert.equal(result.startSeconds.at(-1), 57)
  assert.ok(result.error instanceof OrderQuoteRefreshWaitStopped)
  assert.equal(result.error.reason, 'budget')
  assert.equal(result.journal, 'order-request-rejected')
  assert.equal(result.code, 'numeric-flow-limit')
})

test('136 s of lifetime leave 61 s for sends: the 60 seconds of the loop end first', async (t) => {
  const result = await send(t, [problem(409, 'numeric-flow-limit')], { lifetimeSeconds: 136 })
  assert.equal(result.sends, 30)
  assert.equal((result.error as OrderQuoteRefreshWaitStopped).reason, 'budget')
})

test('132 s of lifetime leave 57 s for sends: the real expiry ends the loop first', async (t) => {
  const result = await send(t, [problem(409, 'numeric-flow-limit')], { lifetimeSeconds: 132 })
  assert.equal(result.sends, 29)
  assert.equal(result.startSeconds.at(-1), 55)
  assert.equal((result.error as OrderQuoteRefreshWaitStopped).reason, 'expired')
})

for (const [lifetimeSeconds, sends] of [
  [NUMERIC_ORDER_SEND_MARGIN_SECONDS - 5, 0],
  [NUMERIC_ORDER_SEND_MARGIN_SECONDS, 0],
  [NUMERIC_ORDER_SEND_MARGIN_SECONDS + 1, 1],
  [NUMERIC_ORDER_SEND_MARGIN_SECONDS + 2, 2],
] as const)
  test(`a numeric order with ${lifetimeSeconds} s of lifetime is sent ${sends} times`, async (t) => {
    const result = await send(t, [problem(503, 'order-price-unavailable')], { lifetimeSeconds })
    assert.equal(result.sends, sends)
    assert.ok(result.error instanceof OrderQuoteRefreshWaitStopped)
    assert.equal(result.error.reason, 'expired')
    // Nothing is open at the engine: the wallet stops, and the funds return at the expiry.
    assert.equal(result.journal, 'order-request-rejected')
    assert.equal(result.code, sends === 0 ? null : 'order-price-unavailable')
  })

for (const divisibility of [1_000, null])
  for (const [lifetimeSeconds, starts, reason] of [
    [100, 30, 'budget'],
    [20, 11, 'expired'],
  ] as const)
    test(`the loop of another market does not change: ${divisibility ?? 'no'} divisibility, ${lifetimeSeconds} s`, async (t) => {
      const result = await send(t, [problem(409, 'order-book-conflict')], {
        lifetimeSeconds,
        divisibility,
      })
      assert.equal(result.sends, starts)
      // With 20 s the last attempt starts 1 s before the expiry, as today.
      assert.equal(result.startSeconds.at(-1), lifetimeSeconds === 20 ? 19 : 57)
      assert.equal((result.error as OrderQuoteRefreshWaitStopped).reason, reason)
    })

test('an attempt in flight is not cut at the last start time', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: START_MS })
  t.mock.method(performance, 'now', () => Date.now())
  let answerNow: (response: Response | Promise<Response>) => void = () => {}
  let sends = 0
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: () => {
      sends += 1
      return new Promise<Response>((resolve) => {
        answerNow = resolve
      })
    },
  })
  let settled = false
  const result = client
    .submitOrder(MARKET_ID, BODY, {
      quoteRefreshRetry: {
        authorizationExpiresAtUnixSeconds: START_MS / 1_000 + 100,
        divisibility: NUMERIC_D,
      },
    })
    .finally(() => {
      settled = true
    })
  const turn = () => new Promise((resolve) => setImmediate(resolve))
  await turn()
  assert.equal(sends, 1)
  // The last start is at 25 s. The request of 0 s still waits for its answer at 26 s.
  t.mock.timers.tick(26_000)
  await turn()
  assert.equal(settled, false)
  answerNow(accepted('matched')(undefined, t))
  assert.equal((await result).status, 'matched')
  assert.equal(sends, 1)
})

test('recovery of a requested order only reads: not found stays open until the expiry', async () => {
  const urls: string[] = []
  let found: unknown = null
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: async (input, init) => {
      urls.push(`${init?.method ?? 'GET'} ${String(input)}`)
      return found === null ? problemResponse(404, 'order-not-found') : Response.json(found)
    },
  })
  const lifetimeSeconds = 300
  const expiryMs = START_MS + lifetimeSeconds * 1_000
  const schedule = new CtfRangeOrderLookupSchedule()
  const recover = (nowMs: number) =>
    recoverCtfRangeOrderRequest({
      identity: identity(lifetimeSeconds),
      nowMs,
      schedule,
      lookupOrder: (conditionId, clientOrderId) =>
        client.lookupOrderByClientOrderId(conditionId, clientOrderId),
    })
  // Each read until the last second before the expiry: the order stays requested.
  let nowMs = START_MS
  let reads = 0
  while (nowMs < expiryMs) {
    const result = await recover(nowMs)
    reads += 1
    assert.deepEqual(result, {
      kind: 'pending',
      reason: 'not-found',
      retryAtMs: Math.min(nowMs + ctfRangeOrderLookupDelayMs(reads), expiryMs),
    })
    nowMs = result.kind === 'pending' ? result.retryAtMs : expiryMs
  }
  assert.ok(reads >= 6)
  assert.deepEqual(await recover(expiryMs - 1), {
    kind: 'pending',
    reason: 'waiting',
    retryAtMs: expiryMs,
  })
  // Only the expiry starts the refund path.
  assert.deepEqual(await recover(expiryMs), { kind: 'expired' })
  // An order that the engine accepted late is found by the same read.
  found = {
    orderId: ORDER_ID,
    marketId: MARKET_ID,
    status: 'accepted',
    settlementCapability: {
      artifactId: '11111111-1111-4111-8111-111111111111',
      bindingDigest: 'b'.repeat(64),
    },
    artifactDigest: 'c'.repeat(64),
  }
  const late = await recover(expiryMs - 1)
  assert.equal(late.kind, 'submitted')
  assert.equal(late.kind === 'submitted' && late.capability.orderId, ORDER_ID)
  // No request of the recovery can create an order.
  assert.equal(urls.length, reads + 1)
  assert.deepEqual([...new Set(urls)], [`GET ${LOOKUP_URL}`])
})

test('a matched answer with its fill and group is read from the POST and from the status read', async () => {
  const shares = 5
  const price = 502_400
  const groupOf = (status: string) => ({
    groupId: '33333333-3333-4333-8333-333333333333',
    status,
    revision: status === 'Prepared' ? 1 : 2,
    coalescingDeadline: '2030-03-17T17:46:41.5+00:00',
    frozenAt: status === 'Prepared' ? null : '2030-03-17T17:46:42+00:00',
  })
  // The bot has no order of its own: the order of the user is the maker and the taker.
  const fillOf = (group: ReturnType<typeof groupOf>, status: string) => ({
    id: 'ea04434b-f169-89e9-aece-889ec6a61e31',
    takerOrderId: ORDER_ID,
    makerOrderId: ORDER_ID,
    amountSubunits: shares * NUMERIC_D,
    executionPrice: price,
    path: 'Complementary',
    filledAt: '2030-03-17T17:46:40.123+00:00',
    tokenSide: 'Outcome',
    baseAsset: 'sat',
    divisibility: NUMERIC_D,
    status,
    quotePaymentSubunits: shares * price,
    outcomeFaceAmountSubunits: shares * NUMERIC_D,
    settlementGroup: group,
  })
  const prepared = groupOf('Prepared')
  const posted = {
    orderId: ORDER_ID,
    status: 'matched',
    remainingAmountSubunits: 0,
    fills: [fillOf(prepared, 'Matched')],
    baseAsset: 'sat',
    divisibility: NUMERIC_D,
    activeSettlementGroup: prepared,
    settlementCapability: {
      artifactDigest: 'c'.repeat(64),
      authorizationExpiresAt: '2030-03-17T17:51:40+00:00',
      clientOrderId: 'client-1',
      marketId: MARKET_ID,
      orderId: ORDER_ID,
      reference: {
        artifactId: '11111111-1111-4111-8111-111111111111',
        bindingDigest: 'b'.repeat(64),
      },
      settlementGroup: prepared,
      stageExpiresAt: '2030-03-17T17:52:40+00:00',
      state: 'selected',
      version: 2,
    },
  }
  const statusOf = (orderStatus: string, groupStatus: string, fillStatus: string) => {
    const group = groupOf(groupStatus)
    return {
      orderId: ORDER_ID,
      marketId: MARKET_ID,
      status: orderStatus,
      remainingAmountSubunits: 0,
      filledAmountSubunits: shares * NUMERIC_D,
      fills: [fillOf(group, fillStatus)],
      amountSubunits: shares * NUMERIC_D,
      outcomeId: 'HI',
      side: 'Buy',
      price: 507_400,
      placedAt: '2030-03-17T17:46:40.1+00:00',
      timeInForce: 'FOK',
      expiresAt: null,
      tokenSide: 'Outcome',
      baseAsset: 'sat',
      divisibility: NUMERIC_D,
      activeSettlementGroup: fillStatus === 'Matched' ? group : null,
      maxQuotePaymentSubunits: shares * 507_400,
      minQuotePaymentSubunits: null,
    }
  }
  let answer: unknown = posted
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    fetchImpl: async () => Response.json(answer),
  })
  const response = await client.submitOrder(MARKET_ID, BODY)
  assert.deepEqual(response, posted)
  assert.equal(projectCtfRangeOrderAdmissionResponse(response, identity(300)).orderId, ORDER_ID)
  // Each group status of the engine, with the fill status that the engine derives from it.
  const rows = [
    ['matched', 'Prepared', 'Matched'],
    ['matched', 'SubmissionPending', 'Matched'],
    ['matched', 'Reconciling', 'Matched'],
    ['filled', 'Confirmed', 'Filled'],
    ['failed', 'DefinitivelyRejected', 'Failed'],
    ['failed', 'Refundable', 'Failed'],
    ['failed', 'RejectedBeforeSubmission', 'Failed'],
    ['failed', 'ExpiredBeforeSubmission', 'Failed'],
  ] as const
  for (const [orderStatus, groupStatus, fillStatus] of rows) {
    answer = statusOf(orderStatus, groupStatus, fillStatus)
    assert.deepEqual(await client.getOrderStatus(MARKET_ID, ORDER_ID), answer, groupStatus)
  }
})

test('the status of a found order says whether the funds can return', () => {
  const rows: [OrderLifecycleStatus, string, boolean, boolean][] = [
    // status, class, blocks the refund, can still settle
    ['resting', 'active', true, true],
    ['matched', 'active', true, true],
    ['filled', 'settling', false, true],
    ['cancelled', 'ended-without-fill', false, false],
    ['failed', 'ended-without-fill', false, false],
  ]
  for (const [status, statusClass, blocksRefund, canSettle] of rows) {
    const order = { status, activeSettlementGroup: null }
    assert.equal(classifyPublicOrderStatus(status), statusClass)
    assert.equal(publicOrderBlocksRefund(order), blocksRefund, status)
    assert.equal(publicOrderCanStillSettle(order), canSettle, status)
  }
  // A group that was prepared before the end of the order can still settle.
  const group = { groupId: '33333333-3333-4333-8333-333333333333' } as never
  for (const status of ['cancelled', 'failed'] as const) {
    assert.equal(publicOrderBlocksRefund({ status, activeSettlementGroup: group }), true)
    assert.equal(publicOrderCanStillSettle({ status, activeSettlementGroup: group }), true)
  }
})

for (const [status, code, sends] of [
  [409, 'numeric-flow-limit', 2],
  [503, 'order-price-unavailable', 2],
  [503, 'numeric-flow-limit', 1],
] as const) {
  test(`a roll sends again only in the remaining budget: ${status} ${code}`, async (t) => {
    const result = await send(t, [problem(status, code)], { rollDeadline: START_MS + 3000 })
    assert.equal(result.sends, sends)
  })
}

test('the retry loop skips a send on an unchanged roll reading', async (t) => {
  let checks = 0
  const result = await send(t, [problem(409, 'numeric-flow-limit'), accepted('matched')], {
    rollDeadline: START_MS + 60000,
    retryReady: async () => ++checks === 2,
  })
  assert.deepEqual(result.startSeconds, [0, 3])
  assert.equal(result.journal, 'order-submitted')
})

for (const stop of ['deadline', 'market', 'signing']) {
  test(`roll keeps the definitive refusal across a ${stop} stop`, async (t) => {
    let late = false
    let signatures = 0
    const result = await send(t, [problem(409, 'numeric-flow-limit'), accepted('matched')], {
      rollDeadline: START_MS + 60000,
      retryReady: async () => {
        if (stop === 'market') throw Error('market')
        if (stop === 'deadline') late = true
        t.mock.method(performance, 'now', () => (late ? START_MS + 60001 : Date.now()))
        return true
      },
      sign: () => {
        if (stop === 'signing' && ++signatures === 2) late = true
      },
    })
    assert.deepEqual(result.startSeconds, [0])
    assert.equal(result.journal, 'order-request-rejected')
    if (stop === 'signing') assert.equal(signatures, 2)
    if (stop === 'market') assert.equal(result.error.cause.message, 'market')
  })
}

test('no first send follows a slow signature into the last 75 seconds of the authorization', async (t) => {
  const result = await send(t, [accepted('matched')], {
    lifetimeSeconds: 100,
    sign: () => t.mock.timers.tick(26_000),
  })
  assert.deepEqual(result.startSeconds, [])
  assert.equal(result.journal, 'order-request-rejected')
})
