import {
  openPasskeyVault,
  sealPasskeyVault,
  type PasskeyVaultContent,
  type PasskeyVaultKeys,
} from './passkeyVault.ts'
import {
  RecoveryIndexEngineError,
  createRecoveryIndexEngineStore,
  isRecoveryIndexRealm,
  type RecoveryIndexDeleteResult,
  type RecoveryIndexWriteResult,
} from './recoveryIndexEngine.ts'

/**
 * The vault of one passkey in the ADR-034 recovery index store (ADR-055
 * "Store binding"). The vault locator key signs each request and names the
 * document. Engine failures are `RecoveryIndexEngineError`; a vault that does
 * not open is `PasskeyVaultFormatError`.
 */

export type PasskeyVaultReadResult =
  | { readonly status: 'found'; readonly version: number; readonly content: PasskeyVaultContent }
  /** No vault: a tombstone of `version`, or no document with version 0. */
  | { readonly status: 'absent'; readonly version: number }

export interface PasskeyVaultStore {
  read(): Promise<PasskeyVaultReadResult>
  /** Seal the secrets as the vault of version `expectedVersion + 1` and write it with compare-and-swap. */
  write(content: PasskeyVaultContent, expectedVersion: number): Promise<RecoveryIndexWriteResult>
  remove(expectedVersion: number): Promise<RecoveryIndexDeleteResult>
}

/** The store realm is the realm of the keys, so a vault never goes to the store of another realm. */
export function createPasskeyVaultStore(options: {
  readonly engineBaseUrl: string
  readonly keys: PasskeyVaultKeys
  readonly fetchImpl: typeof fetch
  readonly nowMs?: () => number
  /** The nonce source. The default is the platform CSPRNG. */
  readonly randomBytes?: (length: number) => Uint8Array
}): PasskeyVaultStore {
  const keys = options.keys
  if (!isRecoveryIndexRealm(keys.realm)) throw new Error('passkey vault realm is unknown')
  const store = createRecoveryIndexEngineStore({
    engineBaseUrl: options.engineBaseUrl,
    realm: keys.realm,
    keys,
    fetchImpl: options.fetchImpl,
    ...(options.nowMs === undefined ? {} : { nowMs: options.nowMs }),
  })
  return {
    async read() {
      const result = await store.read()
      switch (result.status) {
        case 'found':
          return {
            status: 'found',
            version: result.version,
            content: openPasskeyVault({
              keys,
              document: result.document,
              storeVersion: result.version,
            }),
          }
        case 'absent':
          return result
        case 'not-modified':
          // The read sends no known version, so the engine has no reason to answer 304.
          throw new RecoveryIndexEngineError('invalid-response')
        default:
          return assertNever(result)
      }
    },
    async write(content, expectedVersion) {
      // Sealing refuses an invalid version or content before any request.
      const document = sealPasskeyVault({
        keys,
        content,
        writtenVersion: expectedVersion + 1,
        ...(options.randomBytes === undefined ? {} : { randomBytes: options.randomBytes }),
      })
      const result = await store.write(document, expectedVersion)
      // The sealed `ver` is the next version, so another version gives a vault that never opens.
      if (result.status === 'written' && result.version !== expectedVersion + 1) {
        throw new RecoveryIndexEngineError('invalid-response')
      }
      return result
    },
    async remove(expectedVersion) {
      return store.remove(expectedVersion)
    },
  }
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey vault read result: ${String(value)}`)
}
