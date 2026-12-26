import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTestLockManager } from "@/test/webLocks";
import {
  legacyWalletOnly,
  storeBrowserAccount,
  storedState,
  storeState,
  registerEmptyIndex,
} from "@/test/secretWriterTabs";
import { PASSKEY_RECORD_STORAGE_KEY } from "../browserPasskeyRecord";
import { ACCOUNT_REMOVAL_KEY } from "../browserAccountState";
import { SEED_2 } from "@/test/passkeyRestoreFixture";
import { SECRET_WRITER_LOCK_NAME } from "../secretWriterLock";

const mocks = vi.hoisted(() => ({
  addMint: vi.fn().mockResolvedValue(undefined),
  invalidateOracle: vi.fn(),
}));
vi.mock("nostr-tools", async (original) => {
  const tools = await original<typeof import("nostr-tools")>();
  return { ...tools, generateSecretKey: vi.fn(tools.generateSecretKey) };
});
vi.mock("../accountRemovalBroadcast", () => ({
  onAccountRemoval: vi.fn(),
  announceAccountRemoval: vi.fn(),
}));
vi.mock("../kormir", () => ({ setPendingKormirNsec: mocks.invalidateOracle }));
vi.mock("@nostr-dev-kit/ndk-wallet", () => ({ NDKNWCWallet: class {} }));
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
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
const publicKey = "22".repeat(32);
const privateKey = "11".repeat(32);

describe("identity lifecycle with real NDK and settings", () => {
  let identity: typeof import("../identityOps");
  let nostr: typeof import("../nostr");
  let store: typeof import("@/stores/settings").useSettingsStore;
  let wallet: typeof import("@/stores/wallet").useWalletStore;
  let extension: ReturnType<typeof vi.fn>;
  let signEvent: ReturnType<typeof vi.fn>;
  let locks: ReturnType<typeof installTestLockManager>;

  beforeEach(async () => {
    vi.resetModules();
    localStorage.clear();
    locks = installTestLockManager();
    mocks.addMint.mockReset().mockResolvedValue(undefined);
    mocks.invalidateOracle.mockClear();
    extension = vi.fn().mockResolvedValue(publicKey);
    signEvent = vi.fn().mockResolvedValue({ pubkey: publicKey, sig: "signature" });
    Object.defineProperty(window, "nostr", {
      configurable: true,
      value: { getPublicKey: extension, signEvent },
    });
    const { default: NDK } = await import("@nostr-dev-kit/ndk");
    vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);
    store = (await import("@/stores/settings")).useSettingsStore;
    wallet = (await import("@/stores/wallet")).useWalletStore;
    wallet.setState({ _addMint: mocks.addMint });
    store.setState({ relays: [] });
    nostr = await import("../nostr");
    identity = await import("../identityOps");
    // The app entry installs the identity guard at start.
    identity.guardStoredNostrIdentity();
  });
  afterEach(() => {
    locks.restore();
    vi.restoreAllMocks();
  });

  /**
   * Answer the next extension request with `answer`. The result settles when
   * the extension is asked. The extension is asked before the secret writer
   * lock is requested.
   */
  function askExtension(answer: Promise<string>): Promise<void> {
    const asked = deferred<void>();
    extension.mockImplementationOnce(() => {
      asked.resolve();
      return answer;
    });
    return asked.promise;
  }

  it("reports interrupted logout when conflicting signer fields prevent removal", async () => {
    const { useToastStore } = await import("@/stores/toast");
    const { default: i18n } = await import("@/i18n");
    localStorage.setItem(ACCOUNT_REMOVAL_KEY, JSON.stringify({ walletId: null, publicKey: null }));
    storeState("bitcaster-settings", { nostrSignerMode: "nsec", signerSource: "none" });

    expect(await identity.resumeAccountRemoval()).toBe(false);
    expect(useToastStore.getState().toasts[0]?.message).toBe(i18n.t("login.interrupted"));
  });

  it("waits for extension authorization before changing mode or reporting success", async () => {
    const pending = deferred<string>();
    const asked = askExtension(pending.promise);
    const result = identity.userConnectNostrSignerMode("nip07");
    await asked;
    expect(store.getState().nostrSignerMode).toBe("none");
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
    expect(nostr.getNdk().signer).toBeUndefined();
    pending.resolve(publicKey);
    expect(await result).toEqual({ ok: true });
    expect(store.getState().nostrSignerMode).toBe("nip07");
    expect(wallet.getState().mnemonic).toBe("");
    expect(store.getState().signerConnectionStatus).toBe("connected");
    expect(nostr.getNdk().activeUser?.pubkey).toBe(publicKey);
    // The key stays known without a relay profile, so the default icon can use it.
    expect(store.getState().signerPublicKey).toBe(publicKey);
    expect(await identity.prepareAccountRemoval()({ commands: [] })).toBeNull();
    expect(store.getState().signerPublicKey).toBeNull();
  });

  it.each(["", "bad", "z".repeat(64)])("refuses invalid extension identity %s", async (key) => {
    extension.mockResolvedValue(key);
    expect((await identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
    expect(nostr.getNdk().signer).toBeUndefined();
    expect(store.getState().nostrSignerMode).toBe("none");
  });

  it.each(["{", "{}", '{"v":1,"passkeys":[],"pending":{}}'])(
    "blocks logout until explicit discard of damaged setup %s",
    async (record) => {
      await identity.createGeneratedNostrIdentity();
      store.getState().setSignerBackupState("confirmed");
      wallet.getState().markWalletBackupConfirmed();
      localStorage.setItem(PASSKEY_RECORD_STORAGE_KEY, record);
      await expect(identity.prepareAccountRemoval()()).rejects.toThrow(
        (await import("@/i18n")).default.t("passkey.finish"),
      );
      expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBe(record);
      await (await import("../browserPasskeyVault")).discardPasskeyEnrollment(null);
      expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).not.toBe(record);
    },
  );

  it("disconnects the live signer when a passkey check discovers another tab logged out", async () => {
    const { passkeyShownSecrets, requireShown } = await import("../browserPasskeyVault");
    const { withSecretWriterLock } = await import("../secretWriterLock");
    await identity.userConnectNsecIdentity(privateKey);
    const shown = passkeyShownSecrets();
    expect(nostr.hasInstalledNostrSigner()).toBe(true);
    storeState("bitcaster-settings", { nostrSignerMode: "none", nsecSecret: null });
    await expect(withSecretWriterLock(() => requireShown(shown))).rejects.toMatchObject({
      kind: "changed",
    });
    expect(nostr.hasInstalledNostrSigner()).toBe(false);
    expect(store.getState().signerPublicKey).toBeNull();
  });

  it.each([true, false])(
    "rechecks setup after waiting for the writer lock (write attempted %s)",
    async (writeAttempted) => {
      await identity.createGeneratedNostrIdentity();
      store.getState().setSignerBackupState("confirmed");
      const key = store.getState().nsecSecret;
      const mnemonic = wallet.getState().mnemonic;
      const held = deferred<void>();
      const release = deferred<void>();
      const other = locks.manager.request(SECRET_WRITER_LOCK_NAME, () => {
        held.resolve();
        return release.promise;
      });
      await held.promise;
      const logout = identity.prepareAccountRemoval()();
      expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
      const record = JSON.stringify({
        v: 1,
        passkeys: [],
        pending: {
          writeAttempted,
          credentialId: "01",
          realm: "bitcaster-local",
          walletId: "22".repeat(32),
          hasNsec: true,
          nostrPublicKey: publicKey,
          label: "bitCaster",
          createdAtSeconds: 1,
          backupEligible: true,
        },
      });
      localStorage.setItem(PASSKEY_RECORD_STORAGE_KEY, record);
      release.resolve();
      await other;
      await expect(logout).rejects.toThrow((await import("@/i18n")).default.t("passkey.finish"));
      expect((await identity.userConnectNsecIdentity(privateKey)).ok).toBe(false);
      expect((await identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
      expect(extension).not.toHaveBeenCalled();
      expect((await wallet.getState().recoverFromMnemonic(SEED_2.split(" "))).valid).toBe(false);
      expect(store.getState().nsecSecret === key).toBe(true);
      expect(wallet.getState().mnemonic === mnemonic).toBe(true);
      expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBe(record);
    },
  );

  it.each(["needs_backup", "none"] as const)(
    "refuses deletion and replacement with backup state %s",
    async (state) => {
      await identity.createGeneratedNostrIdentity();
      store.getState().setSignerBackupState(state);
      const key = store.getState().nsecSecret;
      const signer = nostr.getNdk().signer;
      expect(identity.nostrLogoutNeedsBackupConfirmation(store.getState())).toBe(true);
      expect((await identity.userConnectNsecIdentity(privateKey)).ok).toBe(false);
      expect((await identity.createGeneratedNostrIdentity()).ok).toBe(false);
      expect((await identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
      expect(store.getState().nsecSecret === key).toBe(true);
      expect(nostr.getNdk().signer).toBe(signer);
    },
  );

  it("preserves local generated-key provenance after rejected replacement", async () => {
    await identity.createGeneratedNostrIdentity();
    const old = store.getState();
    const signer = nostr.getNdk().signer;
    extension.mockRejectedValue(new Error("Denied"));
    expect((await identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
    expect(nostr.getNdk().signer).toBe(signer);
    expect(store.getState().nsecSecret === old.nsecSecret).toBe(true);
    expect(store.getState().signerSource).toBe("implicit-generated");
    expect(store.getState().signerBackupState).toBe("needs_backup");
    expect(store.getState().signerConnectionStatus).toBe("connected");
  });

  it("requires separate backup confirmation only for an unbacked local key", () => {
    const check = identity.nostrLogoutNeedsBackupConfirmation;
    const local = { ...store.getState(), nostrSignerMode: "nsec" as const, nsecSecret: privateKey };
    expect(check({ ...local, signerBackupState: "needs_backup" })).toBe(true);
    expect(check({ ...local, signerBackupState: "confirmed" })).toBe(false);
    expect(check({ ...local, nostrSignerMode: "nip07", nsecSecret: null })).toBe(false);
  });

  it("account removal supersedes a pending extension login", async () => {
    const pending = deferred<string>();
    const asked = askExtension(pending.promise);
    const result = identity.userConnectNostrSignerMode("nip07");
    await asked;
    const logout = identity.prepareAccountRemoval();
    await logout((await logout())!);
    pending.resolve(publicKey);
    expect(await result).toEqual({ ok: false, superseded: true });
    expect(nostr.getNdk().signer).toBeUndefined();
    expect(nostr.getNdk().activeUser).toBeUndefined();
    expect(store.getState().nostrSignerMode).toBe("none");
  });

  it("settles a cancelled extension request without waiting for the extension", async () => {
    const asked = askExtension(new Promise<string>(() => {}));
    const result = identity.userConnectNostrSignerMode("nip07");
    await asked;
    identity.cancelNostrLogin();
    expect(await result).toEqual({ ok: false, superseded: true });
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
  });

  it("rejects an absent extension without committing an identity", async () => {
    Object.defineProperty(window, "nostr", { configurable: true, value: undefined });
    expect((await identity.userConnectNostrSignerMode("nip07")).ok).toBe(false);
    expect(nostr.getNdk().signer).toBeUndefined();
    expect(store.getState().nostrSignerMode).toBe("none");
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
  });

  it("keeps persisted extension provenance unverified after reload rejection", async () => {
    store.setState({
      nostrSignerMode: "nip07",
      signerSource: "nip07",
      signerBackupState: "confirmed",
    });
    extension.mockRejectedValue(new Error("Denied"));
    await identity.rehydratePersistedNostrIdentity();
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
    expect(store.getState().signerSource).toBe("nip07");
    expect(nostr.getNdk().signer).toBeUndefined();
  });

  it.each([true, false])(
    "ignores late extension completion after local replacement (success=%s)",
    async (success) => {
      const pending = deferred<string>();
      const asked = askExtension(pending.promise);
      const result = identity.userConnectNostrSignerMode("nip07");
      await asked;
      await identity.userConnectNsecIdentity(privateKey);
      const selected = nostr.getNdk().signer;
      if (success) pending.resolve(publicKey);
      else pending.reject(new Error("Denied"));
      expect(await result).toEqual({ ok: false, superseded: true });
      expect(nostr.getNdk().signer).toBe(selected);
      expect(store.getState().nostrSignerMode).toBe("nsec");
      expect(store.getState().signerConnectionStatus).toBe("connected");
    },
  );

  it("does not revive an older request when the newest request fails", async () => {
    const pending = deferred<string>();
    const asked = askExtension(pending.promise);
    const result = identity.userConnectNostrSignerMode("nip07");
    await asked;
    expect((await identity.userConnectNsecIdentity("invalid")).ok).toBe(false);
    pending.resolve(publicKey);
    expect(await result).toEqual({ ok: false, superseded: true });
    expect(nostr.getNdk().signer).toBeUndefined();
  });

  it("prevents the real NDK activeUser microtask from restoring a disconnected identity", async () => {
    const unsubscribe = nostr.subscribeToNostrSignerRevision(() => {
      if (nostr.getNdk().signer) nostr.disconnectNostrSigner();
    });
    const result = await identity.userConnectNsecIdentity(privateKey);
    await Promise.resolve();
    unsubscribe();
    expect(result).toEqual({ ok: false, superseded: true });
    expect(nostr.getNdk().signer).toBeUndefined();
    expect(nostr.getNdk().activeUser).toBeUndefined();
  });

  it("retains an imported key after invalid replacement", async () => {
    expect(await identity.userConnectNsecIdentity(privateKey)).toEqual({ ok: true });
    const secret = store.getState().nsecSecret;
    expect(store.getState().signerSource).toBe("user-nsec");
    expect(store.getState().signerBackupState).toBe("confirmed");
    expect((await identity.userConnectNsecIdentity("invalid")).ok).toBe(false);
    expect(store.getState().nsecSecret === secret).toBe(true);
    expect(store.getState().nostrSignerMode).toBe("nsec");
  });

  async function persistIdentity(patch: Partial<ReturnType<typeof store.getState>>) {
    const { withSecretWriterLock } = await import("../secretWriterLock");
    await withSecretWriterLock(async () => store.setState(patch));
  }

  it("rehydrates persisted extension mode without treating cached mode as authorization", async () => {
    await persistIdentity({ nostrSignerMode: "nip07", signerSource: "nip07" });
    const pending = deferred<string>();
    extension.mockReturnValue(pending.promise);
    const result = identity.rehydratePersistedNostrIdentity();
    await Promise.resolve();
    expect(store.getState().signerConnectionStatus).toBe("connecting");
    expect(nostr.getNdk().signer).toBeUndefined();
    pending.resolve(publicKey);
    await result;
    expect(store.getState().signerConnectionStatus).toBe("connected");
    expect(store.getState().signerPublicKey).toBe(publicKey);
  });

  it.each([true, false])(
    "rehydration atomically keeps only the authorized identity's cached profile (matching=%s)",
    async (matching) => {
      const profile = {
        pubkey: matching ? publicKey : "33".repeat(32),
        displayName: "Cached profile",
        avatar: "",
        bio: "",
        nip05: "",
        nip05verified: false,
      };
      await persistIdentity({
        nostrSignerMode: "nip07",
        signerSource: "nip07",
        nostrProfile: profile,
        nostrProfileFetchStatus: "found",
      });
      const connectedProfiles: Array<string | null> = [];
      const unsubscribe = store.subscribe((state) => {
        if (state.signerConnectionStatus === "connected") {
          connectedProfiles.push(state.nostrProfile?.pubkey ?? null);
        }
      });
      await identity.rehydratePersistedNostrIdentity();
      unsubscribe();
      expect(connectedProfiles.length).toBeGreaterThan(0);
      expect(connectedProfiles.every((key) => key === (matching ? publicKey : null))).toBe(true);
      expect(store.getState().nostrProfile).toEqual(matching ? profile : null);
      expect(store.getState().nostrProfileFetchStatus).toBe(matching ? "found" : "idle");
    },
  );

  it("ignores a rejected reload attempt after an explicit local connection", async () => {
    await persistIdentity({ nostrSignerMode: "nip07", signerSource: "nip07" });
    const pending = deferred<string>();
    extension.mockReturnValue(pending.promise);
    const result = identity.rehydratePersistedNostrIdentity();
    await Promise.resolve();
    await identity.userConnectNsecIdentity(privateKey);
    pending.reject(new Error("Denied"));
    await result;
    expect(store.getState().nostrSignerMode).toBe("nsec");
    expect(store.getState().signerConnectionStatus).toBe("connected");
  });

  it("does not start deferred hydration after a newer disconnect", async () => {
    await persistIdentity({ nostrSignerMode: "nip07", signerSource: "nip07" });
    let hydrated!: () => void;
    vi.spyOn(store.persist, "hasHydrated").mockReturnValue(false);
    vi.spyOn(store.persist, "onFinishHydration").mockImplementation((callback) => {
      hydrated = () => callback(store.getState());
      return () => {};
    });
    const result = identity.rehydratePersistedNostrIdentity();
    identity.cancelNostrLogin();
    hydrated();
    await result;
    expect(extension).not.toHaveBeenCalled();
  });

  it("preserves generated-key provenance on local rehydration", async () => {
    await persistIdentity({
      nostrSignerMode: "nsec",
      nsecSecret: privateKey,
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    });
    await identity.rehydratePersistedNostrIdentity();
    expect(store.getState().signerSource).toBe("implicit-generated");
    expect(store.getState().signerBackupState).toBe("needs_backup");
    expect(store.getState().signerConnectionStatus).toBe("connected");
  });

  it("does not persist runtime connection status", async () => {
    await identity.userConnectNsecIdentity(privateKey);
    const persisted = JSON.parse(localStorage.getItem("bitcaster-settings") ?? "{}");
    expect(persisted.state).toBeDefined();
    expect(persisted.state.signerConnectionStatus).toBeUndefined();
  });

  it.each(["nip07", "nsec", "passkey"])(
    "does not start a default picture for %s",
    async (source) => {
      const media = await import("../browserNostrProfileMedia");
      const publish = vi.spyOn(media, "publishDefaultPicture").mockResolvedValue(undefined);
      vi.spyOn(nostr, "fetchAndStoreNostrProfile").mockImplementation(async () => {
        store.getState().setProfile(null, "not-found");
      });
      if (source === "passkey") {
        const { withSecretWriterLock } = await import("../secretWriterLock");
        const { nip19, getPublicKey } = await import("nostr-tools");
        const key = new Uint8Array(32).fill(17);
        const nsec = nip19.nsecEncode(key);
        const { commitBrowserAccount } = await import("@/stores/wallet");
        const attempt = await withSecretWriterLock(async () => {
          const restored = identity.prepareRestoredNostrKey(nsec, getPublicKey(key));
          commitBrowserAccount(getPublicKey(key), restored.signer);
          return restored.attempt;
        });
        await identity.installRestoredNostrKey(nsec, attempt);
      } else if (source === "nsec") await identity.userConnectNsecIdentity(privateKey);
      else await identity.userConnectNostrSignerMode("nip07");
      await vi.dynamicImportSettled();
      expect(store.getState().nostrProfileFetchStatus).toBe("not-found");
      expect(publish).not.toHaveBeenCalled();
    },
  );

  it("starts a default picture only for a newly generated account and ignores upload failure", async () => {
    const started = deferred<string>();
    const media = await import("../browserNostrProfileMedia");
    const publish = vi.spyOn(media, "publishDefaultPicture").mockImplementation(async (key) => {
      started.resolve(key);
      throw new Error("upload failed");
    });
    vi.spyOn(nostr, "fetchAndStoreNostrProfile").mockImplementation(async () => {
      store.getState().setProfile(null, "not-found");
    });
    expect(await identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    expect(await started.promise).toBe(store.getState().signerPublicKey);
    await identity.refreshNostrProfile();
    expect(publish).toHaveBeenCalledTimes(1);
    expect(store.getState().nostrProfileFetchStatus).toBe("not-found");
  });

  it("stores the independent outputs of the Nostr and BIP-39 generators together", async () => {
    const { generateSecretKey, nip19 } = await import("nostr-tools");
    const bip39 = await import("../bip39");
    const key = new Uint8Array(32).fill(17);
    const words = bip39.generate();
    vi.mocked(generateSecretKey).mockReturnValueOnce(key);
    const generate = vi.spyOn(bip39, "generate").mockReturnValueOnce(words);

    expect(await identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    expect(generate).toHaveBeenCalledWith();
    expect(store.getState().nsecSecret === nip19.nsecEncode(key)).toBe(true);
    expect(wallet.getState().mnemonic === words.join(" ")).toBe(true);
    expect(store.getState().signerSource).toBe("implicit-generated");
    expect(store.getState().signerBackupState).toBe("needs_backup");
    expect(wallet.getState().walletBackupState).toBe("needs_backup");
    expect(storedState("bitcaster-settings").nsecSecret === store.getState().nsecSecret).toBe(true);
    expect(storedState("bitcaster-wallet").mnemonic === words.join(" ")).toBe(true);
  });

  it.each(["generate", "import"])(
    "keeps an existing confirmed wallet on key %s",
    async (action) => {
      const words = (await import("../bip39")).generate();
      expect(await wallet.getState().recoverFromMnemonic(words)).toEqual({ valid: true });

      const result =
        action === "generate"
          ? await identity.createGeneratedNostrIdentity()
          : await identity.userConnectNsecIdentity(privateKey);
      expect(result.ok).toBe(true);
      expect(wallet.getState().mnemonic === words.join(" ")).toBe(true);
      expect(wallet.getState().walletBackupState).toBe("confirmed");
      expect(storedState("bitcaster-wallet").pairedPubkey).toBe(store.getState().signerPublicKey);
    },
  );

  it.each(["unused", "counter", "failed deposit", "snapshot"])(
    "limits seed entry on a generated wallet (%s)",
    async (use) => {
      await identity.createGeneratedNostrIdentity();
      const { db } = await import("@/stores/proof-db");
      const { activeBrowserWalletScopeId } = await import("../browserWalletProfile");
      const { mnemonic, pairedPubkey, recoverFromMnemonic } = wallet.getState();
      if (use === "failed deposit")
        await db.nut20QuoteKeyCounters.put({ scopeId: activeBrowserWalletScopeId()!, next: 1 });
      if (use === "counter")
        await db.walletCounterCursors.put({
          scopeId: activeBrowserWalletScopeId()!,
          keysetId: "01".repeat(33),
          next: 1,
        });
      if (use === "snapshot") {
        const { withSecretWriterLock } = await import("../secretWriterLock");
        await withSecretWriterLock(async () => wallet.setState({ snapshotAttempted: true }));
      }
      expect((await recoverFromMnemonic(SEED_2.split(" "))).valid).toBe(use === "unused");
      expect(wallet.getState().mnemonic === (use === "unused" ? SEED_2 : mnemonic)).toBe(true);
      expect(wallet.getState().pairedPubkey).toBe(pairedPubkey);
    },
  );

  it("a wallet-only restore refuses another key", async () => {
    await identity.userConnectNsecIdentity(privateKey, undefined, {
      publicKey: null,
      wallet: "generate",
    });
    const key = store.getState().signerPublicKey;
    storeState("bitcaster-settings", {
      nostrSignerMode: "none",
      signerSource: "none",
      nsecSecret: null,
    });
    await identity.reloadStoredIdentity();
    const before = storedState("bitcaster-wallet");
    expect(before.pairedPubkey).toBe(key);
    expect(before.mnemonic).toBeTruthy();
    for (const login of [
      () => identity.userConnectNsecIdentity("33".repeat(32)),
      () => identity.userConnectNostrSignerMode("nip07"),
      () => identity.createGeneratedNostrIdentity(),
    ]) {
      expect(await login()).toMatchObject({ ok: false, error: expect.stringContaining("npub1") });
      expect(storedState("bitcaster-wallet")).toEqual(before);
      expect(nostr.hasInstalledNostrSigner()).toBe(false);
    }
    expect((await identity.userConnectNsecIdentity(privateKey)).ok).toBe(true);
  });

  it.each(["nip07", "nsec", "rehydrate"])(
    "disconnects a signer incompatible with another tab's pair (%s)",
    async (mode) => {
      if (mode === "nsec") await identity.userConnectNsecIdentity(privateKey);
      else await identity.userConnectNostrSignerMode("nip07");
      const signer = nostr.getNdk().signer!;
      storeState("bitcaster-wallet", { mnemonic: SEED_2, pairedPubkey: "33".repeat(32) });
      if (mode === "rehydrate") await wallet.persist.rehydrate();
      else {
        const event = {
          kind: 1,
          pubkey: store.getState().signerPublicKey!,
          content: "",
          tags: [],
          created_at: 1,
        };
        await expect(signer.sign(event)).rejects.toThrow(/account changed/);
      }
      expect(nostr.hasInstalledNostrSigner()).toBe(false);
      expect(store.getState().signerConnectionStatus).toBe("disconnected");
    },
  );

  const event = { kind: 1, pubkey: publicKey, content: "", tags: [], created_at: 1 };

  it("never asks the extension to sign before commit", async () => {
    storeBrowserAccount(legacyWalletOnly(SEED_2));
    await wallet.persist.rehydrate();
    const writes = vi.spyOn(Storage.prototype, "setItem");
    expect(await identity.userConnectNostrSignerMode("nip07")).toEqual({ ok: true });
    expect(
      writes.mock.calls
        .map(([key]) => key)
        .filter((key) => key === "bitcaster-settings" || key === "bitcaster-wallet"),
    ).toEqual(["bitcaster-settings", "bitcaster-wallet"]);
    expect(storedState("bitcaster-wallet").pairedPubkey).toBe(publicKey);
    expect(signEvent).not.toHaveBeenCalled();
    await expect(nostr.getNdk().signer!.sign(event)).resolves.toBe("signature");
  });

  it.each(["nip07", "nsec"])("a Nostr-only login with no wallet can sign (%s)", async (mode) => {
    if (mode === "nip07") await identity.userConnectNostrSignerMode("nip07");
    else await identity.userConnectNsecIdentity(privateKey);
    const pubkey = store.getState().signerPublicKey!;
    await expect(nostr.getNdk().signer!.sign({ ...event, pubkey })).resolves.toBeTruthy();
    expect(storedState("bitcaster-wallet").mnemonic ?? "").toBe("");
    expect(store.getState().signerConnectionStatus).toBe("connected");
  });

  it("keeps the session when the extension rejects signing", async () => {
    await identity.userConnectNostrSignerMode("nip07", { publicKey, wallet: "generate" });
    const signer = nostr.getNdk().signer!;
    const error = new Error("Signer unavailable");
    signEvent.mockRejectedValueOnce(error);
    await expect(signer.sign(event)).rejects.toBe(error);
    expect(nostr.getNdk().signer).toBe(signer);
    expect(store.getState().signerConnectionStatus).toBe("connected");
  });

  it("discards the signature if the persisted pair changes while signing", async () => {
    await identity.userConnectNostrSignerMode("nip07", { publicKey, wallet: "generate" });
    const pending = deferred<{ pubkey: string; sig: string }>();
    signEvent.mockReturnValueOnce(pending.promise);
    const signing = nostr.getNdk().signer!.sign(event);
    storeState("bitcaster-wallet", { mnemonic: SEED_2, pairedPubkey: "33".repeat(32) });
    pending.resolve({ pubkey: publicKey, sig: "signature" });
    await expect(signing).rejects.toThrow("The paired account changed.");
    expect(nostr.hasInstalledNostrSigner()).toBe(false);
  });

  it("accepts a matching signature without asking for the public key again", async () => {
    await identity.userConnectNostrSignerMode("nip07", { publicKey, wallet: "generate" });
    extension.mockClear();
    await expect(nostr.getNdk().signer!.sign(event)).resolves.toBe("signature");
    expect(signEvent).toHaveBeenCalledExactlyOnceWith(event);
    expect(extension).not.toHaveBeenCalled();
  });

  it("discards a signature from a different account and stays disconnected on reload", async () => {
    await identity.userConnectNostrSignerMode("nip07", { publicKey, wallet: "generate" });
    signEvent.mockResolvedValueOnce({ pubkey: "33".repeat(32), sig: "wrong signature" });
    await expect(nostr.getNdk().signer!.sign(event)).rejects.toThrow(
      "The extension account changed.",
    );
    expect(nostr.hasInstalledNostrSigner()).toBe(false);
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
    extension.mockResolvedValue("33".repeat(32));
    await identity.rehydratePersistedNostrIdentity();
    expect(nostr.hasInstalledNostrSigner()).toBe(false);
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
    expect(wallet.getState().pairedPubkey).toBe(publicKey);
  });

  it("checks work again after dangerous consent and clears only the local account", async () => {
    const { registerBrowserRecoveryIndex } = await import("../browserRecoveryIndex");
    const { activeBrowserWalletScopeId } = await import("../browserWalletProfile");
    await identity.createGeneratedNostrIdentity();
    const { db } = await import("@/stores/proof-db");
    const stop = registerBrowserRecoveryIndex(activeBrowserWalletScopeId()!, {
      checkRemovalIndex: async () => ({ kind: "acknowledged", listed: [] }),
    } as never);
    const remove = identity.prepareAccountRemoval();
    const warning = await remove();
    expect(warning?.missing).toBe("both");
    localStorage.setItem(
      "bitcaster-pending-trades",
      JSON.stringify({ state: { byOrderId: { unfinished: {} } } }),
    );
    expect(await remove(warning!)).toMatchObject({ pending: true });
    expect(wallet.getState().pairedPubkey).toBeTruthy();
    localStorage.removeItem("bitcaster-pending-trades");
    const { useHeldPositionCloseMarkerStore: markers } =
      await import("../heldPositionCloseNotifications");
    markers
      .getState()
      .record(activeBrowserWalletScopeId()!, new Set(["condition"]), ["condition"], 1);
    localStorage.setItem("bitcaster-onchain-deposit-waits", '{"quote":1}');
    localStorage.setItem("bitcaster-onchain-deposit-notices", '["payment"]');
    expect(await remove(warning!)).toBeNull();
    expect(localStorage.getItem("bitcaster-onchain-deposit-waits")).toBeNull();
    expect(localStorage.getItem("bitcaster-onchain-deposit-notices")).toBeNull();
    expect(localStorage.getItem("bitcaster-held-position-close-markers")).toBeNull();
    expect(markers.getState().markers).toEqual({});
    // An idle tab still has its old markers and orders when it loads the removal.
    // Removal permits an order that waits only for the engine acknowledgement.
    markers.getState().record("previous", new Set(["condition"]), ["condition"], 1);
    const { usePendingTradesStore: orders } = await import("@/stores/pendingTrades");
    orders.setState({ byOrderId: { applied: { orderId: "applied" } as never } });
    localStorage.removeItem("bitcaster-pending-trades");
    localStorage.removeItem("bitcaster-held-position-close-markers");
    await wallet.persist.rehydrate();
    expect(markers.getState().markers).toEqual({});
    expect(localStorage.getItem("bitcaster-held-position-close-markers")).toBeNull();
    expect(orders.getState().byOrderId).toEqual({});
    expect(localStorage.getItem("bitcaster-pending-trades")).toBeNull();
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: "", pairedPubkey: null });
    expect(storedState("bitcaster-settings").nsecSecret).toBeNull();
    expect(await indexedDB.databases()).not.toContainEqual(
      expect.objectContaining({ name: db.name }),
    );
    stop();
  });

  it("removes the account after a warning when the stored orders are unreadable", async () => {
    await identity.createGeneratedNostrIdentity();
    await registerEmptyIndex();
    localStorage.setItem("bitcaster-pending-trades", "{");
    const remove = identity.prepareAccountRemoval();
    const warning = await remove();
    expect(warning).toMatchObject({ unknown: true, pending: false });
    expect(wallet.getState().pairedPubkey).toBeTruthy();
    expect(await remove(warning!)).toBeNull();
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: "", pairedPubkey: null });
    expect(localStorage.getItem("bitcaster-pending-trades")).toBeNull();
  });

  it.each(["absent", "unavailable", "failing"])(
    "removes the account after a warning when the recovery index is %s",
    async (index) => {
      const { registerBrowserRecoveryIndex } = await import("../browserRecoveryIndex");
      const { activeBrowserWalletScopeId } = await import("../browserWalletProfile");
      await identity.createGeneratedNostrIdentity();
      const checkRemovalIndex = vi.fn(async () => {
        if (index === "failing") throw new Error("offline");
        return { kind: "unavailable" };
      });
      const stop =
        index === "absent"
          ? () => undefined
          : registerBrowserRecoveryIndex(activeBrowserWalletScopeId()!, {
              checkRemovalIndex,
            } as never);
      const remove = identity.prepareAccountRemoval();
      const warning = await remove();
      expect(warning).toMatchObject({ unknown: true, pending: false });
      expect(await remove(warning!)).toBeNull();
      // The accepted logout does not wait for the engine again.
      expect(checkRemovalIndex).toHaveBeenCalledTimes(index === "absent" ? 0 : 1);
      expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: "", pairedPubkey: null });
      stop();
    },
  );

  it("keeps the stored order of a newer account when a removal message arrives late", async () => {
    const { usePendingTradesStore: orders } = await import("@/stores/pendingTrades");
    // This tab slept with an order of the removed account. Another tab then stored a new order.
    orders.setState({ byOrderId: { old: { orderId: "old" } as never } });
    const newer = JSON.stringify({ state: { byOrderId: { new: { orderId: "new" } } }, version: 0 });
    localStorage.setItem("bitcaster-pending-trades", newer);
    const { onAccountRemoval } = await import("../accountRemovalBroadcast");
    await vi.mocked(onAccountRemoval).mock.lastCall![0]({ walletId: null, publicKey: null });
    expect(localStorage.getItem("bitcaster-pending-trades")).toBe(newer);
    expect(orders.getState().byOrderId).toEqual({ new: { orderId: "new" } });
  });

  it("imports a private key without creating a wallet", async () => {
    expect(await identity.userConnectNsecIdentity(privateKey)).toEqual({ ok: true });
    expect(wallet.getState().mnemonic).toBe("");
    expect(mocks.addMint).not.toHaveBeenCalled();
  });

  it.each([false, true])(
    "restores the previous identity on a failed key write (existing %s)",
    async (existing) => {
      if (existing) {
        await identity.createGeneratedNostrIdentity();
        store.getState().setSignerBackupState("confirmed");
      }
      const before = store.getState();
      const write = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (
          key === "bitcaster-settings" &&
          JSON.parse(value).state.nsecSecret !== before.nsecSecret
        )
          throw new Error("storage full");
        write.call(this, key, value);
      });
      expect(await identity.createGeneratedNostrIdentity()).toMatchObject({
        ok: false,
        error: expect.any(String),
      });
      expect(nostr.hasInstalledNostrSigner()).toBe(existing);
      expect(nostr.getNdk().activeUser?.pubkey ?? null).toBe(before.signerPublicKey);
      expect(store.getState().nsecSecret === before.nsecSecret).toBe(true);
      expect(storedState("bitcaster-settings").nsecSecret === before.nsecSecret).toBe(true);
      expect(!!wallet.getState().mnemonic).toBe(existing);
      expect((storedState("bitcaster-wallet").mnemonic ?? "") === wallet.getState().mnemonic).toBe(
        true,
      );
    },
  );

  it("keeps the stored signer disconnected if the wallet write fails", async () => {
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "bitcaster-wallet") throw new Error("storage full");
      write.call(this, key, value);
    });
    expect((await identity.createGeneratedNostrIdentity()).ok).toBe(false);
    expect(nostr.getNdk().signer).toBeUndefined();
    expect(store.getState().signerConnectionStatus).toBe("disconnected");
    expect(!!storedState("bitcaster-settings").nsecSecret).toBe(true);
    expect(wallet.getState().mnemonic).toBe("");
    expect(wallet.getState().setupComplete).toBe(false);
    expect(mocks.addMint).not.toHaveBeenCalled();
  });

  it("opens a wallet another tab stored before account creation", async () => {
    const mnemonic = (await import("../bip39")).generate().join(" ");
    storeBrowserAccount(legacyWalletOnly(mnemonic));
    expect((await identity.createGeneratedNostrIdentity()).ok).toBe(false);
    expect(wallet.getState().mnemonic === mnemonic).toBe(true);
    expect(storedState("bitcaster-wallet").mnemonic === mnemonic).toBe(true);
    expect(wallet.getState().walletBackupState).toBe("confirmed");
    expect(mocks.addMint).not.toHaveBeenCalled();
  });

  it.each(["nip07", "user-nsec"])("never generates over a %s signer", async (source) => {
    if (source === "nip07") await identity.userConnectNostrSignerMode("nip07");
    else await identity.userConnectNsecIdentity(privateKey);
    const signer = nostr.getNdk().signer;
    expect((await identity.createGeneratedNostrIdentity()).ok).toBe(false);
    expect(nostr.getNdk().signer).toBe(signer);
    expect(store.getState().signerSource).toBe(source);
    expect(wallet.getState().mnemonic).toBe("");
  });

  it("finishes local account creation before the mint answers and releases the lock first", async () => {
    const pending = deferred<void>();
    let locked = true;
    mocks.addMint.mockImplementation(() => {
      locked = locks.manager.held(SECRET_WRITER_LOCK_NAME);
      return pending.promise;
    });
    expect(await identity.createGeneratedNostrIdentity()).toEqual({ ok: true });
    expect(locked).toBe(false);
    expect(wallet.getState().setupComplete).toBe(true);
    expect(mocks.addMint).toHaveBeenCalledOnce();
    expect(wallet.getState().mnemonic.split(" ")).toHaveLength(12);
    expect(store.getState().signerSource).toBe("implicit-generated");
    pending.resolve();
  });

  it("does not create a wallet or key if an explicit selection supersedes creation", async () => {
    const result = identity.createGeneratedNostrIdentity();
    await identity.userConnectNsecIdentity(privateKey);
    expect(await result).toEqual({ ok: false, superseded: true });
    expect(store.getState().signerSource).toBe("user-nsec");
    expect(wallet.getState().mnemonic).toBe("");
  });

  it("resolves the active local identity, not a wallet mnemonic", () => {
    const resolved = identity.resolveNsecIdentity(privateKey);
    expect(resolved?.publicKey).toMatch(/^[0-9a-f]{64}$/);
    expect(resolved?.privateKeyHex === privateKey).toBe(true);
    const input = { ...store.getState(), nostrSignerMode: "nsec" } as const;
    expect(identity.resolveCreatorPubkey({ ...input, nsecSecret: privateKey })).toBe(
      resolved?.publicKey,
    );
    expect(identity.resolveCreatorPubkey({ ...input, nsecSecret: "invalid" })).toBeNull();
    expect(identity.resolveCreatorPubkey(store.getState())).toBeNull();
  });

  it("resolves only a connected NIP-07 key", () => {
    const input = {
      ...store.getState(),
      nostrSignerMode: "nip07",
      signerPublicKey: publicKey,
    } as const;
    expect(identity.resolveCreatorPubkey(input)).toBeNull();
    expect(identity.resolveCreatorPubkey({ ...input, signerConnectionStatus: "connected" })).toBe(
      publicKey,
    );
  });
});
