import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { installTestLockManager } from "@/test/webLocks";
import {
  openSecretWriterTab as openTab,
  storedState as stored,
  storeState,
} from "@/test/secretWriterTabs";
import { SECRET_WRITER_LOCK_NAME } from "../secretWriterLock";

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
  // The mint is not reachable in unit tests. A wallet keeps its seed without it.
  vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("no network in unit tests")));
});
afterEach(() => {
  locks.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("a storage event without a seed does not unload the seed of the tab, which stores it again", async () => {
  const tab = await openTab();
  await tab.wallet.getState().ensureImplicitWallet();
  const created = tab.wallet.getState().mnemonic;
  // A stale tab read storage before the seed was stored, and wrote its state without a seed.
  storeState("bitcaster-wallet", { mnemonic: "", walletBackupState: "none" });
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
