import { equalBytes } from "@noble/curves/utils.js";
import {
  derivePasskeyAccountHandle,
  derivePasskeyWrapKeys,
  isValidPasskeyPrfOutput,
  PASSKEY_CREDENTIAL_ID_BYTES_MAX,
  passkeyPrfInput,
  passkeySnapshotPrfInput,
  PasskeyVaultFormatError,
  type PasskeySnapshotSecrets,
  type PasskeyWrapKeys,
} from "@bitcaster/client-sdk/passkeyVault";
import {
  RECOVERY_INDEX_REALMS,
  RecoveryIndexEngineError,
  type RecoveryIndexEngineErrorKind,
  type RecoveryIndexRealm,
} from "@bitcaster/client-sdk/recoveryIndexEngine";
import { browserRecoveryIndexRealm } from "./browserRecoveryIndex";

/**
 * The WebAuthn adapter of the ADR-058 passkey backup: the RP ID of the build,
 * the ceremonies, the failure kinds and codes, the console line, and the
 * Signal API call. The snapshot caller clears the returned PRF output after
 * key derivation. The browser's original buffer is cleared here.
 */

/** The RP ID of each realm (ADR-058 decision 3). */
const PASSKEY_RP_IDS = {
  [RECOVERY_INDEX_REALMS.local]: "localhost",
  [RECOVERY_INDEX_REALMS.staging]: "frontend-bitcaster-staging.azurewebsites.net",
  [RECOVERY_INDEX_REALMS.production]: "bitcaster.market",
} as const satisfies Record<RecoveryIndexRealm, string>;

const CHALLENGE_BYTES = 32;
/** The flags byte follows the 32-byte RP ID hash. The sign count follows it. */
const FLAGS_OFFSET = 32;
const AUTHENTICATOR_DATA_MIN_BYTES = 37;
const USER_VERIFIED_FLAG = 0x04;
const BACKUP_ELIGIBLE_FLAG = 0x08;
/** ES256 and RS256. The app verifies no signature, so each algorithm of a provider serves. */
const PUBLIC_KEY_ALGORITHMS = [-7, -257];
/** A browser error name goes into a code only when it has this form. */
const SAFE_ERROR_NAME = /^[A-Za-z][A-Za-z0-9]{0,63}$/;

/** The failure kinds of ADR-058 decision 8. Each failure has exactly one. */
export const PASSKEY_FAILURE_KINDS = [
  "closed",
  "already-saved",
  "not-supported",
  "no-prf",
  "no-uv",
  "other-credential",
  "configuration",
  "provider-error",
  "changed",
  "no-secret",
  "other-secret",
  "full",
  "no-backup",
  "vault-unavailable",
  "device-secret",
  "conflict",
  "limit",
  "clock",
  "unauthenticated",
  "network",
  "engine",
  "internal",
] as const;
export type PasskeyFailureKind = (typeof PASSKEY_FAILURE_KINDS)[number];

/** The step names of the failure codes. */
export type PasskeyStep = "create" | "confirm" | "grow" | "restore" | "remove" | "discard";

/** The kinds that a ceremony gives. */
export type PasskeyCeremonyFailureKind = Extract<
  PasskeyFailureKind,
  | "closed"
  | "already-saved"
  | "not-supported"
  | "no-prf"
  | "no-uv"
  | "other-credential"
  | "configuration"
  | "provider-error"
>;

/** The kinds that an action finds on the device or in the store result. */
export type PasskeyActionFailureKind = Extract<
  PasskeyFailureKind,
  | "changed"
  | "no-secret"
  | "other-secret"
  | "full"
  | "no-backup"
  | "vault-unavailable"
  | "device-secret"
  | "conflict"
>;

/** A ceremony failed. It holds no PRF output, key, or browser message. */
export class PasskeyCeremonyError extends Error {
  readonly kind: PasskeyCeremonyFailureKind;
  /** The name of the browser error, when it has a safe form. */
  readonly errorName: string | null;

  constructor(kind: PasskeyCeremonyFailureKind, errorName: string | null = null) {
    super(`passkey ceremony failed (${kind})`);
    this.name = "PasskeyCeremonyError";
    this.kind = kind;
    this.errorName = errorName;
  }
}

/** An action found a failure of its own. It holds no secret. */
export class PasskeyActionError extends Error {
  readonly kind: PasskeyActionFailureKind;

  constructor(kind: PasskeyActionFailureKind) {
    super(`passkey action failed (${kind})`);
    this.name = "PasskeyActionError";
    this.kind = kind;
  }
}

export interface PasskeyFailure {
  readonly step: PasskeyStep;
  readonly kind: PasskeyFailureKind;
  /** `PK-<step>-<kind>[-<browser error name>]`. */
  readonly code: string;
  /** The engine `Retry-After` of a `limit`, or null. */
  readonly retryAfterMs: number | null;
}

/** The failure of one action step. Any throw that this list does not name is `internal`. */
export function passkeyFailure(step: PasskeyStep, error: unknown): PasskeyFailure {
  if (error instanceof PasskeyCeremonyError) return failure(step, error.kind, error.errorName);
  if (error instanceof PasskeyActionError) return failure(step, error.kind);
  if (error instanceof RecoveryIndexEngineError) {
    const kind = storeFailureKind(error.kind);
    return failure(step, kind, null, kind === "limit" ? error.retryAfterMs : null);
  }
  // At a restore, a wrap or a vault that does not open is no backup of this passkey.
  if (error instanceof PasskeyVaultFormatError && step === "restore") {
    return failure(step, "no-backup");
  }
  return failure(step, "internal");
}

/**
 * Classify a failure, and write the one console line of ADR-058 decision 8.
 * The line holds the code only. Nothing sends it to a server.
 */
export function reportPasskeyFailure(step: PasskeyStep, error: unknown): PasskeyFailure {
  const result = passkeyFailure(step, error);
  console.warn("passkey action failed", result.code);
  return result;
}

/** A closed prompt is a notice, not an error. A save with no secret shows no button. */
export function passkeyFailureStyle(kind: PasskeyFailureKind): "notice" | "hidden" | "error" {
  switch (kind) {
    case "closed":
      return "notice";
    case "no-secret":
      return "hidden";
    case "already-saved":
    case "not-supported":
    case "no-prf":
    case "no-uv":
    case "other-credential":
    case "configuration":
    case "provider-error":
    case "changed":
    case "other-secret":
    case "full":
    case "no-backup":
    case "vault-unavailable":
    case "device-secret":
    case "conflict":
    case "limit":
    case "clock":
    case "unauthenticated":
    case "network":
    case "engine":
    case "internal":
      return "error";
    default:
      return assertNever(kind);
  }
}

function failure(
  step: PasskeyStep,
  kind: PasskeyFailureKind,
  errorName: string | null = null,
  retryAfterMs: number | null = null,
): PasskeyFailure {
  const suffix = errorName === null ? "" : `-${errorName}`;
  return { step, kind, code: `PK-${step}-${kind}${suffix}`, retryAfterMs };
}

function storeFailureKind(kind: RecoveryIndexEngineErrorKind): PasskeyFailureKind {
  switch (kind) {
    case "limited":
      return "limit";
    case "clock":
      return "clock";
    case "unauthenticated":
      return "unauthenticated";
    case "network":
      return "network";
    case "unavailable":
    case "refused":
    case "invalid-response":
      return "engine";
    default:
      return assertNever(kind);
  }
}

export interface PasskeyEnvironment {
  readonly realm: RecoveryIndexRealm;
  readonly rpId: string;
}

/** The realm and the RP ID of this build, or null when the build has no realm. */
export function browserPasskeyEnvironment(
  env: { readonly VITE_RECOVERY_INDEX_REALM?: string; readonly DEV?: boolean } = import.meta.env,
): PasskeyEnvironment | null {
  const realm = browserRecoveryIndexRealm(env);
  return realm === null ? null : { realm, rpId: PASSKEY_RP_IDS[realm] };
}

/** The part of `navigator.credentials` that the adapter uses. */
export interface PasskeyCredentialsContainer {
  create(options: CredentialCreationOptions): Promise<Credential | null>;
  get(options: CredentialRequestOptions): Promise<Credential | null>;
}

/** The static members of `PublicKeyCredential` that the adapter uses. */
export interface PasskeyCredentialInterface {
  getClientCapabilities?(): Promise<Record<string, boolean>>;
  signalUnknownCredential?(options: {
    readonly rpId: string;
    readonly credentialId: string;
  }): Promise<void>;
}

export interface PasskeyAssertion {
  readonly credentialId: Uint8Array;
  /** The WebAuthn BE flag. A passkey with BE 0 works only on its device. */
  readonly backupEligible: boolean;
  /** The wrap keys of the PRF output in the realm. Zero them after the action. */
  readonly wrapKeys: PasskeyWrapKeys;
}

interface PasskeyRegistration {
  readonly userName: string;
  readonly excludeCredentialIds: readonly Uint8Array[];
}

interface PasskeyProvider {
  /** False when this build has no RP ID or the browser has no WebAuthn API. */
  readonly supported: boolean;
  /**
   * False when the ceremonies are not supported or the browser reports no
   * PRF. An unknown capability gives true until a ceremony checks the result.
   */
  offersPasskeys(): Promise<boolean>;
  /** Tell the provider that the passkey opens no backup, where the browser can. It never fails. */
  signalUnknown(credentialId: Uint8Array): Promise<void>;
}

export interface PasskeySnapshotRegistration {
  readonly credentialId: Uint8Array;
  readonly backupEligible: boolean;
  /** Null requires a separate user action for a credential-bound get(). */
  readonly prfOutput: Uint8Array | null;
}

export interface PasskeySnapshotAssertion extends PasskeySnapshotRegistration {
  readonly prfOutput: Uint8Array;
}

export interface PasskeySnapshotCeremonies extends PasskeyProvider {
  create(
    input: PasskeyRegistration & { readonly secrets: PasskeySnapshotSecrets },
  ): Promise<PasskeySnapshotRegistration>;
  /** Pass null for discoverable restore, or the exact credential ID for setup and removal. */
  get(input: { readonly credentialId: Uint8Array | null }): Promise<PasskeySnapshotAssertion>;
}

export function createPasskeySnapshotCeremonies(
  environment: PasskeyEnvironment | null,
  credentials: PasskeyCredentialsContainer | undefined,
  publicKeyCredential: PasskeyCredentialInterface | undefined,
): PasskeySnapshotCeremonies {
  const browser = webAuthnCeremonies(
    environment,
    credentials,
    publicKeyCredential,
    passkeySnapshotPrfInput,
  );
  return {
    ...browser,
    async create(input) {
      if (!environment) throw new PasskeyCeremonyError("not-supported");
      const userId = derivePasskeyAccountHandle(input.secrets, environment.realm);
      const credential = await browser.create(input, userId);
      return verifiedResponse(credential, "create", null);
    },
  };
}

/** Existing wrap callers keep their own PRF domain until the app flow changes. */
export interface PasskeyCeremonies extends PasskeyProvider {
  create(input: PasskeyRegistration): Promise<{ readonly credentialId: Uint8Array }>;
  get(input: { readonly credentialId: Uint8Array | null }): Promise<PasskeyAssertion>;
}

export function createPasskeyCeremonies(
  environment: PasskeyEnvironment | null,
  credentials: PasskeyCredentialsContainer | undefined,
  publicKeyCredential: PasskeyCredentialInterface | undefined,
): PasskeyCeremonies {
  const browser = webAuthnCeremonies(
    environment,
    credentials,
    publicKeyCredential,
    passkeyPrfInput,
  );
  return {
    ...browser,
    async create(input) {
      const credential = await browser.create(input, null);
      const credentialId = copyBytes(credential.rawId);
      if (credentialId === null) throw new PasskeyCeremonyError("provider-error");
      return { credentialId };
    },
    async get(input) {
      const { credentialId, backupEligible, prfOutput } = await browser.get(input);
      try {
        return {
          credentialId,
          backupEligible,
          wrapKeys: derivePasskeyWrapKeys(prfOutput, environment!.realm),
        };
      } finally {
        prfOutput.fill(0);
      }
    },
  };
}

function webAuthnCeremonies(
  environment: PasskeyEnvironment | null,
  credentials: PasskeyCredentialsContainer | undefined,
  publicKeyCredential: PasskeyCredentialInterface | undefined,
  prfInput: (realm: string) => Uint8Array,
) {
  const browser =
    environment === null || credentials === undefined || publicKeyCredential === undefined
      ? null
      : { environment, credentials, publicKeyCredential };
  // ADR-058 decision 7: each ceremony call runs before the first await, in the task of the click.
  return {
    supported: browser !== null,
    async offersPasskeys() {
      if (browser === null) return false;
      let capabilities: Record<string, boolean> | undefined;
      try {
        capabilities = await browser.publicKeyCredential.getClientCapabilities?.();
      } catch {
        capabilities = undefined;
      }
      return capabilities?.["extension:prf"] !== false;
    },
    create({ userName, excludeCredentialIds }: PasskeyRegistration, userId: Uint8Array | null) {
      if (browser === null) throw new PasskeyCeremonyError("not-supported");
      return ceremony("create", () =>
        browser.credentials.create({
          publicKey: {
            rp: { id: browser.environment.rpId, name: "bitCaster" },
            user: {
              id: userId === null ? randomBytes(16) : new Uint8Array(userId),
              name: userName,
              displayName: userName,
            },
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
            extensions:
              userId === null ? { prf: {} } : prfEvaluation(prfInput(browser.environment.realm)),
          },
        }),
      );
    },
    async get({ credentialId: boundId }: { readonly credentialId: Uint8Array | null }) {
      if (browser === null) throw new PasskeyCeremonyError("not-supported");
      const { realm, rpId } = browser.environment;
      const credential = await ceremony("get", () =>
        browser.credentials.get({
          publicKey: {
            rpId,
            challenge: randomBytes(CHALLENGE_BYTES),
            userVerification: "required",
            // A restore names no passkey, so the provider offers each passkey of the RP ID.
            ...(boundId === null ? {} : { allowCredentials: [descriptor(boundId)] }),
            // The PRF input is public and fixed (ADR-058 Q15d), so a restore needs no credential id.
            extensions: prfEvaluation(prfInput(realm)),
          },
        }),
      );
      const result = verifiedResponse(credential, "get", boundId);
      if (result.prfOutput === null) throw new PasskeyCeremonyError("no-prf");
      return { ...result, prfOutput: result.prfOutput };
    },
    async signalUnknown(credentialId: Uint8Array) {
      if (browser === null) return;
      try {
        await browser.publicKeyCredential.signalUnknownCredential?.({
          rpId: browser.environment.rpId,
          credentialId: base64Url(credentialId),
        });
      } catch {
        // The signal is a hint to the provider. Its failure changes nothing.
      }
    },
  };
}

/** Zero the keys of one assertion after the action. */
export function zeroPasskeyWrapKeys(keys: PasskeyWrapKeys): void {
  keys.wrappingKey.fill(0);
  keys.locatorSecretKey.fill(0);
}

async function ceremony(
  name: "create" | "get",
  run: () => Promise<Credential | null>,
): Promise<PublicKeyCredential> {
  let credential: Credential | null;
  try {
    credential = await run();
  } catch (error) {
    throw browserFailure(name, error);
  }
  if (credential?.type !== "public-key") throw new PasskeyCeremonyError("provider-error");
  return credential as PublicKeyCredential;
}

/** The kind of a browser or provider refusal of one ceremony (ADR-058 failure table). */
function browserFailure(name: "create" | "get", error: unknown): PasskeyCeremonyError {
  // One read: a getter can give a safe name to a check and other text to a later read.
  const value: unknown =
    typeof error === "object" && error !== null && "name" in error ? error.name : undefined;
  const errorName = typeof value === "string" && SAFE_ERROR_NAME.test(value) ? value : null;
  return new PasskeyCeremonyError(browserFailureKind(name, errorName), errorName);
}

function browserFailureKind(
  name: "create" | "get",
  errorName: string | null,
): PasskeyCeremonyFailureKind {
  switch (errorName) {
    // A browser gives NotAllowedError for a cancel, a timeout, and no passkey alike.
    case "NotAllowedError":
    case "AbortError":
      return "closed";
    case "InvalidStateError":
      // WebAuthn L3 §6.3.2: at create(), the provider holds an excluded passkey.
      switch (name) {
        case "create":
          return "already-saved";
        case "get":
          return "provider-error";
        default:
          return assertNever(name);
      }
    case "NotSupportedError":
    case "ConstraintError":
      return "not-supported";
    case "SecurityError":
      return "configuration";
    default:
      return "provider-error";
  }
}

function prfEvaluation(input: Uint8Array): AuthenticationExtensionsClientInputs {
  return { prf: { eval: { first: new Uint8Array(input) } } };
}

function verifiedResponse(
  credential: PublicKeyCredential,
  ceremony: "create" | "get",
  boundId: Uint8Array | null,
): PasskeySnapshotRegistration {
  const results = credential.getClientExtensionResults().prf?.results;
  const first = results?.first;
  try {
    const response = credential.response;
    const data =
      ceremony === "create"
        ? (response as AuthenticatorAttestationResponse)?.getAuthenticatorData?.()
        : (response as AuthenticatorAssertionResponse)?.authenticatorData;
    const credentialId = copyBytes(credential.rawId);
    const authenticatorData = copyBytes(data);
    if (
      !credentialId?.length ||
      credentialId.length > PASSKEY_CREDENTIAL_ID_BYTES_MAX ||
      !authenticatorData ||
      authenticatorData.length < AUTHENTICATOR_DATA_MIN_BYTES
    ) {
      throw new PasskeyCeremonyError("provider-error");
    }
    if (boundId !== null && !equalBytes(credentialId, boundId)) {
      throw new PasskeyCeremonyError("other-credential");
    }
    const flags = authenticatorData[FLAGS_OFFSET]!;
    if ((flags & USER_VERIFIED_FLAG) === 0) throw new PasskeyCeremonyError("no-uv");
    const backupEligible = (flags & BACKUP_ELIGIBLE_FLAG) !== 0;
    if (results === undefined) return { credentialId, backupEligible, prfOutput: null };
    const prfOutput = copyBytes(first);
    if (prfOutput === null || !isValidPasskeyPrfOutput(prfOutput)) {
      prfOutput?.fill(0);
      throw new PasskeyCeremonyError("no-prf");
    }
    return { credentialId, backupEligible, prfOutput };
  } finally {
    // The browser buffer of the PRF output is zeroed after a success and a refusal alike.
    zeroBytes(first);
    zeroBytes(results?.second);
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

function zeroBytes(value: unknown): void {
  if (value instanceof ArrayBuffer) new Uint8Array(value).fill(0);
  else if (ArrayBuffer.isView(value)) {
    new Uint8Array(value.buffer, value.byteOffset, value.byteLength).fill(0);
  }
}

/** The base64url form without padding, which the Signal API takes for a credential id. */
function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function assertNever(value: never): never {
  throw new Error(`unhandled passkey value: ${String(value)}`);
}
