import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { randomBytes as secureRandomBytes } from '@noble/ciphers/utils.js'
import { schnorr, secp256k1 } from '@noble/curves/secp256k1.js'
import { bytesToNumberBE, equalBytes, numberToBytesBE } from '@noble/curves/utils.js'
import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, hexToBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  StrictCborReader,
  deterministicCborBytes as bytes,
  deterministicCborHead as head,
  deterministicCborText as text,
  requireRecoveryIndexContext,
} from './recoveryIndexDocument.ts'

/**
 * ADR-058 snapshots and the previous wrap/vault API share only the ADR-051
 * envelope helpers. The snapshot reader accepts just the snapshot magic.
 */

/** The salt of the wrap keys, and the prefix of the PRF input. */
export const PASSKEY_PRF_DOMAIN = 'bitcaster/passkey/v2'
/** The salt of the vault keys. */
export const PASSKEY_VAULT_KEY_DOMAIN = 'bitcaster/passkey-vault/v2'
export const PASSKEY_WRAP_MAGIC = 'BCPKWRP'
export const PASSKEY_VAULT_MAGIC = 'BCPKVLT'
export const PASSKEY_DOCUMENT_FORMAT_VERSION = 0x01
export const PASSKEY_DOCUMENT_CIPHER_CHACHA20_POLY1305 = 0x01
export const PASSKEY_VAULT_KEY_BYTES = 32
export const PASSKEY_VAULT_PASSKEYS_MAX = 5
/** WebAuthn refuses a longer credential id. */
export const PASSKEY_CREDENTIAL_ID_BYTES_MAX = 1_023
export const PASSKEY_LABEL_BYTES_MAX = 128
const PLAINTEXT_BYTES_MIN = 4_096
const HEADER_BYTES = 9
const NONCE_BYTES = 12
const ENVELOPE_BYTES = HEADER_BYTES + NONCE_BYTES + 16
export const PASSKEY_WRAP_DOCUMENT_BYTES = PLAINTEXT_BYTES_MIN + ENVELOPE_BYTES
/** The canonical map keys, in the bytewise order of their deterministic encodings. */
const WRAP_FIELDS = ['v', 'ver', 'vaultKey'] as const
const VAULT_FIELDS = ['v', 'ver', 'nsec', 'entropy', 'written', 'passkeys'] as const
const CBOR_FALSE = 20
const CBOR_TRUE = 21

export type PasskeyDocument = 'snapshot' | 'wrap' | 'vault'

interface Envelope {
  readonly document: PasskeyDocument
  readonly header: Uint8Array
  /**
   * The largest padded plaintext. A wrap is always 4 KiB. A vault of 5
   * passkeys with the largest credential ids and labels is less than 6 KiB,
   * so a vault is 4 KiB or 8 KiB.
   */
  readonly plaintextBytesMax: number
}

const WRAP: Envelope = {
  document: 'wrap',
  header: envelopeHeader(PASSKEY_WRAP_MAGIC),
  plaintextBytesMax: 4_096,
}
const VAULT: Envelope = {
  document: 'vault',
  header: envelopeHeader(PASSKEY_VAULT_MAGIC),
  plaintextBytesMax: 8_192,
}

/** The keys of one passkey in one realm. Zero them after the action. */
export interface PasskeyWrapKeys {
  readonly realm: string
  /** The ChaCha20-Poly1305 key of the wrap document. */
  readonly wrappingKey: Uint8Array
  /** The BIP340 secret key that signs the store requests of the wrap document. */
  readonly locatorSecretKey: Uint8Array
  /** The BIP340 x-only public key, 64 lowercase hexadecimal characters. It names the wrap document. */
  readonly locatorPublicKey: string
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

export type PasskeyVaultKeys = PasskeySnapshotKeys

/** One passkey of a vault. It holds no secret key. */
export interface PasskeyVaultEntry {
  /** The WebAuthn credential id, 1 to 1,023 bytes. */
  readonly credentialId: Uint8Array
  /** The name that the user sees, 1 to 128 UTF-8 bytes. */
  readonly label: string
  /** The day that the passkey joined the vault, in UTC days since 1970-01-01. */
  readonly day: number
  /** The WebAuthn BE flag. A passkey with BE 0 works only on its device. */
  readonly backupEligible: boolean
}

/** The content of a vault. A vault holds at least one secret and 1 to 5 passkeys. */
export interface PasskeyVaultContent {
  /** The 32-byte Nostr secret key, or null when the vault does not hold it. */
  readonly nostrSecretKey: Uint8Array | null
  /** The BIP-39 entropy (16 or 32 bytes), or null when the vault does not hold it. */
  readonly recoveryEntropy: Uint8Array | null
  /** The write time in Unix seconds. */
  readonly writtenAtSeconds: number
  readonly passkeys: readonly PasskeyVaultEntry[]
}

export type PasskeyVaultFormatErrorReason =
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
export class PasskeyVaultFormatError extends Error {
  readonly document: PasskeyDocument
  readonly reason: PasskeyVaultFormatErrorReason

  constructor(document: PasskeyDocument, reason: PasskeyVaultFormatErrorReason) {
    super(`passkey ${document} document is invalid (${reason})`)
    this.name = 'PasskeyVaultFormatError'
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
const SNAPSHOT_FIELDS = ['v', 'ver', 'nsec', 'created', 'entropy'] as const

export interface PasskeySnapshotSecrets {
  readonly recoveryEntropy: Uint8Array
  /** Null for a wallet-only backup, including NIP-07. */
  readonly nostrSecretKey: Uint8Array | null
}

export interface PasskeySnapshotContent extends PasskeySnapshotSecrets {
  /** Unix seconds at registration, unchanged on retry. */
  readonly createdAtSeconds: number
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

function requireSnapshotSecrets({ recoveryEntropy, nostrSecretKey }: PasskeySnapshotSecrets): void {
  if (
    !isRecoveryEntropy(recoveryEntropy) ||
    (nostrSecretKey !== null && !isNostrSecretKey(nostrSecretKey))
  ) {
    throw new PasskeyVaultFormatError('snapshot', 'content')
  }
}

/** WebAuthn user.id. The type label fixes whether the final 32 bytes are a Nostr key. */
export function derivePasskeyAccountHandle(
  secrets: PasskeySnapshotSecrets,
  realm: string,
): Uint8Array {
  requireSnapshotSecrets(secrets)
  const { recoveryEntropy, nostrSecretKey } = secrets
  const material = concatBytes(recoveryEntropy, nostrSecretKey ?? new Uint8Array())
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
  if (!isUnsignedInteger(createdAtSeconds)) throw new PasskeyVaultFormatError('snapshot', 'content')
  const map = concatBytes(
    head(5, nostrSecretKey === null ? 4 : 5),
    text('v'),
    head(0, 1),
    text('ver'),
    head(0, requireVersion(SNAPSHOT, input.writtenVersion)),
    ...(nostrSecretKey === null ? [] : [text('nsec'), head(2, 32), nostrSecretKey]),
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
    const fail = (reason: PasskeyVaultFormatErrorReason) =>
      new PasskeyVaultFormatError('snapshot', reason)
    const reader = new StrictCborReader(plaintext, fail)
    const fields: {
      v?: number
      ver?: number
      nsec?: Uint8Array
      created?: number
      entropy?: Uint8Array
    } = {}
    readMap(SNAPSHOT, reader, SNAPSHOT_FIELDS, (field) => {
      if (field === 'nsec' || field === 'entropy') fields[field] = reader.byteString()
      else fields[field] = reader.expect(0)
    })
    requirePadding(SNAPSHOT, plaintext, reader.offset)
    const { v, ver, nsec = null, created, entropy } = fields
    if (v !== 1 || ver === undefined || ver < 1 || created === undefined || entropy === undefined) {
      throw fail('content')
    }
    requireSnapshotSecrets({ recoveryEntropy: entropy, nostrSecretKey: nsec })
    if (ver !== storeVersion) throw fail('stored-version')
    return Object.freeze({
      recoveryEntropy: entropy.slice(),
      nostrSecretKey: nsec?.slice() ?? null,
      createdAtSeconds: created,
    })
  } finally {
    plaintext.fill(0)
  }
}

/** The WebAuthn `prf` evaluation input: UTF-8 `bitcaster/passkey/v2/prf/<realm>`. */
export function passkeyPrfInput(realm: string): Uint8Array {
  requireRealm(realm)
  return utf8ToBytes(`${PASSKEY_PRF_DOMAIN}/prf/${realm}`)
}

/**
 * HKDF-SHA256 of the PRF output with salt `bitcaster/passkey/v2` and info
 * `len(realm) || realm || label`: label `wrap-key` gives the wrapping key, and
 * label `wrap-locator` gives the wrap locator scalar mod N.
 */
export function derivePasskeyWrapKeys(prfOutput: Uint8Array, realm: string): PasskeyWrapKeys {
  requirePrfOutput(prfOutput)
  const expand = expander(prfOutput, PASSKEY_PRF_DOMAIN, realm)
  return Object.freeze({
    realm,
    wrappingKey: expand('wrap-key'),
    ...passkeyLocatorKeys(expand('wrap-locator')),
  })
}

/**
 * HKDF-SHA256 of the vault key with salt `bitcaster/passkey-vault/v2` and info
 * `len(realm) || realm || label`: label `vault-key` gives the vault encryption
 * key, and label `vault-locator` gives the vault locator scalar mod N.
 */
export function derivePasskeyVaultKeys(vaultKey: Uint8Array, realm: string): PasskeyVaultKeys {
  requireVaultKey(vaultKey)
  const expand = expander(vaultKey, PASSKEY_VAULT_KEY_DOMAIN, realm)
  return Object.freeze({
    realm,
    encryptionKey: expand('vault-key'),
    ...passkeyLocatorKeys(expand('vault-locator')),
  })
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

/** A new random vault key. Each vault has its own. */
export function createPasskeyVaultKey(
  randomBytes: (length: number) => Uint8Array = secureRandomBytes,
): Uint8Array {
  const vaultKey = randomBytes(PASSKEY_VAULT_KEY_BYTES)
  // An all-zero result means a broken random source.
  requireVaultKey(vaultKey)
  return vaultKey
}

/** Encrypt the vault key as the wrap document of store version `writtenVersion`. */
export function sealPasskeyWrap(input: {
  readonly keys: PasskeyWrapKeys
  readonly vaultKey: Uint8Array
  readonly writtenVersion: number
  /** The nonce source. The default is the platform CSPRNG. */
  readonly randomBytes?: (length: number) => Uint8Array
}): Uint8Array {
  requireVaultKey(input.vaultKey)
  const map = concatBytes(
    head(5, WRAP_FIELDS.length),
    text('v'),
    head(0, 1),
    text('ver'),
    head(0, requireVersion(WRAP, input.writtenVersion)),
    text('vaultKey'),
    bytes(input.vaultKey),
  )
  return sealDocument(WRAP, input.keys.wrappingKey, input.keys, map, input.randomBytes)
}

/**
 * Decrypt and read one wrap document strictly, and return its vault key.
 * `storeVersion` is the version that the store reported; a document written
 * for another version is refused.
 */
export function openPasskeyWrap(input: {
  readonly keys: PasskeyWrapKeys
  readonly document: Uint8Array
  readonly storeVersion: number
}): Uint8Array {
  const plaintext = openDocument(WRAP, input.keys.wrappingKey, input.keys, input.document)
  try {
    return decodeWrap(plaintext, input.storeVersion)
  } finally {
    plaintext.fill(0)
  }
}

/** Encrypt the content as the vault document of store version `writtenVersion`. */
export function sealPasskeyVault(input: {
  readonly keys: PasskeyVaultKeys
  readonly content: PasskeyVaultContent
  readonly writtenVersion: number
  /** The nonce source. The default is the platform CSPRNG. */
  readonly randomBytes?: (length: number) => Uint8Array
}): Uint8Array {
  const map = encodeVault(input.content, requireVersion(VAULT, input.writtenVersion))
  return sealDocument(VAULT, input.keys.encryptionKey, input.keys, map, input.randomBytes)
}

/**
 * Decrypt and read one vault document strictly. `storeVersion` is the version
 * that the store reported; a document written for another version is refused.
 */
export function openPasskeyVault(input: {
  readonly keys: PasskeyVaultKeys
  readonly document: Uint8Array
  readonly storeVersion: number
}): PasskeyVaultContent {
  const plaintext = openDocument(VAULT, input.keys.encryptionKey, input.keys, input.document)
  try {
    return decodeVault(plaintext, input.storeVersion)
  } finally {
    plaintext.fill(0)
  }
}

// Keep secrets as views into the plaintext until all content and version checks pass.
function decodeWrap(plaintext: Uint8Array, storeVersion: number): Uint8Array {
  const fail = (reason: PasskeyVaultFormatErrorReason) =>
    new PasskeyVaultFormatError('wrap', reason)
  const reader = new StrictCborReader(plaintext, fail)
  const fields: { v?: number; ver?: number; vaultKey?: Uint8Array } = {}
  readMap(WRAP, reader, WRAP_FIELDS, (field) => {
    switch (field) {
      case 'v':
        fields.v = reader.expect(0)
        break
      case 'ver':
        fields.ver = reader.expect(0)
        break
      case 'vaultKey':
        fields.vaultKey = reader.byteString()
        break
      default:
        return assertNever(field)
    }
  })
  requirePadding(WRAP, plaintext, reader.offset)
  const { v, ver, vaultKey } = fields
  if (v !== 1 || ver === undefined || ver < 1 || vaultKey === undefined || !isVaultKey(vaultKey)) {
    throw fail('content')
  }
  if (ver !== storeVersion) throw fail('stored-version')
  return vaultKey.slice()
}

function encodeVault(content: PasskeyVaultContent, writtenVersion: number): Uint8Array {
  const { nostrSecretKey, recoveryEntropy, writtenAtSeconds, passkeys } = content
  if (nostrSecretKey === null && recoveryEntropy === null) {
    throw new Error('passkey vault needs a secret')
  }
  if (nostrSecretKey !== null && !isNostrSecretKey(nostrSecretKey)) {
    throw new Error('passkey vault Nostr secret key is invalid')
  }
  if (recoveryEntropy !== null && !isRecoveryEntropy(recoveryEntropy)) {
    throw new Error('passkey vault entropy must be 16 or 32 bytes')
  }
  if (!isUnsignedInteger(writtenAtSeconds)) throw new Error('passkey vault write time is invalid')
  const fields = [
    [text('v'), head(0, 1)],
    [text('ver'), head(0, writtenVersion)],
    nostrSecretKey === null ? [] : [text('nsec'), bytes(nostrSecretKey)],
    recoveryEntropy === null ? [] : [text('entropy'), bytes(recoveryEntropy)],
    [text('written'), head(0, writtenAtSeconds)],
    [text('passkeys'), encodePasskeys(passkeys)],
  ].filter((field) => field.length > 0)
  return concatBytes(head(5, fields.length), ...fields.flat())
}

function encodePasskeys(passkeys: readonly PasskeyVaultEntry[]): Uint8Array {
  if (
    !Array.isArray(passkeys) ||
    passkeys.length < 1 ||
    passkeys.length > PASSKEY_VAULT_PASSKEYS_MAX
  ) {
    throw new Error(`passkey vault needs 1 to ${PASSKEY_VAULT_PASSKEYS_MAX} passkeys`)
  }
  const entries = passkeys.map((passkey) => {
    if (!isCredentialId(passkey.credentialId)) {
      throw new Error('passkey vault credential id must be 1 to 1,023 bytes')
    }
    if (!isLabel(passkey.label)) {
      throw new Error('passkey vault label must be 1 to 128 bytes of well-formed text')
    }
    if (!isUnsignedInteger(passkey.day)) throw new Error('passkey vault day is invalid')
    if (typeof passkey.backupEligible !== 'boolean') {
      throw new Error('passkey vault backup eligible flag must be a boolean')
    }
    return concatBytes(
      head(4, 4),
      bytes(passkey.credentialId),
      text(passkey.label),
      head(0, passkey.day),
      head(7, passkey.backupEligible ? CBOR_TRUE : CBOR_FALSE),
    )
  })
  if (repeatsCredentialId(passkeys)) throw new Error('passkey vault repeats a credential id')
  return concatBytes(head(4, entries.length), ...entries)
}

function decodeVault(plaintext: Uint8Array, storeVersion: number): PasskeyVaultContent {
  const fail = (reason: PasskeyVaultFormatErrorReason) =>
    new PasskeyVaultFormatError('vault', reason)
  const reader = new StrictCborReader(plaintext, fail)
  const fields: {
    v?: number
    ver?: number
    nsec?: Uint8Array
    entropy?: Uint8Array
    written?: number
    passkeys?: readonly PasskeyVaultEntry[]
  } = {}
  readMap(VAULT, reader, VAULT_FIELDS, (field) => {
    switch (field) {
      case 'v':
        fields.v = reader.expect(0)
        break
      case 'ver':
        fields.ver = reader.expect(0)
        break
      case 'nsec':
        fields.nsec = reader.byteString()
        break
      case 'entropy':
        fields.entropy = reader.byteString()
        break
      case 'written':
        fields.written = reader.expect(0)
        break
      case 'passkeys':
        fields.passkeys = readPasskeys(reader)
        break
      default:
        return assertNever(field)
    }
  })
  requirePadding(VAULT, plaintext, reader.offset)
  const { v, ver, nsec = null, entropy = null, written, passkeys } = fields
  if (
    v !== 1 ||
    ver === undefined ||
    ver < 1 ||
    written === undefined ||
    passkeys === undefined ||
    (nsec === null && entropy === null) ||
    (nsec !== null && !isNostrSecretKey(nsec)) ||
    (entropy !== null && !isRecoveryEntropy(entropy))
  ) {
    throw fail('content')
  }
  if (ver !== storeVersion) throw fail('stored-version')
  return Object.freeze({
    nostrSecretKey: nsec?.slice() ?? null,
    recoveryEntropy: entropy?.slice() ?? null,
    writtenAtSeconds: written,
    passkeys,
  })
}

function readPasskeys(reader: StrictCborReader): readonly PasskeyVaultEntry[] {
  const content = () => new PasskeyVaultFormatError('vault', 'content')
  const count = reader.expect(4)
  if (count < 1 || count > PASSKEY_VAULT_PASSKEYS_MAX) throw content()
  const passkeys: PasskeyVaultEntry[] = []
  for (let index = 0; index < count; index += 1) {
    if (reader.expect(4) !== 4) throw content()
    const credentialId = reader.byteString().slice()
    const label = reader.text()
    const day = reader.expect(0)
    const flag = reader.expect(7)
    if (!isCredentialId(credentialId) || !isLabel(label)) throw content()
    if (flag !== CBOR_FALSE && flag !== CBOR_TRUE) throw content()
    passkeys.push(Object.freeze({ credentialId, label, day, backupEligible: flag === CBOR_TRUE }))
  }
  if (repeatsCredentialId(passkeys)) throw content()
  return Object.freeze(passkeys)
}

/** Read a map whose keys are a subset of `fields`, which lists them in canonical order. */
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
    if (rank === -1) throw new PasskeyVaultFormatError(envelope.document, 'content')
    // Deterministic CBOR orders map keys bytewise by their encodings, with no duplicate.
    if (rank <= previousRank) throw new PasskeyVaultFormatError(envelope.document, 'encoding')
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
    throw new PasskeyVaultFormatError(envelope.document, 'padding')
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
  const fail = (reason: PasskeyVaultFormatErrorReason) =>
    new PasskeyVaultFormatError(envelope.document, reason)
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

function requireVaultKey(value: Uint8Array): void {
  if (!isVaultKey(value)) throw new Error('passkey vault key must be 32 bytes and not zero')
}

function isVaultKey(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && value.length === PASSKEY_VAULT_KEY_BYTES && !isZero(value)
}

function isNostrSecretKey(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array && value.length === 32 && secp256k1.utils.isValidSecretKey(value)
  )
}

function isRecoveryEntropy(value: unknown): value is Uint8Array {
  return value instanceof Uint8Array && (value.length === 16 || value.length === 32)
}

function isCredentialId(value: unknown): value is Uint8Array {
  return (
    value instanceof Uint8Array &&
    value.length >= 1 &&
    value.length <= PASSKEY_CREDENTIAL_ID_BYTES_MAX
  )
}

/** 1 to 128 UTF-8 bytes. A lone surrogate has no UTF-8 encoding, so it is refused. */
function isLabel(value: unknown): value is string {
  if (typeof value !== 'string') return false
  const encoded = utf8ToBytes(value)
  return (
    encoded.length >= 1 &&
    encoded.length <= PASSKEY_LABEL_BYTES_MAX &&
    new TextDecoder('utf-8', { ignoreBOM: true }).decode(encoded) === value
  )
}

function isUnsignedInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function repeatsCredentialId(passkeys: readonly PasskeyVaultEntry[]): boolean {
  return (
    new Set(passkeys.map(({ credentialId }) => bytesToHex(credentialId))).size !== passkeys.length
  )
}

function isZero(value: Uint8Array): boolean {
  return value.every((byte) => byte === 0)
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey document field: ${String(value)}`)
}
