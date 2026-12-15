import {
  openPasskeySnapshot,
  samePasskeySnapshotSecrets,
  sealPasskeySnapshot,
  type PasskeySnapshotContent,
  type PasskeySnapshotKeys,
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
 * A write-interval refusal waits for its `Retry-After` and goes once more.
 *
 * Engine failures are `RecoveryIndexEngineError`. A document that does not
 * open is `PasskeySnapshotFormatError`, and the store never writes over it. No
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
        samePasskeySnapshotSecrets(content, expected)
      return same
        ? { status: 'verified', version }
        : { status: 'conflict', currentVersion: version }
    } finally {
      clearSnapshot(content)
    }
  }

  /** A retry checks for a previous commit before recording a new write attempt. */
  async save(
    content: PasskeySnapshotContent,
    beforePut?: () => void,
  ): Promise<PasskeySnapshotSaveResult> {
    const before = await this.readBack(content)
    if (before.status !== 'absent' || before.version !== 0) return before
    const document = sealPasskeySnapshot({ keys: this.#keys, content, writtenVersion: 1 })
    beforePut?.()
    try {
      const result = await this.#documents.write(document, 0)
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

type DocumentReadResult =
  | { readonly status: 'found'; readonly version: number; readonly document: Uint8Array }
  | { readonly status: 'absent'; readonly version: number }

/** The engine routes of one document, with the write retries of this module. */
class DocumentStore {
  readonly #store: RecoveryIndexStore
  readonly #sleep: NonNullable<PasskeyStoreOptions['sleep']>

  constructor(options: PasskeyStoreOptions, keys: PasskeySnapshotKeys) {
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
  async write(document: Uint8Array, expectedVersion: number): Promise<RecoveryIndexWriteResult> {
    let waited = false
    for (;;) {
      let result: RecoveryIndexWriteResult
      try {
        result = await this.#store.write(document, expectedVersion)
      } catch (error) {
        if (!(error instanceof RecoveryIndexEngineError)) throw error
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

function assertNever(value: never, message = 'unhandled passkey store result'): never {
  throw new Error(`${message}: ${String(value)}`)
}
