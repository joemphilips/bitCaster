import type { RecoveryIndexRealm } from "@bitcaster/client-sdk/recoveryIndexEngine";
import type { PasskeyStoreOptions } from "@bitcaster/client-sdk/passkeyVaultStore";
import {
  browserPasskeyEnvironment,
  createPasskeyCeremonies,
  type PasskeyCeremonies,
} from "./browserPasskey";
import { timeoutSignal } from "./secretWriterLock";

/**
 * The bound of one engine request. A passkey writer holds the secret writer
 * lock across its engine requests. The SDK store resends a failed request
 * once, so the bound also limits the hold of the lock.
 */
export const PASSKEY_ENGINE_REQUEST_TIMEOUT_MS = 10_000;

/** The browser parts of the ADR-058 passkey backup: the ceremonies and the engine store. */
export interface PasskeyRuntime {
  readonly realm: RecoveryIndexRealm;
  readonly ceremonies: PasskeyCeremonies;
  /** Whether this browser offers passkeys. It settles once for each page. */
  readonly offer: Promise<boolean>;
  /** The engine store of the wrap and vault documents. */
  readonly store: PasskeyStoreOptions;
}

let runtime: PasskeyRuntime | null | undefined;

/** The runtime of this page, or null when the build has no realm. */
export function browserPasskeyRuntime(): PasskeyRuntime | null {
  if (runtime === undefined) {
    const environment = browserPasskeyEnvironment();
    if (environment === null) {
      runtime = null;
    } else {
      const ceremonies = createPasskeyCeremonies(
        environment,
        globalThis.navigator?.credentials,
        globalThis.PublicKeyCredential,
      );
      runtime = {
        realm: environment.realm,
        ceremonies,
        offer: ceremonies.offersPasskeys().catch(() => false),
        store: {
          // A browser reads the version header only from a same-origin response.
          engineBaseUrl: globalThis.location.origin,
          // A browser refuses a fetch that is called on another object. The
          // store sends no signal. The timer is not stopped, so that it also
          // bounds the read of the response body.
          fetchImpl: (input, init) =>
            globalThis.fetch(input, {
              ...init,
              signal: timeoutSignal(
                PASSKEY_ENGINE_REQUEST_TIMEOUT_MS,
                "The engine request timed out.",
              ).signal,
            }),
          nowMs: Date.now,
        },
      };
    }
  }
  return runtime;
}
