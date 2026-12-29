import { storedTradeNotesEnabled, useSettingsStore } from "@/stores/settings";
import * as bip39 from "./bip39";
import { deriveDurableCustodyScopeId } from "@bitcaster/client-sdk/durableCustody";
import { useToastStore } from "@/stores/toast";
import {
  ACCOUNT_REMOVAL_KEY,
  type AccountRemovalMarker,
  readRemovalSecrets,
  readBrowserAccountState,
  validPublicKey,
} from "./browserAccountState";
import {
  commitBrowserAccount,
  enterSeed,
  failedWallet,
  reloadStoredSeed,
  walletSecrets,
  pendingOrders,
  storedSeedScopeId,
  syncStoredSeed,
  useWalletStore,
} from "@/stores/wallet";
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
import { nsecIdentity, resolveNsecIdentity } from "./nsecIdentity";
import i18n from "@/i18n";
import { nostrLogoutNeedsBackupConfirmation } from "./nostrLogoutGuard";
import {
  activeBrowserRecoveryIndex,
  browserRecoveryIndexListsEveryLocalKeyset,
  hasFundsMovingOrder,
  hasPendingWalletWork,
  removalCounterGap,
  type RemovalIndexStatus,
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
import { db, BitcasterDB } from "@/stores/proof-db";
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
  SecretWriterLockBusyError,
  SecretStorageUnavailableError,
  SECRET_WRITER_LOCK_WAIT_MS,
  guardStoredSecrets,
  holdsSecretWriterLock,
  loadStoredSecrets,
  secretsChangedMessage,
  syncStoredSecrets,
  timeoutSignal,
  withSecretWriterLock,
} from "./secretWriterLock";
import { createAuthenticatedBrowserEngineClient } from "./markets";
import { revokePushRegistration } from "./pushRegistration";
import { announceAccountRemoval, onAccountRemoval } from "./accountRemovalBroadcast";
import { clearDepositMarks } from "./onchainDepositMarks";

export { resolveNsecIdentity };

export interface IdentityActionResult {
  superseded?: boolean;
  ok: boolean;
  error?: string;
}

export type CreatorPubkeyInput = Pick<
  ReturnType<typeof useSettingsStore.getState>,
  "nostrSignerMode" | "nsecSecret" | "signerConnectionStatus" | "signerPublicKey"
>;

let rehydratePromise: Promise<void> | null = null;

export function resolveCreatorPubkey(input: CreatorPubkeyInput): string | null {
  if (input.nostrSignerMode === "nsec") {
    return resolveNsecIdentity(input.nsecSecret)?.publicKey ?? null;
  }
  if (input.nostrSignerMode === "nip07" && input.signerConnectionStatus === "connected") {
    return normalizePubkey(input.signerPublicKey);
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
  return rehydrateSigner(attempt, checkStoredPair(attempt));
}

function checkStoredPair(attempt: NostrIdentityAttempt) {
  const shown = nostrIdentitySecrets(useSettingsStore.getState());
  const seed = walletSecrets();
  return async (publicKey: string) => {
    if (
      useSettingsStore.getState().nostrSignerMode === "nip07" &&
      publicKey !== (await currentExtensionPublicKey())
    )
      throw new SecretWriterLockError(secretsChangedMessage());
    const check = async () => {
      if (
        (await syncStoredSeed(seed)) ||
        (await syncStoredSecrets(useSettingsStore, nostrIdentitySecrets, shown)) === "changed"
      )
        throw new SecretWriterLockError(secretsChangedMessage());
      attempt.requireCurrent();
      commitBrowserAccount(publicKey);
    };
    if (holdsSecretWriterLock()) await check();
    else await withSecretWriterLock(check);
  };
}

export function rehydratePersistedNostrIdentity(): Promise<void> {
  // Capture before hydration: a later explicit user action takes precedence.
  if (!rehydratePromise) {
    const attempt = captureNostrIdentityAttempt();
    const account = readBrowserAccountState(localStorage);
    if (account.kind === "interrupted-removal" || account.kind === "recovery-required")
      return Promise.resolve();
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

function identityChangeRefusal(): string | null {
  const identity = useSettingsStore.getState();
  if (identity.nsecSecret || identity.signerConnectionStatus === "connected")
    return pairedMessage() ?? secretsChangedMessage();
  return null;
}

/** Invalidate pending authorization or installation without disconnecting a signer. */
export function cancelNostrLogin(): void {
  beginNostrIdentityAttempt();
}

/** End this browser's registration while the signer is still active (ADR-059). */
function revokeBrowserPushRegistration(beforeEnd: () => Promise<void>): Promise<void> {
  const signer = getNdk().signer;
  return revokePushRegistration(
    signer ? { signer, engine: createAuthenticatedBrowserEngineClient(signer) } : null,
    beforeEnd,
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
  /** A check could not run. */
  unknown?: boolean;
  /** An order or a payment can still move funds. */
  pending?: boolean;
  missing?: "key" | "seed" | "both";
  localKey?: boolean;
  wallet?: boolean;
  commands: string[];
}

// A receiving tab must never write its stale history back over a new account.
function reloadWalletViews() {
  void usePendingTradesStore.persist.rehydrate();
  void useHeldPositionCloseMarkerStore.persist.rehydrate();
  void useActivityLogStore.persist.rehydrate();
  void useNotificationsStore.persist.rehydrate();
}

function clearWalletHistory() {
  // Removal can leave orders that wait only for the engine acknowledgement.
  // A late removal message can follow an order of a newer account, so load the
  // stored orders and write none.
  void usePendingTradesStore.persist.rehydrate();
  useHeldPositionCloseMarkerStore.setState({ markers: {} });
  useActivityLogStore.getState().clear();
  useNotificationsStore.getState().clear();
  useHeldPositionCloseMarkerStore.persist.clearStorage();
  useActivityLogStore.persist.clearStorage();
  useNotificationsStore.persist.clearStorage();
}

async function finishRemoval(marker: AccountRemovalMarker, scope: string | null) {
  useNotificationsStore.getState().clearAccountNotices();
  disconnectNostrSigner();
  clearIdentity();
  useSettingsStore.setState({
    signerBackupDialogShownPubkey: null,
    walletRestoreNoticeDismissed: false,
  });
  if (scope) {
    setActiveBrowserWalletProfile("");
    await deleteSeedRestoreDatabase(scope);
    const name = browserWalletDatabaseName(scope);
    const target = db.name === name ? db : new BitcasterDB(name);
    target.close();
    await target.delete();
  }
  usePendingTradesStore.persist.clearStorage();
  clearWalletHistory();
  dropPasskeyBackup();
  useWalletStore.setState({ ...useWalletStore.getInitialState(), removed: true });
  localStorage.removeItem("bitcaster-order-failures");
  clearDepositMarks();
  announceAccountRemoval(marker);
  localStorage.removeItem(ACCOUNT_REMOVAL_KEY);
}

/** Block app startup until the guarded deletion has finished. */
export async function resumeAccountRemoval(): Promise<boolean> {
  if (readBrowserAccountState(localStorage).kind !== "interrupted-removal") return true;
  try {
    await withSecretWriterLock(async () => {
      const state = readBrowserAccountState(localStorage);
      if (state.kind !== "interrupted-removal") return;
      const { marker } = state;
      if (!marker) throw new SecretStorageUnavailableError();
      const { mnemonic, pairedPubkey, nsecSecret } = readRemovalSecrets(localStorage);
      if (
        (mnemonic && browserWalletIdFromMnemonic(mnemonic) !== marker.walletId) ||
        (pairedPubkey != null && pairedPubkey !== marker.publicKey) ||
        (nsecSecret !== null && nsecIdentity(nsecSecret).publicKey !== marker.publicKey)
      ) {
        localStorage.removeItem(ACCOUNT_REMOVAL_KEY);
        return;
      }
      const scope = marker.walletId
        ? deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId: marker.walletId })
        : null;
      // The guards passed before the marker. A fresh page has no signer, and the Push
      // record went before the marker, so only the local subscription remains.
      const resume = async () => {
        await revokePushRegistration(null);
        await finishRemoval(marker, scope);
      };
      if (!scope) return resume();
      // Another tab can hold the wallet for a payment. Do not wait for it without a bound.
      const wait = timeoutSignal(SECRET_WRITER_LOCK_WAIT_MS, "The wallet lock wait timed out.");
      let granted = false;
      try {
        await withWalletProfileLock(
          scope,
          () => {
            granted = true;
            return resume();
          },
          undefined,
          wait.signal,
        );
      } catch (error) {
        if (!granted && wait.signal.aborted) throw new SecretWriterLockBusyError();
        throw error;
      } finally {
        wait.stop();
      }
    });
    // Another tab may have finished or installed a different account while we waited.
    await useSettingsStore.persist.rehydrate();
    await useWalletStore.persist.rehydrate();
    return true;
  } catch (error) {
    useToastStore.getState().addToast({
      type: "error",
      message: error instanceof SecretWriterLockError ? error.message : i18n.t("login.interrupted"),
    });
    return false;
  }
}

/** Bind consent to the account shown when the user opened the dialog. */
export function prepareAccountRemoval(signal?: AbortSignal) {
  const shown = passkeyShownSecrets();
  const scope = storedSeedScopeId(shown.mnemonic);
  const paired = useWalletStore.getState().pairedPubkey;
  const markerBefore = localStorage.getItem(ACCOUNT_REMOVAL_KEY);
  // A malformed record cannot be merged. Bind consent to its exact bytes.
  const corrupt = new Map<string, string>();
  for (const name of ["bitcaster-settings", "bitcaster-wallet"]) {
    const raw = localStorage.getItem(name);
    if (raw === null) continue;
    try {
      const record = JSON.parse(raw);
      if (!record?.state || (record.version ?? 0) !== 0) corrupt.set(name, raw);
    } catch {
      corrupt.set(name, raw);
    }
  }
  const seedBefore = walletSecrets();
  const keyBefore = nostrIdentitySecrets(useSettingsStore.getState());
  return async (accepted?: RemovalWarning) =>
    withSecretWriterLock(async () => {
      if (signal?.aborted) throw signal.reason;
      const state = readBrowserAccountState(localStorage);
      const failed = !!scope && db === failedWallet;
      let unknown =
        failed ||
        state.kind === "recovery-required" ||
        (state.kind === "interrupted-removal" && !state.marker);
      if (
        markerBefore !== localStorage.getItem(ACCOUNT_REMOVAL_KEY) ||
        (state.kind === "interrupted-removal" && state.marker)
      )
        throw new SecretWriterLockError(secretsChangedMessage());
      if (!corrupt.size) await requireShown(shown);
      else if (
        !unknown ||
        [...corrupt].some(([name, raw]) => localStorage.getItem(name) !== raw) ||
        (!corrupt.has("bitcaster-wallet") && (await syncStoredSeed(seedBefore))) ||
        (!corrupt.has("bitcaster-settings") &&
          (await syncStoredSecrets(useSettingsStore, nostrIdentitySecrets, keyBefore)) ===
            "changed")
      )
        throw new SecretWriterLockError(secretsChangedMessage());
      const record = readPasskeyRecord();
      if (record.pending) throw new SecretWriterLockError(i18n.t("passkey.finish"));
      if (
        paired !== useWalletStore.getState().pairedPubkey ||
        (!unknown && shown.mnemonic && !scope)
      )
        throw new SecretWriterLockError(secretsChangedMessage());
      const device = {
        ...passkeyDeviceSecrets({ ...shown, mnemonic: scope ? shown.mnemonic : "" }),
        extensionKey: paired,
      };
      const key = nostrLogoutNeedsBackupConfirmation(useSettingsStore.getState(), record);
      const seed =
        !!scope &&
        useWalletStore.getState().walletBackupState !== "confirmed" &&
        passkeySaveState(record, device, "seed") !== "saved";
      const missing: RemovalWarning["missing"] = key
        ? seed
          ? "both"
          : "key"
        : seed
          ? "seed"
          : undefined;
      const commands: string[] = [];
      let pending = false;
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
        return (
          orders.length > 0 &&
          (!wallet || failed || (await hasFundsMovingOrder(db, wallet, orders)))
        );
      };
      const warning = (): RemovalWarning => ({
        unknown,
        pending,
        missing,
        localKey: !!shown.nsecSecret,
        wallet: !!scope,
        commands,
      });
      // A risk never blocks logout. The user accepts each risk before any deletion.
      const acceptsEachRisk = async () => {
        try {
          pending ||= await ordersCanMoveFunds();
        } catch {
          unknown = true;
        }
        return (
          !!accepted &&
          (!unknown || accepted.unknown) &&
          (!pending || accepted.pending) &&
          (!missing || missing === accepted.missing) &&
          commands.every((c) => accepted.commands.includes(c))
        );
      };
      const commit = async () => {
        if (!(await acceptsEachRisk())) return warning();
        const newRisk = new Error("A risk appeared during logout.");
        try {
          await revokeBrowserPushRegistration(async () => {
            if (!(await acceptsEachRisk())) throw newRisk;
          });
        } catch (error) {
          if (error !== newRisk) throw error;
          return warning();
        }
        const publicKey = paired ?? device.nostrPublicKey;
        // An invalid key would make the marker unreadable, and the resume would stop for good.
        const marker = {
          walletId: wallet?.walletId ?? null,
          publicKey: validPublicKey(publicKey) ? publicKey : null,
        };
        try {
          localStorage.setItem(ACCOUNT_REMOVAL_KEY, JSON.stringify(marker));
          for (const name of corrupt.keys()) localStorage.removeItem(name);
        } catch {
          throw new SecretStorageUnavailableError();
        }
        await finishRemoval(marker, scope);
        return null;
      };
      if (!scope) return commit();
      if (signal?.aborted) throw signal.reason;
      // The user already accepted that the index is unknown, so do not wait for it again.
      const index =
        failed || accepted?.unknown
          ? null
          : await readRemovalIndex(scope, accepted ? null : signal);
      return withWalletProfileLock(scope, async () => {
        if (activeBrowserWalletScopeId() !== scope || db.name !== browserWalletDatabaseName(scope))
          throw new SecretWriterLockError(secretsChangedMessage());
        if (failed) return commit();
        try {
          pending = await hasPendingWalletWork(db, scope);
          if (index?.kind === "growing-write-refused")
            commands.push(RECOVERY_INDEX_CLI_ALL_CONDITIONS_COMMAND);
          else if (
            index?.kind !== "acknowledged" ||
            !(await browserRecoveryIndexListsEveryLocalKeyset(db, scope, index.listed))
          )
            unknown = true;
          const gap = await removalCounterGap(db, scope);
          if (gap) commands.push(recoveryIndexCliGapCommand(gap.cliGapLimit));
        } catch {
          unknown = true;
        }
        return commit();
      });
    });
}

/**
 * Read the recovery index for a logout. The result is null when the engine
 * gives no answer in time. `dismissed` ends the wait, so that a dismissed
 * check releases the secret writer lock.
 */
async function readRemovalIndex(
  scope: string,
  dismissed?: AbortSignal | null,
): Promise<RemovalIndexStatus | null> {
  const wait = timeoutSignal(SECRET_WRITER_LOCK_WAIT_MS, "The recovery index read timed out.");
  const ended = new Promise<null>((resolve, reject) => {
    wait.signal.addEventListener("abort", () => resolve(null), { once: true });
    dismissed?.addEventListener("abort", () => reject(dismissed.reason), { once: true });
  });
  const read = activeBrowserRecoveryIndex(scope)?.checkRemovalIndex();
  try {
    return await Promise.race([read?.catch(() => null) ?? null, ended]);
  } finally {
    wait.stop();
  }
}

export async function refreshNostrProfile(): Promise<void> {
  await fetchAndStoreNostrProfile();
}

export type WalletChoice = "keep" | "generate" | { phrase: string };
type AccountChoice = { publicKey: string | null; wallet: WalletChoice };
type IdentityInstall = (
  attempt: NostrIdentityAttempt,
  commit: (
    nsec: string | null,
    publicKey: string,
    generate?: { wallet: WalletChoice; passkeyMnemonic?: string },
  ) => void,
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
  await reloadStoredSeed();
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
  // A storage event can load the next wallet before the removal message arrives.
  useWalletStore.persist?.onFinishHydration(reloadWalletViews);
  onAccountRemoval(async ({ walletId, publicKey }) => {
    const shown = passkeyDeviceSecrets(passkeyShownSecrets());
    const key = useWalletStore.getState().pairedPubkey ?? shown.nostrPublicKey;
    await reloadStoredSeed();
    await reloadStoredIdentity();
    if (
      (walletId === shown.walletId && publicKey === key) ||
      publicKey === useNotificationsStore.getState().accountNotices?.subject
    )
      reloadWalletViews();
  });
  guardStoredSecrets(useSettingsStore, {
    secretsOf: nostrIdentitySecrets,
    fields: [
      "nostrSignerMode",
      "nsecSecret",
      "signerSource",
      "signerBackupState",
      "signerBackupDialogShownPubkey",
    ],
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
  seed: string,
  write: () => Promise<IdentityActionResult>,
  reconnect = false,
): Promise<IdentityActionResult> {
  requireIdentityGuard();
  const result = await withSecretWriterLock(async () => {
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    const changed = await syncStoredSeed(seed);
    if ((await syncStoredSecrets(useSettingsStore, nostrIdentitySecrets, shown)) === "changed") {
      return "changed" as const;
    }
    if (changed) throw new SecretWriterLockError(secretsChangedMessage());
    // Setup can have started in another tab while this writer waited.
    const refusal = reconnect ? null : identityChangeRefusal();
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

/** A restored key needs written backup in Settings, but no backup dialog. */
export function prepareRestoredNostrKey(nsec: string, publicKey: string) {
  requireIdentityGuard();
  if (!holdsSecretWriterLock()) throw new Error("A key write needs the secret writer lock.");
  return {
    attempt: beginNostrIdentityAttempt(),
    signer: {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      signerBackupDialogShownPubkey: publicKey,
      nsecSecret: nsec,
    } as const,
  };
}

/** Install the signer after the account commit. A failure keeps the stored key, as at a page load. */
export async function installRestoredNostrKey(
  nsec: string,
  attempt: NostrIdentityAttempt,
): Promise<void> {
  try {
    await loginWithNsec(nsec, {
      attempt,
      checkPair: checkStoredPair(attempt),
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
  choice?: AccountChoice,
): Promise<IdentityActionResult> {
  const refusal = choice ? null : identityChangeRefusal();
  if (refusal) return { ok: false, error: refusal };
  const loads = storedIdentityLoads;
  const result = await tryLogin(install, identity, error, authorize, choice);
  if (result.ok && choice && choice.wallet !== "keep")
    void useWalletStore.getState().registerDefaultMint();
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
  choice?: AccountChoice,
): Promise<IdentityActionResult> {
  const attempt = beginNostrIdentityAttempt();
  const shown = nostrIdentitySecrets(useSettingsStore.getState());
  const seed = walletSecrets();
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
    return await writeIdentity(
      attempt,
      shown,
      seed,
      () => installIdentity(attempt, install, identity, error, choice),
      !!choice,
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
  choice?: AccountChoice,
): Promise<IdentityActionResult> {
  try {
    await install(attempt, (nsecSecret, publicKey, generate) => {
      attempt.requireCurrent();
      const wallet = useWalletStore.getState();
      if (wallet.pairedPubkey && wallet.pairedPubkey !== publicKey)
        throw new SecretWriterLockError(pairedMessage()!);
      if (choice?.publicKey && choice.publicKey !== publicKey)
        throw new SecretWriterLockError(secretsChangedMessage());
      const keepKey = choice && useSettingsStore.getState().nsecSecret;
      const identityFields = {
        ...identity,
        nsecSecret,
        ...(generate?.passkeyMnemonic && { signerBackupDialogShownPubkey: publicKey }),
      };
      const signer = keepKey ? undefined : identityFields;
      const action = choice?.wallet ?? generate?.wallet;
      if (action && (action === "keep") !== !!wallet.mnemonic)
        throw new SecretWriterLockError(secretsChangedMessage());
      if (typeof action === "object")
        enterSeed(
          action.phrase,
          { pairedPubkey: publicKey, walletBackupState: "confirmed" },
          signer,
        );
      else if (action === "generate")
        wallet.generateMnemonic({
          setupComplete: true,
          passkeyMnemonic: generate?.passkeyMnemonic,
          signer,
          publicKey,
        });
      else commitBrowserAccount(publicKey, signer);
      useSettingsStore.getState().confirmNostrIdentity(publicKey);
    });
    if (!attempt.isCurrent()) return { ok: false, superseded: true };
    const read = refreshNostrProfile();
    if (identity.signerSource === "implicit-generated") {
      void read
        .then(async () => {
          const state = useSettingsStore.getState();
          if (
            !attempt.isCurrent() ||
            state.nostrProfileFetchStatus !== "not-found" ||
            !state.signerPublicKey
          )
            return;
          const { publishDefaultPicture } = await import("./browserNostrProfileMedia");
          await publishDefaultPicture(state.signerPublicKey, attempt.signal);
        })
        .catch(() => {
          /* Account creation succeeds even if the optional picture fails. */
        });
    }
    return { ok: true };
  } catch (cause) {
    if (cause instanceof SecretWriterLockError) return { ok: false, error: cause.message };
    return keepIdentity(attempt, { ok: false, error });
  }
}

export async function userConnectNostrSignerMode(
  mode: Exclude<NostrSignerMode, "none">,
  choice?: AccountChoice,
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
          if ((await signer.user()).pubkey !== (await currentExtensionPublicKey()))
            throw new SecretWriterLockError(secretsChangedMessage());
        },
        choice,
      );
    }

    case "nsec":
      return { ok: false, error: "A private key is required." };
    default:
      throw new Error("Unsupported signer mode.");
  }
}

export async function userConnectNsecIdentity(
  nsec: string,
  passphrase?: string,
  choice?: AccountChoice,
): Promise<IdentityActionResult> {
  return connectIdentity(
    (attempt, onCommit) => loginWithNsecOrNcryptsec(nsec, passphrase, { attempt, onCommit }),
    { nostrSignerMode: "nsec", signerSource: "user-nsec", signerBackupState: "confirmed" },
    i18n.t(
      passphrase ? "login.nostr.secretKeyOrPassphraseInvalid" : "login.nostr.secretKeyInvalid",
    ),
    undefined,
    choice,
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

export async function createGeneratedNostrIdentity(
  input?:
    | { phrase: string }
    | {
        existing: string;
        mnemonic: string;
        nsecSecret: string;
      },
): Promise<IdentityActionResult> {
  const prepared = input && "existing" in input ? input : undefined;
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
          createdWallet = !useWalletStore.getState().mnemonic;
          onCommit(nsec, publicKey, {
            wallet: input && "phrase" in input ? input : createdWallet ? "generate" : "keep",
            passkeyMnemonic: prepared?.mnemonic,
          });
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
  if (result.ok && createdWallet) void useWalletStore.getState().registerDefaultMint();
  return result;
}
