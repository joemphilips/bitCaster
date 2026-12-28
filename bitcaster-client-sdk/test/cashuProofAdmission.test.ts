import { deserializeDurableCustodyOutput } from '../src/durableCustodyProofOperation.ts'
import { deserializeOutputGroups, restoreOutputGroups } from '../src/ctfSplit.ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  Amount,
  Mint,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveConditionalKeysetId,
  deriveKeysetId,
  hasValidDleq,
  pointFromHex,
  type Proof,
} from '@cashu/cashu-ts'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  deserializeCashuOutput,
  requireSupportedCashuKeysetId,
  requireValidCashuProofs,
} from '../src/cashuProofAdmission.ts'

const privateKey = Uint8Array.from([...new Uint8Array(31), 7])
const keys = { '1': bytesToHex(secp256k1.getPublicKey(privateKey, true)) }
const ordinaryId = deriveKeysetId(keys, { unit: 'sat', versionByte: 1 })
const conditionalId = deriveConditionalKeysetId({
  keys,
  unit: 'sat',
  conditionId: 'ab'.repeat(32),
  outcomeCollectionId: 'cd'.repeat(32),
})

function signedProof(id = ordinaryId): Proof {
  const output = OutputData.createSingleData(1, ordinaryId, 'public-test-proof', 11n)
  const blinded = pointFromHex(output.blindedMessage.B_)
  const signature = createBlindSignature(blinded, privateKey, ordinaryId)
  const dleq = createDLEQProof(blinded, privateKey)
  return {
    ...output.toProof(
      {
        id: ordinaryId,
        amount: output.blindedMessage.amount,
        C_: signature.C_.toHex(true),
        dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
      },
      { id: ordinaryId, keys },
    ),
    id,
  }
}

for (const id of [ordinaryId, conditionalId, '00' + 'ab'.repeat(7), '02legacyAB_-']) {
  test(`admits real secp DLEQ for supported resolved ID ${id.slice(0, 12)}`, () => {
    const proof = signedProof(id)
    const supplied = Object.freeze({ ...proof, amount: 1, dleq: Object.freeze({ ...proof.dleq! }) })
    assert.equal(
      requireValidCashuProofs([supplied], () => ({ id, keys })),
      undefined,
    )
    assert.equal(supplied.amount, 1)
    assert.equal(supplied.dleq.r, proof.dleq!.r)
  })
}

for (const id of [
  '02' + 'ab'.repeat(32),
  '03' + 'ab'.repeat(32),
  'ff' + 'ab'.repeat(32),
  ordinaryId.slice(0, 16),
  '01',
  ordinaryId.toUpperCase(),
]) {
  test(`rejects unsupported or unresolved ID before any lookup: ${id.slice(0, 16)}`, () => {
    let lookups = 0
    let writes = 0
    assert.throws(() => {
      requireValidCashuProofs([signedProof(), signedProof(id)], () => {
        lookups++
        return { id: ordinaryId, keys }
      })
      writes++
    }, /supported resolved/)
    assert.equal(lookups, 0)
    assert.equal(writes, 0)
  })
}

test('same keys with a foreign resolved ID cannot verify a proof', () => {
  assert.throws(
    () => requireValidCashuProofs([signedProof()], () => ({ id: conditionalId, keys })),
    /does not match/,
  )
})

const invalidProofs: Array<[string, (proof: Proof) => Proof]> = [
  ['missing DLEQ', (proof) => ({ ...proof, dleq: undefined })],
  ['missing r', (proof) => ({ ...proof, dleq: { ...proof.dleq!, r: undefined } })],
  ['invalid DLEQ', (proof) => ({ ...proof, dleq: { ...proof.dleq!, s: '00'.repeat(32) } })],
  ['wrong amount', (proof) => ({ ...proof, amount: Amount.from(2) })],
  ['malformed point', (proof) => ({ ...proof, C: '02' + 'ff'.repeat(32) })],
  ['changed secret', (proof) => ({ ...proof, secret: 'different-public-fixture' })],
]
for (const [name, corrupt] of invalidProofs)
  test(`rejects ${name} before a custody write`, () => {
    let writes = 0
    assert.throws(() => {
      requireValidCashuProofs([signedProof(), corrupt(signedProof())], () => ({
        id: ordinaryId,
        keys,
      }))
      writes++
    })
    assert.equal(writes, 0)
  })

test('lookup failures reject synchronously', () => {
  assert.throws(
    () =>
      requireValidCashuProofs([signedProof()], () => {
        throw new Error('lookup failed')
      }),
    /lookup failed/,
  )
})

test('legacy classification precedes a hexadecimal-looking version prefix', () => {
  assert.doesNotThrow(() => requireSupportedCashuKeysetId('02abcdefabcd'))
})

function fixture(secret: string, r = 13n) {
  const original = OutputData.createSingleData(1, ordinaryId, secret, r)
  const stored = OutputData.serialize(original)
  const point = pointFromHex(stored.blindedMessage.B_)
  const { s, e } = createDLEQProof(point, privateKey)
  const signature = {
    id: ordinaryId,
    amount: Amount.from(1),
    C_: createBlindSignature(point, privateKey, ordinaryId).C_.toHex(true),
    dleq: { s: bytesToHex(s), e: bytesToHex(e) },
  }
  const keyset = { id: ordinaryId, keys: { ...keys } }
  return { stored, signature, keyset, proof: original.toProof(signature, keyset) }
}

const otherMint = bytesToHex(secp256k1.getPublicKey(new Uint8Array(32).fill(3), true))

test('admission binds every proof field and refuses each failure again', () => {
  for (let i = 1; i <= 5; i++) {
    const { proof, keyset } = fixture('proof ' + i, BigInt(i))
    const admit = (p = proof, k = keyset) => requireValidCashuProofs([p], () => k)
    admit()
    for (const bad of [
      { ...proof, C: otherMint },
      { ...proof, secret: proof.secret + '!' },
      { ...proof, amount: Amount.from(2) },
      { ...proof, id: conditionalId },
      ...['e', 's', 'r'].map((name) => ({
        ...proof,
        dleq: { ...proof.dleq!, [name]: '01'.repeat(32) },
      })),
    ]) {
      assert.throws(() => admit(bad))
      assert.throws(() => admit(bad))
    }
    assert.throws(() => admit(proof, { ...keyset, keys: { 1: otherMint } }))
    assert.throws(() => admit(proof, { ...keyset, keys: Object.create(keys) }))
    admit()
  }
})

test('identical keys under different IDs or denominations still require independent checks', (t) => {
  const { proof } = fixture('independent')
  const encode = t.mock.method(TextEncoder.prototype, 'encode')
  const check = (p: Proof) =>
    requireValidCashuProofs([p], (id) => ({ id, keys: { ...keys, 2: keys[1] } }))
  check(proof)
  check({ ...proof })
  check({ ...proof, id: conditionalId })
  check({ ...proof, amount: Amount.from(2) })
  assert.equal(encode.mock.calls.filter((c) => c.arguments[0] === proof.secret).length, 3)
})

test('each stored field causes a fresh validation and invalid outputs never stick', (t) => {
  const { stored } = fixture('fields')
  const original = t.mock.method(OutputData, 'deserialize')
  const m = stored.blindedMessage
  deserializeCashuOutput(stored)
  deserializeCashuOutput(structuredClone(stored))
  assert.equal(original.mock.callCount(), 1)
  // Metadata alone is not bound by B_. The plan enforces its identity.
  for (const blindedMessage of [
    { ...m, id: conditionalId },
    { ...m, amount: '2' },
  ]) {
    const changed = deserializeCashuOutput({ ...stored, blindedMessage })
    assert.deepEqual(OutputData.serialize(changed).blindedMessage, blindedMessage)
  }
  assert.equal(original.mock.callCount(), 3)
  for (const change of [
    { secret: stored.secret + '00' },
    { blindingFactor: '14' },
    { blindedMessage: { ...m, B_: otherMint } },
    { blindedMessage: { ...m, amount: '-1' } },
    { ephemeralE: '02' },
  ]) {
    for (let i = 0; i < 2; i++)
      assert.throws(() => deserializeCashuOutput({ ...stored, ...change }))
  }
  assert.equal(original.mock.callCount(), 13)
})

test('cold and warm outputs own their state and canonicalize the ephemeral point', () => {
  const { stored } = fixture('isolation')
  stored.ephemeralE = otherMint.toUpperCase()
  const expected = OutputData.serialize(OutputData.deserialize(stored))
  const a = deserializeCashuOutput(stored)
  const b = deserializeCashuOutput(stored)
  const c = deserializeCashuOutput(stored)
  for (const output of [a, b]) {
    assert.deepEqual(OutputData.serialize(output), expected)
    output.secret.fill(0)
    output.blindedMessage.id = conditionalId
    output.ephemeralE = undefined
    output.blindingFactor = 1n
  }
  assert.deepEqual(OutputData.serialize(c), expected)
  assert.deepEqual(OutputData.serialize(deserializeCashuOutput(stored)), expected)
})

test('mint signature reuse binds all inputs and does not share proofs', (t) => {
  const { stored, signature, keyset, proof } = fixture('unblind')
  Object.assign(keyset.keys, { 2: keys[1] })
  const toProof = t.mock.method(OutputData.prototype, 'toProof')
  const encode = t.mock.method(TextEncoder.prototype, 'encode')
  const output = deserializeCashuOutput(stored)
  const first = output.toProof(signature, keyset)
  assert.deepEqual(first, proof)
  first.C = ''
  first.dleq!.s = ''
  const second = output.toProof(signature, keyset)
  assert.deepEqual(second, proof)
  second.dleq!.e = ''
  assert.deepEqual(output.toProof(signature, keyset), proof)
  requireValidCashuProofs([proof], () => keyset)
  assert.equal(toProof.mock.callCount(), 1)
  assert.ok(!encode.mock.calls.some((c) => c.arguments[0] === proof.secret))
  for (const change of [
    { C_: otherMint },
    { amount: Amount.from(2) },
    { id: conditionalId },
    { dleq: { ...signature.dleq, e: '01'.repeat(32) } },
    { dleq: { ...signature.dleq, s: '01'.repeat(32) } },
  ]) {
    for (let i = 0; i < 2; i++)
      assert.throws(() => output.toProof({ ...signature, ...change }, keyset))
  }
  assert.throws(() => output.toProof(signature, { ...keyset, keys: { 1: otherMint } }))
  const unsigned = output.toProof({ ...signature, dleq: undefined }, keyset)
  assert.throws(() => requireValidCashuProofs([unsigned], () => keyset))
  output.secret[0] ^= 1
  assert.throws(() => output.toProof(signature, keyset))
  const foreign = deserializeCashuOutput(fixture('other').stored)
  foreign.secret.set(new Uint8Array(foreign.secret.length))
  assert.throws(() => foreign.toProof(signature, keyset))
})

test('4096 distinct successes evict the oldest one', (t) => {
  const { stored } = fixture('bounded')
  const original = OutputData.deserialize(stored)
  // Vary only metadata. Avoid doing thousands of real multiplications in the eviction test.
  const check = t.mock.method(OutputData, 'deserialize', () => original)
  const read = (i: number) =>
    deserializeCashuOutput({
      ...stored,
      blindedMessage: { ...stored.blindedMessage, id: 'bound-' + i },
    })
  for (let i = 0; i < 4096; i++) read(i)
  read(0)
  assert.equal(check.mock.callCount(), 4096)
  read(4096)
  read(0)
  assert.equal(check.mock.callCount(), 4098)
})

test('mint credit agrees with uncached reblinding over generated secrets and factors', () => {
  for (let i = 0; i < 8; i++) {
    const r = BigInt('0x' + bytesToHex(crypto.getRandomValues(new Uint8Array(31)))) + 1n
    const secret = '\ufeff' + JSON.stringify([crypto.randomUUID(), '日本語', '\0', '🔐'])
    const { stored, signature, keyset, proof } = fixture(secret, r)
    const checked = deserializeCashuOutput(stored).toProof(signature, keyset)
    assert.deepEqual(checked, proof)
    assert.equal(checked.secret, secret)
    assert.ok(hasValidDleq(checked, keyset, { require: true }))
    requireValidCashuProofs([checked], () => keyset)
    const changed = {
      ...checked,
      dleq: { ...checked.dleq!, r: (r + 1n).toString(16).padStart(64, '0') },
    }
    assert.equal(hasValidDleq(changed, keyset, { require: true }), false)
    assert.throws(() => requireValidCashuProofs([changed], () => keyset))
  }
})

test('custody preserves historical factors, exact B_ and ephemeral text through unblinding', () => {
  const secret = 'custody'
  const { stored, signature, keyset } = fixture(secret)
  const ephemeralE = otherMint.toUpperCase()
  for (const blindingFactor of ['13', '013', '0xd', '+13', ' 13 ']) {
    const input = { ...stored, secret, blindingFactor, ephemeralE }
    const output = deserializeDurableCustodyOutput(input)
    assert.equal(output.blindingFactor, 13n)
    assert.equal(output.ephemeralE, ephemeralE)
    assert.equal(output.toProof(signature, keyset).p2pk_e, ephemeralE)
    const m = stored.blindedMessage
    assert.throws(() =>
      deserializeDurableCustodyOutput({
        ...input,
        blindedMessage: { ...m, B_: m.B_.toUpperCase() },
      }),
    )
  }
})

test('signature reuse preserves the current amount and rejects malformed output types', () => {
  const { stored, signature, keyset } = fixture('types')
  const output = deserializeCashuOutput(stored)
  output.toProof(signature, keyset)
  const amount = Amount.from(1)
  assert.equal(output.toProof({ ...signature, amount }, keyset).amount, amount)
  for (const value of ['1', 1, '13', 13]) {
    const bad = deserializeCashuOutput(stored)
    if (Number(value) === 1) Object.assign(bad.blindedMessage, { amount: value })
    else Object.assign(bad, { blindingFactor: value })
    assert.throws(() => bad.toProof(signature, keyset))
  }
})

test('both stored split group readers reuse one signature check', async (t) => {
  const { stored, signature, keyset, proof } = fixture('split')
  const blindedMessage = { ...stored.blindedMessage, amount: 1 }
  const groups = { keep: [{ ...stored, blindedMessage, blindingFactor: 'd' }] }
  t.mock.method(Mint.prototype, 'restore', async () => ({
    outputs: [{ ...blindedMessage, amount: Amount.from(1) }],
    signatures: [signature],
  }))
  const verify = t.mock.method(OutputData.prototype, 'toProof')
  for (let i = 0; i < 2; i++) {
    assert.deepEqual(deserializeOutputGroups(groups).keep[0].toProof(signature, keyset), proof)
    const restored = await restoreOutputGroups('https://mint.example', groups, [
      { ...keyset, unit: 'sat' },
    ])
    assert.equal(restored.keep[0].C, proof.C)
  }
  assert.equal(verify.mock.callCount(), 1)
})
