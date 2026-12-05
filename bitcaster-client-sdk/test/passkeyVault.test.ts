import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { bytesToHex, hexToBytes } from '@noble/hashes/utils.js'
import { decode, encode, rfc8949EncodeOptions } from 'cborg'
import {
  PASSKEY_VAULT_DOCUMENT_BYTES,
  PasskeyVaultFormatError,
  derivePasskeyVaultKeys,
  openPasskeyVault,
  passkeyVaultPrfInput,
  sealPasskeyVault,
  type PasskeyVaultContent,
  type PasskeyVaultFormatErrorReason,
} from '../src/passkeyVault.ts'

interface DocumentVector {
  readonly name: string
  readonly prfOutput: string
  readonly realm: string
  readonly writtenVersion: number
  readonly nonce: string
  readonly nostrSecretKey: string | null
  readonly recoveryEntropy: string | null
  readonly writtenAtSeconds: number
  readonly associatedData: string
  readonly cbor: string
  readonly document: string
}

interface VectorFile {
  readonly keys: readonly {
    readonly prfOutput: string
    readonly realm: string
    readonly prfInput: string
    readonly kek: string
    readonly locatorSecretKey: string
    readonly locatorPublicKey: string
  }[]
  readonly documents: readonly DocumentVector[]
  readonly invalidDocuments: {
    readonly prfOutput: string
    readonly realm: string
    readonly cases: readonly {
      readonly name: string
      readonly storeVersion: number
      readonly document: string
      readonly reason: PasskeyVaultFormatErrorReason
    }[]
  }
}

const VECTORS = JSON.parse(
  readFileSync(new URL('./fixtures/passkey-vault-v1.json', import.meta.url), 'utf8'),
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
const STRICT_CBOR = {
  strict: true,
  rejectDuplicateMapKeys: true,
  allowIndefinite: false,
  allowUndefined: false,
  allowBigInt: false,
} as const

function hexOrNull(value: Uint8Array | null): string | null {
  return value === null ? null : bytesToHex(value)
}

function vectorKeys(vector: { readonly prfOutput: string; readonly realm: string }) {
  return derivePasskeyVaultKeys(hexToBytes(vector.prfOutput), vector.realm)
}

function vectorContent(vector: DocumentVector): PasskeyVaultContent {
  return {
    nostrSecretKey: vector.nostrSecretKey === null ? null : hexToBytes(vector.nostrSecretKey),
    recoveryEntropy: vector.recoveryEntropy === null ? null : hexToBytes(vector.recoveryEntropy),
    writtenAtSeconds: vector.writtenAtSeconds,
  }
}

function refusal(action: () => unknown, reason: PasskeyVaultFormatErrorReason, name = reason) {
  assert.throws(
    action,
    (error: unknown) => error instanceof PasskeyVaultFormatError && error.reason === reason,
    name,
  )
}

test('the PRF input and the keys of each realm match the golden vectors', () => {
  for (const vector of VECTORS.keys) {
    assert.equal(bytesToHex(passkeyVaultPrfInput(vector.realm)), vector.prfInput, vector.realm)
    const keys = vectorKeys(vector)
    assert.equal(keys.realm, vector.realm)
    assert.equal(bytesToHex(keys.kek), vector.kek, vector.realm)
    assert.equal(bytesToHex(keys.locatorSecretKey), vector.locatorSecretKey, vector.realm)
    assert.equal(keys.locatorPublicKey, vector.locatorPublicKey, vector.realm)
  }
  // Each realm and each passkey gives another locator.
  const locators = new Set(VECTORS.keys.map(({ locatorPublicKey }) => locatorPublicKey))
  assert.equal(locators.size, VECTORS.keys.length)
})

test('the key derivation refuses a PRF output that is not 32 bytes and a realm out of range', () => {
  assert.throws(() => derivePasskeyVaultKeys(new Uint8Array(31), 'bitcaster-local'), /PRF output/)
  assert.throws(() => derivePasskeyVaultKeys(new Uint8Array(64), 'bitcaster-local'), /PRF output/)
  assert.throws(() => derivePasskeyVaultKeys(new Uint8Array(32), ''), /realm/)
  assert.throws(() => passkeyVaultPrfInput('x'.repeat(65)), /realm/)
})

test('the writer gives the golden documents, and the reader gives back their secrets', () => {
  for (const vector of VECTORS.documents) {
    const keys = vectorKeys(vector)
    const document = sealPasskeyVault({
      keys,
      content: vectorContent(vector),
      writtenVersion: vector.writtenVersion,
      randomBytes: () => hexToBytes(vector.nonce),
    })
    assert.equal(document.length, PASSKEY_VAULT_DOCUMENT_BYTES, vector.name)
    assert.ok(bytesToHex(document) === vector.document, vector.name)
    // The golden associated data and the cipher alone open the document.
    const plaintext = chacha20poly1305(
      keys.kek,
      hexToBytes(vector.nonce),
      hexToBytes(vector.associatedData),
    ).decrypt(document.subarray(21))
    const cborLength = vector.cbor.length / 2
    assert.ok(bytesToHex(plaintext.subarray(0, cborLength)) === vector.cbor, vector.name)
    assert.ok(plaintext.subarray(cborLength).every((byte) => byte === 0))

    const opened = openPasskeyVault({ keys, document, storeVersion: vector.writtenVersion })
    assert.equal(hexOrNull(opened.nostrSecretKey), vector.nostrSecretKey, vector.name)
    assert.equal(hexOrNull(opened.recoveryEntropy), vector.recoveryEntropy, vector.name)
    assert.equal(opened.writtenAtSeconds, vector.writtenAtSeconds, vector.name)
  }
})

test('an independent CBOR library reads each golden map and encodes it to the same bytes', () => {
  for (const vector of VECTORS.documents) {
    const map = decode(hexToBytes(vector.cbor), STRICT_CBOR) as Record<string, unknown>
    assert.equal(map.v, 1, vector.name)
    assert.equal(map.ver, vector.writtenVersion, vector.name)
    assert.equal(map.time, vector.writtenAtSeconds, vector.name)
    assert.equal(hexOrNull((map.nsec as Uint8Array | undefined) ?? null), vector.nostrSecretKey)
    assert.equal(hexOrNull((map.entropy as Uint8Array | undefined) ?? null), vector.recoveryEntropy)
    assert.equal(bytesToHex(encode(map, rfc8949EncodeOptions)), vector.cbor, vector.name)
  }
})

test('the reader refuses each invalid golden document with its reason', () => {
  const keys = vectorKeys(VECTORS.invalidDocuments)
  for (const vector of VECTORS.invalidDocuments.cases) {
    refusal(
      () =>
        openPasskeyVault({
          keys,
          document: hexToBytes(vector.document),
          storeVersion: vector.storeVersion,
        }),
      vector.reason,
      vector.name,
    )
  }
  // Each refusal reason has a negative vector.
  const reasons = new Set(VECTORS.invalidDocuments.cases.map(({ reason }) => reason))
  assert.deepEqual([...reasons].sort(), [...REASONS].sort())
})

test('the associated data binds the realm and the locator key', () => {
  const vector = VECTORS.documents[0]!
  const keys = vectorKeys(vector)
  const document = hexToBytes(vector.document)
  const storeVersion = vector.writtenVersion
  const otherLocator = vectorKeys(VECTORS.keys[3]!).locatorPublicKey
  // The same KEK with another realm or locator key does not open the document.
  refusal(
    () =>
      openPasskeyVault({ keys: { ...keys, realm: 'bitcaster-staging' }, document, storeVersion }),
    'authentication',
  )
  refusal(
    () =>
      openPasskeyVault({
        keys: { ...keys, locatorPublicKey: otherLocator },
        document,
        storeVersion,
      }),
    'authentication',
  )
  const flipped = document.slice()
  flipped[100] = flipped[100]! ^ 1
  refusal(() => openPasskeyVault({ keys, document: flipped, storeVersion }), 'authentication')
  // A malformed keys object is a caller error, not a failed authentication.
  for (const malformed of [
    { locatorPublicKey: 'ab'.repeat(31) },
    { locatorPublicKey: 'zz' },
    { kek: new Uint8Array(31) },
  ]) {
    assert.throws(
      () => openPasskeyVault({ keys: { ...keys, ...malformed }, document, storeVersion }),
      (error: unknown) => error instanceof Error && !(error instanceof PasskeyVaultFormatError),
    )
  }
})

test('the writer uses a fresh nonce and refuses a zero nonce, no secret, and a wrong length', () => {
  const keys = derivePasskeyVaultKeys(new Uint8Array(32).fill(7), 'bitcaster-local')
  const content: PasskeyVaultContent = {
    nostrSecretKey: new Uint8Array(32).fill(1),
    recoveryEntropy: null,
    writtenAtSeconds: 0,
  }
  const seal = (
    overrides: Partial<PasskeyVaultContent>,
    writtenVersion = 1,
    randomBytes?: (length: number) => Uint8Array,
  ) =>
    sealPasskeyVault({ keys, content: { ...content, ...overrides }, writtenVersion, randomBytes })

  assert.notEqual(bytesToHex(seal({})), bytesToHex(seal({})))
  assert.throws(() => seal({}, 1, (length) => new Uint8Array(length)), /nonce/)
  assert.throws(() => seal({ nostrSecretKey: null }), /secret/)
  assert.throws(() => seal({ nostrSecretKey: new Uint8Array(31).fill(1) }), /Nostr secret key/)
  assert.throws(() => seal({ nostrSecretKey: new Uint8Array(32) }), /Nostr secret key/)
  assert.throws(() => seal({ recoveryEntropy: new Uint8Array(24).fill(1) }), /entropy/)
  assert.throws(() => seal({}, 0), /version/)
  assert.throws(() => seal({ writtenAtSeconds: -1 }), /time/)
  assert.throws(() => seal({ writtenAtSeconds: 1.5 }), /time/)
})
