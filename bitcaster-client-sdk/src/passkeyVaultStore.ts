import { equalBytes } from '@noble/curves/utils.js'
import {
  openPasskeySnapshot,
  openPasskeyVault,
  openPasskeyWrap,
  sealPasskeySnapshot,
  sealPasskeyVault,
  sealPasskeyWrap,
  type PasskeySnapshotContent,
  type PasskeySnapshotKeys,
  type PasskeyVaultContent,
  type PasskeyVaultKeys,
  type PasskeyWrapKeys,
} from './passkeyVault.ts'
import {
  RecoveryIndexEngineError,
  createRecoveryIndexEngineStore,
  isRecoveryIndexRealm,
  type RecoveryIndexDeleteResult,
  type RecoveryIndexStore,
  type RecoveryIndexWriteResult,
} from './recoveryIndexEngine.ts'

/**
 * ADR-058 snapshots use create-only CAS and authenticated read-back.
 * The previous wrap and vault API uses compare-and-swap at the
 * version that the store read just before it. After a 409, the store reads
 * once more and writes once more. A write whose reply is lost goes once more
 * with the same bytes, which the engine accepts as an exact retry. A
 * write-interval refusal waits for its `Retry-After` and goes once more.
 *
 * Engine failures are `RecoveryIndexEngineError`. A document that does not
 * open is `PasskeyVaultFormatError`, and the store never writes over it. No
 * error holds a key, a secret, or a document.
 */

/** The limit code of the 5-second interval between two writes of one document. */
export const PASSKEY_STORE_WRITE_INTERVAL_LIMIT = 'recovery-index-write-interval'
/** The longest write-interval `Retry-After` that a write waits for. */
export const PASSKEY_STORE_RETRY_AFTER_MAX_MS = 10_000

export interface PasskeyStoreOptions {
  readonly engineBaseUrl: string
  readonly fetchImpl: typeof fetch
  readonly nowMs?: () => number
  /** Waits `ms` for a write-interval `Retry-After`. The default is a timer. Tests inject the wait. */
  readonly sleep?: (ms: number) => Promise<void>
}

export type PasskeySnapshotReadResult =
  | { readonly status: 'found'; readonly version: number; readonly content: PasskeySnapshotContent }
  | { readonly status: 'absent'; readonly version: number }

export type PasskeySnapshotSaveResult =
  | { readonly status: 'verified'; readonly version: number }
  | { readonly status: 'conflict'; readonly currentVersion: number }
  | { readonly status: 'absent'; readonly version: number }

/** One immutable document per credential. Keep the store and keys for one action only. */
export class PasskeySnapshotStore {
  readonly #keys: PasskeySnapshotKeys
  readonly #documents: DocumentStore

  constructor(options: PasskeyStoreOptions & { readonly keys: PasskeySnapshotKeys }) {
    this.#keys = options.keys
    this.#documents = new DocumentStore(options, options.keys)
  }

  /** The restore caller owns the returned secret arrays and clears them after use. */
  async read(): Promise<PasskeySnapshotReadResult> {
    const result = await this.#documents.read()
    if (result.status === 'absent') return result
    const { version, document } = result
    const content = openPasskeySnapshot({ keys: this.#keys, document, storeVersion: version })
    return { status: 'found', version, content }
  }

  /** Check an unfinished write without issuing a PUT. Only verified means success. */
  async readBack(expected: PasskeySnapshotContent): Promise<PasskeySnapshotSaveResult> {
    const stored = await this.read()
    if (stored.status === 'absent') return stored
    const { version, content } = stored
    try {
      const same =
        version === 1 &&
        content.createdAtSeconds === expected.createdAtSeconds &&
        equalBytes(content.recoveryEntropy, expected.recoveryEntropy) &&
        (content.nostrSecretKey === null || expected.nostrSecretKey === null
          ? content.nostrSecretKey === expected.nostrSecretKey
          : equalBytes(content.nostrSecretKey, expected.nostrSecretKey))
      return same
        ? { status: 'verified', version }
        : { status: 'conflict', currentVersion: version }
    } finally {
      clearSnapshot(content)
    }
  }

  /** Call after recording the attempt. A retry checks for a previous commit first. */
  async save(content: PasskeySnapshotContent): Promise<PasskeySnapshotSaveResult> {
    const before = await this.readBack(content)
    if (before.status !== 'absent' || before.version !== 0) return before
    const document = sealPasskeySnapshot({ keys: this.#keys, content, writtenVersion: 1 })
    try {
      const result = await this.#documents.write(document, 0, { retryNetwork: false })
      if (result.status === 'conflict') return result
    } catch (error) {
      // A lost reply may hide a commit. Check it before sending another write.
      if (!(error instanceof RecoveryIndexEngineError) || error.kind !== 'network') throw error
    }
    return this.readBack(content)
  }

  /** Authenticate the selected credential's snapshot before deleting exactly that version. */
  async remove(): Promise<RecoveryIndexDeleteResult> {
    const stored = await this.read()
    if (stored.status === 'absent') return stored
    clearSnapshot(stored.content)
    return this.#documents.remove(stored.version)
  }
}

function clearSnapshot(content: PasskeySnapshotContent): void {
  content.recoveryEntropy.fill(0)
  content.nostrSecretKey?.fill(0)
}

export type PasskeyWrapReadResult =
  | { readonly status: 'found'; readonly version: number; readonly vaultKey: Uint8Array }
  /** No wrap: a tombstone of `version`, or no row with version 0. */
  | { readonly status: 'absent'; readonly version: number }

export type PasskeyWrapPutResult =
  | { readonly status: 'written'; readonly version: number }
  /** The wrap holds this vault key already. */
  | { readonly status: 'unchanged'; readonly version: number }
  /** A second 409, after a read. */
  | { readonly status: 'conflict'; readonly currentVersion: number }

export type PasskeyVaultReadResult =
  | { readonly status: 'found'; readonly version: number; readonly content: PasskeyVaultContent }
  /** No vault: a tombstone of `version`, or no row with version 0. */
  | { readonly status: 'absent'; readonly version: number }

/**
 * `new`: no write used this vault key, so a read with no row permits the first
 * write. `written`: a write used this vault key before. Keep `written` for a
 * vault key after its first write.
 */
export type PasskeyVaultState = 'new' | 'written'

/**
 * The content to write, from the stored content, or null for no write. The
 * current content is null only for the first write of a new vault. A store
 * calls the change once more after a 409, so the change must give the same
 * result when the stored content already holds it.
 */
export type PasskeyVaultChange = (current: PasskeyVaultContent | null) => PasskeyVaultContent | null

export type PasskeyVaultUpdateResult =
  | {
      readonly status: 'written' | 'unchanged'
      readonly version: number
      readonly content: PasskeyVaultContent
    }
  /**
   * ADR-058 decision 5: the vault is a tombstone, or it has no row after its
   * first write. The store wrote nothing. Drop the vault key and the list.
   */
  | { readonly status: 'absent'; readonly version: number }
  /** A second 409, after a read. */
  | { readonly status: 'conflict'; readonly currentVersion: number }

/** The wrap document of one passkey, named and signed by its wrap locator key. */
export class PasskeyWrapStore {
  readonly #keys: PasskeyWrapKeys
  readonly #documents: DocumentStore

  constructor(options: PasskeyStoreOptions & { readonly keys: PasskeyWrapKeys }) {
    const keys = options.keys
    this.#keys = keys
    this.#documents = new DocumentStore(options, {
      realm: keys.realm,
      encryptionKey: keys.wrappingKey,
      locatorSecretKey: keys.locatorSecretKey,
      locatorPublicKey: keys.locatorPublicKey,
    })
  }

  async read(): Promise<PasskeyWrapReadResult> {
    const result = await this.#documents.read()
    switch (result.status) {
      case 'absent':
        return result
      case 'found':
        return {
          status: 'found',
          version: result.version,
          vaultKey: openPasskeyWrap({
            keys: this.#keys,
            document: result.document,
            storeVersion: result.version,
          }),
        }
      default:
        return assertNever(result)
    }
  }

  /**
   * Make the wrap hold `vaultKey`. A wrap that holds it already is not
   * written. A wrap that holds another vault key is rewritten. A wrap is
   * created on no row or on its tombstone: the tombstone rule is for a vault.
   */
  async put(vaultKey: Uint8Array): Promise<PasskeyWrapPutResult> {
    let conflict: PasskeyWrapPutResult | null = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stored = await this.read()
      switch (stored.status) {
        case 'absent':
          break
        case 'found': {
          const same = equalBytes(stored.vaultKey, vaultKey)
          stored.vaultKey.fill(0)
          if (same) return { status: 'unchanged', version: stored.version }
          break
        }
        default:
          return assertNever(stored)
      }
      const document = sealPasskeyWrap({
        keys: this.#keys,
        vaultKey,
        writtenVersion: stored.version + 1,
      })
      const written = await this.#documents.write(document, stored.version)
      if (written.status === 'written') return written
      conflict = written
    }
    return conflict!
  }

  /**
   * Delete the wrap of `expectedVersion`. Take the version only from a
   * successful `read()`, never from `conflict.currentVersion`: that version can
   * name a document that does not open.
   */
  remove(expectedVersion: number): Promise<RecoveryIndexDeleteResult> {
    return this.#documents.remove(expectedVersion)
  }
}

/** The vault document of one vault key, named and signed by its vault locator key. */
export class PasskeyVaultStore {
  readonly #keys: PasskeyVaultKeys
  readonly #documents: DocumentStore
  /** A write used this vault key, or a read found its vault. */
  #written: boolean

  constructor(
    options: PasskeyStoreOptions & {
      readonly keys: PasskeyVaultKeys
      readonly vault: PasskeyVaultState
    },
  ) {
    this.#keys = options.keys
    this.#written = isWritten(options.vault)
    this.#documents = new DocumentStore(options, options.keys)
  }

  async read(): Promise<PasskeyVaultReadResult> {
    const result = await this.#documents.read()
    switch (result.status) {
      case 'absent':
        return result
      case 'found': {
        const content = openPasskeyVault({
          keys: this.#keys,
          document: result.document,
          storeVersion: result.version,
        })
        this.#written = true
        return { status: 'found', version: result.version, content }
      }
      default:
        return assertNever(result)
    }
  }

  /**
   * Read the vault, apply `change`, and write the result at the version read.
   * A tombstone, or no row after the first write, gives `absent` and no write.
   */
  async update(change: PasskeyVaultChange): Promise<PasskeyVaultUpdateResult> {
    let conflict: PasskeyVaultUpdateResult | null = null
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const stored = await this.read()
      let current: PasskeyVaultContent | null
      switch (stored.status) {
        case 'found':
          current = stored.content
          break
        case 'absent':
          // ADR-058 decision 5: the engine creates a document again on its
          // tombstone, so only the first write of a new vault goes on no row.
          if (this.#written || stored.version !== 0) return stored
          current = null
          break
        default:
          return assertNever(stored)
      }
      const content = change(current)
      if (content === null) {
        if (current === null) throw new Error('passkey vault change gave no first content')
        return { status: 'unchanged', version: stored.version, content: current }
      }
      const document = sealPasskeyVault({
        keys: this.#keys,
        content,
        writtenVersion: stored.version + 1,
      })
      const written = await this.#documents.write(document, stored.version)
      if (written.status === 'written') {
        this.#written = true
        return { status: 'written', version: written.version, content }
      }
      conflict = written
    }
    return conflict!
  }

  /**
   * Delete the vault of `expectedVersion`. Take the version only from a
   * successful `read()`, never from `conflict.currentVersion`: that version can
   * name a document that does not open.
   */
  remove(expectedVersion: number): Promise<RecoveryIndexDeleteResult> {
    return this.#documents.remove(expectedVersion)
  }
}

type DocumentReadResult =
  | { readonly status: 'found'; readonly version: number; readonly document: Uint8Array }
  | { readonly status: 'absent'; readonly version: number }

/** The engine routes of one document, with the write retries of this module. */
class DocumentStore {
  readonly #store: RecoveryIndexStore
  readonly #sleep: NonNullable<PasskeyStoreOptions['sleep']>

  constructor(
    options: PasskeyStoreOptions,
    keys: {
      readonly realm: string
      readonly encryptionKey: Uint8Array
      readonly locatorSecretKey: Uint8Array
      readonly locatorPublicKey: string
    },
  ) {
    // The realm of the keys is the store realm, so a document never goes to the store of another realm.
    if (!isRecoveryIndexRealm(keys.realm)) throw new Error('passkey store realm is unknown')
    this.#store = createRecoveryIndexEngineStore({
      engineBaseUrl: options.engineBaseUrl,
      realm: keys.realm,
      keys,
      fetchImpl: options.fetchImpl,
      ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
    })
    this.#sleep = options.sleep ?? sleep
  }

  async read(): Promise<DocumentReadResult> {
    const result = await this.#store.read()
    switch (result.status) {
      case 'found':
      case 'absent':
        return result
      case 'not-modified':
        // The read names no version, so the engine has no reason to answer 304.
        throw new RecoveryIndexEngineError('invalid-response')
      default:
        return assertNever(result)
    }
  }

  /** Write `document`, which holds `ver` = `expectedVersion + 1`, with compare-and-swap. */
  async write(
    document: Uint8Array,
    expectedVersion: number,
    { retryNetwork } = { retryNetwork: true },
  ): Promise<RecoveryIndexWriteResult> {
    let resent = false
    let waited = false
    for (;;) {
      let result: RecoveryIndexWriteResult
      try {
        result = await this.#store.write(document, expectedVersion)
      } catch (error) {
        if (!(error instanceof RecoveryIndexEngineError)) throw error
        if (retryNetwork && error.kind === 'network' && !resent) {
          // The engine can have stored the write. The same bytes are an exact retry then.
          resent = true
          continue
        }
        const waitMs = writeIntervalWaitMs(error)
        if (waitMs === null || waited) throw error
        waited = true
        await this.#sleep(waitMs)
        continue
      }
      // The sealed `ver` is the next version, so another version gives a document that never opens.
      if (result.status === 'written' && result.version !== expectedVersion + 1) {
        throw new RecoveryIndexEngineError('invalid-response')
      }
      return result
    }
  }

  remove(expectedVersion: number): Promise<RecoveryIndexDeleteResult> {
    return this.#store.remove(expectedVersion)
  }
}

/** The wait of a write-interval refusal with a bounded `Retry-After`, or null for no wait. */
function writeIntervalWaitMs(error: RecoveryIndexEngineError): number | null {
  const { kind, limitCode, retryAfterMs } = error
  if (kind === 'limited' && limitCode === PASSKEY_STORE_WRITE_INTERVAL_LIMIT) {
    if (retryAfterMs !== null && retryAfterMs <= PASSKEY_STORE_RETRY_AFTER_MAX_MS) {
      return retryAfterMs
    }
  }
  return null
}

/** The wait is at most `PASSKEY_STORE_RETRY_AFTER_MAX_MS`, once for each write. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

function isWritten(state: PasskeyVaultState): boolean {
  switch (state) {
    case 'new':
      return false
    case 'written':
      return true
    default:
      return assertNever(state, 'passkey vault state is unknown')
  }
}

function assertNever(value: never, message = 'unhandled passkey store result'): never {
  throw new Error(`${message}: ${String(value)}`)
}
