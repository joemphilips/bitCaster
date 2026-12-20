import { browserWalletScope } from "@/lib/browserCtfRangeOrderSource";
import { create } from "zustand";
import { persistWithCache } from "./storeCache";
import {
  Mint as CashuMint,
  Wallet as CashuWallet,
  setGlobalRequestOptions,
  type MintKeys,
  type MintKeyset,
  type CounterSource,
} from "@cashu/cashu-ts";
import { useLiveQuery } from "dexie-react-hooks";
import * as bip39 from "@/lib/bip39";
import {
  activeBrowserWalletScopeId,
  browserWalletScopeIdFromMnemonic,
  setActiveBrowserWalletProfile,
  browserWalletDatabaseName,
} from "@/lib/browserWalletProfile";
import { normalizeUrl } from "@/lib/url";
import { WALLET_STORAGE_KEY, readPersistedWalletSecrets } from "@/lib/persistedWalletSecrets";
import {
  SecretWriterLockError,
  guardStoredSecrets,
  holdsSecretWriterLock,
  loadStoredSecrets,
  secretsChangedMessage,
  syncStoredSecrets,
  withSecretWriterLock,
} from "@/lib/secretWriterLock";
import { requestBrowserWalletStoragePersistence } from "@/lib/browserWalletStoragePersistence";
import i18n from "@/i18n";
import { readPasskeyRecord } from "@/lib/browserPasskeyRecord";
import {
  ACCOUNT_REMOVAL_KEY,
  isValidBrowserAccountPair,
  readBrowserAccountState,
  validPublicKey,
  validSeed,
} from "@/lib/browserAccountState";
import { type NostrIdentityState, useSettingsStore } from "./settings";
import { resolveNsecIdentity } from "@/lib/nsecIdentity";
import { withWalletProfileLock } from "@/lib/walletProfileLock";
import { hasPendingWalletWork } from "@/lib/browserRecoveryIndex";
import {
  activateBrowserWalletDatabase,
  db,
  getCanonicalSelectableProofs,
  isCtfProof,
  type BitcasterDB,
} from "./proof-db";
import { createActiveBrowserWalletCounterSource } from "./browser-wallet-counter-db";
import {
  deleteSeedRestoreDatabase,
  isBrowserSeedGeneratedHere,
  recordEnteredBrowserSeed,
  recordGeneratedBrowserSeed,
} from "./seed-restore-db";
import type { MintConnectionTestStatus } from "@/types/wallet";
import { amountToNumber, sumProofs } from "@bitcaster/client-sdk/proofSelection";
import { selectWalletProofs } from "@bitcaster/client-sdk/walletProofSelection";
import { readPublicMintMetadata } from "@bitcaster/client-sdk";
import {
  cashuAmountToMarketSubunits,
  defaultCollateralUnit,
  normalizeMarketBaseAsset,
  parseCashuProofUnit,
  type MarketBaseAsset,
} from "@bitcaster/client-sdk/marketUnits";
import type { SecretBackupState } from "@/types/settings";
import { useToastStore } from "./toast";
import { usePendingTradesStore, type PendingTrade } from "./pendingTrades";

const BROWSER_MINT_REQUEST_TIMEOUT_MS = 60_000;
setGlobalRequestOptions({ requestTimeout: BROWSER_MINT_REQUEST_TIMEOUT_MS });

export interface StoredMint {
  url: string;
  keys?: MintKeys;
  keysets?: MintKeyset[];
  info?: Record<string, unknown>;
}

interface WalletState {
  pairedPubkey: string | null;
  snapshotAttempted: boolean;
  removed: boolean;
  mnemonic: string;
  setupComplete: boolean;
  walletBackupState: SecretBackupState;
  /**
   * The scope of the generated wallet whose seed backup dialog the user
   * closed. The dialog shows once for each wallet (ADR-017 amendment 2026-12-05).
   */
  walletBackupDialogShownScopeId: string | null;
  mints: StoredMint[];
  activeMintUrl: string;
  mintConnectionStatuses: Record<string, MintConnectionTestStatus>;

  generateMnemonic: (options?: {
    setupComplete: boolean;
    passkeyMnemonic?: string;
    signer?: NostrIdentityState;
    publicKey?: string;
  }) => void;
  registerDefaultMint: () => Promise<void>;
  ensureImplicitWallet: () => Promise<void>;
  markWalletBackupConfirmed: () => void;
  recordWalletBackupDialogShown: (scopeId: string) => void;
  recoverFromMnemonic: (words: string[]) => Promise<{ valid: boolean; error?: string }>;
  testMintConnection: (url: string) => Promise<MintConnectionTestStatus>;
  /**
   * Internal walletOps primitive. Registers a mint and SETS it as active.
   * Application code must call `userAddAndSelectMint` instead.
   */
  _addMint: (url: string) => Promise<void>;
  /**
   * Internal walletOps primitive. Registers a mint WITHOUT changing
   * `activeMintUrl`. Application ingress must call `ingressRegisterMint` or
   * `ingressReceiveCashuToken` instead.
   */
  _addMintWithoutActivating: (url: string) => Promise<void>;
  _removeMint: (url: string) => void;
  _setActiveMint: (url: string) => void;
  getWallet: (mintUrl: string | undefined, baseAsset: MarketBaseAsset) => Promise<CashuWallet>;
  getWalletForUnit: (mintUrl: string | undefined, unit: string) => Promise<CashuWallet>;
}

export const DEFAULT_MINT_URL = normalizeUrl(
  import.meta.env.VITE_MINT_URL ?? "http://localhost:8085",
);

let _walletCache: Map<string, CashuWallet> = new Map();

function walletCacheKey(scopeId: string, mintUrl: string, baseAsset: MarketBaseAsset): string {
  return `${scopeId}::${mintUrl}::${defaultCollateralUnit(baseAsset)}`;
}

function walletUnitCacheKey(scopeId: string, mintUrl: string, unit: string): string {
  return `${scopeId}::${mintUrl}::unit:${unit}`;
}

function getSeedBytes(mnemonic: string): Uint8Array | undefined {
  if (!mnemonic) return undefined;
  return bip39.toSeed(mnemonic.split(" "));
}

async function createWallet(
  url: string,
  unit: string,
  mnemonic: string,
  counterSource?: CounterSource,
): Promise<CashuWallet> {
  const seedBytes = getSeedBytes(mnemonic);
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (!seedBytes || scopeId === null) throw new Error("The wallet profile is unavailable.");
  return createSeedWallet(
    url,
    unit,
    seedBytes,
    counterSource ?? createActiveBrowserWalletCounterSource(db, scopeId, { mintUrl: url, unit }),
  );
}

async function createSeedWallet(
  url: string,
  unit: string,
  seed: Uint8Array,
  counterSource: CounterSource,
): Promise<CashuWallet> {
  const mint = new CashuMint(url);
  const wallet = new CashuWallet(mint, {
    unit,
    bip39seed: seed.slice(),
    counterSource,
    selectProofs: selectWalletProofs,
  });
  await wallet.loadMint();
  return wallet;
}

/**
 * The scope ID of a stored seed, or null for a stored value that is not a valid
 * BIP-39 phrase. It never throws, so that a bad value cannot stop hydration.
 */
export function storedSeedScopeId(mnemonic: unknown): string | null {
  try {
    if (typeof mnemonic !== "string" || !bip39.validate(mnemonic.trim().split(/\s+/))) {
      return null;
    }
    return browserWalletScopeIdFromMnemonic(mnemonic);
  } catch {
    return null;
  }
}

export let failedWallet: BitcasterDB | null = null;
export async function openStoredWallet() {
  if (!storedSeedScopeId(useWalletStore.getState().mnemonic)) return true;
  const target = db;
  const opened = await target.open().catch(() => null);
  failedWallet = opened ? null : target;
  return !failedWallet;
}

function activateWalletProfile(mnemonic: string): void {
  setActiveBrowserWalletProfile(mnemonic);
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (scopeId !== null) activateBrowserWalletDatabase(scopeId);
}

function requestWalletStoragePersistence(mnemonic: string): void {
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (scopeId !== null) requestBrowserWalletStoragePersistence(scopeId);
}

/** The pending orders of this tab and of storage, where another tab can store an order. */
export function pendingOrders(): PendingTrade[] {
  const stored = JSON.parse(
    localStorage.getItem(usePendingTradesStore.persist.getOptions().name!) ?? "null",
  );
  const byOrderId: Record<string, PendingTrade> = {
    ...stored?.state?.byOrderId,
    ...usePendingTradesStore.getState().byOrderId,
  };
  return Object.values(byOrderId);
}

export function hasPendingOrders() {
  return pendingOrders().length > 0;
}

function deviceKey() {
  const state = useSettingsStore.getState();
  const account = readBrowserAccountState(localStorage);
  if (account.kind === "interrupted-removal" || account.kind === "recovery-required")
    throw new SecretWriterLockError(secretsChangedMessage());
  const stored = JSON.parse(
    localStorage.getItem(useSettingsStore.persist.getOptions().name!) ?? "null",
  )?.state;
  if (
    (stored?.nostrSignerMode ?? "none") !== state.nostrSignerMode ||
    (stored?.nsecSecret ?? null) !== state.nsecSecret
  )
    throw new SecretWriterLockError(secretsChangedMessage());
  return resolveNsecIdentity(state.nsecSecret)?.publicKey ?? state.signerPublicKey;
}

/** Commit under the writer lock. A failed wallet write leaves the signer for recovery. */
export function commitBrowserAccount(
  pairedPubkey: string | null,
  signer?: NostrIdentityState & { signerBackupDialogShownPubkey?: string },
  seed?: Partial<WalletState> & { mnemonic: string },
) {
  const wallet = useWalletStore.getState();
  const mnemonic = seed?.mnemonic ?? wallet.mnemonic;
  const account = readBrowserAccountState(localStorage);
  const nsec = (signer ?? useSettingsStore.getState()).nsecSecret;
  if (
    !holdsSecretWriterLock() ||
    db === failedWallet ||
    account.kind === "recovery-required" ||
    account.kind === "interrupted-removal" ||
    (account.kind !== "visitor" && account.publicKey && account.publicKey !== pairedPubkey) ||
    (pairedPubkey &&
      (!validPublicKey(pairedPubkey) ||
        (mnemonic && !isValidBrowserAccountPair(mnemonic, pairedPubkey, nsec)))) ||
    (mnemonic && !storedSeedScopeId(mnemonic))
  )
    throw new SecretWriterLockError(secretsChangedMessage());
  if (signer) useSettingsStore.getState().commitNostrIdentity(signer, null);
  if (seed || (mnemonic && pairedPubkey && (signer || !wallet.pairedPubkey)))
    useWalletStore.setState({ ...seed, mnemonic, pairedPubkey });
}

export async function unusedGeneratedSeed(mnemonic: string) {
  const raw = JSON.parse(localStorage.getItem(WALLET_STORAGE_KEY) ?? "null")?.state;
  if (
    raw?.mnemonic !== mnemonic ||
    raw.pairedPubkey === undefined ||
    raw.snapshotAttempted !== false ||
    raw.removed !== false
  )
    return false;
  const scope = storedSeedScopeId(mnemonic);
  const record = readPasskeyRecord();
  return (
    !!scope &&
    !record.pending &&
    !record.passkeys.length &&
    !useWalletStore.getState().snapshotAttempted &&
    activeBrowserWalletScopeId() === scope &&
    db.name === browserWalletDatabaseName(scope) &&
    (await isBrowserSeedGeneratedHere(scope)) &&
    !(await db.walletCounterCursors.count()) &&
    !(await db.nut20QuoteKeyCounters.get(scope)) &&
    !(await hasPendingWalletWork(db, scope)) &&
    !hasPendingOrders()
  );
}

/**
 * A seed entry makes the seed restore run for the entered wallet (ADR-039).
 * The write starts before the profile activates, so the first recovery pass
 * waits for it.
 */
function recordBrowserSeedEntry(mnemonic: string): void {
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (scopeId !== null) void recordEnteredBrowserSeed(scopeId).catch(() => undefined);
}

/**
 * Store an entered seed on a device with no seed, and start the seed restore
 * for it (ADR-039). The caller holds the secret writer lock.
 */
export function enterSeed(
  mnemonic: string,
  seedState: Pick<WalletState, "walletBackupState" | "pairedPubkey"> &
    Partial<Pick<WalletState, "walletBackupDialogShownScopeId" | "snapshotAttempted">>,
  signer?: NostrIdentityState,
): void {
  if (signer && useWalletStore.getState().mnemonic)
    throw new SecretWriterLockError(secretsChangedMessage());
  commitBrowserAccount(seedState.pairedPubkey, signer, {
    mnemonic,
    setupComplete: true,
    removed: false,
    snapshotAttempted: false,
    walletBackupDialogShownScopeId: null,
    ...seedState,
  });
  _walletCache = new Map();
  recordBrowserSeedEntry(mnemonic);
  activateWalletProfile(mnemonic);
  requestWalletStoragePersistence(mnemonic);
}

/**
 * Store the seed of a passkey vault on a device with no seed (ADR-017
 * "Restore with passkey"). The caller holds the secret writer lock, and it
 * checked in the same task that this tab and storage hold no seed. It is a
 * seed entry, so the seed restore and the index restore run as after a typed
 * phrase. The seed needs a written backup, and it gets no backup dialog.
 */
export function enterPasskeySeed(mnemonic: string, pairedPubkey: string): void {
  if (!holdsSecretWriterLock()) throw new Error("A seed write needs the secret writer lock.");
  const scopeId = storedSeedScopeId(mnemonic);
  if (scopeId === null) throw new Error("The passkey vault seed is invalid.");
  if (
    useWalletStore.getState().mnemonic.trim() !== "" ||
    readPersistedWalletSecrets(localStorage).seedWords !== null
  ) {
    throw new Error("A passkey restore never replaces a seed.");
  }
  _walletCache = new Map();
  enterSeed(mnemonic, {
    pairedPubkey,
    snapshotAttempted: true,
    walletBackupState: "needs_backup",
    walletBackupDialogShownScopeId: scopeId,
  });
}

export function walletSecrets(state: WalletState = useWalletStore.getState()): string {
  if (!state.mnemonic && !state.removed) return "";
  const { mnemonic, pairedPubkey, snapshotAttempted, removed } = state;
  return JSON.stringify([mnemonic, pairedPubkey, snapshotAttempted, removed]);
}

/** A stale release 8 page can erase the only stored copy of this tab's seed. */
function storageLostSeed(): boolean {
  const { mnemonic, removed } = useWalletStore.getState();
  if (removed || !validSeed(mnemonic)) return false;
  try {
    if (localStorage.getItem(ACCOUNT_REMOVAL_KEY) !== null) return false;
    const raw = localStorage.getItem(WALLET_STORAGE_KEY);
    if (raw === null) return true;
    const stored = JSON.parse(raw)?.state;
    return stored?.mnemonic === "" && !stored.removed;
  } catch {
    return false;
  }
}

export async function reloadStoredSeed(): Promise<void> {
  if (storageLostSeed()) {
    // Keep the seed in memory if the lock or the storage write fails.
    if (holdsSecretWriterLock()) await syncStoredSeed();
    else await withSecretWriterLock(syncStoredSeed).catch(() => undefined);
    return;
  }
  if (
    useWalletStore.getState().mnemonic &&
    readBrowserAccountState(localStorage).kind === "recovery-required"
  )
    return;
  if ((await loadStoredSecrets(useWalletStore, walletSecrets)) === "changed")
    _walletCache = new Map();
}

export async function syncStoredSeed(shown = walletSecrets()) {
  if (!holdsSecretWriterLock()) throw new Error("A seed write needs the secret writer lock.");
  if (storageLostSeed()) {
    const {
      mnemonic,
      pairedPubkey,
      setupComplete,
      walletBackupState,
      walletBackupDialogShownScopeId,
      snapshotAttempted,
    } = useWalletStore.getState();
    useWalletStore.setState({
      mnemonic,
      pairedPubkey,
      setupComplete,
      walletBackupState,
      walletBackupDialogShownScopeId,
      snapshotAttempted,
    });
  }
  const changed = (await syncStoredSecrets(useWalletStore, walletSecrets, shown)) === "changed";
  if (changed) _walletCache = new Map();
  return changed;
}

/**
 * Run one entry of a typed phrase under the secret writer lock. The user
 * typed the phrase for `shown`, the seed that this tab showed. An entry that
 * finds another stored seed opens it and writes nothing.
 */
async function withSeedEntryLock<T>(
  shown: string,
  entry: () => Promise<T>,
): Promise<T | { valid: false; error: string }> {
  const signer = useSettingsStore.getState();
  try {
    return await withSecretWriterLock(async () => {
      if (
        !(await syncStoredSeed(shown)) &&
        signer.nsecSecret === useSettingsStore.getState().nsecSecret &&
        signer.nostrSignerMode === useSettingsStore.getState().nostrSignerMode
      ) {
        deviceKey();
        return entry();
      }
      _walletCache = new Map();
      return { valid: false as const, error: secretsChangedMessage() };
    });
  } catch (error) {
    if (error instanceof SecretWriterLockError) return { valid: false, error: error.message };
    throw error;
  }
}

/** Create a counter source that stays bound to one active wallet profile. */
export function createBrowserWalletCounterSource(
  scopeId: string,
  mintUrl: string,
  unit: string,
): CounterSource {
  return createActiveBrowserWalletCounterSource(db, scopeId, { mintUrl, unit });
}

/**
 * Shared body of `_addMint` and `_addMintWithoutActivating`. The `activate`
 * flag is the only behavioural difference and exists explicitly so untrusted-
 * input ingress (paste/scan/NIP-17) can register a mint without retargeting
 * the user's `activeMintUrl` (P8 security review Finding 3).
 */
async function addOrUpdateMint(
  url: string,
  set: (update: (s: WalletState) => Partial<WalletState> | WalletState) => void,
  activate: boolean,
): Promise<void> {
  const shown = walletSecrets();
  const normalized = normalizeUrl(url);
  const { info, keysets, keys } = await readPublicMintMetadata(normalized);
  if (shown !== walletSecrets()) throw new SecretWriterLockError(secretsChangedMessage());
  const storedMint: StoredMint = {
    url: normalized,
    info: info as unknown as Record<string, unknown>,
    keysets,
    keys: keys[0],
  };
  set((s) => {
    const exists = s.mints.some((m) => m.url === normalized);
    return {
      mints: exists
        ? s.mints.map((m) => (m.url === normalized ? storedMint : m))
        : [...s.mints, storedMint],
      activeMintUrl: activate ? normalized : s.activeMintUrl,
      mintConnectionStatuses: {
        ...s.mintConnectionStatuses,
        [normalized]: "connected",
      },
    };
  });
}

export const useWalletStore = create<WalletState>()(
  persistWithCache(
    (set, get) => ({
      mnemonic: "",
      pairedPubkey: null,
      snapshotAttempted: false,
      removed: false,
      setupComplete: false,
      walletBackupState: "none",
      walletBackupDialogShownScopeId: null,
      mints: [],
      activeMintUrl: DEFAULT_MINT_URL,
      mintConnectionStatuses: {},

      generateMnemonic: (options) => {
        const previousWallet = get();
        if (previousWallet.mnemonic) {
          throw new Error("This device already has a seed.");
        }
        const mnemonic = options?.passkeyMnemonic ?? bip39.generate().join(" ");

        commitBrowserAccount(options?.publicKey ?? deviceKey(), options?.signer, {
          mnemonic,
          removed: false,
          snapshotAttempted: false,
          walletBackupState: "needs_backup",
          walletBackupDialogShownScopeId: options?.passkeyMnemonic
            ? storedSeedScopeId(mnemonic)
            : null,
          setupComplete: options?.setupComplete ?? previousWallet.setupComplete,
        });
        _walletCache = new Map();
        activateWalletProfile(mnemonic);
        requestWalletStoragePersistence(mnemonic);
        // A generated seed has no proofs elsewhere, so the seed restore skips it.
        const generatedScopeId = browserWalletScopeIdFromMnemonic(mnemonic);
        if (generatedScopeId !== null) {
          void recordGeneratedBrowserSeed(generatedScopeId).catch(() => undefined);
        }
        useToastStore.getState().addToast({ type: "success", message: i18n.t("wallet.created") });
      },

      ensureImplicitWallet: async () => {
        const shown = walletSecrets();
        const signer = useSettingsStore.getState();
        await withSecretWriterLock(async () => {
          if (await syncStoredSeed(shown)) {
            if (shown || !get().mnemonic) throw new SecretWriterLockError(secretsChangedMessage());
            return;
          }
          if (!get().mnemonic) {
            if (
              signer.nsecSecret !== useSettingsStore.getState().nsecSecret ||
              signer.nostrSignerMode !== useSettingsStore.getState().nostrSignerMode
            )
              throw new SecretWriterLockError(secretsChangedMessage());
            const account = readBrowserAccountState(localStorage);
            if (
              account.kind !== "visitor" &&
              (account.kind !== "legacy-incomplete" ||
                account.hasSeed ||
                account.signerSource === "implicit-generated")
            )
              throw new SecretWriterLockError(secretsChangedMessage());
            get().generateMnemonic({ setupComplete: true });
          } else {
            commitBrowserAccount(get().pairedPubkey ?? deviceKey());
            if (!get().setupComplete || get().walletBackupState === "none")
              set({
                setupComplete: true,
                ...(get().walletBackupState === "none" && { walletBackupState: "needs_backup" }),
              });
          }
        });
        await get().registerDefaultMint();
      },

      registerDefaultMint: async () => {
        const { mints } = get();
        if (!mints.some((m) => m.url === DEFAULT_MINT_URL)) {
          try {
            if (mints.length === 0) {
              await get()._addMint(DEFAULT_MINT_URL);
            } else {
              await get()._addMintWithoutActivating(DEFAULT_MINT_URL);
            }
          } catch {
            /* retry on next app load */
          }
        }
      },

      markWalletBackupConfirmed: () => set({ walletBackupState: "confirmed" }),

      recordWalletBackupDialogShown: (scopeId) => set({ walletBackupDialogShownScopeId: scopeId }),

      recoverFromMnemonic: async (words) => {
        if (words.length !== 12 && words.length !== 24) {
          return { valid: false, error: i18n.t("wallet.seedphraseWordCountError") };
        }
        if (!bip39.validate(words)) {
          return { valid: false, error: "Invalid seed phrase" };
        }
        return withSeedEntryLock(walletSecrets(get()), async () => {
          _walletCache = new Map();
          const mnemonic = words.join(" ");
          const currentMnemonic = get().mnemonic.trim();
          if (currentMnemonic === mnemonic) {
            commitBrowserAccount(get().pairedPubkey ?? deviceKey());
            set({ walletBackupState: "confirmed" });
            requestWalletStoragePersistence(mnemonic);
            return { valid: true };
          }
          if (currentMnemonic) {
            if (readPasskeyRecord().pending) {
              return { valid: false, error: i18n.t("passkey.finish") };
            }
            const scope = storedSeedScopeId(currentMnemonic);
            const database = db;
            const refused = { valid: false, error: i18n.t("wallet.usedSeed") };
            if (!scope) return refused;
            return withWalletProfileLock(scope, async () => {
              if (
                !(await unusedGeneratedSeed(currentMnemonic)) ||
                get().mnemonic !== currentMnemonic
              )
                return refused;
              enterSeed(mnemonic, {
                walletBackupState: "confirmed",
                pairedPubkey: get().pairedPubkey ?? deviceKey(),
              });
              await deleteSeedRestoreDatabase(scope);
              await database.delete();
              return { valid: true };
            });
          }
          enterSeed(mnemonic, { walletBackupState: "confirmed", pairedPubkey: deviceKey() });
          return { valid: true };
        });
      },

      testMintConnection: async (url: string): Promise<MintConnectionTestStatus> => {
        const normalized = normalizeUrl(url);
        if (!normalized.startsWith("http://") && !normalized.startsWith("https://")) {
          set((s) => ({
            mintConnectionStatuses: { ...s.mintConnectionStatuses, [normalized]: "failed" },
          }));
          return "failed";
        }
        set((s) => ({
          mintConnectionStatuses: { ...s.mintConnectionStatuses, [normalized]: "connecting" },
        }));
        try {
          const res = await fetch(`${normalized}/v1/info`);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          set((s) => ({
            mintConnectionStatuses: { ...s.mintConnectionStatuses, [normalized]: "connected" },
          }));
          return "connected";
        } catch {
          set((s) => ({
            mintConnectionStatuses: { ...s.mintConnectionStatuses, [normalized]: "failed" },
          }));
          return "failed";
        }
      },

      _addMint: async (url: string) => {
        await addOrUpdateMint(url, set, /* activate */ true);
      },

      _addMintWithoutActivating: async (url: string) => {
        await addOrUpdateMint(url, set, /* activate */ false);
      },

      _setActiveMint: (url: string) => {
        const normalized = normalizeUrl(url);
        set((s) => (s.mints.some((m) => m.url === normalized) ? { activeMintUrl: normalized } : s));
      },

      _removeMint: (url: string) => {
        const { mints } = get();
        if (mints.length <= 1) return;
        set((s) => ({
          mints: s.mints.filter((m) => m.url !== url),
          activeMintUrl:
            s.activeMintUrl === url ? s.mints.find((m) => m.url !== url)!.url : s.activeMintUrl,
        }));
      },

      getWallet: async (
        mintUrl: string | undefined,
        baseAsset: MarketBaseAsset,
      ): Promise<CashuWallet> => {
        const url = normalizeUrl(mintUrl ?? get().activeMintUrl);
        const mnemonic = get().mnemonic;
        const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
        if (scopeId === null || activeBrowserWalletScopeId() !== scopeId) {
          throw new Error("The wallet profile is unavailable.");
        }
        const cacheKey = walletCacheKey(scopeId, url, baseAsset);
        const cached = _walletCache.get(cacheKey);
        if (cached) return cached;

        const unit = defaultCollateralUnit(baseAsset);
        const wallet = await createWallet(url, unit, mnemonic);
        _walletCache.set(cacheKey, wallet);
        return wallet;
      },

      getWalletForUnit: async (mintUrl: string | undefined, unit: string): Promise<CashuWallet> => {
        const url = normalizeUrl(mintUrl ?? get().activeMintUrl);
        const mnemonic = get().mnemonic;
        const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
        if (scopeId === null || activeBrowserWalletScopeId() !== scopeId) {
          throw new Error("The wallet profile is unavailable.");
        }
        const cacheKey = walletUnitCacheKey(scopeId, url, unit);
        const cached = _walletCache.get(cacheKey);
        if (cached) return cached;

        const wallet = await createWallet(url, unit, mnemonic);
        _walletCache.set(cacheKey, wallet);
        return wallet;
      },
    }),
    {
      name: WALLET_STORAGE_KEY,
      cacheFields: ["mintConnectionStatuses"],
      // A build before the backup dialog stores no dialog flag. A confirmed seed
      // gets no dialog; another seed gets it once at this load. Keep the storage
      // version: a rollback to that build must still read this state.
      merge: (persisted, current) => {
        if (typeof persisted !== "object" || persisted === null) return current;
        const stored = {
          pairedPubkey: null,
          snapshotAttempted: false,
          removed: false,
          ...persisted,
        } as Partial<WalletState>;
        if ("walletBackupDialogShownScopeId" in stored) return { ...current, ...stored };
        const scopeId =
          stored.walletBackupState === "confirmed" ? storedSeedScopeId(stored.mnemonic) : null;
        return { ...current, ...stored, walletBackupDialogShownScopeId: scopeId };
      },
      partialize: (state) => ({
        mnemonic: state.mnemonic,
        pairedPubkey: state.pairedPubkey,
        snapshotAttempted: state.snapshotAttempted,
        removed: state.removed,
        setupComplete: state.setupComplete,
        walletBackupState: state.walletBackupState,
        walletBackupDialogShownScopeId: state.walletBackupDialogShownScopeId,
        mints: state.mints,
        activeMintUrl: state.activeMintUrl,
      }),
      onRehydrateStorage: () => {
        const account = readBrowserAccountState(localStorage);
        return (state) => {
          const seed = state?.mnemonic ?? "";
          activateWalletProfile(
            (account.kind !== "interrupted-removal" || !account.marker) && storedSeedScopeId(seed)
              ? seed
              : "",
          );
        };
      },
    },
  ),
);

guardStoredSecrets(useWalletStore, {
  secretsOf: walletSecrets,
  fields: [
    "mnemonic",
    "walletBackupState",
    "pairedPubkey",
    "snapshotAttempted",
    "removed",
    "walletBackupDialogShownScopeId",
    "setupComplete",
  ],
  reload: () => void reloadStoredSeed(),
});

/** Build private outputs without reading or changing the active wallet cache. */
export async function createUncachedWalletForMnemonicUnit(input: {
  readonly mintUrl: string;
  readonly unit: string;
  readonly mnemonic: string;
  readonly scopeId: string;
  readonly database: BitcasterDB;
  readonly requireCapturedProfile: () => void;
  readonly counterSource: CounterSource;
}): Promise<CashuWallet> {
  input.requireCapturedProfile();
  if (
    browserWalletScopeIdFromMnemonic(input.mnemonic) !== input.scopeId ||
    input.database.name !== browserWalletDatabaseName(input.scopeId) ||
    typeof input.counterSource?.reserve !== "function"
  )
    throw new Error("The private wallet profile is unavailable.");
  const wallet = await createWallet(
    normalizeUrl(input.mintUrl),
    input.unit,
    input.mnemonic,
    input.counterSource,
  );
  input.requireCapturedProfile();
  return wallet;
}

/** Build a seed-bound private draft without mutating a cached wallet. */
export async function createUncachedWalletForSeedUnit(input: {
  readonly mintUrl: string;
  readonly unit: string;
  readonly seed: Uint8Array;
  readonly scopeId: string;
  readonly database: BitcasterDB;
  readonly requireCapturedProfile: () => void;
  readonly counterSource: CounterSource;
}): Promise<CashuWallet> {
  const seed = input.seed.slice();
  input.requireCapturedProfile();
  if (
    browserWalletScope(seed).scopeId !== input.scopeId ||
    input.database.name !== browserWalletDatabaseName(input.scopeId) ||
    typeof input.counterSource?.reserve !== "function"
  )
    throw new Error("The private wallet profile is unavailable.");
  const wallet = await createSeedWallet(
    normalizeUrl(input.mintUrl),
    input.unit,
    seed,
    input.counterSource,
  );
  input.requireCapturedProfile();
  return wallet;
}

export async function getWalletForMnemonicUnit(
  mintUrl: string,
  unit: string,
  mnemonic: string,
): Promise<CashuWallet> {
  const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
  if (scopeId === null || activeBrowserWalletScopeId() !== scopeId) {
    throw new Error("The wallet profile changed during funded work.");
  }
  const url = normalizeUrl(mintUrl);
  const cacheKey = walletUnitCacheKey(scopeId, url, unit);
  const cached = _walletCache.get(cacheKey);
  if (cached) return cached;
  const wallet = await createWallet(url, unit, mnemonic);
  if (activeBrowserWalletScopeId() !== scopeId) {
    throw new Error("The wallet profile changed during funded work.");
  }
  _walletCache.set(cacheKey, wallet);
  return wallet;
}

export function useBalance(
  mintUrl: string | undefined,
  options: { readonly baseAsset: MarketBaseAsset | string },
): number {
  const normalized = mintUrl ? normalizeUrl(mintUrl) : undefined;
  const baseAsset = normalizeMarketBaseAsset(options.baseAsset);
  const mnemonic = useWalletStore((state) => state.mnemonic);
  const balance = useLiveQuery(
    async () => {
      const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
      if (scopeId === null) return 0;
      const proofs = await getCanonicalSelectableProofs(scopeId);
      if (proofs === null) throw new Error("Canonical wallet custody is unavailable");
      return proofs
        .filter(
          (p) =>
            (!normalized || p.mintUrl === normalized) &&
            !isCtfProof(p) &&
            normalizeMarketBaseAsset(p.baseAsset) === baseAsset,
        )
        .reduce((sum, p) => {
          const unit = parseCashuProofUnit(p.unit);
          return unit ? sum + cashuAmountToMarketSubunits(amountToNumber(p.amount), unit) : sum;
        }, 0);
    },
    [normalized, baseAsset, mnemonic],
    0,
  );
  return balance ?? 0;
}

export async function getBalance(
  mintUrl?: string,
  options: { baseAsset?: MarketBaseAsset | string | null } = {},
): Promise<number> {
  return getExactUnitBalance(mintUrl, defaultCollateralUnit(options.baseAsset));
}

/** Read the spendable balance for one exact Cashu unit. */
export async function getExactUnitBalance(
  mintUrl: string | undefined,
  unit: string,
): Promise<number> {
  const scopeId = activeBrowserWalletScopeId();
  if (scopeId === null) throw new Error("The wallet profile is unavailable");
  const proofs = await getCanonicalSelectableProofs(scopeId);
  if (proofs === null) throw new Error("Canonical wallet custody is unavailable");
  const normalizedMint = mintUrl ? normalizeUrl(mintUrl) : undefined;
  const exactUnit = parseCashuProofUnit(unit);
  if (!exactUnit) throw new Error(`Unsupported Cashu proof unit '${unit}'`);
  return sumProofs(
    proofs.filter(
      (proof) =>
        (!normalizedMint || proof.mintUrl === normalizedMint) &&
        !isCtfProof(proof) &&
        proof.unit === exactUnit,
    ),
  );
}

/**
 * Per-input mint fee (`input_fee_ppk`, parts-per-thousand) advertised by the
 * keysets the wallet already holds for `mintUrl`. The mint applies the same
 * `input_fee_ppk` to its primitive and conditional (CTF) keysets, so the
 * already-cached primitive keysets are a faithful proxy and no extra mint
 * round-trip is needed. Returns the max ppk across the mint's keysets, or `0`
 * when the mint advertises no fee (the first-release default).
 *
 * Read-only proxy for a *display* fee estimate — never a settlement
 * authority. With `input_fee_ppk === 0` (current bitCaster mint config) the
 * derived mint fee is `0 sats` and the trade panel shows a static label.
 */
export function useActiveMintInputFeePpk(mintUrl?: string): number {
  const normalized = mintUrl ? normalizeUrl(mintUrl) : undefined;
  return useWalletStore((s) => {
    const mint = s.mints.find((m) => (normalized ? m.url === normalized : true));
    return (mint?.keysets ?? []).reduce((max, ks) => Math.max(max, ks.input_fee_ppk ?? 0), 0);
  });
}
