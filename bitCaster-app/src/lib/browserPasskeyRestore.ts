import { bytesToHex } from "@noble/curves/utils.js";
import { entropyToMnemonic, mnemonicToSeedSync } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";

import { deriveDurableCustodyWalletId } from "@bitcaster/client-sdk/durableCustody";
import {
  samePasskeySnapshotSecrets,
  type PasskeySnapshotContent,
} from "@bitcaster/client-sdk/passkeyVault";
import { useSettingsStore } from "@/stores/settings";
import {
  activateEnteredSeed,
  commitBrowserAccount,
  storedSeedScopeId,
  useWalletStore,
} from "@/stores/wallet";
import { PasskeyActionError } from "./browserPasskey";
import {
  dropPasskeyBackup,
  PASSKEY_RECORD_STORAGE_KEY,
  passkeyRecordViewSnapshot,
  readPasskeyRecord,
  writePasskeyRecord,
  type PasskeyRecordEntry,
} from "./browserPasskeyRecord";
import {
  passkeyShownSecrets,
  passkeyUserName,
  requireRuntime,
  requireShown,
  snapshotSecrets,
  withPasskeySnapshot,
  zeroSecrets,
  type PasskeyShownSecrets,
} from "./browserPasskeyVault";
import {
  prepareRestoredNostrKey,
  currentExtensionPublicKey,
  installRestoredNostrKey,
} from "./identityOps";
import type { NostrIdentityAttempt } from "./nostrIdentityAttempt";
import { resolveNsecIdentity } from "./nsecIdentity";
import { withSecretWriterLock } from "./secretWriterLock";

export interface PasskeyRestoreView {
  readonly publicKey: string;
  readonly walletId: string;
  readonly createdAtSeconds: number;
}

/**
 * The plan of the restore rule. It restores the key only with no authorized
 * signer and no stored key. A stored NIP-07 mode is no authorization. An
 * authorized NIP-07 signer stays, and the confirmation asks it for its key.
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
  readonly recordSnapshot: string;
  readonly plan: RestorePlan;
  readonly entry: PasskeyRecordEntry;
  readonly secrets: PasskeySnapshotContent;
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

/** Both restore actions start a fresh discoverable assertion before the first await. */
async function discoverSnapshot() {
  const runtime = requireRuntime();
  const { prfOutput, credentialId, backupEligible } = await runtime.ceremonies.get({
    credentialId: null,
  });
  const read = await withPasskeySnapshot(runtime, prfOutput, (store) => store.read());
  if (read.status === "absent") throw new PasskeyActionError("no-backup");
  return {
    secrets: read.content,
    credentialId: bytesToHex(credentialId),
    backupEligible,
    realm: runtime.realm,
  };
}

/** Read-only. Compare the entire account, including the presence of a local Nostr key. */
export async function testPasskeyRestore(): Promise<void> {
  const { secrets } = await discoverSnapshot();
  try {
    const shown = passkeyShownSecrets();
    if (
      !shown.mnemonic ||
      useWalletStore.getState().pairedPubkey !== secrets.nostrPublicKey ||
      !passkeyDeviceKey(shown)
    )
      throw new PasskeyActionError("device-secret");
    const current = snapshotSecrets(shown);
    try {
      if (!samePasskeySnapshotSecrets(current, secrets)) {
        throw new PasskeyActionError("device-secret");
      }
    } finally {
      zeroSecrets(current);
    }
  } finally {
    zeroSecrets(secrets);
  }
}

export async function readPasskeyRestore(): Promise<PendingPasskeyRestore> {
  const shown = passkeyShownSecrets();
  const signerPublicKey = useSettingsStore.getState().signerPublicKey;
  const recordSnapshot = passkeyRecordViewSnapshot();
  const { secrets, ...credential } = await discoverSnapshot();
  try {
    const publicKey = secrets.nostrPublicKey;
    const mnemonic = entropyToMnemonic(secrets.recoveryEntropy, wordlist);
    const plan = restorePlan(shown, { publicKey, mnemonic }, signerPublicKey);
    const walletId = previewWalletId(mnemonic);
    const { createdAtSeconds } = secrets;
    const account = { walletId, nostrPublicKey: publicKey, hasNsec: !!secrets.nostrSecretKey };
    const entry = {
      ...credential,
      ...account,
      createdAtSeconds,
      label: passkeyUserName(account, createdAtSeconds * 1000),
    };
    return new PendingPasskeyRestore(
      { publicKey, walletId, createdAtSeconds },
      { shown, recordSnapshot, plan, entry, secrets },
    );
  } catch (error) {
    zeroSecrets(secrets);
    throw error;
  }
}

/**
 * Restore step 3, after the user confirms. An authorized NIP-07 signer gives
 * its key before the lock. Under the lock, the stored secrets must still be
 * the secrets of the preview. Commit the account and the device record
 * without yielding. Install the signer after the lock.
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
    const committed = await withSecretWriterLock(() =>
      commitRestore(view, restore, extensionKey, signal),
    );
    if (committed.key !== null) {
      await installRestoredNostrKey(committed.key.nsec, committed.key.attempt);
    }
    // Register the default mint, as after a typed phrase. A mint can answer slowly, so this runs after the lock.
    if (committed.seed) await useWalletStore.getState().registerDefaultMint();
  } finally {
    zeroSecrets(restore.secrets);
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

/**
 * ADR-017 restore rule: each snapshot secret is absent on this device or equal
 * to it, or the whole restore refuses with `device-secret`. `extensionKey` is
 * the key of an authorized NIP-07 signer, or null while it is not known.
 */
function passkeyDeviceKey(shown: PasskeyShownSecrets) {
  return resolveNsecIdentity(shown.nsecSecret)?.publicKey ?? shown.extensionKey;
}
function restorePlan(
  shown: PasskeyShownSecrets,
  snapshot: { readonly publicKey: string; readonly mnemonic: string },
  extensionKey: string | null,
): RestorePlan {
  const paired = useWalletStore.getState().pairedPubkey;
  const active = useSettingsStore.getState().signerPublicKey;
  // Only an extension that gave its key at this page load is a signer.
  const asksExtension = !!shown.extensionKey;
  if (
    (paired && paired !== snapshot.publicKey) ||
    (active && active !== snapshot.publicKey) ||
    (extensionKey && extensionKey !== snapshot.publicKey) ||
    (shown.nsecSecret !== null &&
      resolveNsecIdentity(shown.nsecSecret)?.publicKey !== snapshot.publicKey)
  )
    throw new PasskeyActionError("device-secret");
  const restoresKey = !asksExtension && !shown.nsecSecret;
  const words = shown.mnemonic.trim().split(/\s+/).filter(Boolean).join(" ");
  const restoresSeed = words === "";
  if (!restoresSeed && words !== snapshot.mnemonic) throw new PasskeyActionError("device-secret");
  return { restoresKey, restoresSeed, asksExtension };
}

/** The key of the NIP-07 signer at the confirmation. The restore rule compares it with the snapshot key. */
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
}

/** The checks and the writes of a restore. The caller holds the secret writer lock. */
async function commitRestore(
  view: PasskeyRestoreView,
  restore: RestoreState,
  extensionKey: string | null,
  signal?: AbortSignal,
): Promise<CommittedRestore> {
  // Another tab can have written a secret after the preview. Then this tab loads it, and the restore writes nothing.
  await requireShown(restore.shown);
  if (signal?.aborted) throw new PasskeyActionError("changed");
  // No await from here to the last write: no other writer of this tab runs between the checks and the writes.
  const record = readPasskeyRecord();
  if (record.pending?.credentialId === null || JSON.stringify(record) !== restore.recordSnapshot) {
    throw new PasskeyActionError("changed");
  }
  const mnemonic = entropyToMnemonic(restore.secrets.recoveryEntropy, wordlist);
  const plan = restorePlan(
    passkeyShownSecrets(),
    { publicKey: view.publicKey, mnemonic },
    extensionKey,
  );
  if (
    plan.asksExtension !== restore.plan.asksExtension ||
    plan.restoresKey !== restore.plan.restoresKey ||
    plan.restoresSeed !== restore.plan.restoresSeed
  ) {
    throw new PasskeyActionError("changed");
  }
  const settings = useSettingsStore.getState();
  const wallet = useWalletStore.getState();
  // Store patches can drop release 8 fields or create an absent record. Keep the exact originals.
  const originalRecord = localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
  const originals = ["bitcaster-settings", "bitcaster-wallet", "bitcaster-cache"].map(
    (name) => [name, localStorage.getItem(name)] as const,
  );
  const key =
    plan.restoresKey && restore.secrets.nostrSecretKey
      ? prepareRestoredNostrKey(nip19.nsecEncode(restore.secrets.nostrSecretKey), view.publicKey)
      : null;
  try {
    commitBrowserAccount(view.publicKey, key?.signer, {
      mnemonic: plan.restoresSeed ? mnemonic : wallet.mnemonic,
      snapshotAttempted: true,
      ...(plan.restoresSeed && {
        setupComplete: true,
        removed: false,
        walletBackupState: "needs_backup",
        walletBackupDialogShownScopeId: storedSeedScopeId(mnemonic),
      }),
    });
    // Remember only the credential just opened. A restore never completes or drops setup.
    const { entry } = restore;
    if (record.pending?.credentialId !== entry.credentialId) {
      writePasskeyRecord({
        ...record,
        passkeys: [
          ...record.passkeys.filter((item) => item.credentialId !== entry.credentialId),
          entry,
        ],
      });
    }
    if (key) settings.setSignerConnectionStatus("connecting");
    if (plan.restoresSeed) activateEnteredSeed(mnemonic);
  } catch (error) {
    try {
      if (useSettingsStore.getState() !== settings) useSettingsStore.setState(settings);
    } finally {
      try {
        if (useWalletStore.getState() !== wallet) useWalletStore.setState(wallet);
      } finally {
        for (const [name, value] of originals) {
          if (localStorage.getItem(name) === value) continue;
          if (value === null) localStorage.removeItem(name);
          else localStorage.setItem(name, value);
        }
        if (localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY) !== originalRecord) {
          if (originalRecord === null) dropPasskeyBackup();
          else writePasskeyRecord(record);
        }
      }
    }
    throw error;
  }
  return {
    key: key && { nsec: key.signer.nsecSecret, attempt: key.attempt },
    seed: plan.restoresSeed,
  };
}
