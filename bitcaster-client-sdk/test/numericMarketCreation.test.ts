import assert from 'node:assert/strict'
import test from 'node:test'
import {
  NUMERIC_CONDITION_ID as id,
  NUMERIC_MARKET as event,
  NUMERIC_ORACLE_KEY as key,
  NUMERIC_MINT_URL as mint,
  numericConditionRecord,
  numericRegistration,
} from './support/numericMarketFixture.ts'
import {
  prepareNumericMarket,
  verifyNumericCreationMint,
  requireNumericMarketRegistration,
} from '../src/numericMarketCreation.ts'
import { readMarketCreationMintRegistration } from '../src/marketCreationCoordinator.ts'

const input = {
  announcementHex: event.announcement,
  oraclePubkey: key,
  eventId: event.event_id,
  unit: event.unit,
  maturityEpoch: event.end,
  lower: event.lo_bound,
  upper: event.hi_bound,
}
const market = prepareNumericMarket(input)
const record = { ...numericConditionRecord(), tags: market.tags }
const condition = verifyNumericCreationMint(market, mint, record)
const otherKey = 'ab'.repeat(32)
const registration = { ...numericRegistration(), creatorPubkey: otherKey }

test('ExternalOracleCreates', () => {
  assert.equal(market.conditionId, id)
  assert.notEqual(key, otherKey)
  assert.deepEqual(market.metadata, {
    title: event.event_id,
    description: `${input.lower} to ${input.upper} in ${event.unit} (precision 0)`,
    outcomes: [{ name: 'HI' }, { name: 'LO' }],
    categoryTags: [],
    outcomeType: 'numeric',
    baseAsset: 'sat',
    oracleAnnouncementHex: event.announcement,
  })
  assert.deepEqual(market.tags, [
    ['title', market.metadata.title],
    ['description', market.metadata.description],
  ])
  requireNumericMarketRegistration(registration, id, condition)
  // A new key of the operator continues a market that the old key registered.
  requireNumericMarketRegistration({ ...registration, creatorPubkey: key }, id, condition)
})

test('WrongOracleBeforeFee', () => {
  for (const change of [
    { oraclePubkey: otherKey },
    { eventId: 'other' },
    { unit: 'USD' },
    { maturityEpoch: event.end + 1 },
  ])
    assert.throws(() => prepareNumericMarket({ ...input, ...change }), JSON.stringify(change))
})

test('SignedBytesBeforeFee', () => {
  const bytes = Buffer.from(event.announcement, 'hex')
  for (let i = 6; i < bytes.length; i += 31) {
    const changed = Buffer.from(bytes)
    changed[i] ^= 1 << (i % 8)
    assert.throws(() =>
      prepareNumericMarket({ ...input, announcementHex: changed.toString('hex') }),
    )
  }
})

test('RangeBeforeFee', () => {
  const limit = 2 ** condition.noncePoints.length
  for (const lower of [-1, 0, 1, 0.5, limit - 2, limit - 1])
    for (const upper of [0, 1, 2, limit - 1, limit, limit + 1]) {
      const prepare = () => prepareNumericMarket({ ...input, lower, upper })
      if (Number.isInteger(lower) && lower >= 0 && lower < upper && upper < limit)
        assert.equal(prepare().numericRange.hiBound, upper)
      else assert.throws(prepare)
    }
})

test('MintIdentityConflict', () => {
  for (const change of [
    { tags: [...market.tags, ['t', 'other']] },
    { tags: [market.tags[1]] },
    { announcements: [] },
    { keysets: { HI: record.keysets.HI } },
    { keysets: { ...record.keysets, LO: record.keysets.HI } },
    { keysets: { ...record.keysets, HI: 'bad' } },
    { keysets: { ...record.keysets, extra: record.keysets.HI } },
    { collateral: 'sat' },
    { precision: 1 },
    { lo_bound: 0 },
    { hi_bound: 0 },
    { threshold: 2 },
    { condition_id: 'aa'.repeat(32) },
  ])
    assert.throws(
      () => verifyNumericCreationMint(market, mint, { ...record, ...change }),
      JSON.stringify(change),
    )
  assert.throws(() => verifyNumericCreationMint({ ...market, announcementHex: '00' }, mint, record))
})

test('NumericRegistrationReplay', () => {
  const check = (change: object) =>
    requireNumericMarketRegistration({ ...registration, ...change }, id, condition)
  for (const change of [
    { baseAsset: 'btc' },
    { divisibility: 1000 },
    { conditionId: key },
    { outcomes: ['LO', 'HI'] },
    { outcomes: ['HI', 'LO', 'X'] },
    { numeric: null },
  ])
    assert.throws(() => check(change), JSON.stringify(change))
  for (const change of [
    { lower: 1 },
    { upper: 2 },
    { precision: 1 },
    { unit: 'wrong' },
    { feed: 'btc' },
    { slot: 'n20' },
    { generation: 41 },
    { oraclePubkey: otherKey },
    { oracleEventId: 'other' },
    { endsAt: new Date(0).toISOString() },
  ])
    assert.throws(
      () => check({ numeric: { ...registration.numeric, ...change } }),
      JSON.stringify(change),
    )
})

test('NumericFundingProduct', () => {
  const check = (change: object) =>
    requireNumericMarketRegistration({ ...registration, ...change }, id)
  check({})
  for (const change of [
    { conditionId: key },
    { divisibility: 1000 },
    { outcomes: ['LO', 'HI'] },
    { baseAsset: 'btc' },
    { numeric: null },
  ])
    assert.throws(() => check(change))
  for (const change of [
    { lower: 1 },
    { upper: 2 },
    { precision: 1 },
    { oraclePubkey: key.toUpperCase() },
    { unit: '' },
    { endsAt: 'bad' },
    { feed: 'other' },
    { generation: 0 },
  ])
    assert.throws(
      () => check({ numeric: { ...registration.numeric, ...change } }),
      JSON.stringify(change),
    )
})

test('UnknownMintDoesNotSpend', async () => {
  const read = (status: number, body: unknown) =>
    readMarketCreationMintRegistration(mint, id, async () => Response.json(body, { status }))
  assert.equal(await read(400, { code: 13021 }), null)
  for (const status of [400, 404, 503, 200])
    for (const body of [null, { code: 13020 }, { code: 13021 }]) {
      if ((status === 400 && body?.code === 13021) || (status === 200 && body)) continue
      await assert.rejects(read(status, body))
    }
})
