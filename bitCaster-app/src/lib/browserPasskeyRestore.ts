import { bytesToHex, hexToBytes } from "@noble/curves/utils.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { entropyToMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import { deriveDurableCustodyWalletId } from "@bitcaster/client-sdk/durableCustody";
import {
  derivePasskeyVaultKeys,
  PasskeyVaultFormatError,
  type PasskeyVaultContent,
} from "@bitcaster/client-sdk/passkeyVault";
import { PasskeyVaultStore, PasskeyWrapStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import { useSettingsStore } from "@/stores/settings";
import { enterPasskeySeed, useWalletStore } from "@/stores/wallet";
import {
  PasskeyActionError,
  PasskeyCeremonyError,
  zeroPasskeyWrapKeys,
  type PasskeyAssertion,
} from "./browserPasskey";
import {
  readPasskeyRecord,
  writePasskeyRecord,
  type PasskeyRecordEntry,
  type PasskeyVaultRecord,
} from "./browserPasskeyRecord";
import { browserPasskeyRuntime, type PasskeyRuntime } from "./browserPasskeyRuntime";
import {
  bound,
  passkeyDeviceSecrets,
  passkeyShownSecrets,
  requireShown,
  type PasskeyShownSecrets,
} from "./browserPasskeyVault";
import {
  commitRestoredNostrKey,
  currentExtensionPublicKey,
  installRestoredNostrKey,
} from "./identityOps";
import type { NostrIdentityAttempt } from "./nostrIdentityAttempt";
import { resolveNsecIdentity } from "./nsecIdentity";
import { withSecretWriterLock } from "./secretWriterLock";

/**
 * "Restore with passkey" of ADR-058 decision 7 and ADR-017. The click runs a
 * `get()` with no credential list, and the app reads the wrap document, then
 * the vault document, before any lock. The user confirms a preview. Then the
 * restore rule runs under the secret writer lock with local writes only:
 * each vault secret is absent on this device or equal to it. A restore
 * creates no identity, replaces no secret, and writes no document.
 */

/** What the vault holds, for the preview. It holds no secret. */
export interface PasskeyRestoreView {
  /** The public key of the Nostr key in the vault, or null. */
  readonly publicKey: string | null;
  /** The wallet id of the seed in the vault, or null. */
  readonly walletId: string | null;
  readonly writtenAtSeconds: number;
  /** The restore stores the Nostr key of the vault on this device: the ADR-050 warning applies. */
  readonly restoresNostrKey: boolean;
}

interface RestoreSecrets {
  readonly vaultKey: Uint8Array;
  readonly nostrSecretKey: Uint8Array | null;
  readonly recoveryEntropy: Uint8Array | null;
}

/**
 * The plan of the restore rule. The key is absent only with no active signer
 * and no stored key. An active NIP-07 signer stays, and the confirmation asks
 * it for its key.
 */
interface RestorePlan {
  readonly restoresKey: boolean;
  readonly restoresSeed: boolean;
  readonly asksExtension: boolean;
}

/** One restore, from its preview to its confirmation. */
interface RestoreState {
  /** The secrets of this device that the user saw at the preview. */
  readonly shown: PasskeyShownSecrets;
  readonly deviceRecordId: string;
  readonly plan: RestorePlan;
  /** The store version of the vault read. */
  readonly version: number;
  readonly passkeys: readonly PasskeyRecordEntry[];
  readonly secrets: RestoreSecrets;
}

/**
 * One restore between its preview and its confirmation. Only the view is
 * public. `discard` zeroes the secrets, and one confirmation takes them.
 */
export class PendingPasskeyRestore {
  readonly view: PasskeyRestoreView;
  #state: RestoreState | null;

  constructor(view: PasskeyRestoreView, state: RestoreState) {
    this.view = view;
    this.#state = state;
  }

  /** Zero the secrets of a preview that the user left. */
  discard(): void {
    if (this.#state !== null) zeroSecrets(this.#state.secrets);
    this.#state = null;
  }

  /** Give the restore to one confirmation, which zeroes its secrets. A left preview restores nothing. */
  take(): RestoreState {
    const state = this.#state;
    if (state === null) throw new PasskeyActionError("changed");
    this.#state = null;
    return state;
  }
}

/**
 * Restore steps 1 and 2: the `get()` with no credential list in the click
 * task, the wrap read, and the vault read. No wrap, or a wrap that does not
 * open, gives `no-backup`. After the wrap opened, a vault that is absent, a
 * tombstone, or does not open gives `vault-unavailable`. A device secret that
 * differs gives `device-secret`. The read writes nothing.
 */
export function readPasskeyRestore(): Promise<PendingPasskeyRestore> {
  try {
    const runtime = browserPasskeyRuntime();
    if (runtime === null) throw new PasskeyCeremonyError("not-supported");
    const shown = passkeyShownSecrets();
    const signerPublicKey = useSettingsStore.getState().signerPublicKey;
    // ADR-058 decision 7: no await before the ceremony, so that it runs in the click task.
    const asserted = runtime.ceremonies.get({ credentialId: null });
    return openRestore(runtime, asserted, shown, signerPublicKey);
  } catch (error) {
    return Promise.reject(error);
  }
}

/**
 * Restore step 3, after the user confirms. A NIP-07 signer gives its key
 * before the lock. Under the lock, the stored secrets must still be the
 * secrets of the preview. Then the key, the seed, and the device record are
 * written with no await between them. The signer installs after the lock.
 */
export async function applyPasskeyRestore(
  pending: PendingPasskeyRestore,
  signal?: AbortSignal,
): Promise<void> {
  const { view } = pending;
  const restore = pending.take();
  try {
    const extensionKey = restore.plan.asksExtension ? await askExtensionKey(signal) : null;
    if (signal?.aborted) throw new PasskeyActionError("changed");
    const committed = await withSecretWriterLock(() => commitRestore(view, restore, extensionKey));
    // The signer of a stored key installs also when a later write failed.
    if (committed.key !== null) {
      await installRestoredNostrKey(committed.key.nsec, committed.key.attempt);
    }
    if (committed.failure !== null) throw committed.failure.error;
    // Register the default mint, as after a typed phrase. A mint can answer slowly, so this runs after the lock.
    if (committed.seed) await useWalletStore.getState().ensureImplicitWallet();
  } finally {
    zeroSecrets(restore.secrets);
  }
}

/** Bind the preview to the device vault key, version and pending enrollment without retaining the key. */
function deviceRecordId(record: ReturnType<typeof readPasskeyRecord>): string {
  const bytes = new TextEncoder().encode(JSON.stringify(record));
  try {
    return bytesToHex(sha256(bytes));
  } finally {
    bytes.fill(0);
  }
}

/** A preview must never put a candidate phrase or seed in the active wallet cache. */
function previewWalletId(mnemonic: string): string {
  const seed = mnemonicToSeedSync(mnemonic);
  try {
    return deriveDurableCustodyWalletId(seed);
  } finally {
    seed.fill(0);
  }
}

async function openRestore(
  runtime: PasskeyRuntime,
  asserted: Promise<PasskeyAssertion>,
  shown: PasskeyShownSecrets,
  signerPublicKey: string | null,
): Promise<PendingPasskeyRestore> {
  const recordId = deviceRecordId(readPasskeyRecord());
  const assertion = await asserted;
  let vaultKey: Uint8Array;
  try {
    const wrap = await new PasskeyWrapStore({ ...runtime.store, keys: assertion.wrapKeys }).read();
    if (wrap.status === "absent") throw new PasskeyActionError("no-backup");
    vaultKey = wrap.vaultKey;
  } finally {
    zeroPasskeyWrapKeys(assertion.wrapKeys);
  }
  let content: PasskeyVaultContent | null = null;
  try {
    const read = await readVault(runtime, vaultKey);
    content = read.content;
    const secrets: RestoreSecrets = {
      vaultKey,
      nostrSecretKey: content.nostrSecretKey,
      recoveryEntropy: content.recoveryEntropy,
    };
    const publicKey = secrets.nostrSecretKey === null ? null : getPublicKey(secrets.nostrSecretKey);
    const mnemonic = vaultMnemonic(secrets);
    const plan = restorePlan(shown, { publicKey, mnemonic }, signerPublicKey);
    const view: PasskeyRestoreView = {
      publicKey,
      walletId: mnemonic === null ? null : previewWalletId(mnemonic),
      writtenAtSeconds: content.writtenAtSeconds,
      restoresNostrKey: plan.restoresKey,
    };
    return new PendingPasskeyRestore(view, {
      shown,
      deviceRecordId: recordId,
      plan,
      version: read.version,
      passkeys: content.passkeys.map((entry) => ({
        credentialId: bytesToHex(entry.credentialId),
        label: entry.label,
        day: entry.day,
        backupEligible: entry.backupEligible,
      })),
      secrets,
    });
  } catch (error) {
    vaultKey.fill(0);
    content?.nostrSecretKey?.fill(0);
    content?.recoveryEntropy?.fill(0);
    throw error;
  }
}

async function readVault(
  runtime: PasskeyRuntime,
  vaultKey: Uint8Array,
): Promise<{ readonly version: number; readonly content: PasskeyVaultContent }> {
  const keys = derivePasskeyVaultKeys(vaultKey, runtime.realm);
  try {
    // A restore never writes the vault, so the store state only names a vault that a write made.
    const store = new PasskeyVaultStore({ ...runtime.store, keys, vault: "written" });
    let read: Awaited<ReturnType<PasskeyVaultStore["read"]>>;
    // The wrap opened, so a backup existed. A vault that is absent or does not open needs the written phrase and key.
    try {
      read = await store.read();
    } catch (error) {
      if (error instanceof PasskeyVaultFormatError) {
        throw new PasskeyActionError("vault-unavailable");
      }
      throw error;
    }
    if (read.status === "absent") throw new PasskeyActionError("vault-unavailable");
    return read;
  } finally {
    keys.encryptionKey.fill(0);
    keys.locatorSecretKey.fill(0);
  }
}

/**
 * ADR-017 restore rule: each vault secret is absent on this device or equal
 * to it, or the whole restore refuses with `device-secret`. `extensionKey` is
 * the key of an active NIP-07 signer, or null while it is not known.
 */
function restorePlan(
  shown: PasskeyShownSecrets,
  vault: { readonly publicKey: string | null; readonly mnemonic: string | null },
  extensionKey: string | null,
): RestorePlan {
  let restoresKey = false;
  let asksExtension = false;
  if (vault.publicKey !== null) {
    switch (shown.nostrSignerMode) {
      case "none":
        if (shown.nsecSecret !== null) throw new PasskeyActionError("device-secret");
        restoresKey = true;
        break;
      case "nsec":
        if (resolveNsecIdentity(shown.nsecSecret)?.publicKey !== vault.publicKey) {
          throw new PasskeyActionError("device-secret");
        }
        break;
      case "nip07":
        if (extensionKey !== null && extensionKey !== vault.publicKey) {
          throw new PasskeyActionError("device-secret");
        }
        asksExtension = true;
        break;
      default:
        throw new PasskeyActionError("device-secret");
    }
  }
  let restoresSeed = false;
  if (vault.mnemonic !== null) {
    const words = shown.mnemonic.trim().split(/\s+/).filter(Boolean).join(" ");
    if (words === "") restoresSeed = true;
    else if (words !== vault.mnemonic) throw new PasskeyActionError("device-secret");
  }
  return { restoresKey, restoresSeed, asksExtension };
}

/** The key of the NIP-07 signer at the confirmation. The restore rule compares it with the vault key. */
async function askExtensionKey(signal?: AbortSignal): Promise<string> {
  if (signal?.aborted) throw new PasskeyActionError("changed");
  let stop!: () => void;
  const stopped = new Promise<null>((resolve) => (stop = () => resolve(null)));
  const timer = setTimeout(stop, 10_000);
  signal?.addEventListener("abort", stop);
  try {
    const publicKey = await Promise.race([currentExtensionPublicKey(), stopped]);
    if (publicKey === null) throw new PasskeyActionError("changed");
    return publicKey;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", stop);
  }
}

interface CommittedRestore {
  readonly key: { readonly nsec: string; readonly attempt: NostrIdentityAttempt } | null;
  readonly seed: boolean;
  /** A failure after the key write. The signer install finishes before the failure shows. */
  readonly failure: { readonly error: unknown } | null;
}

/** The checks and the writes of a restore. The caller holds the secret writer lock. */
async function commitRestore(
  view: PasskeyRestoreView,
  restore: RestoreState,
  extensionKey: string | null,
): Promise<CommittedRestore> {
  // Another tab can have written a secret after the preview. Then this tab loads it, and the restore writes nothing.
  await requireShown(restore.shown);
  // No await from here to the last write: no other writer of this tab runs between the checks and the writes.
  const record = readPasskeyRecord();
  if (
    deviceRecordId(record) !== restore.deviceRecordId ||
    (record.vault !== null &&
      record.vault.version > restore.version &&
      record.vault.key === bytesToHex(restore.secrets.vaultKey))
  ) {
    throw new PasskeyActionError("changed");
  }
  const mnemonic = vaultMnemonic(restore.secrets);
  const plan = restorePlan(
    passkeyShownSecrets(),
    { publicKey: view.publicKey, mnemonic },
    extensionKey,
  );
  if (
    plan.restoresKey !== restore.plan.restoresKey ||
    plan.restoresSeed !== restore.plan.restoresSeed
  ) {
    throw new PasskeyActionError("changed");
  }
  let key: CommittedRestore["key"] = null;
  if (plan.restoresKey) {
    const nsec = nip19.nsecEncode(restore.secrets.nostrSecretKey!);
    key = { nsec, attempt: commitRestoredNostrKey(nsec, view.publicKey!) };
  }
  let seed = false;
  try {
    if (plan.restoresSeed) {
      enterPasskeySeed(mnemonic!);
      seed = true;
    }
    recordRestoredVault(view, restore);
  } catch (error) {
    if (key === null) throw error;
    return { key, seed, failure: { error } };
  }
  return { key, seed, failure: null };
}

/**
 * The device record after a restore, so that this device shows "Saved with
 * passkey" and can add a later secret to the vault. The record keeps the
 * store version of the read, so the vault is never new. It claims only the
 * vault secrets that this device now holds. A device that has its own other
 * vault, or a pending enrollment, keeps its record: a restore never drops a
 * backup of this device.
 */
function recordRestoredVault(view: PasskeyRestoreView, restore: RestoreState): void {
  const device = passkeyDeviceSecrets(passkeyShownSecrets());
  const nostrPublicKey =
    view.publicKey !== null && view.publicKey === device.nostrPublicKey ? view.publicKey : null;
  const walletId =
    view.walletId !== null && view.walletId === device.walletId ? view.walletId : null;
  // A record names at least one secret of this device. A NIP-07 signer and a vault of the key only give none.
  if (nostrPublicKey === null && walletId === null) return;
  const key = bytesToHex(restore.secrets.vaultKey);
  const current = readPasskeyRecord();
  const own = bound(current.vault, device);
  if (bound(current.pending, device) !== null || (own !== null && own.key !== key)) return;
  const restored: PasskeyVaultRecord = {
    key,
    version: restore.version,
    passkeys: restore.passkeys,
    nostrPublicKey,
    walletId,
  };
  writePasskeyRecord({ vault: restored, pending: null });
  // A pending passkey of other secrets opens no backup of this device.
  if (current.pending !== null) {
    void browserPasskeyRuntime()?.ceremonies.signalUnknown(
      hexToBytes(current.pending.credentialId),
    );
  }
}

function vaultMnemonic(secrets: RestoreSecrets): string | null {
  return secrets.recoveryEntropy === null
    ? null
    : entropyToMnemonic(secrets.recoveryEntropy, wordlist);
}

function zeroSecrets(secrets: RestoreSecrets): void {
  secrets.vaultKey.fill(0);
  secrets.nostrSecretKey?.fill(0);
  secrets.recoveryEntropy?.fill(0);
}
