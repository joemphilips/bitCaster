import { bytesToHex, equalBytes, hexToBytes } from "@noble/curves/utils.js";
import { mnemonicToEntropy, validateMnemonic } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import {
  derivePasskeyVaultKeys,
  type PasskeyVaultContent,
  type PasskeyVaultKeys,
} from "@bitcaster/client-sdk/passkeyVault";
import {
  createPasskeyVaultStore,
  type PasskeyVaultStore,
} from "@bitcaster/client-sdk/passkeyVaultStore";
import type { RecoveryIndexRealm } from "@bitcaster/client-sdk/recoveryIndexEngine";
import {
  refreshPasskeyList,
  usePasskeyListStore,
  type PasskeyListEntry,
  type PasskeyListOwner,
} from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { storedSeedScopeId, useWalletStore } from "@/stores/wallet";
import {
  browserPasskeyEnvironment,
  createPasskeyCeremonies,
  PasskeyCeremonyError,
  type PasskeyCeremonies,
  type PasskeyCeremonyFailure,
  type PasskeyCredentialInterface,
  type PasskeyCredentialsContainer,
  type PasskeyEnvironment,
} from "./browserPasskey";
import { resolveNsecIdentity } from "./nsecIdentity";

/**
 * "Also save with passkey", and the vault update and removal of ADR-055. The
 * PRF output and the vault keys stay inside one call and are zeroed after it.
 * A vault never changes a backup state: the written backup stays the backup
 * of record.
 */

export interface PasskeyVaultRuntime {
  readonly realm: RecoveryIndexRealm;
  readonly ceremonies: PasskeyCeremonies;
  /** The browser offers a vault passkey. The answer does not change while the page lives. */
  readonly enrollmentOffer: Promise<boolean>;
  readonly engineBaseUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly nowMs: () => number;
}

export function createPasskeyVaultRuntime(input: {
  readonly environment: PasskeyEnvironment;
  readonly credentials: PasskeyCredentialsContainer | undefined;
  readonly publicKeyCredential: PasskeyCredentialInterface | undefined;
  readonly engineBaseUrl: string;
  readonly fetchImpl: typeof fetch;
  readonly nowMs?: () => number;
}): PasskeyVaultRuntime {
  const ceremonies = createPasskeyCeremonies(
    input.environment,
    input.credentials,
    input.publicKeyCredential,
  );
  return {
    realm: input.environment.realm,
    ceremonies,
    enrollmentOffer: ceremonies.offersEnrollment().catch(() => false),
    engineBaseUrl: input.engineBaseUrl,
    fetchImpl: input.fetchImpl,
    nowMs: input.nowMs ?? Date.now,
  };
}

let browserRuntime: PasskeyVaultRuntime | null | undefined;

/** The runtime of this page, or null when the build has no realm. */
export function browserPasskeyVaultRuntime(): PasskeyVaultRuntime | null {
  if (browserRuntime === undefined) {
    const environment = browserPasskeyEnvironment();
    browserRuntime =
      environment === null
        ? null
        : createPasskeyVaultRuntime({
            environment,
            credentials: globalThis.navigator?.credentials,
            publicKeyCredential: globalThis.PublicKeyCredential,
            // A browser reads the version header only from a same-origin response.
            engineBaseUrl: globalThis.location.origin,
            fetchImpl: globalThis.fetch,
          });
  }
  return browserRuntime;
}

export type PasskeyVaultFailure =
  | PasskeyCeremonyFailure
  /** The vault holds another key or seed than this device. */
  | "other-secret"
  /** The passkey has no vault. */
  | "vault-absent"
  /** Logout, a key change, or a seed handoff came during the action. */
  | "changed"
  /** The device stores no secret for a vault. */
  | "no-secret"
  /** Another write changed the vault first. */
  | "conflict";

/** A passkey vault action failed and wrote nothing after the failure. The message holds no secret. */
export class PasskeyVaultError extends Error {
  readonly failure: PasskeyVaultFailure;

  constructor(failure: PasskeyVaultFailure, cause?: unknown) {
    super(`passkey vault action failed (${failure})`, cause === undefined ? undefined : { cause });
    this.name = "PasskeyVaultError";
    this.failure = failure;
  }
}

/** The list epoch, and the key and seed of this device, when a ceremony starts. */
interface CeremonyStart {
  readonly owner: PasskeyListOwner;
  readonly epoch: number;
}

/** Enrollment after `create()`. The Confirm click runs the verification `get()`. */
export interface PendingPasskeyEnrollment {
  readonly credentialId: Uint8Array;
  readonly label: string;
  readonly start: CeremonyStart;
}

export interface PasskeySecretPresence {
  readonly nostrKey: boolean;
  readonly seed: boolean;
}

/** The secrets that this device stores for a vault. A NIP-07 or remote signer stores no key. */
export function passkeySecretPresence(
  nsecSecret: string | null,
  mnemonic: string,
): PasskeySecretPresence {
  return {
    nostrKey: resolveNsecIdentity(nsecSecret) !== null,
    seed: recoveryEntropy(mnemonic) !== null,
  };
}

/** A listed vault is stale when it lacks a secret that this device stores. */
export function isPasskeyVaultStale(
  entry: PasskeyListEntry,
  device: PasskeySecretPresence,
): boolean {
  return (device.nostrKey && !entry.holdsNostrKey) || (device.seed && !entry.holdsSeed);
}

/**
 * Read the stored list, and drop it when it belongs to another key or seed
 * (ADR-055). A first key or seed joins the list. The app runs this at load,
 * at each change of the key or seed, and before each use of the list.
 */
export function syncPasskeyList(): void {
  refreshPasskeyList();
  const device = deviceOwner();
  const list = usePasskeyListStore.getState();
  if (device !== null && list.owner !== null && !belongsTo(list.owner, device)) list.clear();
}

/**
 * "Also save with passkey" (ADR-055). With an empty local list, this calls
 * `create()` and returns the pending enrollment. Otherwise it updates the
 * first listed vault that is stale, and returns null without `create()`.
 */
export async function alsoSaveWithPasskey(
  runtime: PasskeyVaultRuntime,
): Promise<PendingPasskeyEnrollment | null> {
  syncPasskeyList();
  const { entries } = usePasskeyListStore.getState();
  if (entries.length === 0) return addPasskey(runtime);
  const settings = useSettingsStore.getState();
  const device = passkeySecretPresence(
    settings.nostrSignerMode === "nsec" ? settings.nsecSecret : null,
    useWalletStore.getState().mnemonic,
  );
  const stale = entries.find((entry) => isPasskeyVaultStale(entry, device));
  if (stale !== undefined) await updatePasskeyVault(runtime, stale);
  return null;
}

/** Enrollment step 1: a new passkey. It gives no key and writes nothing. */
export function addPasskey(runtime: PasskeyVaultRuntime): Promise<PendingPasskeyEnrollment> {
  return vaultAction(async () => {
    const start = startCeremony();
    const device = readDeviceSecrets();
    if (device.nostrSecretKey === null && device.recoveryEntropy === null) {
      throw new PasskeyVaultError("no-secret");
    }
    const label = passkeyUserName(start.owner.publicKey);
    const { credentialId } = await runtime.ceremonies.create({
      userName: label,
      excludeCredentialIds: usePasskeyListStore
        .getState()
        .entries.map((entry) => hexToBytes(entry.credentialId)),
    });
    return { credentialId, label, start };
  });
}

/** Enrollment steps 2 to 4: the bound `get()`, a write with expected version 0, and the read-back. */
export function confirmPasskey(
  runtime: PasskeyVaultRuntime,
  pending: PendingPasskeyEnrollment,
): Promise<void> {
  return vaultAction(async () => {
    requireUnchanged(pending.start);
    await withVaultStore(runtime, pending.credentialId, (store) =>
      writeVault(
        runtime,
        store,
        { content: null, version: 0 },
        {
          credentialId: bytesToHex(pending.credentialId),
          label: pending.label,
          start: pending.start,
        },
      ),
    );
  });
}

/** Rewrite a listed vault with the current key and seed (ADR-055 "Update and removal"). */
export function updatePasskeyVault(
  runtime: PasskeyVaultRuntime,
  entry: PasskeyListEntry,
): Promise<void> {
  return vaultAction(async () => {
    const start = startCeremony();
    const listed = usePasskeyListStore.getState().entries;
    if (!listed.some(({ credentialId }) => credentialId === entry.credentialId)) {
      throw new PasskeyVaultError("changed");
    }
    await withVaultStore(runtime, hexToBytes(entry.credentialId), async (store) => {
      const stored = await store.read();
      if (stored.status === "absent") {
        // A removed vault is not written again: its passkey can be compromised.
        usePasskeyListStore.getState().remove(entry.credentialId);
        throw new PasskeyVaultError("vault-absent");
      }
      await writeVault(runtime, store, stored, {
        credentialId: entry.credentialId,
        label: entry.label,
        start,
      });
    });
  });
}

/** Delete a listed vault with its own locator key, then drop the passkey from the list. */
export function removePasskeyVault(
  runtime: PasskeyVaultRuntime,
  entry: PasskeyListEntry,
): Promise<void> {
  return vaultAction(async () => {
    await withVaultStore(runtime, hexToBytes(entry.credentialId), async (store) => {
      const stored = await store.read();
      if (stored.status === "found") {
        const removed = await store.remove(stored.version);
        if (removed.status === "conflict") throw new PasskeyVaultError("conflict");
      }
      usePasskeyListStore.getState().remove(entry.credentialId);
    });
  });
}

/** The key and seed of this device, or null while an extension key is unknown. */
function deviceOwner(): PasskeyListOwner | null {
  const settings = useSettingsStore.getState();
  const seedScopeId = storedSeedScopeId(useWalletStore.getState().mnemonic);
  const publicKey =
    settings.nostrSignerMode === "none"
      ? null
      : settings.nostrSignerMode === "nsec"
        ? (resolveNsecIdentity(settings.nsecSecret)?.publicKey ?? undefined)
        : (settings.signerPublicKey ?? undefined);
  return publicKey === undefined ? null : { publicKey, seedScopeId };
}

function belongsTo(owner: PasskeyListOwner, device: PasskeyListOwner): boolean {
  return (
    (owner.publicKey === null || owner.publicKey === device.publicKey) &&
    (owner.seedScopeId === null || owner.seedScopeId === device.seedScopeId)
  );
}

function startCeremony(): CeremonyStart {
  syncPasskeyList();
  const owner = deviceOwner();
  if (owner === null) throw new PasskeyVaultError("changed");
  return { owner, epoch: usePasskeyListStore.getState().epoch };
}

/**
 * Before a write and before listing: no tab cleared the list, and this tab
 * and the storage still hold the key and seed of the start.
 */
function requireUnchanged(start: CeremonyStart): void {
  refreshPasskeyList();
  const device = deviceOwner();
  if (
    usePasskeyListStore.getState().epoch !== start.epoch ||
    device?.publicKey !== start.owner.publicKey ||
    device.seedScopeId !== start.owner.seedScopeId ||
    !storageHolds(start.owner)
  ) {
    throw new PasskeyVaultError("changed");
  }
}

/** Another tab writes its key and seed to storage. Storage keeps no extension key. */
function storageHolds(owner: PasskeyListOwner): boolean {
  const settings = storedState(useSettingsStore.persist.getOptions().name);
  const wallet = storedState(useWalletStore.persist.getOptions().name);
  const publicKey =
    settings?.nostrSignerMode === "nsec"
      ? (resolveNsecIdentity(settings.nsecSecret as string | null)?.publicKey ?? null)
      : settings?.nostrSignerMode === "nip07"
        ? useSettingsStore.getState().nostrSignerMode === "nip07"
          ? owner.publicKey
          : undefined
        : null;
  return publicKey === owner.publicKey && storedSeedScopeId(wallet?.mnemonic) === owner.seedScopeId;
}

function storedState(name: string | undefined): Record<string, unknown> | null {
  try {
    const text = name === undefined ? null : globalThis.localStorage.getItem(name);
    const state: unknown = text === null ? null : (JSON.parse(text) as { state?: unknown }).state;
    return typeof state === "object" && state !== null ? (state as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

interface DeviceSecrets {
  readonly nostrSecretKey: Uint8Array | null;
  readonly recoveryEntropy: Uint8Array | null;
}

function readDeviceSecrets(): DeviceSecrets {
  const settings = useSettingsStore.getState();
  const identity =
    settings.nostrSignerMode === "nsec" ? resolveNsecIdentity(settings.nsecSecret) : null;
  return {
    nostrSecretKey: identity === null ? null : hexToBytes(identity.privateKeyHex),
    recoveryEntropy: recoveryEntropy(useWalletStore.getState().mnemonic),
  };
}

function recoveryEntropy(mnemonic: string): Uint8Array | null {
  const phrase = mnemonic.trim();
  return phrase !== "" && validateMnemonic(phrase, wordlist)
    ? mnemonicToEntropy(phrase, wordlist)
    : null;
}

/** ADR-055: `user.name` is "bitCaster" and a short `npub`. */
function passkeyUserName(publicKey: string | null): string {
  if (publicKey === null) return "bitCaster";
  const npub = nip19.npubEncode(publicKey);
  return `bitCaster ${npub.slice(0, 12)}…${npub.slice(-4)}`;
}

/**
 * The keys come only from a `get()` bound to the credential. Zero the PRF
 * output and the keys when the action ends, also after a failure.
 */
async function withVaultStore(
  runtime: PasskeyVaultRuntime,
  credentialId: Uint8Array,
  use: (store: PasskeyVaultStore) => Promise<void>,
): Promise<void> {
  const { prfOutput } = await runtime.ceremonies.get({ credentialId });
  let keys: PasskeyVaultKeys | null = null;
  try {
    keys = derivePasskeyVaultKeys(prfOutput, runtime.realm);
    await use(
      createPasskeyVaultStore({
        engineBaseUrl: runtime.engineBaseUrl,
        keys,
        fetchImpl: runtime.fetchImpl,
        nowMs: runtime.nowMs,
      }),
    );
  } finally {
    prfOutput.fill(0);
    keys?.kek.fill(0);
    keys?.locatorSecretKey.fill(0);
  }
}

async function writeVault(
  runtime: PasskeyVaultRuntime,
  store: PasskeyVaultStore,
  previous: { readonly content: PasskeyVaultContent | null; readonly version: number },
  listing: { readonly credentialId: string; readonly label: string; readonly start: CeremonyStart },
): Promise<void> {
  requireUnchanged(listing.start);
  const device = readDeviceSecrets();
  const nostrSecretKey = keptSecret(
    previous.content?.nostrSecretKey ?? null,
    device.nostrSecretKey,
  );
  // ADR-055: a vault key is the key of the active signer, in each signer mode.
  if (nostrSecretKey !== null && getPublicKey(nostrSecretKey) !== listing.start.owner.publicKey) {
    throw new PasskeyVaultError("other-secret");
  }
  const content: PasskeyVaultContent = {
    nostrSecretKey,
    recoveryEntropy: keptSecret(previous.content?.recoveryEntropy ?? null, device.recoveryEntropy),
    writtenAtSeconds: Math.floor(runtime.nowMs() / 1000),
  };
  if (content.nostrSecretKey === null && content.recoveryEntropy === null) {
    throw new PasskeyVaultError("no-secret");
  }
  const written = await store.write(content, previous.version);
  if (written.status !== "written") throw new PasskeyVaultError("conflict");
  // ADR-055: read the vault back and decrypt it before success.
  const check = await store.read();
  if (
    check.status !== "found" ||
    check.version !== written.version ||
    !sameSecret(check.content.nostrSecretKey, content.nostrSecretKey) ||
    !sameSecret(check.content.recoveryEntropy, content.recoveryEntropy)
  ) {
    throw new PasskeyVaultError("other");
  }
  // A changed key or seed has another list, so this passkey is not listed.
  requireUnchanged(listing.start);
  usePasskeyListStore.getState().put(
    {
      credentialId: listing.credentialId,
      label: listing.label,
      day: new Date(runtime.nowMs()).toISOString().slice(0, 10),
      holdsNostrKey: content.nostrSecretKey !== null,
      holdsSeed: content.recoveryEntropy !== null,
    },
    listing.start.owner,
  );
}

/**
 * ADR-055: an update keeps each vault secret that this device does not store,
 * and never replaces a secret of another key or seed.
 */
function keptSecret(stored: Uint8Array | null, device: Uint8Array | null): Uint8Array | null {
  if (device === null) return stored;
  if (stored !== null && !equalBytes(stored, device)) throw new PasskeyVaultError("other-secret");
  return device;
}

function sameSecret(left: Uint8Array | null, right: Uint8Array | null): boolean {
  return left === null || right === null ? left === right : equalBytes(left, right);
}

async function vaultAction<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof PasskeyVaultError) throw error;
    throw new PasskeyVaultError(
      error instanceof PasskeyCeremonyError ? error.failure : "other",
      error,
    );
  }
}
