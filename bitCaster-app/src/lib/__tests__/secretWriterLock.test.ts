import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import en from "@/i18n/locales/en.json";
import { createTestLockManager, installTestLockManager } from "@/test/webLocks";
import {
  openSecretWriterTab as openTab,
  browserAccountRecords,
  publicKeyOf,
  storedState as stored,
  registerEmptyIndex,
  storeBrowserAccount,
  storeState,
  until,
  type SecretWriterTab,
} from "@/test/secretWriterTabs";
import {
  SECRET_WRITER_LOCK_NAME,
  SECRET_WRITER_LOCK_WAIT_MS,
  SecretWriterLockBusyError,
  SecretWriterLockUnavailableError,
  syncStoredSecrets,
  withSecretWriterLock,
} from "../secretWriterLock";

vi.mock("../kormir", () => ({ setPendingKormirNsec: vi.fn() }));
vi.mock("@nostr-dev-kit/ndk-wallet", () => ({ NDKNWCWallet: class {} }));
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
}));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// Fixed test values only.
const EXTENSION_PUBLIC_KEY = publicKeyOf(nip19.nsecEncode(new Uint8Array(32).fill(0x11)));
const IMPORTED_KEY = "11".repeat(32);
const OLD_KEY = nip19.nsecEncode(new Uint8Array(32).fill(0x33));
const SEED_1 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED_2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const CHANGED = en.auth.secretsChanged;
const BUSY = en.auth.secretLockBusy;

// The first load transforms the store and signer modules. Later tabs reuse the transform.
beforeAll(async () => {
  await openTab();
  localStorage.clear();
}, 60_000);

describe("the secret writer lock", () => {
  it("runs one writer at a time", async () => {
    const locks = createTestLockManager();
    const firstStarted = deferred<void>();
    const releaseFirst = deferred<void>();
    const order: string[] = [];
    const first = withSecretWriterLock(async () => {
      order.push("first start");
      firstStarted.resolve();
      await releaseFirst.promise;
      order.push("first end");
    }, locks);
    const second = withSecretWriterLock(async () => {
      order.push("second");
    }, locks);
    await firstStarted.promise;

    expect(locks.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    expect(order).toEqual(["first start"]);
    releaseFirst.resolve();
    await Promise.all([first, second]);
    expect(order).toEqual(["first start", "first end", "second"]);
  });

  it("runs no writer without Web Locks", async () => {
    const writer = vi.fn(async () => undefined);
    // jsdom has no Web Locks.
    await expect(withSecretWriterLock(writer)).rejects.toBeInstanceOf(
      SecretWriterLockUnavailableError,
    );
    expect(writer).not.toHaveBeenCalled();
  });

  it("stops a wait when its signal aborts, and runs no writer", async () => {
    const locks = createTestLockManager();
    const release = deferred<void>();
    const holding = withSecretWriterLock(() => release.promise, locks);
    const wait = new AbortController();
    const writer = vi.fn(async () => undefined);
    const waiting = withSecretWriterLock(writer, locks, wait.signal);
    expect(locks.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);

    wait.abort(new DOMException("The operation timed out.", "TimeoutError"));
    await expect(waiting).rejects.toBeInstanceOf(SecretWriterLockBusyError);
    release.resolve();
    await holding;
    expect(writer).not.toHaveBeenCalled();
    // A writer that the lock admits finishes after its signal aborts.
    const late = new AbortController();
    expect(
      await withSecretWriterLock(
        async () => {
          late.abort();
          return "written";
        },
        locks,
        late.signal,
      ),
    ).toBe("written");
  });

  it("bounds the wait in a browser without AbortSignal.timeout", async () => {
    // Safari 15.4 to 15.6 has Web Locks, but not AbortSignal.timeout.
    const timeout = Object.getOwnPropertyDescriptor(AbortSignal, "timeout");
    Reflect.deleteProperty(AbortSignal, "timeout");
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const locks = createTestLockManager();
      const release = deferred<void>();
      const holding = withSecretWriterLock(() => release.promise, locks);
      const writer = vi.fn(async () => undefined);
      const refused = expect(withSecretWriterLock(writer, locks)).rejects.toBeInstanceOf(
        SecretWriterLockBusyError,
      );

      await vi.advanceTimersByTimeAsync(SECRET_WRITER_LOCK_WAIT_MS - 1);
      expect(locks.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
      await vi.advanceTimersByTimeAsync(1);
      await refused;
      release.resolve();
      await holding;
      expect(writer).not.toHaveBeenCalled();
      // A writer that gets the lock stops its timer.
      expect(await withSecretWriterLock(async () => "written", locks)).toBe("written");
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
      if (timeout) Object.defineProperty(AbortSignal, "timeout", timeout);
    }
  });

  it("refuses a secret writer with a message for the user when the store has no storage", async () => {
    // Without storage, zustand adds no persist API to the store.
    const store = { getState: () => ({ secret: "" }), getInitialState: () => ({ secret: "" }) };

    await expect(syncStoredSecrets(store, (state) => state.secret)).rejects.toThrow(
      en.auth.secretStorageUnavailable,
    );
  });
});

describe("two tabs that write secrets", () => {
  let locks: ReturnType<typeof installTestLockManager>;
  let extension: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    locks = installTestLockManager();
    extension = vi.fn().mockResolvedValue(EXTENSION_PUBLIC_KEY);
    Object.defineProperty(window, "nostr", {
      configurable: true,
      value: { getPublicKey: extension },
    });
    // The mint is not reachable in unit tests. A wallet keeps its seed without it.
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("no network in unit tests")));
  });
  afterEach(() => {
    locks.restore();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each([
    ["key generation", (tab: SecretWriterTab) => tab.identity.createGeneratedNostrIdentity()],
    ["key import", (tab: SecretWriterTab) => tab.identity.userConnectNsecIdentity(IMPORTED_KEY)],
    ["extension login", (tab: SecretWriterTab) => tab.identity.userConnectNostrSignerMode("nip07")],
  ])("a %s in a stale tab keeps the key that another tab generated", async (_name, write) => {
    const first = await openTab();
    const stale = await openTab();
    expect(await first.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    const generated = stored("bitcaster-settings").nsecSecret;

    expect(await write(stale)).toEqual({ ok: false, error: CHANGED });

    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "nsec",
      nsecSecret: generated,
      signerBackupState: "needs_backup",
    });
    // The stale tab now shows the stored key, with its signer.
    expect(stale.settings.getState().nsecSecret).toBe(generated);
    expect(stale.settings.getState().signerPublicKey).toBe(publicKeyOf(generated));
    expect(extension).not.toHaveBeenCalled();
  });

  it("a key writer waits while another tab holds the lock, then sees the new identity", async () => {
    const tab = await openTab();
    const release = deferred<void>();
    // Another tab holds the lock and stores an extension identity.
    const otherTab = locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {
      await release.promise;
      storeBrowserAccount({ mode: "nip07" });
    });
    const requested = locks.manager.nextRequest(SECRET_WRITER_LOCK_NAME);
    const generation = tab.identity.createGeneratedNostrIdentity();
    await requested;

    expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    release.resolve();
    await otherTab;

    expect(await generation).toEqual({ ok: false, error: CHANGED });
    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "nip07",
      nsecSecret: null,
    });
    expect(tab.settings.getState().nostrSignerMode).toBe("nip07");
    expect(tab.settings.getState().signerPublicKey).toBe(EXTENSION_PUBLIC_KEY);
  });

  it("a writer that waits 10 seconds for the lock writes nothing", async () => {
    const tab = await openTab();
    const wait = new AbortController();
    const timeout = vi.spyOn(AbortSignal, "timeout").mockReturnValue(wait.signal);
    const release = deferred<void>();
    const otherTab = locks.manager.request(SECRET_WRITER_LOCK_NAME, () => release.promise);
    try {
      const requested = locks.manager.nextRequest(SECRET_WRITER_LOCK_NAME);
      const generation = tab.identity.createGeneratedNostrIdentity();
      await requested;
      expect(timeout).toHaveBeenCalledWith(SECRET_WRITER_LOCK_WAIT_MS);
      expect(SECRET_WRITER_LOCK_WAIT_MS).toBe(10_000);

      // The test stops the wait in place of the 10-second timer.
      wait.abort(new DOMException("The operation timed out.", "TimeoutError"));
      expect(await generation).toEqual({ ok: false, error: BUSY });
      // A later wait with the same expired signal stops at once.
      await expect(tab.wallet.getState().ensureImplicitWallet()).rejects.toThrow(BUSY);
      expect(await tab.wallet.getState().recoverFromMnemonic(SEED_1.split(" "))).toEqual({
        valid: false,
        error: BUSY,
      });
      await expect(tab.identity.prepareAccountRemoval()()).rejects.toThrow(BUSY);
    } finally {
      release.resolve();
      await otherTab;
    }
    expect(stored("bitcaster-settings").nsecSecret ?? null).toBeNull();
    expect((await openTab()).wallet.getState().mnemonic).toBe("");
  });

  it("an extension prompt does not hold the lock", async () => {
    const first = await openTab();
    const second = await openTab();
    const approval = deferred<string>();
    const asked = deferred<void>();
    extension.mockImplementationOnce(() => {
      asked.resolve();
      return approval.promise;
    });
    const login = first.identity.userConnectNostrSignerMode("nip07");
    await asked.promise;

    expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(false);
    expect(await second.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    const generated = stored("bitcaster-settings").nsecSecret;
    approval.resolve(EXTENSION_PUBLIC_KEY);

    // The user approved the extension for the identity that the first tab showed.
    expect(await login).toEqual({ ok: false, error: CHANGED });
    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "nsec",
      nsecSecret: generated,
    });
    expect(first.settings.getState().signerPublicKey).toBe(publicKeyOf(generated));
  });

  it("a wallet creation does not hold the lock while it adds the default mint", async () => {
    const tab = await openTab();
    const mintAsked = deferred<void>();
    const mintAnswer = deferred<Response>();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => {
        mintAsked.resolve();
        return mintAnswer.promise;
      }),
    );
    const creation = tab.wallet.getState().ensureImplicitWallet();
    await mintAsked.promise;

    expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(false);
    // The seed is stored before the mint request.
    expect(stored("bitcaster-wallet").mnemonic).toBe(tab.wallet.getState().mnemonic);
    mintAnswer.reject(new TypeError("no network in unit tests"));
    await creation;
    expect(tab.wallet.getState().setupComplete).toBe(true);
  });

  const mint = "https://mint.example";
  const profile = {
    pubkey: publicKeyOf(OLD_KEY),
    displayName: "Alice",
    avatar: "",
    bio: "",
    nip05: "",
    nip05verified: false,
  };
  const cache = () => JSON.parse(localStorage.getItem("bitcaster-cache") ?? "{}");

  it("adopts the release 8 cache once, including a later explicit profile clear", async () => {
    const wallet = {
      mnemonic: SEED_1,
      setupComplete: true,
      walletBackupState: "confirmed",
      walletBackupDialogShownScopeId: null,
      mints: [{ url: mint }],
      activeMintUrl: mint,
      mintConnectionStatuses: { [mint]: "connected" },
    };
    const settings = {
      baseCurrency: "JPY",
      language: "ja",
      theme: "dark",
      nostrSignerMode: "nsec",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
      relays: [{ url: "wss://custom.example", connectionStatus: "disconnected" }],
      nostrProfile: profile,
      nostrProfileFetchStatus: "found",
      nsecSecret: OLD_KEY,
      likedMarketCloseNotifications: false,
      profileIndexerEnabled: true,
      walletRestoreNoticeDismissed: false,
      signerBackupDialogShownPubkey: null,
    };
    storeState("bitcaster-wallet", wallet);
    storeState("bitcaster-settings", settings);
    const tab = await openTab();
    expect(tab.wallet.getState().mintConnectionStatuses[mint]).toBe("connected");
    expect(tab.settings.getState().nostrProfile).toEqual(profile);
    expect(cache()).toEqual({
      mintConnectionStatuses: wallet.mintConnectionStatuses,
      nostrProfile: profile,
      nostrProfileFetchStatus: "found",
    });
    expect(stored("bitcaster-wallet")).toEqual(wallet);
    expect(stored("bitcaster-settings")).toEqual(settings);
    tab.settings.getState().setProfile(null, "not-found");
    await tab.wallet.getState().testMintConnection(mint);
    storeState("bitcaster-wallet", wallet);
    storeState("bitcaster-settings", settings);
    const reload = await openTab();
    expect(reload.wallet.getState().mintConnectionStatuses[mint]).toBe("failed");
    expect(reload.settings.getState().nostrProfile).toBeNull();
    expect(reload.settings.getState().nostrProfileFetchStatus).toBe("not-found");

    reload.wallet.getState()._setActiveMint(mint);
    reload.settings.getState().setLanguage("en");
    await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {});
    const { mintConnectionStatuses, ...walletFields } = wallet;
    const { nostrProfile, nostrProfileFetchStatus, ...settingsFields } = settings;
    expect(stored("bitcaster-wallet")).toMatchObject(walletFields);
    expect(stored("bitcaster-settings")).toMatchObject({ ...settingsFields, language: "en" });
    expect(stored("bitcaster-wallet")).not.toHaveProperty("mintConnectionStatuses");
    expect(stored("bitcaster-settings")).not.toHaveProperty("nostrProfile");
    expect(stored("bitcaster-settings")).not.toHaveProperty("nostrProfileFetchStatus");
  });

  it.each([true, false])("keeps both secrets during setup (preference first=%s)", async (first) => {
    const stale = await openTab();
    const writer = await openTab();
    const lock = await import("../secretWriterLock");
    const writes = vi.spyOn(Storage.prototype, "setItem");
    await lock.withSecretWriterLock(async () => {
      writer.identity.commitRestoredNostrKey(OLD_KEY, profile.pubkey);
      if (first) writer.settings.getState().setLanguage("ja");
      writes.mockClear();
      stale.settings.getState().setProfile(profile, "found");
      expect(writes.mock.calls.map(([key]) => key)).toEqual(["bitcaster-cache"]);
      writer.wallet.getState().generateMnemonic({ setupComplete: true, passkeyMnemonic: SEED_1 });
      writes.mockClear();
      await stale.wallet.getState().testMintConnection(mint);
      expect(new Set(writes.mock.calls.map(([key]) => key))).toEqual(new Set(["bitcaster-cache"]));
      if (!first) writer.settings.getState().setLanguage("ja");
    });
    expect(stored("bitcaster-wallet").mnemonic === SEED_1).toBe(true);
    expect(stored("bitcaster-settings").nsecSecret === OLD_KEY).toBe(true);
    expect(stored("bitcaster-settings").language).toBe("ja");
    expect(cache()).toEqual({
      mintConnectionStatuses: { [mint]: "failed" },
      nostrProfile: profile,
      nostrProfileFetchStatus: "found",
    });
  });

  it("commits both secrets when cache storage fails", async () => {
    const tab = await openTab();
    const lock = await import("../secretWriterLock");
    const save = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "bitcaster-cache") throw new DOMException("full", "QuotaExceededError");
      save.call(this, key, value);
    });
    await lock.withSecretWriterLock(async () => {
      tab.identity.commitRestoredNostrKey(OLD_KEY, profile.pubkey);
      tab.settings.getState().setProfile(profile, "found");
      tab.wallet.getState().generateMnemonic({ setupComplete: true, passkeyMnemonic: SEED_1 });
    });
    expect(stored("bitcaster-settings").nsecSecret === OLD_KEY).toBe(true);
    expect(stored("bitcaster-wallet").mnemonic === SEED_1).toBe(true);
    expect(tab.settings.getState().nostrProfile).toEqual(profile);
  });

  it("a store write in a stale tab keeps the seed that another tab created", async () => {
    const first = await openTab();
    const stale = await openTab();
    await first.wallet.getState().ensureImplicitWallet();
    const created = stored("bitcaster-wallet").mnemonic;
    expect(typeof created).toBe("string");
    const loaded = until(stale.wallet, (state) => state.mnemonic === created);

    stale.wallet.setState({ mints: [{ url: mint }] });
    await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {});

    expect(stored("bitcaster-wallet")).toMatchObject({
      mnemonic: created,
      walletBackupState: "needs_backup",
      mints: [{ url: mint }],
    });
    await loaded;
    await first.wallet.getState().ensureImplicitWallet();
    expect(first.wallet.getState().mnemonic).toBe(created);
    expect(stored("bitcaster-wallet").mnemonic).toBe(created);
  });

  it("a settings write in a stale tab keeps the key that another tab generated", async () => {
    const first = await openTab();
    const stale = await openTab();
    expect(await first.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    const generated = stored("bitcaster-settings").nsecSecret;
    const signed = until(
      stale.settings,
      (state) => state.signerPublicKey === publicKeyOf(generated),
    );

    stale.settings.getState().setTheme("light");
    await locks.manager.request(SECRET_WRITER_LOCK_NAME, async () => {});

    expect(stored("bitcaster-settings")).toMatchObject({
      theme: "light",
      nostrSignerMode: "nsec",
      nsecSecret: generated,
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    });
    // The stale tab loads the stored key and signs with it.
    await signed;
    expect(stale.settings.getState().nsecSecret).toBe(generated);
    expect(first.settings.getState().nsecSecret).toBe(generated);
  });

  it("disconnects a stale extension without overwriting another tab's generated key", async () => {
    const stale = await openTab();
    const nostr = await import("../nostr");
    expect(await stale.identity.userConnectNostrSignerMode("nip07")).toEqual({ ok: true });
    expect(nostr.hasInstalledNostrSigner()).toBe(true);

    const other = await openTab();
    await other.identity.prepareAccountRemoval()({ commands: [] });
    expect(await other.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    const saved = localStorage.getItem("bitcaster-settings");
    const paired = publicKeyOf(stored("bitcaster-settings").nsecSecret);

    // The wallet rehydrates under the writer lock before the settings event arrives.
    await stale.wallet.getState().ensureImplicitWallet();

    expect(stale.wallet.getState().pairedPubkey).toBe(paired);
    expect(nostr.hasInstalledNostrSigner()).toBe(false);
    expect(stale.settings.getState().signerConnectionStatus).toBe("disconnected");
    expect(stale.settings.getState().signerPublicKey).toBeNull();
    expect(localStorage.getItem("bitcaster-settings") === saved).toBe(true);
  });

  it("a stale tab that shows one key cannot delete another key by logging out", async () => {
    storeBrowserAccount({ nsec: OLD_KEY });
    const first = await openTab();
    await registerEmptyIndex();
    const stale = await openTab();
    await first.identity.prepareAccountRemoval()({ commands: [] });
    expect(await first.identity.userConnectNsecIdentity(IMPORTED_KEY)).toEqual({ ok: true });
    const imported = stored("bitcaster-settings").nsecSecret;
    expect(imported).not.toBe(OLD_KEY);

    await expect(stale.identity.prepareAccountRemoval()()).rejects.toMatchObject({
      kind: "changed",
    });

    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "nsec",
      nsecSecret: imported,
    });
    expect(stale.settings.getState().nsecSecret).toBe(imported);
    expect(stale.settings.getState().signerPublicKey).toBe(publicKeyOf(imported));
  });

  it("a logout in a current tab removes the key", async () => {
    storeBrowserAccount({ nsec: OLD_KEY });
    const tab = await openTab();

    await registerEmptyIndex();
    await tab.identity.prepareAccountRemoval()({ commands: [] });

    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "none",
      nsecSecret: null,
    });
    expect(tab.settings.getState().signerConnectionStatus).toBe("disconnected");
  });

  it("a tab that did not install the identity guard writes no identity", async () => {
    const tab = await openTab({ guardIdentity: false });

    await expect(tab.identity.createGeneratedNostrIdentity()).rejects.toThrow(
      "guardStoredNostrIdentity",
    );
    expect(stored("bitcaster-settings").nostrSignerMode ?? "none").toBe("none");
  });

  it("a wallet creation stores the seed of this tab again after storage lost it", async () => {
    const tab = await openTab();
    await tab.wallet.getState().ensureImplicitWallet();
    const created = tab.wallet.getState().mnemonic;
    expect(stored("bitcaster-wallet").mnemonic).toBe(created);
    // For example, a clear of the site data, or a write that another tab lost.
    localStorage.removeItem("bitcaster-wallet");

    await tab.wallet.getState().ensureImplicitWallet();

    expect(tab.wallet.getState().mnemonic).toBe(created);
    expect(stored("bitcaster-wallet")).toMatchObject({
      mnemonic: created,
      walletBackupState: "needs_backup",
    });
  });

  it("a typed phrase in a stale tab keeps the wallet that another tab created", async () => {
    const first = await openTab();
    const stale = await openTab();
    await first.wallet.getState().ensureImplicitWallet();
    const created = stored("bitcaster-wallet").mnemonic;
    expect(typeof created).toBe("string");

    expect(await stale.wallet.getState().recoverFromMnemonic(SEED_2.split(" "))).toEqual({
      valid: false,
      error: CHANGED,
    });

    expect(stored("bitcaster-wallet")).toMatchObject({
      mnemonic: created,
      walletBackupState: "needs_backup",
    });
    expect(stale.wallet.getState().mnemonic).toBe(created);
  });

  it("a wallet creation in a stale tab opens the wallet that another tab entered", async () => {
    const first = await openTab();
    const stale = await openTab();
    expect(await first.wallet.getState().recoverFromMnemonic(SEED_1.split(" "))).toEqual({
      valid: true,
    });

    await stale.wallet.getState().ensureImplicitWallet();

    expect(stored("bitcaster-wallet")).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "confirmed",
    });
    expect(stale.wallet.getState().mnemonic).toBe(SEED_1);
    expect(stale.wallet.getState().walletBackupState).toBe("confirmed");
  });

  const W = "bitcaster-wallet",
    S = "bitcaster-settings";
  it.each([0, 1, 2, 3])("reloads at write boundary %i without leaking secrets", async (stop) => {
    if (stop === 1) storeBrowserAccount({ legacy: true, mode: "none", mnemonic: SEED_1 });
    const tab = await openTab();
    const log = [vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "log")];
    const save = Storage.prototype.setItem;
    const writes: string[] = [];
    const spy = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key,
      value,
    ) {
      if (key !== S && key !== W) return save.call(this, key, value);
      expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(true);
      writes.push(key);
      if (stop === 2 * writes.length - 2 || stop === 2 * writes.length - 1) {
        if (stop % 2) save.call(this, key, value);
        throw new DOMException(value, "QuotaExceededError");
      }
      save.call(this, key, value);
    });
    const result = await tab.identity.createGeneratedNostrIdentity({
      existing: tab.wallet.getState().mnemonic,
      mnemonic: SEED_1,
      nsecSecret: OLD_KEY,
    });
    spy.mockRestore();
    expect(writes).toEqual(stop < 2 ? [S] : [S, W]);
    expect(result).toEqual({ ok: false, error: en.auth.secretStorageUnavailable });
    expect(
      log.every(
        (spy) =>
          !JSON.stringify(spy.mock.calls).includes(OLD_KEY) &&
          !JSON.stringify(spy.mock.calls).includes(SEED_1),
      ),
    ).toBe(true);
    const reload = await openTab();
    await reload.identity.rehydratePersistedNostrIdentity();
    expect((reload.settings.getState().nsecSecret ?? null) === (stop ? OLD_KEY : null)).toBe(true);
    expect(reload.wallet.getState().mnemonic === (stop % 2 ? SEED_1 : "")).toBe(true);
    if (stop === 2)
      await expect(reload.wallet.getState().ensureImplicitWallet()).rejects.toThrow(CHANGED);
    if (stop === 1) expect(reload.wallet.getState().pairedPubkey).toBe(publicKeyOf(OLD_KEY));
    if (stop === 3) {
      expect(reload.wallet.getState().walletBackupState).toBe("needs_backup");
      expect(reload.settings.getState().signerBackupState).toBe("needs_backup");
      expect(reload.wallet.getState().pairedPubkey).toBe(publicKeyOf(OLD_KEY));
    }
  });

  it.each(["wallet", "settings", "language", "mint status", "deposit", "extension", "old seed"])(
    "reloads a release 8 %s rewrite",
    async (action) => {
      const mode = action === "extension" ? "nip07" : "nsec";
      const stale = action === "language" || action === "mint status";
      const memory = browserAccountRecords({
        legacy: true,
        mode: stale ? "none" : mode,
        mnemonic: stale ? "" : action === "deposit" || action === "old seed" ? SEED_2 : SEED_1,
      });
      storeBrowserAccount({ mode, mnemonic: SEED_1 });
      const key = action === "language" || action === "settings" ? S : W;
      memory[S].state.language = "ja";
      memory[W].state.mintConnectionStatuses = { [mint]: "connected" };
      localStorage.setItem(key, JSON.stringify(memory[key]));
      const before = stored(W).mnemonic,
        secret = stored(S).nsecSecret;
      const reload = await openTab();
      await reload.identity.rehydratePersistedNostrIdentity();
      expect(stored(W).mnemonic === before && stored(S).nsecSecret === secret).toBe(true);
      expect(stored(W).pairedPubkey).toBe(before ? EXTENSION_PUBLIC_KEY : undefined);
      if (key === W) expect(stored(W)).not.toHaveProperty("snapshotAttempted");
      if (action === "language") {
        expect(reload.settings.getState().signerPublicKey).toBeNull();
        expect((await import("../browserWalletProfile")).activeBrowserWalletScopeId()).toBeTruthy();
      }
    },
  );

  it("serializes two setups and rejects restore behind logout", async () => {
    const first = await openTab(),
      second = await openTab();
    const setup = await Promise.all(
      [first, second].map((tab) => tab.identity.createGeneratedNostrIdentity()),
    );
    expect(setup.filter((result) => result.ok)).toHaveLength(1);
    const owner = await openTab();
    await registerEmptyIndex();
    const logout = owner.identity.prepareAccountRemoval()({ commands: [], missing: "both" });
    const restore = owner.wallet.getState().recoverFromMnemonic(SEED_2.split(" "));
    expect(await logout).toBeNull();
    expect((await restore).valid).toBe(false);
    expect(stored(W).mnemonic).toBe("");
  });

  it("rejects a switched extension before adoption", async () => {
    extension.mockResolvedValueOnce(publicKeyOf(OLD_KEY));
    const tab = await openTab();
    expect((await tab.identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
    expect(localStorage.getItem(S)).toBeNull();
  });

  it("a writer in a browser without Web Locks writes no secret", async () => {
    locks.restore();
    const tab = await openTab();

    expect(await tab.identity.createGeneratedNostrIdentity()).toEqual({
      ok: false,
      error: en.auth.secretLockUnavailable,
    });
    expect(await tab.wallet.getState().recoverFromMnemonic(SEED_1.split(" "))).toEqual({
      valid: false,
      error: en.auth.secretLockUnavailable,
    });
    await expect(tab.wallet.getState().ensureImplicitWallet()).rejects.toThrow(
      en.auth.secretLockUnavailable,
    );
    expect(stored("bitcaster-settings").nsecSecret ?? null).toBeNull();
    expect((await openTab()).wallet.getState().mnemonic).toBe("");
  });
});
