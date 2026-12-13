import { storedTradeNotesEnabled, useSettingsStore } from "@/stores/settings";
import * as bip39 from "./bip39";
import { syncStoredSeed, useWalletStore } from "@/stores/wallet";
import type { NostrSignerMode } from "@/types/settings";
import { generateSecretKey, nip19 } from "nostr-tools";
import {
  authorizeExtension,
  disconnectNostrSigner,
  hasInstalledNostrSigner,
  fetchAndStoreNostrProfile,
  loginWithExtension,
  loginWithNsec,
  loginWithNsecOrNcryptsec,
  rehydrateNostrSigner,
} from "@/lib/nostr";

import {
  beginNostrIdentityAttempt,
  captureNostrIdentityAttempt,
  type NostrIdentityAttempt,
} from "./nostrIdentityAttempt";
import type { NostrIdentityState } from "@/stores/settings";
import { nsecIdentity } from "./nsecIdentity";
import i18n from "@/i18n";
import { nostrLogoutBlock, type IdentityChange } from "./nostrLogoutGuard";
import { dropPasskeyBackup } from "./browserPasskeyRecord";
import {
  SecretWriterLockError,
  guardStoredSecrets,
  holdsSecretWriterLock,
  loadStoredSecrets,
  secretsChangedMessage,
  syncStoredSecrets,
  withSecretWriterLock,
} from "./secretWriterLock";

export { resolveNsecIdentity } from "./nsecIdentity";

export interface IdentityActionResult {
  superseded?: boolean;
  ok: boolean;
  error?: string;
}

export interface CreatorPubkeyInput {
  nostrSignerMode: NostrSignerMode;
  nsecSecret: string | null | undefined;
  nostrProfilePubkey?: string | null | undefined;
}

let rehydratePromise: Promise<void> | null = null;

export function resolveCreatorPubkey(input: CreatorPubkeyInput): string | null {
  return resolveSignerPubkey(input);
}

function resolveSignerPubkey(input: CreatorPubkeyInput): string | null {
  if (input.nostrSignerMode === "nsec" && input.nsecSecret) {
    try {
      return nsecIdentity(input.nsecSecret).publicKey;
    } catch {
      return normalizePubkey(input.nostrProfilePubkey);
    }
  }

  if (input.nostrSignerMode === "nip07") {
    return normalizePubkey(input.nostrProfilePubkey);
  }

  return null;
}

function normalizePubkey(pubkey: string | null | undefined): string | null {
  const normalized = pubkey?.trim().toLowerCase();
  return normalized && /^[0-9a-f]{64}$/.test(normalized) ? normalized : null;
}

function waitForSettingsHydration(): Promise<void> {
  if (useSettingsStore.persist.hasHydrated()) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const unsubscribe = useSettingsStore.persist.onFinishHydration(() => {
      unsubscribe();
      resolve();
    });
  });
}

export function rehydratePersistedNostrIdentity(): Promise<void> {
  // Capture before hydration: a later explicit user action takes precedence.
  if (!rehydratePromise) {
    const attempt = captureNostrIdentityAttempt();
    rehydratePromise = waitForSettingsHydration().then(() => {
      if (attempt.isCurrent()) return rehydrateNostrSigner(attempt);
    });
  }
  return rehydratePromise;
}

export { nostrLogoutNeedsBackupConfirmation } from "./nostrLogoutGuard";

function identityChangeRefusal(change: IdentityChange = "replace"): string | null {
  const block = nostrLogoutBlock(useSettingsStore.getState(), change);
  if (!block) return null;
  return i18n.t(block === "passkey" ? "passkey.finish" : "auth.unbackedKeyLogoutTitle");
}

/**
 * Remove the Nostr identity. When storage holds another identity than the one
 * that this tab shows, this tab loads it and removes nothing.
 */
export async function disconnectNostrIdentity(
  change: "logout" | "dangerous" = "logout",
): Promise<IdentityActionResult> {
  const refusal = identityChangeRefusal(change);
  if (refusal) return { ok: false, error: refusal };
  const shown = nostrIdentitySecrets(useSettingsStore.getState());
  // Stop signing at once. This also cancels a pending connection attempt.
  disconnectNostrSigner();
  const attempt = captureNostrIdentityAttempt();
  try {
    return await writeIdentity(
      attempt,
      shown,
      async () => {
        // Disconnecting an extension leaves the wallet-only backups intact.
        if (useSettingsStore.getState().nostrSignerMode === "nsec") dropPasskeyBackup();
        useSettingsStore.getState().commitNostrIdentity(
          {
            nostrSignerMode: "none",
            nsecSecret: null,
            signerSource: "none",
            signerBackupState: "none",
          },
          null,
        );
        return { ok: true };
      },
      change,
    );
  } catch (cause) {
    if (!(cause instanceof SecretWriterLockError)) throw cause;
    // The identity stays, so this tab signs with it again.
    await rehydrateNostrSigner(attempt);
    return { ok: false, error: cause.message };
  }
}

export async function refreshNostrProfile(): Promise<void> {
  await fetchAndStoreNostrProfile();
}

type IdentityInstall = (
  attempt: NostrIdentityAttempt,
  commit: (nsec: string | null, publicKey: string) => void,
) => Promise<unknown>;

/** The secrets of the Nostr identity that a writer replaces. */
function nostrIdentitySecrets(state: NostrIdentityState): string {
  return JSON.stringify([state.nostrSignerMode, state.nsecSecret]);
}

/**
 * This tab loaded another identity from storage. Sign with it, not with the
 * signer of the identity that this tab showed. The user decides again.
 */
async function adoptStoredIdentity(): Promise<IdentityActionResult> {
  disconnectNostrSigner();
  useSettingsStore.setState({ signerPublicKey: null, signerConnectionStatus: "disconnected" });
  await rehydrateNostrSigner();
  return { ok: false, error: secretsChangedMessage() };
}

/** The loads of another stored identity into this tab. Each load cancels a pending attempt. */
let storedIdentityLoads = 0;

/** Load the identity that storage holds into this tab, with its signer. */
export async function reloadStoredIdentity(): Promise<boolean> {
  if ((await loadStoredSecrets(useSettingsStore, nostrIdentitySecrets)) === "changed") {
    storedIdentityLoads += 1;
    // An extension can wait for the user. Never hold a passkey writer lock for it.
    const adoption = adoptStoredIdentity();
    if (useSettingsStore.getState().nostrSignerMode !== "nip07") await adoption;
    return true;
  } else if (storedTradeNotesEnabled() !== useSettingsStore.getState().tradeNotesEnabled) {
    await useSettingsStore.persist.rehydrate();
  }
  return false;
}

let identityGuarded = false;

/**
 * Keep the stored Nostr identity of other tabs (ADR-058). A change of the
 * stored identity also changes the signer of this tab. The app calls this
 * once at start, before the first render. The settings store cannot do it
 * itself, because the signer module imports the settings store.
 */
export function guardStoredNostrIdentity(): void {
  if (identityGuarded) return;
  identityGuarded = true;
  guardStoredSecrets(useSettingsStore, {
    secretsOf: nostrIdentitySecrets,
    fields: ["nostrSignerMode", "nsecSecret", "signerSource", "signerBackupState"],
    reload: () => void reloadStoredIdentity(),
  });
}

/**
 * Write the Nostr identity under the secret writer lock. When storage holds
 * another identity than `shown`, the identity that the user saw, this tab
 * loads the stored identity and writes nothing.
 */
async function writeIdentity(
  attempt: NostrIdentityAttempt,
  shown: string,
  write: () => Promise<IdentityActionResult>,
  change: IdentityChange = "replace",
): Promise<IdentityActionResult> {
  requireIdentityGuard();
  const result = await withSecretWriterLock(async () => {
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    if ((await syncStoredSecrets(useSettingsStore, nostrIdentitySecrets, shown)) === "changed") {
      return "changed" as const;
    }
    // Setup can have started in another tab while this writer waited.
    const refusal = identityChangeRefusal(change);
    if (refusal) throw new SecretWriterLockError(refusal);
    return write();
  });
  // An extension signer can ask the user, so it loads after the lock.
  return result === "changed" ? adoptStoredIdentity() : result;
}

function requireIdentityGuard(): void {
  // Without the guard, a write of a stale tab outside the lock can replace the stored identity.
  if (!identityGuarded) {
    throw new Error("Call guardStoredNostrIdentity before the first identity write.");
  }
}

/**
 * Store the Nostr key of a passkey snapshot on a device with no key (ADR-017
 * "Restore with passkey"). The caller holds the secret writer lock, and it
 * checked the stored identity in the same task. A restored key needs a
 * written backup: it gets `needs_backup` and the provenance of a generated
 * key, so Settings shows its backup section. It gets no backup dialog.
 * `installRestoredNostrKey` installs its signer after the lock.
 */
export function commitRestoredNostrKey(nsec: string, publicKey: string): NostrIdentityAttempt {
  requireIdentityGuard();
  if (!holdsSecretWriterLock()) throw new Error("A key write needs the secret writer lock.");
  // Earlier identity work of this tab stops, so that it cannot replace the restored key.
  const attempt = beginNostrIdentityAttempt();
  const settings = useSettingsStore.getState();
  settings.recordSignerBackupDialogShown(publicKey);
  // No signer is installed yet, so the signer key stays unknown until the install.
  settings.commitNostrIdentity(
    {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      nsecSecret: nsec,
    },
    null,
  );
  settings.setSignerConnectionStatus("connecting");
  return attempt;
}

/** Install the signer of a key that `commitRestoredNostrKey` stored. A failure keeps the stored key, as at a page load. */
export async function installRestoredNostrKey(
  nsec: string,
  attempt: NostrIdentityAttempt,
): Promise<void> {
  try {
    await loginWithNsec(nsec, {
      attempt,
      onCommit: (_nsec, publicKey) => useSettingsStore.getState().confirmNostrIdentity(publicKey),
    });
    if (attempt.isCurrent()) void refreshNostrProfile();
  } catch {
    if (attempt.isCurrent()) useSettingsStore.getState().setSignerConnectionStatus("disconnected");
  }
}

/**
 * The public key that the NIP-07 extension gives now, or null when it gives
 * none. The extension can wait for the user, so the caller holds no lock.
 */
export async function currentExtensionPublicKey(): Promise<string | null> {
  const extension = (window as { nostr?: { getPublicKey?: () => Promise<unknown> } }).nostr;
  try {
    const publicKey = await extension?.getPublicKey?.();
    return normalizePubkey(typeof publicKey === "string" ? publicKey : null);
  } catch {
    return null;
  }
}

/** A refused replacement keeps the previous key, its provenance, and its signer. */
function keepIdentity(
  attempt: NostrIdentityAttempt,
  refusal: IdentityActionResult,
): IdentityActionResult {
  if (!attempt.isCurrent()) return { ok: false, superseded: true };
  useSettingsStore
    .getState()
    .setSignerConnectionStatus(hasInstalledNostrSigner() ? "connected" : "disconnected");
  return refusal;
}

/**
 * Replace the Nostr identity. `authorize` waits for the user before the lock,
 * for example at an extension prompt.
 */
async function connectIdentity(
  install: IdentityInstall,
  identity: Omit<NostrIdentityState, "nsecSecret">,
  error: string,
  authorize?: (attempt: NostrIdentityAttempt) => Promise<void>,
): Promise<IdentityActionResult> {
  const refusal = identityChangeRefusal();
  if (refusal) return { ok: false, error: refusal };
  const loads = storedIdentityLoads;
  const result = await replaceIdentity(install, identity, error, authorize);
  // Another tab stored an identity, and this tab loaded it. Tell the user why the attempt ended.
  return result.superseded && storedIdentityLoads !== loads
    ? { ok: false, error: secretsChangedMessage() }
    : result;
}

async function replaceIdentity(
  install: IdentityInstall,
  identity: Omit<NostrIdentityState, "nsecSecret">,
  error: string,
  authorize?: (attempt: NostrIdentityAttempt) => Promise<void>,
): Promise<IdentityActionResult> {
  const attempt = beginNostrIdentityAttempt();
  const shown = nostrIdentitySecrets(useSettingsStore.getState());
  try {
    if (authorize) {
      // A tab that shows an old identity loads the stored one before the prompt.
      if ((await syncStoredSecrets(useSettingsStore, nostrIdentitySecrets)) === "changed") {
        return await adoptStoredIdentity();
      }
      useSettingsStore.getState().setSignerConnectionStatus("connecting");
      try {
        await authorize(attempt);
      } catch {
        return keepIdentity(attempt, { ok: false, error });
      }
    }
    return await writeIdentity(attempt, shown, () =>
      installIdentity(attempt, install, identity, error),
    );
  } catch (cause) {
    if (!(cause instanceof SecretWriterLockError)) throw cause;
    return keepIdentity(attempt, { ok: false, error: cause.message });
  }
}

async function installIdentity(
  attempt: NostrIdentityAttempt,
  install: IdentityInstall,
  identity: Omit<NostrIdentityState, "nsecSecret">,
  error: string,
): Promise<IdentityActionResult> {
  useSettingsStore.getState().setSignerConnectionStatus("connecting");
  try {
    await install(attempt, (nsecSecret, publicKey) => {
      attempt.requireCurrent();
      const previous = useSettingsStore.getState();
      // ADR-058: forget metadata for the previous local key.
      if (
        previous.nostrSignerMode === "nsec" &&
        nostrIdentitySecrets(previous) !== nostrIdentitySecrets({ ...identity, nsecSecret })
      ) {
        dropPasskeyBackup();
      }
      previous.commitNostrIdentity({ ...identity, nsecSecret }, publicKey);
    });
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    void refreshNostrProfile();
    return { ok: true };
  } catch {
    return keepIdentity(attempt, { ok: false, error });
  }
}

export async function userConnectNostrSignerMode(
  mode: NostrSignerMode,
): Promise<IdentityActionResult> {
  switch (mode) {
    case "nip07": {
      let signer: Awaited<ReturnType<typeof authorizeExtension>> | undefined;
      return connectIdentity(
        (attempt, onCommit) => loginWithExtension({ attempt, onCommit, signer }),
        { nostrSignerMode: "nip07", signerSource: "nip07", signerBackupState: "confirmed" },
        "Failed to connect with NIP-07 extension",
        async (attempt) => {
          signer = await authorizeExtension(attempt);
        },
      );
    }
    case "none":
      return disconnectNostrIdentity();
    case "nsec":
      return { ok: false, error: "A private key is required." };
    default:
      throw new Error("Unsupported signer mode.");
  }
}

export async function userConnectNsecIdentity(
  nsec: string,
  passphrase?: string,
): Promise<IdentityActionResult> {
  return connectIdentity(
    (attempt, onCommit) => loginWithNsecOrNcryptsec(nsec, passphrase, { attempt, onCommit }),
    { nostrSignerMode: "nsec", signerSource: "user-nsec", signerBackupState: "confirmed" },
    "Invalid private key or connection failed",
  );
}

/** Prepare the passkey handle synchronously. The writer still checks both stores under lock. */
export function preparePasskeyAccount(onInstalled: () => void) {
  const existing = useWalletStore.getState().mnemonic;
  const nsecSecret = nip19.nsecEncode(generateSecretKey());
  const mnemonic = existing || bip39.generate().join(" ");
  return {
    nostrSignerMode: "nsec",
    nsecSecret,
    mnemonic,
    async install() {
      const result = await createGeneratedNostrIdentity({ existing, mnemonic, nsecSecret });
      if (result.ok) onInstalled();
      return result;
    },
  };
}

export async function createGeneratedNostrIdentity(prepared?: {
  existing: string;
  mnemonic: string;
  nsecSecret: string;
}): Promise<IdentityActionResult> {
  const { nostrSignerMode, signerSource } = useSettingsStore.getState();
  if (nostrSignerMode === "nip07" || signerSource === "user-nsec") return { ok: false };
  let createdWallet = false;
  let failedAttempt: NostrIdentityAttempt | undefined;
  const error = "Failed to create Nostr key";
  const result = await connectIdentity(
    async (attempt, onCommit) => {
      await syncStoredSeed();
      attempt.requireCurrent();
      if (prepared && useWalletStore.getState().mnemonic !== prepared.existing) {
        throw new SecretWriterLockError(secretsChangedMessage());
      }
      return loginWithNsec(prepared?.nsecSecret ?? nip19.nsecEncode(generateSecretKey()), {
        attempt,
        onCommit(nsec, publicKey) {
          // Write both secrets synchronously so the key backup dialog opens first.
          const wallet = useWalletStore.getState();
          const previous = useSettingsStore.getState();
          try {
            if (!wallet.mnemonic) {
              wallet.generateMnemonic({ setupComplete: true, passkeyMnemonic: prepared?.mnemonic });
              createdWallet = true;
            }
            if (prepared) previous.recordSignerBackupDialogShown(publicKey);
            onCommit(nsec, publicKey);
          } catch (cause) {
            // NDK installs before commit, and Zustand changes memory before storage.
            disconnectNostrSigner();
            failedAttempt = captureNostrIdentityAttempt();
            useSettingsStore.setState({
              ...previous,
              signerPublicKey: null,
              signerConnectionStatus: "disconnected",
            });
            throw cause;
          }
        },
      });
    },
    {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    },
    error,
  );
  if (createdWallet) void useWalletStore.getState().registerDefaultMint();
  if (failedAttempt?.isCurrent()) {
    await rehydrateNostrSigner(failedAttempt);
    return { ok: false, error };
  }
  return result;
}

export async function createImplicitWalletAndNostrIdentity(): Promise<IdentityActionResult> {
  const { nostrSignerMode, signerSource } = useSettingsStore.getState();
  if (nostrSignerMode === "none") return createGeneratedNostrIdentity();
  const wallet = useWalletStore.getState();
  // A local account created in the login dialog already started mint registration.
  if (signerSource === "implicit-generated" && wallet.setupComplete && wallet.mnemonic) {
    return { ok: true };
  }
  const attempt = captureNostrIdentityAttempt();
  try {
    await wallet.ensureImplicitWallet();
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    return { ok: true };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : "Failed to create local wallet",
    };
  }
}
