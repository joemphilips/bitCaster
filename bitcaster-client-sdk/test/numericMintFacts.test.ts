import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { Proof } from '@cashu/cashu-ts'
import { requireNumericRegistrationOfMint } from '../src/ctfNumericCondition.ts'
import { planCtfRangeCapabilitySource } from '../src/ctfRangeCapabilitySourcePlan.ts'
import { prepareCtfRangeCollateralSourceOperation } from '../src/ctfRangeCollateralSourceOperation.ts'
import { loadCtfRangeMintMetadata } from '../src/ctfRangeMintMetadata.ts'
import {
  buildPersistedCtfRangeOrderPreparation,
  planPersistedCtfRangeOrderAuthorization,
  type CtfRangeOrderRequest,
  type CtfRangeReviewedMintFacts,
} from '../src/ctfRangeOrderProtocol.ts'
import { buildNumericTradeTicket } from '../src/tradeTicket.ts'
import { mulberry32 } from './support/changedSample.ts'
import {
  HI_KEYSET_ID,
  LO_KEYSET_ID,
  NUMERIC_CONDITION_ID,
  NUMERIC_D,
  NUMERIC_MARKET,
  NUMERIC_MINT_URL,
  NUMERIC_ORACLE_KEY,
  numericConditionRecord,
  numericMint,
  numericPreviewRequest,
  numericRegistration,
  OTHER_HI_KEYSET_ID,
  OTHER_NUMERIC_CONDITION_ID,
  OTHER_NUMERIC_MARKET,
  pricedNumericPreview,
  REGULAR_KEYSET_ID,
} from './support/numericMarketFixture.ts'

const NOW = 1_900_000_000
const COORDINATOR_PUBLIC_KEY = 'f9308a019258c31049344f85f89d5229b531c845836f99b08601f113bce036f9'
const UNKNOWN_KEYSET_ID = `01${'ab'.repeat(32)}`

function load(
  change: Parameters<typeof numericMint>[0] = {},
  conditionId = NUMERIC_CONDITION_ID,
  observedAt = NOW,
) {
  return loadCtfRangeMintMetadata({
    mint: numericMint(change),
    mintUrl: NUMERIC_MINT_URL,
    conditionId,
    observedAt,
    allowInsecureLoopbackHttp: false,
  })
}

/** The request of the wallet for one order, from the ticket of a preview at 502,400. */
function orderRequest(
  side: 'Buy' | 'Sell',
  outcome: 'HI' | 'LO',
  shares = 5,
): CtfRangeOrderRequest {
  const previewRequest = numericPreviewRequest({
    marketId: `${NUMERIC_CONDITION_ID}-${outcome}`,
    side,
    price: side === 'Buy' ? NUMERIC_D - 1 : 1,
    faceAmountSubunits: shares * NUMERIC_D,
  })
  const ticket = buildNumericTradeTicket({
    previewRequest,
    previewResponse: pricedNumericPreview(previewRequest, 502_400),
  })
  return {
    clientOrderId: 'client-order-1',
    marketId: ticket.marketId,
    conditionId: NUMERIC_CONDITION_ID,
    outcomeId: ticket.request.outcomeId,
    tokenSide: ticket.request.tokenSide,
    side: ticket.request.side,
    price: ticket.request.price,
    maxQuotePaymentSubunits: ticket.request.maxQuotePaymentSubunits ?? null,
    minQuotePaymentSubunits: ticket.request.minQuotePaymentSubunits ?? null,
    amountSubunits: ticket.request.amountSubunits,
    minimumFillAmountSubunits: ticket.request.minimumFillAmountSubunits!,
    baseAsset: 'sat',
    collateralUnit: 'msat',
    divisibility: NUMERIC_D,
    timeInForce: 'FOK',
    expiresAt: null,
    mintUrl: NUMERIC_MINT_URL,
  }
}

function prepare(
  mintFacts: CtfRangeReviewedMintFacts,
  request: CtfRangeOrderRequest,
  options: { market?: unknown; lifetime?: number; now?: number } = {},
) {
  const ids = ['operation-1', 'operation-1:authorization']
  return buildPersistedCtfRangeOrderPreparation({
    request,
    coordinatorPublicKey: COORDINATOR_PUBLIC_KEY,
    mintFacts,
    market: options.market ?? numericRegistration(),
    nowUnixSeconds: options.now ?? NOW,
    randomId: () => ids.shift() ?? 'unexpected-id',
    authorizationLifetimeSeconds: options.lifetime ?? 300,
  })
}

/** Each change makes the answer of the engine differ from the record of the mint. */
const REGISTRATION_CHANGES: Record<
  string,
  (market: ReturnType<typeof numericRegistration>, delta: number) => unknown
> = {
  'condition ID': (market) => ({ ...market, conditionId: OTHER_NUMERIC_CONDITION_ID }),
  divisibility: (market) => ({ ...market, divisibility: 1_000 }),
  'lower bound': (market, delta) => ({
    ...market,
    numeric: { ...market.numeric, lower: market.numeric.lower + delta },
  }),
  'upper bound': (market, delta) => ({
    ...market,
    numeric: { ...market.numeric, upper: market.numeric.upper + delta },
  }),
  precision: (market, delta) => ({ ...market, numeric: { ...market.numeric, precision: delta } }),
  'oracle key': (market) => ({
    ...market,
    numeric: { ...market.numeric, oraclePubkey: NUMERIC_ORACLE_KEY.replace(/.$/, '0') },
  }),
  'event ID': (market) => ({
    ...market,
    numeric: { ...market.numeric, oracleEventId: OTHER_NUMERIC_MARKET.event_id },
  }),
  feed: (market) => ({ ...market, numeric: { ...market.numeric, feed: 'eth1' } }),
  slot: (market) => ({ ...market, numeric: { ...market.numeric, slot: 'n20' } }),
  'value unit': (market) => ({ ...market, numeric: { ...market.numeric, unit: 'msats/EUR' } }),
  maturity: (market, delta) => ({
    ...market,
    numeric: {
      ...market.numeric,
      endsAt: new Date((NUMERIC_MARKET.end + delta) * 1_000).toISOString(),
    },
  }),
  'maturity as a number': (market) => ({
    ...market,
    numeric: { ...market.numeric, endsAt: NUMERIC_MARKET.end * 1_000 },
  }),
  kind: (market) => ({ ...market, numeric: null }),
}

test('a good record of the mint passes and has one keyset for each side', async () => {
  const facts = await load()
  assert.equal(facts.numeric?.conditionId, NUMERIC_CONDITION_ID)
  assert.equal(facts.numeric?.oraclePublicKey, NUMERIC_ORACLE_KEY)
  assert.deepEqual(
    [facts.numeric?.loBound, facts.numeric?.hiBound],
    [NUMERIC_MARKET.lo_bound, NUMERIC_MARKET.hi_bound],
  )
  assert.deepEqual(facts.registration.outcomes, ['HI', 'LO'])
  assert.deepEqual(
    facts.conditional.map((keyset) => [keyset.outcomeCollection, keyset.id]).sort(),
    [
      ['HI', HI_KEYSET_ID],
      ['LO', LO_KEYSET_ID],
    ],
  )
  assert.deepEqual([...facts.conditionKeysetIds].sort(), [HI_KEYSET_ID, LO_KEYSET_ID].sort())
  assert.equal(facts.regular[0]?.id, REGULAR_KEYSET_ID)
})

test('each wrong record of the mint is refused', async () => {
  const record = numericConditionRecord()
  const signatureAt = record.announcements[0]!.indexOf(NUMERIC_ORACLE_KEY) - 2
  const wrongSignature =
    record.announcements[0]!.slice(0, signatureAt) +
    (record.announcements[0]![signatureAt] === '0' ? '1' : '0') +
    record.announcements[0]!.slice(signatureAt + 1)
  const cases: [string, Record<string, unknown>, RegExp][] = [
    ['one keyset for both sides', { keysets: { HI: HI_KEYSET_ID, LO: HI_KEYSET_ID } }, /alias/],
    ['a missing side', { keysets: { HI: HI_KEYSET_ID } }, /one keyset for each side/],
    ['no keyset', { keysets: {} }, /keyset count is unsupported/],
    [
      'a third name',
      { keysets: { HI: HI_KEYSET_ID, LO: LO_KEYSET_ID, MID: OTHER_HI_KEYSET_ID } },
      /one keyset for each side/,
    ],
    [
      'another name for a side',
      { keysets: { HI: HI_KEYSET_ID, MID: LO_KEYSET_ID } },
      /CTF collection members are invalid/,
    ],
    [
      'a name for both sides',
      { keysets: { HI: HI_KEYSET_ID, 'HI|LO': LO_KEYSET_ID } },
      /CTF collection members are invalid/,
    ],
    [
      'a keyset of another condition',
      { keysets: { HI: OTHER_HI_KEYSET_ID, LO: LO_KEYSET_ID } },
      /collection binding is inconsistent/,
    ],
    [
      'the keyset of the other side',
      { keysets: { HI: LO_KEYSET_ID, LO: HI_KEYSET_ID } },
      /collection binding is inconsistent/,
    ],
    [
      'a keyset that the mint does not list',
      { keysets: { HI: UNKNOWN_KEYSET_ID, LO: LO_KEYSET_ID } },
      /keyset authority is incomplete/,
    ],
    ['a wrong signature', { announcements: [wrongSignature] }, /signature/i],
    ['a changed lower bound', { lo_bound: record.lo_bound + 1 }, /condition is foreign/],
    ['a changed upper bound', { hi_bound: record.hi_bound - 1 }, /condition is foreign/],
    ['a changed precision', { precision: 1 }, /range does not match the announcement/],
    [
      'the announcement of another event',
      { announcements: [OTHER_NUMERIC_MARKET.announcement] },
      /condition is foreign/,
    ],
    [
      'two announcements',
      { announcements: [...record.announcements, ...record.announcements] },
      /binding is invalid/,
    ],
    ['a parent', { parent_collection_id: 'ab'.repeat(32) }, /binding is invalid/],
  ]
  for (const [name, condition, message] of cases)
    await assert.rejects(load({ condition }), message, name)
  // The route of the user names another condition than the facts of the record.
  await assert.rejects(
    load({ condition: { condition_id: OTHER_NUMERIC_CONDITION_ID } }, OTHER_NUMERIC_CONDITION_ID),
    /condition is foreign/,
  )
  await assert.rejects(load({}, OTHER_NUMERIC_CONDITION_ID), /foreign CTF condition/)
  // The record of an event condition with the type of a numeric one, and the reverse.
  await assert.rejects(load({ condition: { condition_type: 'enum' } }))
})

test('a mint record with one changed fact is refused', async () => {
  const random = mulberry32(3_000_061)
  const record = numericConditionRecord()
  const changes: ((delta: number) => Record<string, unknown>)[] = [
    (delta) => ({ lo_bound: record.lo_bound + delta }),
    (delta) => ({ hi_bound: record.hi_bound + delta }),
    (delta) => ({ precision: delta }),
    () => ({ announcements: [OTHER_NUMERIC_MARKET.announcement] }),
    () => ({ keysets: { HI: UNKNOWN_KEYSET_ID, LO: LO_KEYSET_ID } }),
    () => ({ keysets: { HI: HI_KEYSET_ID, LO: OTHER_HI_KEYSET_ID } }),
    () => ({ keysets: { HI: LO_KEYSET_ID, LO: HI_KEYSET_ID } }),
    () => ({ keysets: { LO: HI_KEYSET_ID, HI: HI_KEYSET_ID } }),
    () => ({ keysets: { hi: HI_KEYSET_ID, LO: LO_KEYSET_ID } }),
    () => ({ keysets: { HI: HI_KEYSET_ID, LOW: LO_KEYSET_ID } }),
  ]
  for (let run = 0; run < 60; run += 1) {
    const magnitude = 1 + Math.floor(random() * (run % 2 === 0 ? 3 : 100_000))
    const delta = random() < 0.5 ? magnitude : -magnitude
    const condition = changes[run % changes.length]!(delta)
    await assert.rejects(load({ condition }), undefined, JSON.stringify(condition).slice(0, 120))
  }
})

test('the facts of the engine must equal the verified record of the mint', async () => {
  const facts = await load()
  const numeric = facts.numeric!
  requireNumericRegistrationOfMint(numericRegistration(), numeric)
  // The engine can write the same time without milliseconds.
  requireNumericRegistrationOfMint(
    {
      ...numericRegistration(),
      numeric: {
        ...numericRegistration().numeric,
        endsAt: new Date(NUMERIC_MARKET.end * 1_000).toISOString().replace('.000Z', 'Z'),
      },
    },
    numeric,
  )
  for (const [name, change] of Object.entries(REGISTRATION_CHANGES))
    for (const delta of [1, -1])
      assert.throws(
        () => requireNumericRegistrationOfMint(change(numericRegistration(), delta), numeric),
        /engine numeric market disagrees with the mint condition/,
        name,
      )
  for (const registration of [null, undefined, 'text', [], {}])
    assert.throws(() => requireNumericRegistrationOfMint(registration, numeric))
})

test('the comparison with the engine runs for each order, also with the same mint facts', async () => {
  // One read of the mint, as from the cache of the app.
  const facts = await load()
  const request = orderRequest('Buy', 'HI')
  assert.equal(prepare(facts, request).operationId, 'operation-1')
  const random = mulberry32(4_000_061)
  const names = Object.keys(REGISTRATION_CHANGES)
  for (let run = 0; run < 200; run += 1) {
    const name = names[run % names.length]!
    const magnitude = 1 + Math.floor(random() * (run % 2 === 0 ? 3 : 50_000))
    const market = REGISTRATION_CHANGES[name]!(
      numericRegistration(),
      random() < 0.5 ? magnitude : -magnitude,
    )
    assert.throws(
      () => prepare(facts, request, { market }),
      /engine numeric market disagrees with the mint condition/,
      name,
    )
  }
  assert.equal(prepare(facts, request).operationId, 'operation-1')
})

test('an order of HI uses the keyset of HI, and an order of LO the keyset of LO', async () => {
  const facts = await load()
  const keysetOf = { HI: HI_KEYSET_ID, LO: LO_KEYSET_ID }
  for (const outcome of ['HI', 'LO'] as const) {
    const other = outcome === 'HI' ? 'LO' : 'HI'
    const purchase = prepare(facts, orderRequest('Buy', outcome))
    assert.equal(purchase.receiveKeyset.id, keysetOf[outcome])
    assert.equal(purchase.offerKeyset.id, REGULAR_KEYSET_ID)
    assert.equal(purchase.complementKeyset.id, keysetOf[other])
    assert.equal(purchase.priceNumerator, 507_400)
    assert.equal(purchase.request.minimumFillAmountSubunits, purchase.request.amountSubunits)
    const sale = prepare(facts, orderRequest('Sell', outcome))
    assert.equal(sale.offerKeyset.id, keysetOf[outcome])
    assert.equal(sale.receiveKeyset.id, REGULAR_KEYSET_ID)
    assert.equal(sale.complementKeyset.id, keysetOf[other])
    assert.equal(sale.priceNumerator, 497_400)
  }
})

test('the kind of the market and the kind of the mint condition must agree', async () => {
  const facts = await load()
  const request = orderRequest('Buy', 'HI')
  assert.throws(
    () => prepare({ ...facts, numeric: null }, request),
    /market kind disagrees with the mint condition/,
  )
  const { numeric: _, ...withoutNumeric } = facts
  assert.throws(
    () => prepare(withoutNumeric, request),
    /market kind disagrees with the mint condition/,
  )
  assert.throws(
    () =>
      prepare(facts, {
        ...request,
        divisibility: 1_000,
        price: 507,
        maxQuotePaymentSubunits: 5 * 507,
        amountSubunits: 5_000,
        minimumFillAmountSubunits: 5_000,
      }),
    /market kind disagrees with the mint condition/,
  )
})

test('a numeric order with a partial minimum or with Complement is not prepared', async () => {
  const facts = await load()
  const request = orderRequest('Buy', 'HI')
  for (const change of [
    { minimumFillAmountSubunits: 4 * NUMERIC_D },
    { minimumFillAmountSubunits: NUMERIC_D },
    { tokenSide: 'Complement' as const },
  ])
    assert.throws(
      () => prepare(facts, { ...request, ...change }),
      /numeric range order must fill completely on the route of its own side/,
    )
})

test('a numeric order is prepared only with the payment bound of its amount at the limit', async () => {
  const facts = await load()
  for (const side of ['Buy', 'Sell'] as const) {
    const request = orderRequest(side, 'HI')
    const field = side === 'Buy' ? 'maxQuotePaymentSubunits' : 'minQuotePaymentSubunits'
    const bound = (request.amountSubunits / NUMERIC_D) * request.price
    assert.equal(request[field], bound)
    assert.equal(prepare(facts, request).side, side)
    for (const wrong of [bound + 1, bound - 1])
      assert.throws(
        () => prepare(facts, { ...request, [field]: wrong }),
        /numeric range order payment bound is not its amount at the limit price/,
      )
    assert.throws(
      () => prepare(facts, { ...request, [field]: null }),
      /order quote payment bound is invalid/,
    )
  }
})

test('a numeric order is not prepared when the engine could never accept its lifetime', async () => {
  const facts = await load()
  const request = orderRequest('Buy', 'HI')
  for (const lifetime of [1, 60, 75])
    assert.throws(
      () => prepare(facts, request, { lifetime }),
      /numeric range authorization is too short for the engine/,
    )
  assert.equal(prepare(facts, request, { lifetime: 76 }).expiry, NOW + 76)
  assert.equal(prepare(facts, request).expiry, NOW + 300)
  // The engine accepts a lifetime of at most 600 s.
  assert.equal(prepare(facts, request, { lifetime: 600 }).expiry, NOW + 600)
  assert.throws(
    () => prepare(facts, request, { lifetime: 601 }),
    /numeric range authorization is too long for the engine/,
  )
  // The end of the keysets shortens the lifetime: the setting of 300 s is not the lifetime.
  const finalExpiry = 2_000_000_000
  const lastGoodStart = finalExpiry - 300 - 76
  const late = await load({}, NUMERIC_CONDITION_ID, lastGoodStart + 1)
  assert.throws(
    () => prepare(late, request, { now: lastGoodStart + 1 }),
    /numeric range authorization is too short for the engine/,
  )
  const inTime = await load({}, NUMERIC_CONDITION_ID, lastGoodStart)
  assert.equal(prepare(inTime, request, { now: lastGoodStart }).expiry, lastGoodStart + 76)
})

test('a sale uses held tokens: the source that makes new tokens is refused', async () => {
  const facts = await load()
  const preparation = prepare(facts, orderRequest('Sell', 'HI'))
  const plan = planPersistedCtfRangeOrderAuthorization(preparation)
  const proof = (id: string, amount: number): Proof => ({
    id,
    amount,
    secret: `${id}-${amount}`,
    C: '02',
  })
  const source = (held: readonly number[], sats: readonly number[]) =>
    planCtfRangeCapabilitySource({
      side: 'Sell',
      authorizationAmounts: plan.authorizationAmounts,
      offeredKeyset: preparation.offerKeyset,
      collateralKeyset: preparation.receiveKeyset,
      complementKeyset: preparation.complementKeyset,
      offeredCandidates: held.map((amount) => proof(HI_KEYSET_ID, amount)),
      collateralCandidates: sats.map((amount) => proof(REGULAR_KEYSET_ID, amount)),
      maxInputs: facts.maxInputs,
      maxOutputs: facts.maxOutputs,
    })
  const wholeHolding = plan.authorizationAmounts.map(Number)
  assert.equal(
    wholeHolding.reduce((total, amount) => total + amount, 0),
    5 * NUMERIC_D,
  )
  // The whole holding is sold: the sats of the wallet pay the fee of the mint.
  assert.equal(source(wholeHolding, [4_096]).kind, 'mixed-source-ctf-convert')
  // A part of a holding is sold: the rest pays the fee.
  assert.equal(source([8_388_608], []).kind, 'same-keyset-swap')
  // No held tokens: the plan would make a new pair of tokens from sats.
  const fromSats = source([], [8_388_608])
  assert.equal(fromSats.kind, 'collateral-ctf-convert')
  if (fromSats.kind !== 'collateral-ctf-convert') return
  await assert.rejects(
    prepareCtfRangeCollateralSourceOperation({
      preparation,
      seed: new Uint8Array(64).fill(7),
      counterSource: {
        reserve: async () => assert.fail('the refused source reserved a counter'),
        advanceToAtLeast: async () => assert.fail('the refused source moved a counter'),
      },
      plan: fromSats,
    }),
    /collateral range source is not valid for a numeric market/,
  )
})
