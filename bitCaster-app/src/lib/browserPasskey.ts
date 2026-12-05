import { equalBytes } from "@noble/curves/utils.js";
import { passkeyVaultPrfInput } from "@bitcaster/client-sdk/passkeyVault";
import {
  RECOVERY_INDEX_REALMS,
  type RecoveryIndexRealm,
} from "@bitcaster/client-sdk/recoveryIndexEngine";
import { browserRecoveryIndexRealm } from "./browserRecoveryIndexRealm";

/**
 * The WebAuthn adapter of the passkey vault (ADR-055 "Ceremonies"). It keeps
 * nothing. The caller derives the vault keys and keeps no PRF output.
 */

/** The RP ID of each realm, the build value of the environment (ADR-055 "RP ID"). */
const PASSKEY_RP_IDS = {
  [RECOVERY_INDEX_REALMS.local]: "localhost",
  [RECOVERY_INDEX_REALMS.staging]: "frontend-bitcaster-staging.azurewebsites.net",
  [RECOVERY_INDEX_REALMS.production]: "bitcaster.market",
} as const satisfies Record<RecoveryIndexRealm, string>;

const USER_ID_BYTES = 16;
const CHALLENGE_BYTES = 32;
const PRF_OUTPUT_BYTES = 32;
/** The flags byte follows the 32-byte RP ID hash. The sign count follows it. */
const FLAGS_OFFSET = 32;
const AUTHENTICATOR_DATA_MIN_BYTES = 37;
const USER_VERIFIED_FLAG = 0x04;
/** ES256 and RS256. The app verifies no signature, so each algorithm of a provider serves. */
const PUBLIC_KEY_ALGORITHMS = [-7, -257];

/** For "no-prf", the app shows "not available" (ADR-055). */
export type PasskeyCeremonyFailure =
  | "not-supported"
  | "no-prf"
  | "no-user-verification"
  | "cancelled"
  | "other";

/** A ceremony failed. The message never holds a PRF output or a key. */
export class PasskeyCeremonyError extends Error {
  readonly failure: PasskeyCeremonyFailure;

  constructor(failure: PasskeyCeremonyFailure, cause?: unknown) {
    super(`passkey ceremony failed (${failure})`, cause === undefined ? undefined : { cause });
    this.name = "PasskeyCeremonyError";
    this.failure = failure;
  }
}

export interface PasskeyEnvironment {
  readonly realm: RecoveryIndexRealm;
  readonly rpId: string;
}

/** The part of `navigator.credentials` that the adapter uses. */
export interface PasskeyCredentialsContainer {
  create(options: CredentialCreationOptions): Promise<Credential | null>;
  get(options: CredentialRequestOptions): Promise<Credential | null>;
}

/** The part of the `PublicKeyCredential` interface object that the adapter uses. */
export interface PasskeyCredentialInterface {
  getClientCapabilities?(): Promise<Record<string, boolean>>;
}

export interface PasskeyAssertion {
  readonly credentialId: Uint8Array;
  /** The 32-byte PRF output for the vault PRF input of the realm. */
  readonly prfOutput: Uint8Array;
}

export interface PasskeyCeremonies {
  /** False when this build has no RP ID or the browser has no WebAuthn API. */
  readonly supported: boolean;
  /**
   * False when the ceremony is not supported or the browser reports no PRF.
   * An unknown capability gives true: the bound `get()` refuses a provider without PRF.
   */
  offersEnrollment(): Promise<boolean>;
  /** Enrollment step 1. It gives no key. Only a `get()` bound to the new credential does. */
  create(input: {
    readonly userName: string;
    readonly excludeCredentialIds: readonly Uint8Array[];
  }): Promise<{ readonly credentialId: Uint8Array }>;
  /**
   * A `get()` bound to `credentialId`, or a restore `get()` when it is null.
   * It refuses another credential, no UV flag, and no PRF result.
   */
  get(input: { readonly credentialId: Uint8Array | null }): Promise<PasskeyAssertion>;
}

/** The realm and the RP ID of this build, or null when the build has no realm. */
export function browserPasskeyEnvironment(
  env: { readonly VITE_RECOVERY_INDEX_REALM?: string; readonly DEV?: boolean } = import.meta.env,
): PasskeyEnvironment | null {
  const realm = browserRecoveryIndexRealm(env);
  return realm === null ? null : { realm, rpId: PASSKEY_RP_IDS[realm] };
}

export function createPasskeyCeremonies(
  environment: PasskeyEnvironment | null,
  credentials: PasskeyCredentialsContainer | undefined,
  publicKeyCredential: PasskeyCredentialInterface | undefined,
): PasskeyCeremonies {
  const browser =
    environment === null || credentials === undefined || publicKeyCredential === undefined
      ? null
      : { environment, credentials, publicKeyCredential };
  return {
    supported: browser !== null,
    async offersEnrollment() {
      if (browser === null) return false;
      // No UV check here: the platform UV capability is false where a phone through
      // hybrid transport still verifies the user. The bound get() checks the UV flag.
      const capabilities = await browser.publicKeyCredential
        .getClientCapabilities?.()
        .catch(() => undefined);
      return capabilities?.["extension:prf"] !== false;
    },
    async create({ userName, excludeCredentialIds }) {
      if (browser === null) throw new PasskeyCeremonyError("not-supported");
      const credential = await ceremony(() =>
        browser.credentials.create({
          publicKey: {
            rp: { id: browser.environment.rpId, name: "bitCaster" },
            user: { id: randomBytes(USER_ID_BYTES), name: userName, displayName: userName },
            // The app verifies no signature, so the challenge only has to be fresh.
            challenge: randomBytes(CHALLENGE_BYTES),
            pubKeyCredParams: PUBLIC_KEY_ALGORITHMS.map((alg) => ({ type: "public-key", alg })),
            authenticatorSelection: {
              residentKey: "required",
              requireResidentKey: true,
              userVerification: "required",
            },
            excludeCredentials: excludeCredentialIds.map(descriptor),
            attestation: "none",
            // Enable the PRF only. The keys come from the bound get(), so create() asks for no output.
            extensions: { prf: {} },
          },
        }),
      );
      const credentialId = copyBytes(credential.rawId);
      if (credentialId === null) throw new PasskeyCeremonyError("other");
      return { credentialId };
    },
    async get({ credentialId: boundId }) {
      if (browser === null) throw new PasskeyCeremonyError("not-supported");
      const credential = await ceremony(() =>
        browser.credentials.get({
          publicKey: {
            rpId: browser.environment.rpId,
            challenge: randomBytes(CHALLENGE_BYTES),
            userVerification: "required",
            // A restore names no credential, so the provider offers each passkey of the RP ID.
            ...(boundId === null ? {} : { allowCredentials: [descriptor(boundId)] }),
            // The PRF input is public and fixed, so a restore uses eval with no credential id.
            extensions: {
              prf: {
                eval: { first: new Uint8Array(passkeyVaultPrfInput(browser.environment.realm)) },
              },
            },
          },
        }),
      );
      return verifiedAssertion(credential, boundId);
    },
  };
}

async function ceremony(run: () => Promise<Credential | null>): Promise<PublicKeyCredential> {
  let credential: Credential | null;
  try {
    credential = await run();
  } catch (error) {
    throw new PasskeyCeremonyError(browserFailure(error), error);
  }
  if (credential?.type !== "public-key") throw new PasskeyCeremonyError("other");
  return credential as PublicKeyCredential;
}

/** The DOMException names of the WebAuthn ceremonies. */
function browserFailure(error: unknown): PasskeyCeremonyFailure {
  const name = typeof error === "object" && error !== null && "name" in error ? error.name : null;
  switch (name) {
    // The browser gives NotAllowedError for a cancel and a timeout alike.
    case "NotAllowedError":
    case "AbortError":
      return "cancelled";
    case "NotSupportedError":
      return "not-supported";
    default:
      return "other";
  }
}

function verifiedAssertion(
  credential: PublicKeyCredential,
  boundId: Uint8Array | null,
): PasskeyAssertion {
  const first = credential.getClientExtensionResults().prf?.results?.first;
  try {
    return checkedAssertion(credential, boundId, first);
  } finally {
    // The copy is the only PRF output that leaves the adapter, also after a refusal.
    zeroBytes(first);
  }
}

function checkedAssertion(
  credential: PublicKeyCredential,
  boundId: Uint8Array | null,
  first: BufferSource | undefined,
): PasskeyAssertion {
  const credentialId = copyBytes(credential.rawId);
  const response = credential.response as AuthenticatorAssertionResponse;
  const authenticatorData = copyBytes(response.authenticatorData);
  if (
    credentialId === null ||
    authenticatorData === null ||
    authenticatorData.length < AUTHENTICATOR_DATA_MIN_BYTES ||
    (boundId !== null && !equalBytes(credentialId, boundId))
  ) {
    throw new PasskeyCeremonyError("other");
  }
  // ADR-055: refuse an assertion without the UV flag before a key exists.
  if ((authenticatorData[FLAGS_OFFSET]! & USER_VERIFIED_FLAG) === 0) {
    throw new PasskeyCeremonyError("no-user-verification");
  }
  if (first === undefined) throw new PasskeyCeremonyError("no-prf");
  const prfOutput = copyBytes(first);
  if (prfOutput === null || prfOutput.length !== PRF_OUTPUT_BYTES) {
    throw new PasskeyCeremonyError("other");
  }
  return { credentialId, prfOutput };
}

function zeroBytes(value: unknown): void {
  if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0);
  else if (ArrayBuffer.isView(value)) {
    new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(0);
  }
}

function descriptor(id: Uint8Array): PublicKeyCredentialDescriptor {
  return { type: "public-key", id: new Uint8Array(id) };
}

function randomBytes(length: number): Uint8Array<ArrayBuffer> {
  return crypto.getRandomValues(new Uint8Array(length));
}

function copyBytes(value: unknown): Uint8Array | null {
  if (value instanceof ArrayBuffer) return new Uint8Array(value.slice(0));
  if (ArrayBuffer.isView(value)) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength).slice();
  }
  return null;
}
