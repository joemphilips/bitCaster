import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { verifyCtfEnumAnnouncement } from '../src/ctfConditionRegistration.ts'
import {
  ctfNumericConditionId,
  isNumericMarketRoute,
  isNumericRegistration,
  requireNumericRange,
  verifyCtfNumericAnnouncement,
  verifyCtfNumericAttestation,
  verifyCtfNumericCondition,
} from '../src/ctfNumericCondition.ts'

interface Market {
  readonly name: string
  readonly event_id: string
  readonly unit: string
  readonly lo_bound: number
  readonly hi_bound: number
  readonly end: number
  readonly announcement: string
  readonly results: readonly { readonly value: number; readonly digit_sigs: readonly string[] }[]
}

// The code of the oracle wrote this file. The mint accepts it in its own tests.
const vectors = JSON.parse(
  readFileSync(new URL('../../test-vectors/numeric-oracle-v1.json', import.meta.url), 'utf8'),
) as { readonly public_key: string; readonly markets: readonly Market[] }
// Calculated with another program from the formula of NUT-CTF-numeric.
const conditionIds = [
  '75d909e58cdb782f34711588ae93ad54f23a76c875bb89bb1a890eb0cf4ccd57',
  'efb9844270442c3d64d9041fca6f7ac47302be67fe5a891d556d426ab7308cc4',
  '52998b2ed6831af5929064226cd6a09ea64dc9f0378a926f4b493dd946462fa3',
]
const ENUM_ANNOUNCEMENT =
  'fdd824b0d6e582137fef6dd61d2047b4700104c0e97be005af979e100d8a007cf45d28f562f01d6817fc8f7d6b343d2cb5a6f0c2da87090da93508e26f671e30d50a6d577e7e9c42a91bfef19fa929e5fda1b72e0ebc1a4c1141673e2794234d86addf4efdd8224c0001ab5cbc99b45a936368081a43a7f14c9be0a821ba5beba722c27d61cef31a78d96a27e00dfdd80609000203594553024e4f18646961672d6576656e742d31373830393131373537303935'

function record(market: Market, index: number) {
  return {
    condition_id: conditionIds[index]!,
    condition_type: 'numeric',
    collateral: 'msat',
    threshold: 1,
    announcements: [market.announcement],
    lo_bound: market.lo_bound,
    hi_bound: market.hi_bound,
    precision: 0,
  }
}

function verify(condition: ReturnType<typeof record>) {
  return verifyCtfNumericCondition({
    condition,
    conditionId: condition.condition_id,
    mintUrl: 'https://mint.example/',
    allowInsecureLoopbackHttp: false,
  })
}

for (const [index, market] of vectors.markets.entries()) {
  test(`reads the condition and each result of the oracle: ${market.name}`, () => {
    const condition = verify(record(market, index))
    assert.equal(condition.eventId, market.event_id)
    assert.equal(condition.valueUnit, market.unit)
    assert.equal(condition.eventMaturityEpoch, market.end)
    assert.equal(condition.oraclePublicKey, vectors.public_key)
    assert.equal(condition.noncePoints.length, market.hi_bound.toString(2).length)
    assert.deepEqual([condition.loBound, condition.hiBound], [market.lo_bound, market.hi_bound])
    assert.equal(condition.normalizedMint, 'https://mint.example')
    for (const result of market.results)
      assert.equal(
        verifyCtfNumericAttestation(condition, [
          { oracle_pubkey: vectors.public_key, digit_sigs: result.digit_sigs },
        ]),
        result.value,
      )
  })
}

test('refuses a condition that differs from its ID or its announcement', () => {
  const [narrow, wide] = vectors.markets as [Market, Market]
  const valid = record(narrow, 0)
  for (const change of [
    { condition_type: 'enum' },
    { condition_type: undefined },
    { collateral: 'sat' },
    { threshold: 2 },
    { announcements: [] },
    { announcements: [narrow.announcement, narrow.announcement] },
    { announcements: [wide.announcement] },
    { announcements: [ENUM_ANNOUNCEMENT] },
    { lo_bound: narrow.lo_bound + 1 },
    { hi_bound: narrow.hi_bound + 1 },
    { lo_bound: narrow.hi_bound },
    { lo_bound: -1 },
    { lo_bound: String(narrow.lo_bound) },
    { hi_bound: undefined },
    { precision: 1 },
    { precision: undefined },
    { parent_collection_id: '1'.repeat(64) },
  ])
    assert.throws(
      () => verify({ ...valid, ...change } as ReturnType<typeof record>),
      /CTF/,
      JSON.stringify(change).slice(0, 60),
    )
  assert.throws(() =>
    verifyCtfNumericCondition({
      condition: valid,
      conditionId: conditionIds[1]!,
      mintUrl: 'https://mint.example',
      allowInsecureLoopbackHttp: false,
    }),
  )
  verify({ ...valid, parent_collection_id: '0'.repeat(64) } as ReturnType<typeof record>)
})

test('refuses a bound that the digits of the announcement cannot express', () => {
  const narrow = vectors.markets[0]!
  const announcement = verifyCtfNumericAnnouncement(narrow.announcement)
  for (const [hiBound, accepted] of [
    [2 ** 22 - 1, true],
    [2 ** 22, false],
  ] as const) {
    const range = { loBound: 0, hiBound, precision: 0 }
    const condition_id = ctfNumericConditionId(announcement, range)
    const condition = { ...record(narrow, 0), condition_id, lo_bound: 0, hi_bound: hiBound }
    if (accepted) assert.equal(verify(condition).hiBound, hiBound)
    else assert.throws(() => verify(condition), /does not match the announcement/)
  }
})

test('puts the precision into the condition ID', () => {
  const narrow = vectors.markets[0]!
  const announcement = verifyCtfNumericAnnouncement(narrow.announcement)
  // Calculated with the same other program.
  for (const [precision, id] of [
    [-2, '8d89da0c9de58d271a0d0ac5fb813101d515cc0f1b6294d9ac87bf3f166ac3c0'],
    [3, 'cce4b2be20e067220eb0d53340b27b0a2a935e6931a884d89be9ba24cf54a455'],
  ] as const)
    assert.equal(
      ctfNumericConditionId(announcement, {
        loBound: narrow.lo_bound,
        hiBound: narrow.hi_bound,
        precision,
      }),
      id,
    )
})

test('refuses each wrong range, also without a condition ID', () => {
  const announcement = verifyCtfNumericAnnouncement(vectors.markets[0]!.announcement)
  const valid = { loBound: 10, hiBound: 20, precision: 0 }
  requireNumericRange(announcement, valid)
  for (const change of [
    { loBound: 20 },
    { loBound: -1 },
    { loBound: 0.5 },
    { hiBound: 2 ** 22 },
    { hiBound: Number.NaN },
    { precision: 1 },
    { precision: 0.5 },
  ])
    assert.throws(() => requireNumericRange(announcement, { ...valid, ...change }), /range/)
})

test('refuses an attestation that the announced oracle did not make', () => {
  const [narrow, wide] = vectors.markets as [Market, Market]
  const condition = verify(record(narrow, 0))
  const digit_sigs = narrow.results[1]!.digit_sigs
  const entry = { oracle_pubkey: vectors.public_key, digit_sigs }
  const changed = [...digit_sigs]
  ;[changed[0], changed[1]] = [changed[1]!, changed[0]!]
  const last = digit_sigs.at(-1)!
  for (const sigs of [
    undefined,
    [],
    [entry, entry],
    [{ ...entry, oracle_pubkey: '0'.repeat(64) }],
    [{ ...entry, digit_sigs: digit_sigs.slice(1) }],
    [{ ...entry, digit_sigs: [...digit_sigs, last] }],
    [{ ...entry, digit_sigs: changed }],
    [{ ...entry, digit_sigs: wide.results[0]!.digit_sigs.slice(1) }],
    [{ ...entry, digit_sigs: [...digit_sigs.slice(0, -1), last.slice(0, 64) + '1'.repeat(64)] }],
    [{ ...entry, digit_sigs: [...digit_sigs.slice(0, -1), last.toUpperCase()] }],
    [{ oracle_pubkey: vectors.public_key, oracle_sig: last, outcome: 'HI' }],
  ])
    assert.throws(() => verifyCtfNumericAttestation(condition, sigs), /CTF numeric attestation/)
})

test('an announcement of one type is not accepted as the other type', () => {
  assert.throws(() => verifyCtfNumericAnnouncement(ENUM_ANNOUNCEMENT))
  assert.throws(() => verifyCtfEnumAnnouncement(vectors.markets[0]!.announcement))
  const broken = vectors.markets[0]!.announcement.replace(/..$/, '00')
  assert.throws(() => verifyCtfNumericAnnouncement(broken))
})

test('the registration, not the name of an outcome, gives the kind of a market', async () => {
  assert.equal(isNumericRegistration({ numeric: { loBound: 0 } }), true)
  for (const other of [{ numeric: null }, {}, null, undefined, 'numeric', [{ numeric: {} }]])
    assert.equal(isNumericRegistration(other), false)

  const id = conditionIds[0]!
  const reads: string[] = []
  const kind = (registration: unknown) => async (conditionId: string) => {
    reads.push(conditionId)
    return registration
  }
  for (const outcome of ['HI', 'LO']) {
    assert.equal(await isNumericMarketRoute(`${id}-${outcome}`, kind({ numeric: {} })), true)
    assert.equal(await isNumericMarketRoute(`${id}-${outcome}`, kind({ numeric: null })), false)
  }
  assert.deepEqual(reads, [id, id, id, id])
  // No numeric market has these routes, so the wallet asks nothing.
  for (const route of [`${id}-YES`, `${id}-hi`, id, 'HI'])
    assert.equal(await isNumericMarketRoute(route, kind({ numeric: {} })), false)
  assert.equal(reads.length, 4)
  await assert.rejects(
    isNumericMarketRoute(`${id}-HI`, async () => {
      throw new Error('no answer')
    }),
    /no answer/,
  )
})
