import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { installTestLockManager } from "@/test/webLocks";
import {
  browserAccountRecords,
  openSecretWriterTab as openTab,
  storeBrowserAccount,
  storedState as stored,
  storeState,
} from "@/test/secretWriterTabs";
import { SECRET_WRITER_LOCK_NAME } from "../secretWriterLock";
import { ACCOUNT_REMOVAL_KEY } from "../browserAccountState";

// This file has its own window, so no tab of another test gets the storage event.
vi.mock("../kormir", () => ({ setPendingKormirNsec: vi.fn() }));
vi.mock("@nostr-dev-kit/ndk-wallet", () => ({ NDKNWCWallet: class {} }));
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
}));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));

// The first load transforms the store and signer modules. Later tabs reuse the transform.
beforeAll(async () => {
  await openTab();
}, 60_000);

let locks: ReturnType<typeof installTestLockManager>;
beforeEach(() => {
  localStorage.clear();
  locks = installTestLockManager();
  // Close each test's tabs so a previous tab cannot restore its own seed.
  const listeners = vi.spyOn(window, "addEventListener");
  // The mint is not reachable in unit tests. A wallet keeps its seed without it.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("no network in unit tests")));
  return () => {
    for (const [type, listener] of listeners.mock.calls)
      if (type === "storage") window.removeEventListener(type, listener);
    vi.restoreAllMocks();
  };
});
afterEach(() => {
  locks.restore();
  vi.unstubAllGlobals();
});

it.each(["storage event", "reload"])(
  "a live tab restores its pair after a stale release 8 wallet rewrite via %s",
  async (path) => {
    const key = "bitcaster-wallet";
    const stale = browserAccountRecords({ legacy: true, mode: "none", mnemonic: "" });
    storeBrowserAccount({});
    const tab = await openTab();
    await tab.identity.rehydratePersistedNostrIdentity();
    const { mnemonic, pairedPubkey } = tab.wallet.getState();
    expect(pairedPubkey).toBeTruthy();
    expect(pairedPubkey).toBe(tab.settings.getState().signerPublicKey);
    localStorage.setItem(key, JSON.stringify(stale[key]));
    if (path === "storage event") {
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
      await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {});
    } else await (await import("@/stores/wallet")).reloadStoredSeed();
    expect(tab.wallet.getState().mnemonic === mnemonic).toBe(true);
    expect(stored(key).mnemonic === mnemonic).toBe(true);
    expect(stored(key)).toMatchObject({
      pairedPubkey,
      setupComplete: true,
      walletBackupState: "confirmed",
    });
  },
);

it.each(["removed", "removal marker", "another seed"])(
  "a queued seed repair respects %s written before the lock is granted",
  async (change) => {
    const key = "bitcaster-wallet";
    storeBrowserAccount({});
    await openTab();
    const replacement =
      "legal winner thank year wave sausage worth useful legal winner thank yellow";
    await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {
      storeBrowserAccount({ legacy: true, mnemonic: "" });
      window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
      expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
      if (change === "removed") storeState(key, { removed: true });
      if (change === "removal marker") localStorage.setItem(ACCOUNT_REMOVAL_KEY, "{}");
      if (change === "another seed") storeBrowserAccount({ mnemonic: replacement });
    });
    await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {});
    expect(stored(key).mnemonic).toBe(change === "another seed" ? replacement : "");
  },
);

it("a storage event without a seed does not unload the seed of the tab, which stores it again", async () => {
  const tab = await openTab();
  await tab.identity.createGeneratedNostrIdentity();
  const created = tab.wallet.getState().mnemonic;
  // A stale release 8 tab read storage before the seed was stored, and wrote its state without a seed.
  const stale = browserAccountRecords({ legacy: true, mode: "none", mnemonic: "" });
  localStorage.setItem("bitcaster-wallet", JSON.stringify(stale["bitcaster-wallet"]));
  const storing = locks.manager.nextRequest(SECRET_WRITER_LOCK_NAME);

  window.dispatchEvent(
    new StorageEvent("storage", { key: "bitcaster-wallet", storageArea: localStorage }),
  );

  await storing;
  // This request gets the lock after the tab stored its seed again.
  await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => undefined);
  expect(tab.wallet.getState().mnemonic).toBe(created);
  expect(stored("bitcaster-wallet")).toMatchObject({
    mnemonic: created,
    walletBackupState: "needs_backup",
  });
});
