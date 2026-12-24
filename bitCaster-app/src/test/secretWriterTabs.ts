import { onTestFinished, vi } from "vitest";
import { getPublicKey, nip19 } from "nostr-tools";

export type SecretStoreName = "bitcaster-settings" | "bitcaster-wallet";

/**
 * One browser tab: its own stores, signer, and module state over the shared
 * localStorage and lock manager. The test file mocks the relay and the
 * oracle modules.
 */
export async function openSecretWriterTab(options: { readonly guardIdentity?: boolean } = {}) {
  vi.resetModules();
  const { default: NDK } = await import("@nostr-dev-kit/ndk");
  vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);
  const { useSettingsStore } = await import("@/stores/settings");
  const { useWalletStore } = await import("@/stores/wallet");
  const identity = await import("@/lib/identityOps");
  // The app entry does this at start.
  if (options.guardIdentity !== false) identity.guardStoredNostrIdentity();
  return { settings: useSettingsStore, wallet: useWalletStore, identity };
}

export type SecretWriterTab = Awaited<ReturnType<typeof openSecretWriterTab>>;

/** The state that localStorage holds for one persisted store. */
export function storedState(name: SecretStoreName): Record<string, unknown> {
  return (
    (JSON.parse(localStorage.getItem(name) ?? "{}") as { state?: Record<string, unknown> }).state ??
    {}
  );
}

/** Write a persisted state as an earlier page load or another tab did. */
export function storeState(name: SecretStoreName, state: Record<string, unknown>): void {
  localStorage.setItem(
    name,
    JSON.stringify({ state: { ...storedState(name), ...state }, version: 0 }),
  );
}

/** Settles at the first state of the store that `holds` accepts. */
export function until<S>(
  store: { getState(): S; subscribe(listener: (state: S) => void): () => void },
  holds: (state: S) => boolean,
): Promise<void> {
  return new Promise((resolve) => {
    if (holds(store.getState())) return resolve();
    const unsubscribe = store.subscribe((state) => {
      if (!holds(state)) return;
      unsubscribe();
      resolve();
    });
  });
}

export function publicKeyOf(nsec: unknown): string {
  const decoded = nip19.decode(nsec as string);
  if (decoded.type !== "nsec") throw new Error("not an nsec");
  return getPublicKey(decoded.data);
}

export interface TestDevice {
  readonly nsec?: string | null;
  readonly mnemonic?: string;
  readonly pairedPubkey?: string;
  readonly mode?: "nsec" | "nip07" | "none";
  readonly legacy?: boolean;
  readonly generated?: boolean;
}

export const legacyWalletOnly = (mnemonic: string): TestDevice => ({
  legacy: true,
  mnemonic,
  mode: "none",
});

export const legacySignerOnly = (nsec: string | null): TestDevice => ({
  legacy: true,
  mnemonic: "",
  nsec,
  mode: nsec ? "nsec" : "nip07",
});

const fixtureKey = nip19.nsecEncode(new Uint8Array(32).fill(0x11));

export const accountKey = publicKeyOf(fixtureKey);
export const incompleteAccounts = [
  ["Continue with Nostr", { mode: "none", mnemonic: "" }],
  ["Log in with my Nostr key", legacyWalletOnly("abandon ".repeat(11) + "about")],
  ["Restore Wallet", legacySignerOnly(fixtureKey)],
  ["Reconnect", { pairedPubkey: accountKey, mnemonic: "abandon ".repeat(11) + "about" }],
] as const;

export function browserAccountRecords(device: TestDevice = {}, mint = "https://mint.example") {
  const mnemonic = device.mnemonic ?? "abandon ".repeat(11) + "about";
  const mode = device.mode ?? (device.pairedPubkey && !device.nsec ? "none" : "nsec");
  const nsecSecret = mode === "nsec" ? (device.nsec ?? fixtureKey) : null;
  const pairedPubkey =
    device.pairedPubkey ?? (mnemonic ? publicKeyOf(nsecSecret ?? fixtureKey) : null);
  const backup = device.generated ? "needs_backup" : "confirmed";
  // A release 8 write drops every field outside these two lists.
  const settings = {
    baseCurrency: "BTC",
    language: "en",
    theme: "dark",
    nostrSignerMode: mode,
    signerSource: mode === "nsec" ? (device.generated ? "implicit-generated" : "user-nsec") : mode,
    signerBackupState: mode === "none" ? "none" : mode === "nip07" ? "confirmed" : backup,
    relays: [],
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
    nsecSecret,
    likedMarketCloseNotifications: false,
    profileIndexerEnabled: true,
    walletRestoreNoticeDismissed: false,
    signerBackupDialogShownPubkey: null,
  };
  const wallet = {
    mnemonic,
    setupComplete: !!mnemonic,
    walletBackupState: mnemonic ? backup : "none",
    walletBackupDialogShownScopeId: null,
    mints: [{ url: mint }],
    activeMintUrl: mint,
    mintConnectionStatuses: {},
    ...(device.legacy ? {} : { pairedPubkey, removed: false, snapshotAttempted: false }),
  };
  return {
    "bitcaster-settings": { state: settings, version: 0 },
    "bitcaster-wallet": { state: wallet, version: 0 },
  };
}

export function storeBrowserAccount(device: TestDevice, mint?: string) {
  for (const [name, record] of Object.entries(browserAccountRecords(device, mint)))
    localStorage.setItem(name, JSON.stringify(record));
}

/** The active wallet has an acknowledged empty recovery index for logout. */
export async function registerEmptyIndex() {
  const { db } = await import("@/stores/proof-db");
  const { activeBrowserWalletScopeId } = await import("@/lib/browserWalletProfile");
  const { registerBrowserRecoveryIndex } = await import("@/lib/browserRecoveryIndex");
  await db.open();
  onTestFinished(
    registerBrowserRecoveryIndex(activeBrowserWalletScopeId()!, {
      subscribe: () => () => {},
      checkRemovalIndex: async () => ({ kind: "acknowledged", listed: [] }),
    } as never),
  );
}
