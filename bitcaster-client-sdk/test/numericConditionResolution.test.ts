import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import {
  readMintConditionResolution,
  readMintNumericConditionResolution,
  resolveConditionResult,
} from '../src/conditionResolution.ts'
import { ctfNumericConditionId } from '../src/ctfNumericCondition.ts'
import { deriveDurableCustodyScopeId } from '../src/durableCustody.ts'
import {
  persistVerifiedConditionResolution,
  verifyNumericConditionResolution,
  type ManagedConditionInventoryBinding,
} from '../src/managedConditionInventory.ts'

interface Market {
  readonly name: string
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
// The condition IDs of test/ctfNumericCondition.test.ts.
const conditionIds = [
  '75d909e58cdb782f34711588ae93ad54f23a76c875bb89bb1a890eb0cf4ccd57',
  'efb9844270442c3d64d9041fca6f7ac47302be67fe5a891d556d426ab7308cc4',
  '52998b2ed6831af5929064226cd6a09ea64dc9f0378a926f4b493dd946462fa3',
]
const MINT = 'https://mint.example'
const [narrow, wide] = vectors.markets as [Market, Market]

function record(index: number, attestation?: unknown) {
  const market = vectors.markets[index]!
  return {
    condition_id: conditionIds[index]!,
    condition_type: 'numeric',
    collateral: 'msat',
    threshold: 1,
    announcements: [market.announcement],
    lo_bound: market.lo_bound,
    hi_bound: market.hi_bound,
    precision: 0,
    ...(attestation === undefined ? {} : { attestation }),
  }
}

function attested(result: Market['results'][number], reported: unknown = String(result.value)) {
  return {
    status: 'attested',
    winning_outcome: reported,
    oracle_sigs: [{ oracle_pubkey: vectors.public_key, digit_sigs: result.digit_sigs }],
  }
}

function read(index: number, attestation?: unknown) {
  return readMintNumericConditionResolution({
    condition: record(index, attestation),
    conditionId: conditionIds[index]!,
    mintUrl: MINT,
    allowInsecureLoopbackHttp: false,
  })
}

function binding(conditionId: string): ManagedConditionInventoryBinding {
  return {
    scopeId: deriveDurableCustodyScopeId({
      scopeKind: 'condition-inventory',
      conditionId,
      inventoryAccountId: 'condition:numeric-test',
      normalizedMint: MINT,
      unit: 'msat',
    }),
    normalizedMint: MINT,
    unit: 'msat',
    conditionId,
    canonicalParentCollectionId: null,
  }
}

test('a numeric mint record resolves with each result that the oracle signed', () => {
  for (const [index, market] of vectors.markets.entries()) {
    for (const result of market.results) {
      const resolution = read(index, attested(result))
      assert.equal(resolution.conditionId, conditionIds[index])
      assert.equal(resolution.maturityEpoch, market.end)
      assert.deepEqual(
        [resolution.numeric.loBound, resolution.numeric.hiBound],
        [market.lo_bound, market.hi_bound],
      )
      assert.deepEqual(resolution.state, {
        status: 'resolved',
        attestedOutcome: String(result.value),
        oracleWitness: {
          oracle_sigs: [{ oracle_pubkey: vectors.public_key, digit_sigs: result.digit_sigs }],
        },
      })
    }
  }
})

test('a numeric mint record without a result is pending or refused', () => {
  assert.deepEqual(read(0).state, { status: 'pending' })
  assert.deepEqual(read(0, null).state, { status: 'pending' })
  assert.deepEqual(read(0, { status: 'pending' }).state, { status: 'pending' })
  for (const mintStatus of ['expired', 'violation'])
    assert.deepEqual(read(0, { status: mintStatus }).state, { status: 'refused', mintStatus })
  assert.throws(() => read(0, { status: 'resolved' }), /attestation status is unknown/)
  assert.throws(() => read(0, []), /attestation is invalid/)
})

test('a wrong or a second numeric result is not a verified result', () => {
  const [low, middle, high] = narrow.results as [
    Market['results'][number],
    Market['results'][number],
    Market['results'][number],
  ]
  const invalid = (attestation: unknown, reported: string) =>
    assert.deepEqual(
      read(0, attestation).state,
      { status: 'unverified', reportedOutcome: reported, reason: 'invalid' },
      reported,
    )
  // The reported number is not the number of the signatures.
  invalid(attested(middle, String(middle.value + 1)), String(middle.value + 1))
  invalid(attested(middle, String(low.value)), String(low.value))
  // A second result of the same oracle does not prove the first number.
  invalid(attested(high, String(middle.value)), String(middle.value))
  // The decimal text is exact.
  for (const reported of [`0${middle.value}`, ` ${middle.value}`, `${middle.value}.0`, 'HI', ''])
    invalid(attested(middle, reported), reported)
  // Signatures of another announcement, a changed digit, a missing digit, a second oracle.
  invalid(attested(wide.results[0]!, String(middle.value)), String(middle.value))
  const sigs = [...middle.digit_sigs]
  for (const digitSigs of [
    // The last digit of another result: the signatures then give another number.
    [...sigs.slice(0, -1), high.digit_sigs.at(-1)!],
    [...sigs.slice(0, -1), sigs[0]!],
    sigs.slice(1),
    [...sigs, sigs[0]!],
    sigs.map((signature) => signature.toUpperCase()),
  ])
    invalid(
      {
        ...attested(middle),
        oracle_sigs: [{ oracle_pubkey: vectors.public_key, digit_sigs: digitSigs }],
      },
      String(middle.value),
    )
  const entry = { oracle_pubkey: vectors.public_key, digit_sigs: sigs }
  for (const oracleSigs of [
    [],
    [entry, entry],
    [{ ...entry, oracle_pubkey: '11'.repeat(32) }],
    {},
    // The mint refuses an entry of digits that also has a field of a named outcome.
    [{ ...entry, outcome: '1' }],
    [{ ...entry, oracle_sig: sigs[0] }],
  ])
    invalid({ ...attested(middle), oracle_sigs: oracleSigs }, String(middle.value))
  assert.equal(
    read(0, {
      ...attested(middle),
      oracle_sigs: [{ ...entry, outcome: null, oracle_sig: null }],
    }).state.status,
    'resolved',
  )
  for (const oracleSigs of [undefined, null])
    assert.deepEqual(read(0, { ...attested(middle), oracle_sigs: oracleSigs }).state, {
      status: 'unverified',
      reportedOutcome: String(middle.value),
      reason: 'missing',
    })
  // The mint reports the number as text. Another type is a foreign record.
  for (const reported of [middle.value, undefined, null, ['2222222']])
    assert.throws(
      () => read(0, { ...attested(middle), winning_outcome: reported }),
      /mint condition result is foreign/,
    )
})

test('a numeric record with another range or another ID is refused before its result is read', () => {
  const result = narrow.results[1]!
  const valid = record(0, attested(result))
  for (const change of [
    { lo_bound: narrow.lo_bound + 1 },
    { hi_bound: narrow.hi_bound + 1 },
    { announcements: [wide.announcement] },
    { condition_type: 'enum' },
  ])
    assert.throws(
      () =>
        readMintNumericConditionResolution({
          condition: { ...valid, ...change },
          conditionId: conditionIds[0]!,
          mintUrl: MINT,
          allowInsecureLoopbackHttp: false,
        }),
      /CTF/,
    )
  assert.throws(() =>
    readMintNumericConditionResolution({
      condition: valid,
      conditionId: conditionIds[1]!,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
    }),
  )
  // The reader of an enum condition refuses a numeric record.
  assert.throws(() =>
    readMintConditionResolution({
      condition: valid,
      conditionId: conditionIds[0]!,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
    }),
  )
})

test('the result of a numeric condition is read from the mint alone', async () => {
  const result = narrow.results[1]!
  const resolve = (condition: unknown) =>
    resolveConditionResult({
      conditionId: conditionIds[0]!,
      mintUrl: MINT,
      allowInsecureLoopbackHttp: false,
      readMintCondition: async () => condition,
      submitMintAttestation: async () => {
        throw new Error('no submission for a numeric condition')
      },
      relays: {
        when: () => {
          throw new Error('no relay read for a numeric condition')
        },
        urls: async () => [],
        query: async () => [],
        signal: new AbortController().signal,
      },
    })
  const resolved = await resolve(record(0, attested(result)))
  assert.ok('numeric' in resolved)
  assert.equal(resolved.state.status === 'resolved' && resolved.state.attestedOutcome, '2222222')
  assert.equal((await resolve(record(0))).state.status, 'pending')
  assert.equal((await resolve(record(0, attested(result, '2222223')))).state.status, 'unverified')
})

test('a verified numeric resolution gives the number and the range of the registered condition', () => {
  const resolution = read(0, attested(narrow.results[1]!))
  assert.equal(resolution.state.status, 'resolved')
  const sigs = [{ oracle_pubkey: vectors.public_key, digit_sigs: narrow.results[1]!.digit_sigs }]
  const expected = binding(conditionIds[0]!)
  const verified = verifyNumericConditionResolution(expected, resolution.numeric, sigs)
  assert.deepEqual(verified.numericResult, {
    attestedValue: 2_222_222,
    loBound: narrow.lo_bound,
    hiBound: narrow.hi_bound,
  })
  assert.equal(verified.oracleWitness, JSON.stringify({ oracle_sigs: sigs }))
  const persisted = persistVerifiedConditionResolution(verified.resolution)
  assert.equal(persisted.resolvedOutcome, '2222222')
  assert.equal(persisted.source, 'dlc-oracle-attestation')
  assert.equal(persisted.conditionId, conditionIds[0])
  assert.deepEqual(persisted.announcementIdentities, [resolution.numeric.announcementIdentity])
  // A started retirement stores these identities. A later release must calculate the same ones.
  assert.deepEqual(
    [
      persisted.conditionIdentity,
      persisted.attestationIdentity,
      persisted.authorityId,
      persisted.evidenceFingerprint,
    ],
    [
      '50946624baa3691121fb1a6600b48a3da2cee04e1b6d75332c2dec3d1b372eb7',
      '1f4acd3426ad655258913508fc68b1923d3ad5a23b88558a1631fb0d05be707b',
      '4ecfb33920a0bb6b2b4200afd181fcd7b04f17e32c0dca1ae935abfd671fa3f2',
      '42adabc2875fc8a11c08ffca0c2ed3795723e12fc1e049fa630c43edc1add703',
    ],
  )
  // The same facts give the same record. Another result gives another evidence.
  assert.deepEqual(
    persistVerifiedConditionResolution(
      verifyNumericConditionResolution(expected, resolution.numeric, sigs).resolution,
    ),
    persisted,
  )
  const other = persistVerifiedConditionResolution(
    verifyNumericConditionResolution(expected, resolution.numeric, [
      { oracle_pubkey: vectors.public_key, digit_sigs: narrow.results[2]!.digit_sigs },
    ]).resolution,
  )
  assert.equal(other.resolvedOutcome, String(narrow.hi_bound))
  assert.notEqual(other.attestationIdentity, persisted.attestationIdentity)
  assert.notEqual(other.evidenceFingerprint, persisted.evidenceFingerprint)
  assert.equal(other.conditionIdentity, persisted.conditionIdentity)
  assert.equal(other.authorityId, persisted.authorityId)
  // The condition ID must follow from the oracle, the event and the range of the registration.
  for (const changed of [
    { hiBound: resolution.numeric.hiBound + 1 },
    { loBound: resolution.numeric.loBound + 1 },
    { precision: 1 },
    { eventId: `${resolution.numeric.eventId}-other` },
    { oraclePublicKey: '11'.repeat(32) },
  ])
    assert.throws(
      () => verifyNumericConditionResolution(expected, { ...resolution.numeric, ...changed }, sigs),
      /managed condition inventory authority is foreign/,
      JSON.stringify(changed),
    )

  for (const foreign of [
    binding(conditionIds[1]!),
    { ...expected, unit: 'sat' },
    { ...expected, canonicalParentCollectionId: '11'.repeat(32) },
  ])
    assert.throws(
      () => verifyNumericConditionResolution(foreign, resolution.numeric, sigs),
      /managed condition inventory/,
    )
  assert.throws(
    () =>
      verifyNumericConditionResolution(expected, resolution.numeric, [
        { oracle_pubkey: vectors.public_key, digit_sigs: wide.results[0]!.digit_sigs },
      ]),
    /CTF numeric attestation/,
  )
  assert.throws(
    () => verifyNumericConditionResolution(expected, resolution.numeric, undefined),
    /CTF numeric attestation/,
  )
  // The ID of this file is the ID of the formula.
  assert.equal(
    ctfNumericConditionId(
      { eventId: resolution.numeric.eventId, oraclePublicKey: vectors.public_key },
      { loBound: narrow.lo_bound, hiBound: narrow.hi_bound, precision: 0 },
    ),
    conditionIds[0],
  )
})
