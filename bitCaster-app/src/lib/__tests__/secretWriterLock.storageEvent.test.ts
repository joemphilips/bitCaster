import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import en from "@/i18n/locales/en.json";
import { installTestLockManager } from "@/test/webLocks";
import {
  openSecretWriterTab as openTab,
  publicKeyOf,
  storedState as stored,
  until,
} from "@/test/secretWriterTabs";

// This file has its own window. A storage event reaches every tab that this window opened.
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

it("keeps another tab's note opt-out before the storage event and shows it afterwards", async () => {
  const first = await openTab();
  const other = await openTab();
  other.settings.getState().setTradeNotesEnabled(false);
  first.settings.getState().setLanguage("ja");
  await locks.manager.request("bitcaster-secret-writer", async () => {});
  expect(stored("bitcaster-settings").tradeNotesEnabled).toBe(false);

  window.dispatchEvent(new StorageEvent("storage", { key: "bitcaster-settings" }));
  await vi.waitFor(() => expect(first.settings.getState().tradeNotesEnabled).toBe(false));

  other.settings.getState().setTradeNotesEnabled(true);
  await locks.manager.request("bitcaster-secret-writer", async () => {});
  window.dispatchEvent(new StorageEvent("storage", { key: "bitcaster-settings" }));
  await vi.waitFor(() => expect(first.settings.getState().tradeNotesEnabled).toBe(true));
});

it("an idle tab loads the key and the seed that another tab stored", async () => {
  const first = await openTab();
  const idle = await openTab();
  await first.wallet.getState().ensureImplicitWallet();
  expect(await first.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
  const seed = stored("bitcaster-wallet").mnemonic;
  const key = stored("bitcaster-settings").nsecSecret;
  const loaded = Promise.all([
    until(idle.wallet, (state) => state.mnemonic === seed),
    until(idle.settings, (state) => state.signerPublicKey === publicKeyOf(key)),
  ]);

  // The browser tells the other tabs of each change of localStorage.
  for (const name of ["bitcaster-wallet", "bitcaster-settings"]) {
    window.dispatchEvent(new StorageEvent("storage", { key: name, storageArea: localStorage }));
  }

  await loaded;
  expect(idle.settings.getState().nsecSecret).toBe(key);
});

it("an extension login reports the key that another tab stored during the prompt", async () => {
  const prompting = await openTab();
  const other = await openTab();
  let markAsked!: () => void;
  const asked = new Promise<void>((resolve) => (markAsked = resolve));
  // The user does not answer the prompt.
  const getPublicKey = vi.fn(() => {
    markAsked();
    return new Promise<string>(() => {});
  });
  Object.defineProperty(window, "nostr", { configurable: true, value: { getPublicKey } });
  try {
    const login = prompting.identity.userConnectNostrSignerMode("nip07");
    await asked;
    expect(await other.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    const key = stored("bitcaster-settings").nsecSecret;

    window.dispatchEvent(
      new StorageEvent("storage", { key: "bitcaster-settings", storageArea: localStorage }),
    );

    expect(await login).toEqual({ ok: false, error: en.auth.secretsChanged });
    expect(prompting.settings.getState().nsecSecret).toBe(key);
  } finally {
    Reflect.deleteProperty(window, "nostr");
  }
});
