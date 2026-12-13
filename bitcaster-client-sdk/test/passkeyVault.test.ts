import assert from 'node:assert/strict'
import { createCipheriv } from 'node:crypto'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import { numberToBytesBE } from '@noble/curves/utils.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'
import { StrictCborReader } from '../src/recoveryIndexDocument.ts'
import {
  PASSKEY_VAULT_PASSKEYS_MAX,
  PASSKEY_WRAP_DOCUMENT_BYTES,
  PasskeyVaultFormatError,
  createPasskeyVaultKey,
  derivePasskeyAccountHandle,
  derivePasskeySnapshotKeys,
  derivePasskeyVaultKeys,
  derivePasskeyWrapKeys,
  openPasskeyVault,
  openPasskeySnapshot,
  openPasskeyWrap,
  passkeyLocatorKeys,
  passkeyPrfInput,
  passkeySnapshotPrfInput,
  sealPasskeySnapshot,
  sealPasskeyVault,
  sealPasskeyWrap,
  type PasskeyVaultContent,
  type PasskeyVaultEntry,
  type PasskeyVaultFormatErrorReason,
} from '../src/passkeyVault.ts'

interface PasskeyVector {
  readonly credentialId: string
  readonly label: string
  readonly day: number
  readonly backupEligible: boolean
}

interface WrapDocumentVector {
  readonly name: string
  readonly prfOutput: string
  readonly realm: string
  readonly writtenVersion: number
  readonly nonce: string
  readonly vaultKey: string
  readonly associatedData: string
  readonly cbor: string
  readonly document: string
}

interface VaultDocumentVector {
  readonly name: string
  readonly vaultKey: string
  readonly realm: string
  readonly writtenVersion: number
  readonly nonce: string
  readonly nostrSecretKey: string | null
  readonly recoveryEntropy: string | null
  readonly writtenAtSeconds: number
  readonly passkeys: readonly PasskeyVector[]
  readonly associatedData: string
  readonly cbor: string
  readonly plaintextBytes: number
  readonly document: string
}

/** A refused document, as a recipe of the independent generator. */
interface RefusedDocument {
  readonly name: string
  readonly reason: PasskeyVaultFormatErrorReason
  readonly storeVersion: number
  readonly header: string
  readonly nonce: string
  readonly encryptionKey: string
  readonly associatedData: string
  readonly plaintext: string
  readonly plaintextBytes: number
  readonly documentBytes: number
  readonly documentSha256: string
}

interface VectorFile {
  readonly wrapKeys: readonly {
    readonly prfOutput: string
    readonly realm: string
    readonly prfInput: string
    readonly wrappingKey: string
    readonly locatorSecretKey: string
    readonly locatorPublicKey: string
  }[]
  readonly vaultKeys: readonly {
    readonly vaultKey: string
    readonly realm: string
    readonly encryptionKey: string
    readonly locatorSecretKey: string
    readonly locatorPublicKey: string
  }[]
  readonly wrapDocuments: readonly WrapDocumentVector[]
  readonly vaultDocuments: readonly VaultDocumentVector[]
  readonly invalidWrapDocuments: {
    readonly prfOutput: string
    readonly realm: string
    readonly cases: readonly RefusedDocument[]
  }
  readonly invalidVaultDocuments: {
    readonly vaultKey: string
    readonly realm: string
    readonly cases: readonly RefusedDocument[]
  }
}

const VECTORS = JSON.parse(
  readFileSync(new URL('./fixtures/passkey-vault-v2.json', import.meta.url), 'utf8'),
) as VectorFile
const REASONS: readonly PasskeyVaultFormatErrorReason[] = [
  'size',
  'magic',
  'unsupported-version',
  'unsupported-cipher',
  'nonce',
  'authentication',
  'encoding',
  'padding',
  'content',
  'stored-version',
]
const HEADER_AND_NONCE_BYTES = 21

function hexOrNull(value: Uint8Array | null): string | null {
  return value === null ? null : bytesToHex(value)
}

function wrapKeysOf(vector: { readonly prfOutput: string; readonly realm: string }) {
  return derivePasskeyWrapKeys(hexToBytes(vector.prfOutput), vector.realm)
}

function vaultKeysOf(vector: { readonly vaultKey: string; readonly realm: string }) {
  return derivePasskeyVaultKeys(hexToBytes(vector.vaultKey), vector.realm)
}

function passkeysOf(vector: VaultDocumentVector): readonly PasskeyVaultEntry[] {
  return vector.passkeys.map((passkey) => ({
    credentialId: hexToBytes(passkey.credentialId),
    label: passkey.label,
    day: passkey.day,
    backupEligible: passkey.backupEligible,
  }))
}

function contentOf(vector: VaultDocumentVector): PasskeyVaultContent {
  return {
    nostrSecretKey: vector.nostrSecretKey === null ? null : hexToBytes(vector.nostrSecretKey),
    recoveryEntropy: vector.recoveryEntropy === null ? null : hexToBytes(vector.recoveryEntropy),
    writtenAtSeconds: vector.writtenAtSeconds,
    passkeys: passkeysOf(vector),
  }
}

function passkeyVectorsOf(passkeys: readonly PasskeyVaultEntry[]): readonly PasskeyVector[] {
  return passkeys.map((passkey) => ({
    credentialId: bytesToHex(passkey.credentialId),
    label: passkey.label,
    day: passkey.day,
    backupEligible: passkey.backupEligible,
  }))
}

/** Seal one recipe with the cipher alone, and check it against the generator's digest. */
function refusedDocument(recipe: RefusedDocument): Uint8Array {
  const plaintext = new Uint8Array(recipe.plaintextBytes)
  plaintext.set(hexToBytes(recipe.plaintext))
  const nonce = hexToBytes(recipe.nonce)
  const sealed = concatBytes(
    hexToBytes(recipe.header),
    nonce,
    chacha20poly1305(
      hexToBytes(recipe.encryptionKey),
      nonce,
      hexToBytes(recipe.associatedData),
    ).encrypt(plaintext),
  )
  const document = sealed.subarray(0, recipe.documentBytes)
  assert.ok(bytesToHex(sha256(document)) === recipe.documentSha256, recipe.name)
  return document
}

function refusal(
  action: () => unknown,
  document: 'wrap' | 'vault' | 'snapshot',
  reason: PasskeyVaultFormatErrorReason,
  name: string = reason,
) {
  assert.throws(
    action,
    (error: unknown) =>
      error instanceof PasskeyVaultFormatError &&
      error.document === document &&
      error.reason === reason,
    name,
  )
}

function assertEachReason(cases: readonly RefusedDocument[]) {
  const reasons = new Set(cases.map(({ reason }) => reason))
  assert.deepEqual([...reasons].sort(), [...REASONS].sort())
}

test('the PRF input and the wrap keys of each realm match the golden vectors', () => {
  for (const vector of VECTORS.wrapKeys) {
    assert.equal(bytesToHex(passkeyPrfInput(vector.realm)), vector.prfInput, vector.realm)
    const keys = wrapKeysOf(vector)
    assert.equal(keys.realm, vector.realm)
    assert.equal(bytesToHex(keys.wrappingKey), vector.wrappingKey, vector.realm)
    assert.equal(bytesToHex(keys.locatorSecretKey), vector.locatorSecretKey, vector.realm)
    assert.equal(keys.locatorPublicKey, vector.locatorPublicKey, vector.realm)
  }
  const locators = new Set(VECTORS.wrapKeys.map(({ locatorPublicKey }) => locatorPublicKey))
  assert.equal(locators.size, VECTORS.wrapKeys.length)
})

test('the vault keys of each realm match the golden vectors', () => {
  for (const vector of VECTORS.vaultKeys) {
    const keys = vaultKeysOf(vector)
    assert.equal(keys.realm, vector.realm)
    assert.equal(bytesToHex(keys.encryptionKey), vector.encryptionKey, vector.realm)
    assert.equal(bytesToHex(keys.locatorSecretKey), vector.locatorSecretKey, vector.realm)
    assert.equal(keys.locatorPublicKey, vector.locatorPublicKey, vector.realm)
  }
  // The same 32 bytes as a PRF output and as a vault key give unrelated keys.
  const material = new Set(
    [...VECTORS.wrapKeys, ...VECTORS.vaultKeys].flatMap((vector) => [
      'wrappingKey' in vector ? vector.wrappingKey : vector.encryptionKey,
      vector.locatorSecretKey,
    ]),
  )
  assert.equal(material.size, 2 * (VECTORS.wrapKeys.length + VECTORS.vaultKeys.length))
})

test('the key derivations refuse input that is not 32 bytes and a realm out of range', () => {
  for (const derive of [derivePasskeyWrapKeys, derivePasskeyVaultKeys]) {
    assert.throws(() => derive(new Uint8Array(31), 'bitcaster-local'), /32 bytes/)
    assert.throws(() => derive(new Uint8Array(64), 'bitcaster-local'), /32 bytes/)
    assert.throws(() => derive(new Uint8Array(32).fill(1), ''), /realm/)
    assert.throws(() => derive(new Uint8Array(32).fill(1), 'x'.repeat(65)), /realm/)
    assert.throws(() => derive(new Uint8Array(32), 'bitcaster-local'), /not zero/)
  }
  assert.throws(() => passkeyPrfInput('x'.repeat(65)), /realm/)
})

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

test('a new vault key is 32 fresh random bytes', () => {
  assert.notEqual(bytesToHex(createPasskeyVaultKey()), bytesToHex(createPasskeyVaultKey()))
  assert.equal(createPasskeyVaultKey().length, 32)
  assert.equal(
    bytesToHex(createPasskeyVaultKey((length) => new Uint8Array(length).fill(9))),
    '09'.repeat(32),
  )
  assert.throws(() => createPasskeyVaultKey((length) => new Uint8Array(length)), /vault key/)
  assert.throws(() => createPasskeyVaultKey(() => new Uint8Array(31).fill(9)), /vault key/)
})

test('the wrap writer gives the golden documents, and the reader gives back the vault key', () => {
  for (const vector of VECTORS.wrapDocuments) {
    const keys = wrapKeysOf(vector)
    const document = sealPasskeyWrap({
      keys,
      vaultKey: hexToBytes(vector.vaultKey),
      writtenVersion: vector.writtenVersion,
      randomBytes: () => hexToBytes(vector.nonce),
    })
    assert.equal(document.length, PASSKEY_WRAP_DOCUMENT_BYTES, vector.name)
    assert.ok(bytesToHex(document) === vector.document, vector.name)
    // The golden associated data and the cipher alone open the document.
    const plaintext = chacha20poly1305(
      keys.wrappingKey,
      hexToBytes(vector.nonce),
      hexToBytes(vector.associatedData),
    ).decrypt(document.subarray(HEADER_AND_NONCE_BYTES))
    const cborLength = vector.cbor.length / 2
    assert.ok(bytesToHex(plaintext.subarray(0, cborLength)) === vector.cbor, vector.name)
    assert.ok(plaintext.subarray(cborLength).every((byte) => byte === 0))

    const vaultKey = openPasskeyWrap({ keys, document, storeVersion: vector.writtenVersion })
    assert.equal(bytesToHex(vaultKey), vector.vaultKey, vector.name)
  }
})

test('the vault writer gives the golden documents, and the reader gives back their content', () => {
  for (const vector of VECTORS.vaultDocuments) {
    const keys = vaultKeysOf(vector)
    const document = sealPasskeyVault({
      keys,
      content: contentOf(vector),
      writtenVersion: vector.writtenVersion,
      randomBytes: () => hexToBytes(vector.nonce),
    })
    assert.equal(document.length, vector.plaintextBytes + 37, vector.name)
    assert.ok(bytesToHex(document) === vector.document, vector.name)
    const plaintext = chacha20poly1305(
      keys.encryptionKey,
      hexToBytes(vector.nonce),
      hexToBytes(vector.associatedData),
    ).decrypt(document.subarray(HEADER_AND_NONCE_BYTES))
    const cborLength = vector.cbor.length / 2
    assert.ok(bytesToHex(plaintext.subarray(0, cborLength)) === vector.cbor, vector.name)
    assert.ok(plaintext.subarray(cborLength).every((byte) => byte === 0))

    const opened = openPasskeyVault({ keys, document, storeVersion: vector.writtenVersion })
    assert.equal(hexOrNull(opened.nostrSecretKey), vector.nostrSecretKey, vector.name)
    assert.equal(hexOrNull(opened.recoveryEntropy), vector.recoveryEntropy, vector.name)
    assert.equal(opened.writtenAtSeconds, vector.writtenAtSeconds, vector.name)
    assert.ok(
      JSON.stringify(passkeyVectorsOf(opened.passkeys)) === JSON.stringify(vector.passkeys),
      vector.name,
    )
  }
  // The vectors use both plaintext sizes.
  const sizes = new Set(VECTORS.vaultDocuments.map(({ plaintextBytes }) => plaintextBytes))
  assert.deepEqual([...sizes].sort(), [4096, 8192])
})

test('a version mismatch clears the decrypted wrap and vault buffers', (t) => {
  const reads = t.mock.method(StrictCborReader.prototype, 'byteString')
  const wrap = VECTORS.wrapDocuments[0]!
  const vault = VECTORS.vaultDocuments[0]!
  const storeVersion = 0
  refusal(
    () =>
      openPasskeyWrap({
        keys: wrapKeysOf(wrap),
        document: hexToBytes(wrap.document),
        storeVersion,
      }),
    'wrap',
    'stored-version',
  )
  refusal(
    () =>
      openPasskeyVault({
        keys: vaultKeysOf(vault),
        document: hexToBytes(vault.document),
        storeVersion,
      }),
    'vault',
    'stored-version',
  )
  const buffers = new Set(reads.mock.calls.map(({ result }) => result!.buffer))
  assert.equal(buffers.size, 2)
  for (const buffer of buffers) assert.ok(new Uint8Array(buffer).every((byte) => byte === 0))
})

test('the wrap reader refuses each invalid golden document with its reason', () => {
  const keys = wrapKeysOf(VECTORS.invalidWrapDocuments)
  for (const recipe of VECTORS.invalidWrapDocuments.cases) {
    const document = refusedDocument(recipe)
    refusal(
      () => openPasskeyWrap({ keys, document, storeVersion: recipe.storeVersion }),
      'wrap',
      recipe.reason,
      recipe.name,
    )
  }
  assertEachReason(VECTORS.invalidWrapDocuments.cases)
})

test('the vault reader refuses each invalid golden document with its reason', () => {
  const keys = vaultKeysOf(VECTORS.invalidVaultDocuments)
  for (const recipe of VECTORS.invalidVaultDocuments.cases) {
    const document = refusedDocument(recipe)
    refusal(
      () => openPasskeyVault({ keys, document, storeVersion: recipe.storeVersion }),
      'vault',
      recipe.reason,
      recipe.name,
    )
  }
  assertEachReason(VECTORS.invalidVaultDocuments.cases)
})

test('the associated data binds the realm and the locator key of each document', () => {
  const wrap = VECTORS.wrapDocuments[0]!
  const vault = VECTORS.vaultDocuments[0]!
  const wrapKeys = wrapKeysOf(wrap)
  const vaultKeys = vaultKeysOf(vault)
  const wrapDocument = hexToBytes(wrap.document)
  const vaultDocument = hexToBytes(vault.document)
  const otherLocator = wrapKeysOf(VECTORS.wrapKeys[3]!).locatorPublicKey
  const openWrap = (keys: typeof wrapKeys, document: Uint8Array = wrapDocument) =>
    openPasskeyWrap({ keys, document, storeVersion: wrap.writtenVersion })
  const openVault = (keys: typeof vaultKeys, document: Uint8Array = vaultDocument) =>
    openPasskeyVault({ keys, document, storeVersion: vault.writtenVersion })
  const flipped = (document: Uint8Array) => {
    const changed = document.slice()
    changed[100] = changed[100]! ^ 1
    return changed
  }

  // The same key with another realm or locator key does not open a document.
  refusal(() => openWrap({ ...wrapKeys, realm: 'bitcaster-staging' }), 'wrap', 'authentication')
  refusal(() => openWrap({ ...wrapKeys, locatorPublicKey: otherLocator }), 'wrap', 'authentication')
  refusal(() => openVault({ ...vaultKeys, realm: 'bitcaster-local' }), 'vault', 'authentication')
  refusal(
    () => openVault({ ...vaultKeys, locatorPublicKey: otherLocator }),
    'vault',
    'authentication',
  )
  refusal(() => openWrap(wrapKeys, flipped(wrapDocument)), 'wrap', 'authentication')
  refusal(() => openVault(vaultKeys, flipped(vaultDocument)), 'vault', 'authentication')
  // A malformed keys object is a caller error, not a refused document.
  const callerError = (error: unknown) =>
    error instanceof Error && !(error instanceof PasskeyVaultFormatError)
  for (const malformed of [
    { locatorPublicKey: 'ab'.repeat(31) },
    { locatorPublicKey: 'zz' },
    { realm: '' },
  ]) {
    assert.throws(() => openWrap({ ...wrapKeys, ...malformed }), callerError)
    assert.throws(() => openVault({ ...vaultKeys, ...malformed }), callerError)
  }
  assert.throws(() => openWrap({ ...wrapKeys, wrappingKey: new Uint8Array(31) }), callerError)
  assert.throws(() => openVault({ ...vaultKeys, encryptionKey: new Uint8Array(31) }), callerError)
})

test('the wrap writer uses a fresh nonce and refuses a zero nonce, a bad vault key, and version 0', () => {
  const keys = derivePasskeyWrapKeys(new Uint8Array(32).fill(7), 'bitcaster-local')
  const seal = (
    vaultKey: Uint8Array = new Uint8Array(32).fill(3),
    writtenVersion = 1,
    randomBytes?: (length: number) => Uint8Array,
  ) => sealPasskeyWrap({ keys, vaultKey, writtenVersion, randomBytes })

  assert.notEqual(bytesToHex(seal()), bytesToHex(seal()))
  assert.throws(() => seal(undefined, 1, (length) => new Uint8Array(length)), /nonce/)
  assert.throws(() => seal(undefined, 1, () => new Uint8Array(11).fill(1)), /nonce/)
  assert.throws(() => seal(new Uint8Array(31).fill(3)), /vault key/)
  assert.throws(() => seal(new Uint8Array(32)), /vault key/)
  assert.throws(() => seal(undefined, 0), /version/)
  assert.throws(() => seal(undefined, 1.5), /version/)
})

test('the vault writer refuses content that the reader would refuse', () => {
  const keys = derivePasskeyVaultKeys(new Uint8Array(32).fill(7), 'bitcaster-local')
  const passkey: PasskeyVaultEntry = {
    credentialId: new Uint8Array(16).fill(1),
    label: 'bitCaster',
    day: 20799,
    backupEligible: true,
  }
  const content: PasskeyVaultContent = {
    nostrSecretKey: new Uint8Array(32).fill(1),
    recoveryEntropy: null,
    writtenAtSeconds: 0,
    passkeys: [passkey],
  }
  const seal = (
    overrides: Partial<PasskeyVaultContent>,
    writtenVersion = 1,
    randomBytes?: (length: number) => Uint8Array,
  ) =>
    sealPasskeyVault({ keys, content: { ...content, ...overrides }, writtenVersion, randomBytes })
  const withPasskey = (overrides: Partial<PasskeyVaultEntry>) =>
    seal({ passkeys: [{ ...passkey, ...overrides }] })
  const distinct = (count: number) =>
    Array.from({ length: count }, (_, index) => ({
      ...passkey,
      credentialId: new Uint8Array(16).fill(index + 1),
    }))

  assert.notEqual(bytesToHex(seal({})), bytesToHex(seal({})))
  assert.equal(seal({ passkeys: distinct(PASSKEY_VAULT_PASSKEYS_MAX) }).length, 4096 + 37)
  assert.throws(() => seal({}, 1, (length) => new Uint8Array(length)), /nonce/)
  assert.throws(() => seal({ nostrSecretKey: null }), /secret/)
  assert.throws(() => seal({ nostrSecretKey: new Uint8Array(31).fill(1) }), /Nostr secret key/)
  assert.throws(() => seal({ nostrSecretKey: new Uint8Array(32) }), /Nostr secret key/)
  assert.throws(() => seal({ recoveryEntropy: new Uint8Array(24).fill(1) }), /entropy/)
  assert.throws(() => seal({}, 0), /version/)
  assert.throws(() => seal({ writtenAtSeconds: -1 }), /time/)
  assert.throws(() => seal({ writtenAtSeconds: 1.5 }), /time/)
  assert.throws(() => seal({ passkeys: [] }), /passkeys/)
  assert.throws(() => seal({ passkeys: distinct(PASSKEY_VAULT_PASSKEYS_MAX + 1) }), /passkeys/)
  assert.throws(() => seal({ passkeys: [passkey, { ...passkey }] }), /repeats/)
  assert.throws(() => withPasskey({ credentialId: new Uint8Array(0) }), /credential id/)
  assert.throws(() => withPasskey({ credentialId: new Uint8Array(1024) }), /credential id/)
  assert.throws(() => withPasskey({ label: '' }), /label/)
  assert.throws(() => withPasskey({ label: 'é'.repeat(65) }), /label/)
  assert.throws(() => withPasskey({ label: '\ud800' }), /label/)
  assert.throws(() => withPasskey({ day: -1 }), /day/)
  assert.throws(() => withPasskey({ day: 0.5 }), /day/)
  assert.throws(() => withPasskey({ backupEligible: 1 as unknown as boolean }), /backup eligible/)
})

const realm = 'bitcaster-local'
const prf = hexToBytes('a1'.repeat(32))
const snapshot = {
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
const walletMap = 'a4' + versionFields + createdField + entropyField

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
      'a5' + versionFields + nsecField + createdField + entropyField,
      'fcb2991318993de48c4df73af01eb31a5da3f6b532c29ffc994735a91bed097f',
    ],
    [
      { ...snapshot, nostrSecretKey: null },
      '517a3589405d31ae3f9b1da24798a67c39c4e658e8da721876d788d0f13e3f81',
      walletMap,
      '0f2b6046c23851d58ed03c7943c9715d44284deeef4bbc694e1501d9d770bd05',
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
    { nostrSecretKey: prf },
    { recoveryEntropy: prf.slice(0, 16) },
  ]) {
    assert.notDeepEqual(derivePasskeyAccountHandle({ ...snapshot, ...change }, realm), handle)
  }
  const keys = derivePasskeySnapshotKeys(prf, realm)
  for (const other of [
    derivePasskeySnapshotKeys(prf, otherRealm),
    derivePasskeySnapshotKeys(snapshot.nostrSecretKey, realm),
    derivePasskeyVaultKeys(prf, realm),
  ]) {
    assert.notDeepEqual(other.encryptionKey, keys.encryptionKey)
    assert.notEqual(other.locatorPublicKey, keys.locatorPublicKey)
  }
  assert.notEqual(derivePasskeyWrapKeys(prf, realm).locatorPublicKey, keys.locatorPublicKey)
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
  for (const old of [VECTORS.wrapDocuments[0]!, VECTORS.vaultDocuments[0]!]) {
    refusal(() => open(hexToBytes(old.document)), 'snapshot', 'magic')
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
