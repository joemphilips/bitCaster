import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { randomBytes as secureRandomBytes } from '@noble/ciphers/utils.js'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToNumberBE, equalBytes, numberToBytesBE } from '@noble/curves/utils.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  StrictCborReader,
  deterministicCborHead as head,
  deterministicCborText as text,
  requireRecoveryIndexContext,
} from './recoveryIndexDocument.ts'

export const PASSKEY_DOCUMENT_FORMAT_VERSION = 0x01
export const PASSKEY_DOCUMENT_CIPHER_CHACHA20_POLY1305 = 0x01
/** WebAuthn refuses a longer credential id. */
export const PASSKEY_CREDENTIAL_ID_BYTES_MAX = 1_023
const PLAINTEXT_BYTES_MIN = 4_096
const HEADER_BYTES = 9
const NONCE_BYTES = 12
const ENVELOPE_BYTES = HEADER_BYTES + NONCE_BYTES + 16

export type PasskeyDocument = 'snapshot'

interface Envelope {
  readonly document: PasskeyDocument
  readonly header: Uint8Array
  readonly plaintextBytesMax: number
}

/** One snapshot's keys. Clear both secret arrays after the action. */
export interface PasskeySnapshotKeys {
  readonly realm: string
  /** The ChaCha20-Poly1305 document key. */
  readonly encryptionKey: Uint8Array
  /** The BIP340 secret key that signs store requests. */
  readonly locatorSecretKey: Uint8Array
  /** The BIP340 x-only public key, 64 lowercase hexadecimal characters. */
  readonly locatorPublicKey: string
}

export type PasskeySnapshotFormatErrorReason =
  | 'size'
  | 'magic'
  | 'unsupported-version'
  | 'unsupported-cipher'
  | 'nonce'
  | 'authentication'
  | 'encoding'
  | 'padding'
  | 'content'
  | 'stored-version'

/** The reader refused a document. The message never holds a key or a secret. */
export class PasskeySnapshotFormatError extends Error {
  readonly document: PasskeyDocument
  readonly reason: PasskeySnapshotFormatErrorReason

  constructor(document: PasskeyDocument, reason: PasskeySnapshotFormatErrorReason) {
    super(`passkey ${document} document is invalid (${reason})`)
    this.name = 'PasskeySnapshotFormatError'
    this.document = document
    this.reason = reason
  }
}

export const PASSKEY_SNAPSHOT_DOMAIN = 'bitcaster/passkey/v3'
export const PASSKEY_SNAPSHOT_MAGIC = 'BCPKSNP'
const SNAPSHOT: Envelope = {
  document: 'snapshot',
  header: envelopeHeader(PASSKEY_SNAPSHOT_MAGIC),
  plaintextBytesMax: PLAINTEXT_BYTES_MIN,
}
const SNAPSHOT_FIELDS = ['v', 'ver', 'nsec', 'pubkey', 'created', 'entropy'] as const

export interface PasskeySnapshotSecrets {
  readonly nostrPublicKey: string
  readonly recoveryEntropy: Uint8Array
  /** Null for a wallet-only backup, including NIP-07. */
  readonly nostrSecretKey: Uint8Array | null
}

export interface PasskeySnapshotContent extends PasskeySnapshotSecrets {
  /** Unix seconds at registration, unchanged on retry. */
  readonly createdAtSeconds: number
}

export function samePasskeySnapshotSecrets(
  a: PasskeySnapshotSecrets,
  b: PasskeySnapshotSecrets,
): boolean {
  return (
    a.nostrPublicKey === b.nostrPublicKey &&
    equalBytes(a.recoveryEntropy, b.recoveryEntropy) &&
    (a.nostrSecretKey === null || b.nostrSecretKey === null
      ? a.nostrSecretKey === b.nostrSecretKey
      : equalBytes(a.nostrSecretKey, b.nostrSecretKey))
  )
}

export function passkeySnapshotPrfInput(realm: string): Uint8Array {
  requireRealm(realm)
  return utf8ToBytes(`${PASSKEY_SNAPSHOT_DOMAIN}/prf/${realm}`)
}

/** The caller owns the PRF output and clears it immediately after derivation. */
export function derivePasskeySnapshotKeys(
  prfOutput: Uint8Array,
  realm: string,
): PasskeySnapshotKeys {
  requirePrfOutput(prfOutput)
  const expand = expander(prfOutput, PASSKEY_SNAPSHOT_DOMAIN, realm)
  const material = expand('snapshot-locator')
  try {
    return Object.freeze({
      realm,
      ...passkeyLocatorKeys(material),
      encryptionKey: expand('snapshot-key'),
    })
  } finally {
    material.fill(0)
  }
}

function requireSnapshotSecrets({
  recoveryEntropy,
  nostrSecretKey,
  nostrPublicKey,
}: PasskeySnapshotSecrets): void {
  if (
    !isRecoveryEntropy(recoveryEntropy) ||
    !/^[0-9a-f]{64}$/.test(nostrPublicKey) ||
    !secp256k1.utils.isValidPublicKey(hexToBytes('02' + nostrPublicKey)) ||
    (nostrSecretKey !== null &&
      (!isNostrSecretKey(nostrSecretKey) ||
        bytesToHex(schnorr.getPublicKey(nostrSecretKey)) !== nostrPublicKey))
  ) {
    throw new PasskeySnapshotFormatError('snapshot', 'content')
  }
}

/** WebAuthn user.id. The type label fixes whether the final 32 bytes are a Nostr key. */
export function derivePasskeyAccountHandle(
  secrets: PasskeySnapshotSecrets,
  realm: string,
): Uint8Array {
  requireSnapshotSecrets(secrets)
  const { recoveryEntropy, nostrSecretKey } = secrets
  const material = concatBytes(
    recoveryEntropy,
    nostrSecretKey ?? hexToBytes(secrets.nostrPublicKey),
  )
  try {
    const expand = expander(material, `${PASSKEY_SNAPSHOT_DOMAIN}/account-handle`, realm)
    return expand(nostrSecretKey === null ? 'wallet' : 'wallet+nsec')
  } finally {
    material.fill(0)
  }
}

export function sealPasskeySnapshot(input: {
  readonly keys: PasskeySnapshotKeys
  readonly content: PasskeySnapshotContent
  readonly writtenVersion: number
  readonly randomBytes?: (length: number) => Uint8Array
}): Uint8Array {
  const { keys, content } = input
  requireSnapshotSecrets(content)
  const { nostrSecretKey, recoveryEntropy, createdAtSeconds } = content
  if (!isUnsignedInteger(createdAtSeconds))
    throw new PasskeySnapshotFormatError('snapshot', 'content')
  const map = concatBytes(
    head(5, nostrSecretKey === null ? 5 : 6),
    text('v'),
    head(0, 1),
    text('ver'),
    head(0, requireVersion(SNAPSHOT, input.writtenVersion)),
    ...(nostrSecretKey === null ? [] : [text('nsec'), head(2, 32), nostrSecretKey]),
    text('pubkey'),
    head(2, 32),
    hexToBytes(content.nostrPublicKey),
    text('created'),
    head(0, createdAtSeconds),
    text('entropy'),
    head(2, recoveryEntropy.length),
    recoveryEntropy,
  )
  try {
    return sealDocument(SNAPSHOT, keys.encryptionKey, keys, map, input.randomBytes)
  } finally {
    map.fill(0)
  }
}

export function openPasskeySnapshot(input: {
  readonly keys: PasskeySnapshotKeys
  readonly document: Uint8Array
  readonly storeVersion: number
}): PasskeySnapshotContent {
  const { keys, document, storeVersion } = input
  const plaintext = openDocument(SNAPSHOT, keys.encryptionKey, keys, document)
  try {
    const fail = (reason: PasskeySnapshotFormatErrorReason) =>
      new PasskeySnapshotFormatError('snapshot', reason)
    const reader = new StrictCborReader(plaintext, fail)
    const fields: {
      v?: number
      ver?: number
      pubkey?: Uint8Array
      nsec?: Uint8Array
      created?: number
      entropy?: Uint8Array
    } = {}
    readMap(SNAPSHOT, reader, SNAPSHOT_FIELDS, (field) => {
      if (field === 'pubkey' || field === 'nsec' || field === 'entropy')
        fields[field] = reader.byteString()
      else fields[field] = reader.expect(0)
    })
    requirePadding(SNAPSHOT, plaintext, reader.offset)
    const { v, ver, nsec = null, created, entropy } = fields
    if (v !== 1 || ver === undefined || ver < 1 || created === undefined || entropy === undefined) {
      throw fail('content')
    }
    if (!fields.pubkey) throw fail('content')
    const nostrPublicKey = bytesToHex(fields.pubkey)
    requireSnapshotSecrets({ recoveryEntropy: entropy, nostrSecretKey: nsec, nostrPublicKey })
    if (ver !== storeVersion) throw fail('stored-version')
    return Object.freeze({
      nostrPublicKey,
      recoveryEntropy: entropy.slice(),
      nostrSecretKey: nsec?.slice() ?? null,
      createdAtSeconds: created,
    })
  } finally {
    plaintext.fill(0)
  }
}

/**
 * The locator key of 32 bytes of key material: the scalar `material mod N`.
 * A scalar of 0 is refused (ADR-051).
 */
export function passkeyLocatorKeys(material: Uint8Array): {
  readonly locatorSecretKey: Uint8Array
  readonly locatorPublicKey: string
} {
  if (!(material instanceof Uint8Array) || material.length !== 32) {
    throw new Error('passkey locator material must be 32 bytes')
  }
  const scalar = bytesToNumberBE(material) % secp256k1.Point.Fn.ORDER
  if (scalar === 0n) throw new Error('passkey locator scalar is zero')
  const locatorSecretKey = numberToBytesBE(scalar, 32)
  return Object.freeze({
    locatorSecretKey,
    locatorPublicKey: bytesToHex(schnorr.getPublicKey(locatorSecretKey)),
  })
}

function readMap<const Field extends string>(
  envelope: Envelope,
  reader: StrictCborReader,
  fields: readonly Field[],
  readField: (field: Field) => void,
): void {
  let previousRank = -1
  for (let count = reader.expect(5); count > 0; count -= 1) {
    const key = reader.text()
    const rank = fields.findIndex((field) => field === key)
    if (rank === -1) throw new PasskeySnapshotFormatError(envelope.document, 'content')
    // Deterministic CBOR orders map keys bytewise by their encodings, with no duplicate.
    if (rank <= previousRank) throw new PasskeySnapshotFormatError(envelope.document, 'encoding')
    previousRank = rank
    readField(fields[rank]!)
  }
}

/** The map is followed by zero bytes up to the smallest permitted size that holds it. */
function requirePadding(envelope: Envelope, plaintext: Uint8Array, end: number): void {
  if (
    !plaintext.subarray(end).every((byte) => byte === 0) ||
    plaintext.length !== paddedSize(end)
  ) {
    throw new PasskeySnapshotFormatError(envelope.document, 'padding')
  }
}

function sealDocument(
  envelope: Envelope,
  key: Uint8Array,
  binding: { readonly realm: string; readonly locatorPublicKey: string },
  map: Uint8Array,
  randomBytes: ((length: number) => Uint8Array) | undefined,
): Uint8Array {
  const associatedData = documentAssociatedData(envelope, binding)
  requireDocumentKey(envelope, key)
  const nonce = (randomBytes ?? secureRandomBytes)(NONCE_BYTES)
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_BYTES || isZero(nonce)) {
    throw new Error(`passkey ${envelope.document} nonce is invalid`)
  }
  const plaintext = new Uint8Array(paddedSize(map.length))
  plaintext.set(map)
  try {
    const sealed = chacha20poly1305(key, nonce, associatedData).encrypt(plaintext)
    return concatBytes(envelope.header, nonce, sealed)
  } finally {
    plaintext.fill(0)
  }
}

/** Check the envelope and decrypt it. The caller decodes the padded plaintext. */
function openDocument(
  envelope: Envelope,
  key: Uint8Array,
  binding: { readonly realm: string; readonly locatorPublicKey: string },
  document: Uint8Array,
): Uint8Array {
  // A malformed keys object is a caller error, so check it before the document.
  const associatedData = documentAssociatedData(envelope, binding)
  requireDocumentKey(envelope, key)
  const fail = (reason: PasskeySnapshotFormatErrorReason) =>
    new PasskeySnapshotFormatError(envelope.document, reason)
  if (!(document instanceof Uint8Array) || document.length < HEADER_BYTES) throw fail('size')
  if (!equalBytes(document.subarray(0, 7), envelope.header.subarray(0, 7))) throw fail('magic')
  // The version comes before the size, so a later format with other sizes asks for an update.
  if (document[7] !== PASSKEY_DOCUMENT_FORMAT_VERSION) throw fail('unsupported-version')
  if (document[8] !== PASSKEY_DOCUMENT_CIPHER_CHACHA20_POLY1305) throw fail('unsupported-cipher')
  if (!isDocumentSize(envelope, document.length)) throw fail('size')
  const nonce = document.subarray(HEADER_BYTES, HEADER_BYTES + NONCE_BYTES)
  if (isZero(nonce)) throw fail('nonce')
  try {
    return chacha20poly1305(key, nonce, associatedData).decrypt(
      document.subarray(HEADER_BYTES + NONCE_BYTES),
    )
  } catch {
    throw fail('authentication')
  }
}

/** `MAGIC || VERSION || CIPHER || len(realm) || realm || locator public key (32 bytes)`. */
function documentAssociatedData(
  envelope: Envelope,
  binding: { readonly realm: string; readonly locatorPublicKey: string },
): Uint8Array {
  if (
    typeof binding.locatorPublicKey !== 'string' ||
    !/^[0-9a-f]{64}$/.test(binding.locatorPublicKey)
  ) {
    throw new Error(`passkey ${envelope.document} locator public key is invalid`)
  }
  const realm = requireRealm(binding.realm)
  return concatBytes(
    envelope.header,
    Uint8Array.of(realm.length),
    realm,
    hexToBytes(binding.locatorPublicKey),
  )
}

/** The cipher checks the key length only when it runs, so check it before. */
function requireDocumentKey(envelope: Envelope, key: Uint8Array): void {
  if (!(key instanceof Uint8Array) || key.length !== 32) {
    throw new Error(`passkey ${envelope.document} key must be 32 bytes`)
  }
}

function envelopeHeader(magic: string): Uint8Array {
  return concatBytes(
    utf8ToBytes(magic),
    Uint8Array.of(PASSKEY_DOCUMENT_FORMAT_VERSION, PASSKEY_DOCUMENT_CIPHER_CHACHA20_POLY1305),
  )
}

/** The smallest power of two of at least 4 KiB that holds the map. */
function paddedSize(length: number): number {
  let size = PLAINTEXT_BYTES_MIN
  while (size < length) size *= 2
  return size
}

function isDocumentSize(envelope: Envelope, length: number): boolean {
  for (let size = PLAINTEXT_BYTES_MIN; size <= envelope.plaintextBytesMax; size *= 2) {
    if (length === size + ENVELOPE_BYTES) return true
  }
  return false
}

function expander(material: Uint8Array, domain: string, realm: string) {
  const realmBytes = requireRealm(realm)
  return (label: string) =>
    hkdf(
      sha256,
      material,
      utf8ToBytes(domain),
      concatBytes(Uint8Array.of(realmBytes.length), realmBytes, utf8ToBytes(label)),
      32,
    )
}

function requireRealm(realm: string): Uint8Array {
  try {
    return requireRecoveryIndexContext(realm)
  } catch {
    throw new Error('passkey realm is invalid')
  }
}

function requireVersion(envelope: Envelope, value: number): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`passkey ${envelope.document} version is invalid`)
  }
  return value
}

/** A missing registration output can be retried with get(). A malformed output must fail. */
export function isValidPasskeyPrfOutput(value: Uint8Array): boolean {
  return value instanceof Uint8Array && value.length === 32 && !isZero(value)
}

function requirePrfOutput(prfOutput: Uint8Array): void {
  if (!isValidPasskeyPrfOutput(prfOutput)) {
    throw new Error('passkey PRF output must be 32 bytes and not zero')
  }
}

function isNostrSecretKey(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array && value.length === 32 && secp256k1.utils.isValidSecretKey(value)
  )
}

function isRecoveryEntropy(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && (value.length === 16 || value.length === 32)
}

function isUnsignedInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function isZero(value: Uint8Array): boolean {
  return value.every((byte) => byte === 0)
}
