import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import en from "@/i18n/locales/en.json";
import { createTestLockManager, installTestLockManager } from "@/test/webLocks";
import {
  openSecretWriterTab as openTab,
  publicKeyOf,
  storedState as stored,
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

const mocks = vi.hoisted(() => ({
  handoff: vi.fn(),
}));
vi.mock("../kormir", () => ({ setPendingKormirNsec: vi.fn() }));
vi.mock("@nostr-dev-kit/ndk-wallet", () => ({ NDKNWCWallet: class {} }));
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
}));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));
vi.mock("../browserSeedHandoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browserSeedHandoff")>()),
  handoffBrowserSeed: mocks.handoff,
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
const EXTENSION_PUBLIC_KEY = "22".repeat(32);
const IMPORTED_KEY = "11".repeat(32);
const OLD_KEY = nip19.nsecEncode(new Uint8Array(32).fill(0x33));
const SEED_1 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED_2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const SEED_3 = "letter advice cage absurd amount doctor acoustic avoid letter advice cage above";
const CHANGED = en.auth.secretsChanged;
const BUSY = en.auth.secretLockBusy;

/** A wallet that an earlier page load stored. Each tab opens it at hydration. */
function storeWallet(mnemonic: string): void {
  storeState("bitcaster-wallet", { mnemonic, walletBackupState: "confirmed" });
}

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
    mocks.handoff.mockReset();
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
      storeState("bitcaster-settings", { nostrSignerMode: "nip07", signerSource: "nip07" });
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
      expect(await tab.identity.disconnectNostrIdentity()).toEqual({ ok: false, error: BUSY });
    } finally {
      release.resolve();
      await otherTab;
    }
    expect(stored("bitcaster-settings").nsecSecret ?? null).toBeNull();
    expect(stored("bitcaster-wallet").mnemonic ?? "").toBe("");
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

  it("a store write in a stale tab keeps the seed that another tab created", async () => {
    const first = await openTab();
    const stale = await openTab();
    await first.wallet.getState().ensureImplicitWallet();
    const created = stored("bitcaster-wallet").mnemonic;
    expect(typeof created).toBe("string");
    const loaded = until(stale.wallet, (state) => state.mnemonic === created);

    // Any write of the store, for example a mint status.
    stale.wallet.setState({ mintConnectionStatuses: { "https://mint.example": "connected" } });

    expect(stored("bitcaster-wallet")).toMatchObject({
      mnemonic: created,
      walletBackupState: "needs_backup",
      mintConnectionStatuses: { "https://mint.example": "connected" },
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

  it("a stale tab that shows one key cannot delete another key by logging out", async () => {
    storeState("bitcaster-settings", {
      nostrSignerMode: "nsec",
      nsecSecret: OLD_KEY,
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
    });
    const first = await openTab();
    const stale = await openTab();
    expect(await first.identity.userConnectNsecIdentity(IMPORTED_KEY)).toEqual({ ok: true });
    const imported = stored("bitcaster-settings").nsecSecret;
    expect(imported).not.toBe(OLD_KEY);

    expect(await stale.identity.disconnectNostrIdentity()).toEqual({ ok: false, error: CHANGED });

    expect(stored("bitcaster-settings")).toMatchObject({
      nostrSignerMode: "nsec",
      nsecSecret: imported,
    });
    expect(stale.settings.getState().nsecSecret).toBe(imported);
    expect(stale.settings.getState().signerPublicKey).toBe(publicKeyOf(imported));
  });

  it("a logout in a current tab removes the key", async () => {
    storeState("bitcaster-settings", {
      nostrSignerMode: "nsec",
      nsecSecret: OLD_KEY,
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
    });
    const tab = await openTab();

    expect(await tab.identity.disconnectNostrIdentity()).toEqual({ ok: true });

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
    await expect(tab.identity.disconnectNostrIdentity()).rejects.toThrow(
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

  it("a seed handoff holds the lock until the new seed is stored", async () => {
    storeWallet(SEED_1);
    const first = await openTab();
    const second = await openTab();
    const handoffStarted = deferred<void>();
    const finishHandoff = deferred<void>();
    mocks.handoff.mockImplementationOnce(
      async (input: Parameters<typeof import("../browserSeedHandoff").handoffBrowserSeed>[0]) => {
        handoffStarted.resolve();
        await finishHandoff.promise;
        input.invalidateOldProfile();
        await input.activateNewProfile();
      },
    );
    const replacement = first.wallet.getState().recoverFromMnemonic(SEED_2.split(" "));
    await handoffStarted.promise;
    const otherReplacement = second.wallet.getState().recoverFromMnemonic(SEED_3.split(" "));

    expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    expect(stored("bitcaster-wallet").mnemonic).toBe(SEED_1);
    finishHandoff.resolve();

    expect(await replacement).toEqual({ valid: true });
    expect(await otherReplacement).toEqual({ valid: false, error: CHANGED });
    expect(mocks.handoff).toHaveBeenCalledOnce();
    expect(stored("bitcaster-wallet").mnemonic).toBe(SEED_2);
    expect(second.wallet.getState().mnemonic).toBe(SEED_2);
  });

  it("a seed handoff stops when the stored seed is not the seed that it replaces", async () => {
    storeWallet(SEED_1);
    const tab = await openTab();
    const checks: boolean[] = [];
    mocks.handoff.mockImplementationOnce(
      async (input: Parameters<typeof import("../browserSeedHandoff").handoffBrowserSeed>[0]) => {
        checks.push(input.isCurrentProfile());
        // A write that does not take the lock, for example from a tab of an older build.
        storeState("bitcaster-wallet", { mnemonic: SEED_3 });
        checks.push(input.isCurrentProfile());
        throw new Error("browser seed handoff profile is stale");
      },
    );

    expect((await tab.wallet.getState().recoverFromMnemonic(SEED_2.split(" "))).valid).toBe(false);
    expect(checks).toEqual([true, false]);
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
    expect(stored("bitcaster-wallet").mnemonic ?? "").toBe("");
  });
});
