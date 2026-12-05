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
 * The passkey vault of ADR-055: the keys from a WebAuthn PRF output, and the
 * vault document in the ADR-051 envelope. This module does no I/O.
 */

export const PASSKEY_VAULT_DOMAIN = 'bitcaster/passkey-vault/v1'
export const PASSKEY_VAULT_MAGIC = 'BCVAULT'
export const PASSKEY_VAULT_FORMAT_VERSION = 0x01
export const PASSKEY_VAULT_CIPHER_CHACHA20_POLY1305 = 0x01
export const PASSKEY_VAULT_PLAINTEXT_BYTES = 4_096
/** The smallest document size of the store: header, nonce, ciphertext, and tag. */
export const PASSKEY_VAULT_DOCUMENT_BYTES = 9 + 12 + PASSKEY_VAULT_PLAINTEXT_BYTES + 16
const HEADER = concatBytes(
  utf8ToBytes(PASSKEY_VAULT_MAGIC),
  Uint8Array.of(PASSKEY_VAULT_FORMAT_VERSION, PASSKEY_VAULT_CIPHER_CHACHA20_POLY1305),
)
const NONCE_BYTES = 12
/** The plaintext map keys, in the order of their deterministic encodings. */
const MAP_KEYS = ['v', 'ver', 'nsec', 'time', 'entropy'] as const

export interface PasskeyVaultKeys {
  readonly realm: string
  /** The key-encryption key, a ChaCha20-Poly1305 key. */
  readonly kek: Uint8Array
  /** The BIP340 secret key that signs store requests. */
  readonly locatorSecretKey: Uint8Array
  /** The BIP340 x-only public key, 64 lowercase hexadecimal characters. It names the document. */
  readonly locatorPublicKey: string
}

/** The secrets of a vault. A vault holds at least one secret. */
export interface PasskeyVaultContent {
  /** The 32-byte Nostr secret key, or null when the vault does not hold it. */
  readonly nostrSecretKey: Uint8Array | null
  /** The BIP-39 entropy (16 or 32 bytes), or null when the vault does not hold it. */
  readonly recoveryEntropy: Uint8Array | null
  /** The write time in Unix seconds. */
  readonly writtenAtSeconds: number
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

/** The reader refused a vault. The message never holds a key or a secret. */
export class PasskeyVaultFormatError extends Error {
  readonly reason: PasskeyVaultFormatErrorReason

  constructor(reason: PasskeyVaultFormatErrorReason) {
    super(`passkey vault document is invalid (${reason})`)
    this.name = 'PasskeyVaultFormatError'
    this.reason = reason
  }
}

/** The WebAuthn `prf` evaluation input: UTF-8 `bitcaster/passkey-vault/v1/prf/<realm>`. */
export function passkeyVaultPrfInput(realm: string): Uint8Array {
  requireRealm(realm)
  return utf8ToBytes(`${PASSKEY_VAULT_DOMAIN}/prf/${realm}`)
}

/**
 * HKDF-SHA256 of the PRF output with salt `bitcaster/passkey-vault/v1` and info
 * `len(realm) || realm || label`: label `kek` gives the KEK, and label
 * `locator` gives the locator scalar mod N.
 */
export function derivePasskeyVaultKeys(prfOutput: Uint8Array, realm: string): PasskeyVaultKeys {
  if (!(prfOutput instanceof Uint8Array) || prfOutput.length !== 32) {
    throw new Error('passkey PRF output must be 32 bytes')
  }
  const realmBytes = requireRealm(realm)
  const expand = (label: string) =>
    hkdf(
      sha256,
      prfOutput,
      utf8ToBytes(PASSKEY_VAULT_DOMAIN),
      concatBytes(Uint8Array.of(realmBytes.length), realmBytes, utf8ToBytes(label)),
      32,
    )
  const scalar = bytesToNumberBE(expand('locator')) % secp256k1.Point.Fn.ORDER
  if (scalar === 0n) throw new Error('passkey vault locator scalar is zero')
  const locatorSecretKey = numberToBytesBE(scalar, 32)
  return Object.freeze({
    realm,
    kek: expand('kek'),
    locatorSecretKey,
    locatorPublicKey: bytesToHex(schnorr.getPublicKey(locatorSecretKey)),
  })
}

/** Encrypt the secrets as the vault of store version `writtenVersion`. */
export function sealPasskeyVault(input: {
  readonly keys: PasskeyVaultKeys
  readonly content: PasskeyVaultContent
  readonly writtenVersion: number
  /** The nonce source. The default is the platform CSPRNG. */
  readonly randomBytes?: (length: number) => Uint8Array
}): Uint8Array {
  const plaintext = encodePlaintext(input.content, input.writtenVersion)
  const nonce = (input.randomBytes ?? secureRandomBytes)(NONCE_BYTES)
  if (!(nonce instanceof Uint8Array) || nonce.length !== NONCE_BYTES || isZero(nonce)) {
    throw new Error('passkey vault nonce is invalid')
  }
  const aead = vaultCipher(input.keys, nonce)
  return concatBytes(HEADER, nonce, aead.encrypt(plaintext))
}

/**
 * Decrypt and read one vault strictly. `storeVersion` is the version that the
 * store reported; a vault written for another version is refused.
 */
export function openPasskeyVault(input: {
  readonly keys: PasskeyVaultKeys
  readonly document: Uint8Array
  readonly storeVersion: number
}): PasskeyVaultContent {
  const document = input.document
  if (!(document instanceof Uint8Array) || document.length < HEADER.length) throw fail('size')
  if (!equalBytes(document.subarray(0, 7), HEADER.subarray(0, 7))) throw fail('magic')
  if (document[7] !== PASSKEY_VAULT_FORMAT_VERSION) throw fail('unsupported-version')
  if (document[8] !== PASSKEY_VAULT_CIPHER_CHACHA20_POLY1305) throw fail('unsupported-cipher')
  if (document.length !== PASSKEY_VAULT_DOCUMENT_BYTES) throw fail('size')
  const nonce = document.subarray(HEADER.length, HEADER.length + NONCE_BYTES)
  if (isZero(nonce)) throw fail('nonce')
  // A malformed keys object throws here, not as an authentication failure.
  const aead = vaultCipher(input.keys, nonce)
  let plaintext: Uint8Array
  try {
    plaintext = aead.decrypt(document.subarray(HEADER.length + NONCE_BYTES))
  } catch {
    throw fail('authentication')
  }
  const { writtenVersion, content } = decodePlaintext(plaintext)
  if (writtenVersion !== input.storeVersion) throw fail('stored-version')
  return content
}

/** The AEAD of a vault. The cipher checks the key length only when it runs, so check it here. */
function vaultCipher(keys: PasskeyVaultKeys, nonce: Uint8Array) {
  if (!(keys.kek instanceof Uint8Array) || keys.kek.length !== 32) {
    throw new Error('passkey vault KEK must be 32 bytes')
  }
  return chacha20poly1305(keys.kek, nonce, associatedData(keys))
}

/** `MAGIC || VERSION || CIPHER || len(realm) || realm || locator public key (32 bytes)`. */
function associatedData(keys: PasskeyVaultKeys): Uint8Array {
  if (!/^[0-9a-f]{64}$/.test(keys.locatorPublicKey)) {
    throw new Error('passkey vault locator public key is invalid')
  }
  const realm = requireRealm(keys.realm)
  return concatBytes(HEADER, Uint8Array.of(realm.length), realm, hexToBytes(keys.locatorPublicKey))
}

function encodePlaintext(content: PasskeyVaultContent, writtenVersion: number): Uint8Array {
  if (!Number.isSafeInteger(writtenVersion) || writtenVersion < 1) {
    throw new Error('passkey vault version is invalid')
  }
  const time = content.writtenAtSeconds
  if (!Number.isSafeInteger(time) || time < 0) {
    throw new Error('passkey vault write time is invalid')
  }
  const { nostrSecretKey, recoveryEntropy } = content
  if (nostrSecretKey === null && recoveryEntropy === null) {
    throw new Error('passkey vault needs a secret')
  }
  if (nostrSecretKey !== null && !isNostrSecretKey(nostrSecretKey)) {
    throw new Error('passkey vault Nostr secret key is invalid')
  }
  if (recoveryEntropy !== null && !isRecoveryEntropy(recoveryEntropy)) {
    throw new Error('passkey vault entropy must be 16 or 32 bytes')
  }
  const fields = [
    [text('v'), head(0, 1)],
    [text('ver'), head(0, writtenVersion)],
    nostrSecretKey === null ? [] : [text('nsec'), bytes(nostrSecretKey)],
    [text('time'), head(0, time)],
    recoveryEntropy === null ? [] : [text('entropy'), bytes(recoveryEntropy)],
  ].filter((field) => field.length > 0)
  const plaintext = new Uint8Array(PASSKEY_VAULT_PLAINTEXT_BYTES)
  plaintext.set(concatBytes(head(5, fields.length), ...fields.flat()))
  return plaintext
}

function decodePlaintext(plaintext: Uint8Array): {
  readonly writtenVersion: number
  readonly content: PasskeyVaultContent
} {
  const reader = new StrictCborReader(plaintext, fail)
  let formatVersion: number | null = null
  let writtenVersion: number | null = null
  let writtenAtSeconds: number | null = null
  let nostrSecretKey: Uint8Array | null = null
  let recoveryEntropy: Uint8Array | null = null
  let previousRank = -1
  for (let count = reader.expect(5); count > 0; count -= 1) {
    const key = reader.text()
    const rank = MAP_KEYS.findIndex((known) => known === key)
    if (rank === -1) throw fail('content')
    // Deterministic CBOR orders map keys bytewise by their encodings, with no duplicate.
    if (rank <= previousRank) throw fail('encoding')
    previousRank = rank
    const field = MAP_KEYS[rank]!
    switch (field) {
      case 'v':
        formatVersion = reader.expect(0)
        break
      case 'ver':
        writtenVersion = reader.expect(0)
        break
      case 'nsec':
        nostrSecretKey = reader.byteString().slice()
        break
      case 'time':
        writtenAtSeconds = reader.expect(0)
        break
      case 'entropy':
        recoveryEntropy = reader.byteString().slice()
        break
      default:
        return assertNever(field)
    }
  }
  if (!plaintext.subarray(reader.offset).every((byte) => byte === 0)) throw fail('padding')
  if (
    formatVersion !== 1 ||
    writtenVersion === null ||
    writtenVersion < 1 ||
    writtenAtSeconds === null ||
    (nostrSecretKey === null && recoveryEntropy === null) ||
    (nostrSecretKey !== null && !isNostrSecretKey(nostrSecretKey)) ||
    (recoveryEntropy !== null && !isRecoveryEntropy(recoveryEntropy))
  ) {
    throw fail('content')
  }
  return {
    writtenVersion,
    content: Object.freeze({ nostrSecretKey, recoveryEntropy, writtenAtSeconds }),
  }
}

function requireRealm(realm: string): Uint8Array {
  try {
    return requireRecoveryIndexContext(realm)
  } catch {
    throw new Error('passkey vault realm is invalid')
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

function isZero(value: Uint8Array): boolean {
  return value.every((byte) => byte === 0)
}

function fail(reason: PasskeyVaultFormatErrorReason): PasskeyVaultFormatError {
  return new PasskeyVaultFormatError(reason)
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey vault field: ${String(value)}`)
}
