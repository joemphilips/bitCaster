import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import test from 'node:test'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { numberToBytesBE } from '@noble/curves/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'
import {
  PasskeySnapshotFormatError,
  derivePasskeyAccountHandle,
  derivePasskeySnapshotKeys,
  openPasskeySnapshot,
  passkeyLocatorKeys,
  passkeySnapshotPrfInput,
  sealPasskeySnapshot,
  type PasskeySnapshotFormatErrorReason,
} from '../src/passkeyVault.ts'

function refusal(
  action: () => unknown,
  document: 'snapshot',
  reason: PasskeySnapshotFormatErrorReason,
  name: string = reason,
) {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof PasskeySnapshotFormatError &&
      error.document === document &&
      error.reason === reason,
    name,
  )
}

test('a locator scalar of zero is refused, and the scalar is the key material mod N', () => {
  const order = secp256k1.Point.Fn.ORDER
  assert.throws(() => passkeyLocatorKeys(new Uint8Array(32)), /scalar is zero/)
  assert.throws(() => passkeyLocatorKeys(numberToBytesBE(order, 32)), /scalar is zero/)
  const one = passkeyLocatorKeys(numberToBytesBE(order + 1n, 32))
  assert.equal(bytesToHex(one.locatorSecretKey), '00'.repeat(31) + '01')
  // The x coordinate of the generator point.
  assert.equal(
    one.locatorPublicKey,
    '79be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798',
  )
})

const realm = 'bitcaster-local'
const prf = hexToBytes('a1'.repeat(32))
const snapshot = {
  nostrPublicKey: '4f355bdcb7cc0af728ef3cceb9615d90684bb5b2ca5f859ab0f0b704075871aa',
  recoveryEntropy: hexToBytes('22'.repeat(16)),
  nostrSecretKey: hexToBytes('11'.repeat(32)),
  createdAtSeconds: 1_800_000_000,
}
const snapshotKey = '24be275f170fe22a7d22200ccd39be01cedbd1bc65b3000c85a4756b4040ab4e'
const locator = '8dc9694a2b1ba62afdf39b65ae72a446872c46e2839fd16e5d8c69acba5eca12'
const nonce = hexToBytes('33'.repeat(12))
const versionFields = '6176016376657201'
const nsecField = '646e7365635820' + '11'.repeat(32)
const createdField = '67637265617465641a6b49d200'
const entropyField = '67656e74726f707950' + '22'.repeat(16)
const publicField = '667075626b65795820' + snapshot.nostrPublicKey
const walletMap = 'a5' + versionFields + publicField + createdField + entropyField

// Independent Node cipher and explicit CBOR bytes pin the whole envelope, including padding.
function snapshotDocument(cbor: string) {
  const header = Buffer.from('BCPKSNP\x01\x01')
  const plaintext = Buffer.alloc(4096)
  plaintext.write(cbor, 'hex')
  const cipher = createCipheriv('chacha20-poly1305', hexToBytes(snapshotKey), nonce)
  cipher.setAAD(Buffer.concat([header, Buffer.from('\x0fbitcaster-local'), hexToBytes(locator)]))
  return concatBytes(header, nonce, cipher.update(plaintext), cipher.final(), cipher.getAuthTag())
}

test('v3 PRF, snapshot keys, stable handles and exact document bytes match independent vectors', () => {
  assert.deepEqual(
    passkeySnapshotPrfInput(realm),
    new TextEncoder().encode('bitcaster/passkey/v3/prf/bitcaster-local'),
  )
  const keys = derivePasskeySnapshotKeys(prf, realm)
  assert.equal(bytesToHex(keys.encryptionKey), snapshotKey)
  assert.equal(
    bytesToHex(keys.locatorSecretKey),
    '98177986f1b8b91de6b693ffbb254e58fb8a7c40a22f2fbe1dec4a7da2cca073',
  )
  assert.equal(keys.locatorPublicKey, locator)
  for (const [content, handle, map, digest] of [
    [
      snapshot,
      '8dd6efcece518e5d0e3b348004ef1ae8896b402e92c47ce45958ef516d988852',
      'a6' + versionFields + nsecField + publicField + createdField + entropyField,
      'e92cb3a59678f1eea1ad98cbadc81b53ca8ef87d687b080587edc62dfb0f8eb4',
    ],
    [
      { ...snapshot, nostrSecretKey: null },
      '1e7c64bc53649b9c75ba058063d425a3b603a06bbb134524684fb46cdb3b8ca1',
      walletMap,
      '769ebe750c8ebca53eb0b149f53960243638957eeaf57a2b0923071277a8e228',
    ],
  ] as const) {
    assert.equal(bytesToHex(derivePasskeyAccountHandle(content, realm)), handle)
    const document = sealPasskeySnapshot({
      keys,
      content,
      writtenVersion: 1,
      randomBytes: () => nonce,
    })
    assert.equal(document.length, 4133)
    assert.equal(bytesToHex(sha256(document)), digest)
    assert.deepEqual(document, snapshotDocument(map))
    assert.deepEqual(openPasskeySnapshot({ keys, document, storeVersion: 1 }), content)
  }
})

test('snapshot domains separate realms, credentials, account types and both secrets', () => {
  const otherRealm = 'bitcaster-test'
  const handle = derivePasskeyAccountHandle(snapshot, realm)
  const later = { ...snapshot, createdAtSeconds: 1 }
  assert.deepEqual(derivePasskeyAccountHandle(later, realm), handle)
  assert.notDeepEqual(derivePasskeyAccountHandle(snapshot, otherRealm), handle)
  for (const change of [
    { nostrSecretKey: null },
    { nostrSecretKey: prf, nostrPublicKey: bytesToHex(schnorr.getPublicKey(prf)) },
    { recoveryEntropy: prf.slice(0, 16) },
  ]) {
    assert.notDeepEqual(derivePasskeyAccountHandle({ ...snapshot, ...change }, realm), handle)
  }
  const keys = derivePasskeySnapshotKeys(prf, realm)
  for (const other of [
    derivePasskeySnapshotKeys(prf, otherRealm),
    derivePasskeySnapshotKeys(snapshot.nostrSecretKey, realm),
  ]) {
    assert.notDeepEqual(other.encryptionKey, keys.encryptionKey)
    assert.notEqual(other.locatorPublicKey, keys.locatorPublicKey)
  }
  for (const invalid of [prf.slice(1), new Uint8Array(32), new Uint8Array(33)]) {
    assert.throws(() => derivePasskeySnapshotKeys(invalid, realm))
  }
  for (const invalid of [
    { ...snapshot, recoveryEntropy: prf.slice(1) },
    { ...snapshot, nostrSecretKey: new Uint8Array(32) },
  ]) {
    assert.throws(() => derivePasskeyAccountHandle(invalid, realm))
    assert.throws(() => sealPasskeySnapshot({ keys, content: invalid, writtenVersion: 1 }))
  }
})

test('snapshot decoding checks the header, authentication, binding and store version with no v2 fallback', () => {
  const keys = derivePasskeySnapshotKeys(prf, realm)
  const document = snapshotDocument(walletMap)
  const open = (data: Uint8Array) => openPasskeySnapshot({ keys, document: data, storeVersion: 1 })
  for (const magic of ['BCPKWRP', 'BCPKVLT']) {
    const old = document.slice()
    old.set(new TextEncoder().encode(magic))
    refusal(() => open(old), 'snapshot', 'magic')
  }
  for (const [index, reason] of [
    [7, 'unsupported-version'],
    [8, 'unsupported-cipher'],
    [21, 'authentication'],
    [4132, 'authentication'],
  ] as const) {
    const damaged = document.slice()
    damaged[index] ^= 1
    refusal(() => open(damaged), 'snapshot', reason)
  }
  refusal(() => open(document.slice(1)), 'snapshot', 'magic')
  refusal(() => open(document.slice(0, -1)), 'snapshot', 'size')
  refusal(() => open(document.slice().fill(0, 9, 21)), 'snapshot', 'nonce')
  refusal(
    () => openPasskeySnapshot({ keys, document, storeVersion: 2 }),
    'snapshot',
    'stored-version',
  )
  for (const binding of [{ realm: 'other' }, { locatorPublicKey: '00'.repeat(32) }]) {
    refusal(
      () => openPasskeySnapshot({ keys: { ...keys, ...binding }, document, storeVersion: 1 }),
      'snapshot',
      'authentication',
    )
  }
})

test('authenticated snapshot maps require canonical fields, valid secrets and zero padding', () => {
  const keys = derivePasskeySnapshotKeys(prf, realm)
  for (const [cbor, reason] of [
    ['a4' + versionFields + createdField + entropyField, 'content'],
    [
      'a6' +
        versionFields +
        nsecField.replace('11'.repeat(32), '22'.repeat(32)) +
        publicField +
        createdField +
        entropyField,
      'content',
    ],
    [walletMap + '01', 'padding'],
    [walletMap.replace('617601', '61761801'), 'encoding'],
    [walletMap.replace('617601', '617602'), 'content'],
    [walletMap.replace('76657201', '76657200'), 'content'],
    [walletMap.replace('656e74726f7079', '656e74726f7078'), 'content'],
    [walletMap.replace('50' + '22'.repeat(16), '4f' + '22'.repeat(15)), 'content'],
    ['a4' + versionFields + entropyField + createdField, 'encoding'],
    ['a5' + versionFields + createdField + createdField + entropyField, 'encoding'],
    ['a4' + versionFields + nsecField + createdField, 'content'],
    ['a3' + versionFields + entropyField, 'content'],
    [
      'a5' + versionFields + '646e7365635820' + '00'.repeat(32) + createdField + entropyField,
      'content',
    ],
  ] as const) {
    refusal(
      () => openPasskeySnapshot({ keys, document: snapshotDocument(cbor), storeVersion: 1 }),
      'snapshot',
      reason,
    )
  }
})
