import { storedTradeNotesEnabled, useSettingsStore } from "@/stores/settings";
import * as bip39 from "./bip39";
import { pendingOrders, storedSeedScopeId, syncStoredSeed, useWalletStore } from "@/stores/wallet";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import type { NostrSignerMode } from "@/types/settings";
import { generateSecretKey, nip19 } from "nostr-tools";
import {
  authorizeExtension,
  disconnectIncompatibleSigner,
  disconnectNostrSigner,
  fetchAndStoreNostrProfile,
  getNdk,
  loginWithExtension,
  loginWithNsec,
  loginWithNsecOrNcryptsec,
  rehydrateNostrSigner as rehydrateSigner,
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
import {
  activeBrowserRecoveryIndex,
  browserRecoveryIndexListsEveryLocalKeyset,
  hasFundsMovingOrder,
  hasPendingWalletWork,
  removalCounterGap,
} from "./browserRecoveryIndex";
import {
  RECOVERY_INDEX_CLI_ALL_CONDITIONS_COMMAND,
  recoveryIndexCliGapCommand,
} from "@bitcaster/client-sdk/recoveryIndexRestore";
import { withWalletProfileLock } from "./walletProfileLock";
import {
  activeBrowserWalletScopeId,
  browserWalletDatabaseName,
  browserWalletIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "./browserWalletProfile";
import { db } from "@/stores/proof-db";
import { useActivityLogStore } from "@/stores/activity-log";
import { useNotificationsStore } from "@/stores/notifications";
import { useHeldPositionCloseMarkerStore } from "./heldPositionCloseNotifications";
import { deleteSeedRestoreDatabase } from "@/stores/seed-restore-db";
import {
  passkeyDeviceSecrets,
  passkeySaveState,
  passkeyShownSecrets,
  requireShown,
} from "./browserPasskeyVault";
import { dropPasskeyBackup, readPasskeyRecord } from "./browserPasskeyRecord";
import {
  SecretWriterLockError,
  guardStoredSecrets,
  holdsSecretWriterLock,
  loadStoredSecrets,
  secretsChangedMessage,
  syncStoredSecrets,
  withSecretWriterLock,
} from "./secretWriterLock";
import { createAuthenticatedBrowserEngineClient } from "./markets";
import { hasPushRegistrationWork, revokePushRegistration } from "./pushRegistration";
import { announceAccountRemoval, onAccountRemoval } from "./accountRemovalBroadcast";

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

function rehydrateNostrSigner(attempt = beginNostrIdentityAttempt()) {
  return rehydrateSigner(attempt, async (publicKey) => {
    const check = async () => {
      await syncStoredSeed();
      attempt.requireCurrent();
      const wallet = useWalletStore.getState();
      if (wallet.pairedPubkey && wallet.pairedPubkey !== publicKey)
        throw new SecretWriterLockError(pairedMessage()!);
      if (wallet.mnemonic && !wallet.pairedPubkey)
        useWalletStore.setState({ pairedPubkey: publicKey });
    };
    if (holdsSecretWriterLock()) await check();
    else await withSecretWriterLock(check);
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

function pairedMessage() {
  const key = useWalletStore.getState().pairedPubkey;
  if (!key) return null;
  const npub = nip19.npubEncode(key);
  return i18n.t("auth.paired", { npub: npub.slice(0, 12) + "…" + npub.slice(-4) });
}

function identityChangeRefusal(change?: IdentityChange): string | null {
  if (!change) {
    const identity = useSettingsStore.getState();
    if (identity.nsecSecret || identity.signerConnectionStatus === "connected")
      return pairedMessage() ?? secretsChangedMessage();
    return null;
  }
  const block = nostrLogoutBlock(useSettingsStore.getState(), change);
  if (!block) return null;
  return i18n.t(block === "passkey" ? "passkey.finish" : "auth.unbackedKeyLogoutTitle");
}

/** Invalidate pending authorization or installation without disconnecting a signer. */
export function cancelNostrLogin(): void {
  beginNostrIdentityAttempt();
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
  if (hasPushRegistrationWork()) {
    // Cancel a pending connection attempt at once. Only the installed signer can sign the end.
    beginNostrIdentityAttempt();
    await revokeBrowserPushRegistration();
  }
  // Stop signing at once. This also cancels a pending connection attempt.
  disconnectNostrSigner();
  const attempt = captureNostrIdentityAttempt();
  try {
    return await writeIdentity(
      attempt,
      shown,
      async () => {
        clearIdentity();
        // A shared browser shows no notice of the previous account (ADR-059 decision 4).
        useNotificationsStore.getState().clearAccountNotices();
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

/**
 * At logout and account removal, after the guards pass, end the push registration of this browser
 * with the signer, which is still active (ADR-059 decision 4).
 */
function revokeBrowserPushRegistration(): Promise<void> {
  const signer = getNdk().signer;
  return revokePushRegistration(
    signer ? { signer, engine: createAuthenticatedBrowserEngineClient(signer) } : null,
  );
}

function clearIdentity() {
  useSettingsStore.getState().commitNostrIdentity(
    {
      nostrSignerMode: "none",
      nsecSecret: null,
      signerSource: "none",
      signerBackupState: "none",
    },
    null,
  );
}

export interface RemovalWarning {
  dangerous: boolean;
  commands: string[];
}

function clearWalletNotifications() {
  // Removal can leave orders that wait only for the engine acknowledgement.
  // A late removal message can follow an order of a newer account, so load the
  // stored orders and write none.
  void usePendingTradesStore.persist.rehydrate();
  useHeldPositionCloseMarkerStore.setState({ markers: {} });
  useActivityLogStore.getState().clear();
  useNotificationsStore.getState().clearAccountNotices();
  useNotificationsStore.getState().clear();
  useHeldPositionCloseMarkerStore.persist.clearStorage();
  useActivityLogStore.persist.clearStorage();
  useNotificationsStore.persist.clearStorage();
}

/** Bind consent to the account shown when Settings opened the dialog. */
export function prepareAccountRemoval() {
  const shown = passkeyShownSecrets();
  const scope = storedSeedScopeId(shown.mnemonic);
  const paired = useWalletStore.getState().pairedPubkey;
  return async (accepted?: RemovalWarning) =>
    withSecretWriterLock(async () => {
      await requireShown(shown);
      const record = readPasskeyRecord();
      if (record.pending) throw new SecretWriterLockError(i18n.t("passkey.finish"));
      if (paired !== useWalletStore.getState().pairedPubkey || (shown.mnemonic && !scope))
        throw new SecretWriterLockError(secretsChangedMessage());
      const device = { ...passkeyDeviceSecrets(shown), extensionKey: paired };
      const dangerous =
        !!nostrLogoutBlock(useSettingsStore.getState()) ||
        (!!scope &&
          useWalletStore.getState().walletBackupState !== "confirmed" &&
          passkeySaveState(record, device, "seed") !== "saved");
      const commands: string[] = [];
      const unfinished = () => new SecretWriterLockError(i18n.t("auth.unfinished"));
      const wallet =
        scope === null
          ? null
          : {
              scopeKind: "wallet" as const,
              walletId: browserWalletIdFromMnemonic(shown.mnemonic)!,
              scopeId: scope,
            };
      // An order whose range result this wallet applied waits only for the engine acknowledgement.
      const ordersCanMoveFunds = async () => {
        const orders = pendingOrders();
        return orders.length > 0 && (!wallet || (await hasFundsMovingOrder(db, wallet, orders)));
      };
      const commit = async () => {
        if (await ordersCanMoveFunds()) throw unfinished();
        if (
          !accepted ||
          (dangerous && !accepted.dangerous) ||
          commands.some((c) => !accepted.commands.includes(c))
        )
          return { dangerous, commands };
        await revokeBrowserPushRegistration();
        // Another tab can start an order during the wait.
        if (await ordersCanMoveFunds()) throw unfinished();
        disconnectNostrSigner();
        clearIdentity();
        useSettingsStore.setState({
          signerBackupDialogShownPubkey: null,
          walletRestoreNoticeDismissed: false,
        });
        if (scope) {
          setActiveBrowserWalletProfile("");
          await deleteSeedRestoreDatabase(scope);
          db.close();
          await db.delete();
        }
        dropPasskeyBackup();
        useWalletStore.setState({ ...useWalletStore.getInitialState(), removed: true });
        usePendingTradesStore.persist.clearStorage();
        clearWalletNotifications();
        localStorage.removeItem("bitcaster-order-failures");
        announceAccountRemoval();
        return null;
      };
      if (!scope) return commit();
      const index = await activeBrowserRecoveryIndex(scope)?.checkRemovalIndex();
      const unavailable = () => new SecretWriterLockError(i18n.t("auth.index"));
      if (!index || index.kind === "unavailable") throw unavailable();
      return withWalletProfileLock(scope, async () => {
        if (activeBrowserWalletScopeId() !== scope || db.name !== browserWalletDatabaseName(scope))
          throw unavailable();
        if (await hasPendingWalletWork(db, scope)) throw unfinished();
        if (index.kind === "growing-write-refused")
          commands.push(RECOVERY_INDEX_CLI_ALL_CONDITIONS_COMMAND);
        else if (!(await browserRecoveryIndexListsEveryLocalKeyset(db, scope, index.listed)))
          throw unavailable();
        const gap = await removalCounterGap(db, scope);
        if (gap) commands.push(recoveryIndexCliGapCommand(gap.cliGapLimit));
        return commit();
      });
    });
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
  useWalletStore.subscribe((wallet, previous) => {
    if (wallet.pairedPubkey && wallet.pairedPubkey !== previous.pairedPubkey)
      disconnectIncompatibleSigner(wallet.pairedPubkey);
  });
  useWalletStore.persist?.onFinishHydration((wallet) => {
    if (wallet.removed) clearWalletNotifications();
  });
  onAccountRemoval(clearWalletNotifications);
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
  change?: IdentityChange,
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

/** A refused login keeps the previous key, its provenance, and its signer. */
function keepIdentity(
  attempt: NostrIdentityAttempt,
  refusal: IdentityActionResult,
): IdentityActionResult {
  if (!attempt.isCurrent()) return { ok: false, superseded: true };

  return refusal;
}

/**
 * Connect a signed-out device. `authorize` waits for the user before the lock,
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
  const result = await tryLogin(install, identity, error, authorize);
  // Another tab stored an identity, and this tab loaded it. Tell the user why the attempt ended.
  return result.superseded && storedIdentityLoads !== loads
    ? { ok: false, error: secretsChangedMessage() }
    : result;
}

async function tryLogin(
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
  try {
    await syncStoredSeed();
    await install(attempt, (nsecSecret, publicKey) => {
      attempt.requireCurrent();
      const previous = useSettingsStore.getState();
      const wallet = useWalletStore.getState();
      if (wallet.pairedPubkey && wallet.pairedPubkey !== publicKey)
        throw new SecretWriterLockError(pairedMessage()!);
      try {
        previous.commitNostrIdentity({ ...identity, nsecSecret }, publicKey);
        if (wallet.mnemonic && !wallet.pairedPubkey)
          useWalletStore.setState({ pairedPubkey: publicKey });
      } catch (cause) {
        useSettingsStore.setState(previous);
        useWalletStore.setState(wallet);
        throw cause;
      }
    });
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    void refreshNostrProfile();
    return { ok: true };
  } catch (cause) {
    if (cause instanceof SecretWriterLockError) return { ok: false, error: cause.message };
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
        i18n.t("settings.nip07ConnectionFailed"),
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
    i18n.t(
      passphrase ? "login.nostr.secretKeyOrPassphraseInvalid" : "login.nostr.secretKeyInvalid",
    ),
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
  if (useSettingsStore.getState().nostrSignerMode !== "none")
    return { ok: false, error: pairedMessage() ?? secretsChangedMessage() };
  let createdWallet = false;

  const error = i18n.t("wallet.setupFailed");
  const result = await connectIdentity(
    async (attempt, onCommit) => {
      attempt.requireCurrent();
      if (pairedMessage()) throw new SecretWriterLockError(pairedMessage()!);
      if (readPasskeyRecord().pending) throw new SecretWriterLockError(i18n.t("passkey.finish"));
      if (prepared && useWalletStore.getState().mnemonic !== prepared.existing) {
        throw new SecretWriterLockError(secretsChangedMessage());
      }
      return loginWithNsec(prepared?.nsecSecret ?? nip19.nsecEncode(generateSecretKey()), {
        attempt,
        onCommit(nsec, publicKey) {
          const wallet = useWalletStore.getState();
          const previous = useSettingsStore.getState();
          try {
            if (prepared) previous.recordSignerBackupDialogShown(publicKey);
            onCommit(nsec, publicKey);
            if (!wallet.mnemonic) {
              wallet.generateMnemonic({ setupComplete: true, passkeyMnemonic: prepared?.mnemonic });
              createdWallet = true;
            }
          } catch (cause) {
            useSettingsStore.setState(previous);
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
