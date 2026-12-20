import { describe, it, expect, afterEach, beforeEach, vi } from "vitest";
import "fake-indexeddb/auto";
import {
  createUncachedWalletForMnemonicUnit,
  createUncachedWalletForSeedUnit,
  getWalletForMnemonicUnit,
  createBrowserWalletCounterSource,
  getExactUnitBalance,
  useWalletStore,
} from "../wallet";
import * as bip39 from "@/lib/bip39";
import {
  activeBrowserWalletScopeId,
  browserWalletDatabaseName,
  browserWalletScopeIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "@/lib/browserWalletProfile";
import { activateBrowserWalletDatabase, BitcasterDB, db } from "../proof-db";
import { browserSeedOrigin, recordGeneratedBrowserSeed } from "../seed-restore-db";
import { useToastStore } from "../toast";
import { selectWalletProofs } from "@bitcaster/client-sdk/walletProofSelection";
import { usePendingTradesStore } from "../pendingTrades";
import i18n from "@/i18n";
import { withSecretWriterLock } from "@/lib/secretWriterLock";
import { installTestLockManager } from "@/test/webLocks";

const cashuMocks = vi.hoisted(() => ({
  loadMint: vi.fn().mockResolvedValue(undefined),
  walletConstructor: vi.fn(),
  mintInfo: vi.fn().mockResolvedValue({
    name: "test mint",
    pubkey: "abc",
    version: "test",
    nuts: {
      4: { methods: [] },
      5: { methods: [] },
    },
  }),
  mintKeysets: vi.fn().mockResolvedValue({ keysets: [] }),
  mintKeys: vi.fn().mockResolvedValue({
    keysets: [{ id: "test-keyset", unit: "sat", keys: {} }],
  }),
}));

const persistenceMocks = vi.hoisted(() => ({ request: vi.fn() }));

vi.mock("@/lib/browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: persistenceMocks.request,
}));

vi.mock("@cashu/cashu-ts", () => {
  class MockMint {
    constructor(public readonly url: string) {}

    async getInfo() {
      return cashuMocks.mintInfo();
    }

    async getKeySets() {
      return cashuMocks.mintKeysets();
    }

    async getKeys() {
      return cashuMocks.mintKeys();
    }
  }

  const MockWallet = vi.fn(function MockWallet(
    this: unknown,
    mint: MockMint,
    options?: { unit?: string },
  ) {
    const wallet = { mint, options, loadMint: cashuMocks.loadMint };
    cashuMocks.walletConstructor(mint, options, wallet);
    return wallet;
  });

  return {
    Amount: { from: (value: number) => value },
    Mint: MockMint,
    Wallet: MockWallet,
    setGlobalRequestOptions: vi.fn(),
  };
});

const initialAddMint = useWalletStore.getState()._addMint;
const initialAddMintWithoutActivating = useWalletStore.getState()._addMintWithoutActivating;
const KEYSET_ID = `01${"11".repeat(32)}`;
let webLocks: ReturnType<typeof installTestLockManager>;

const setWallet = (state: Partial<ReturnType<typeof useWalletStore.getState>>) =>
  withSecretWriterLock(async () => useWalletStore.setState(state));
beforeEach(async () => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
  window.localStorage.clear();
  webLocks = installTestLockManager();
  useToastStore.setState({ toasts: [] });
  usePendingTradesStore.setState({ byOrderId: {} });
  await setWallet({
    mnemonic: "",
    setupComplete: false,
    walletBackupState: "none",
    walletBackupDialogShownScopeId: null,
    mints: [],
    activeMintUrl: "http://localhost:8085",
    mintConnectionStatuses: {},
    _addMint: initialAddMint,
    _addMintWithoutActivating: initialAddMintWithoutActivating,
  });
});
afterEach(() => {
  webLocks.restore();
});

describe("useWalletStore", () => {
  it("does not persist superseded deterministic counter fields", () => {
    const partialize = useWalletStore.persist.getOptions().partialize!;
    const persisted = partialize(useWalletStore.getState());

    expect(persisted).not.toHaveProperty("keysetCounters");
    expect(persisted).not.toHaveProperty("keysetCountersRecovered");
  });

  it("does not request browser persistence during Zustand hydration", () => {
    const hydrate = useWalletStore.persist.getOptions().onRehydrateStorage!(
      useWalletStore.getState(),
    );
    hydrate?.({ mnemonic: bip39.generate().join(" ") } as never, undefined);
    expect(persistenceMocks.request).not.toHaveBeenCalled();
  });

  describe("generateMnemonic", () => {
    it("produces 12 valid BIP-39 English words", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());
      const mnemonic = useWalletStore.getState().mnemonic;
      const words = mnemonic.split(" ");
      expect(words).toHaveLength(12);
      expect(bip39.validate(words)).toBe(true);
      expect(persistenceMocks.request).toHaveBeenCalledOnce();
    });
  });

  describe("recoverFromMnemonic", () => {
    it("rolls back a failed initial import before activating its profile and retries the same seed", async () => {
      const words = bip39.generate();
      const mnemonic = words.join(" ");
      setActiveBrowserWalletProfile("");
      const databaseBefore = db;
      const previousWallet = useWalletStore.getState();
      const durableBefore = localStorage.getItem("bitcaster-wallet");
      const originalSetItem = Storage.prototype.setItem;
      let failedWalletWrites = 0;
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === "bitcaster-wallet") {
          failedWalletWrites += 1;
          throw new Error("initial wallet write failed");
        }
        return originalSetItem.call(this, key, value);
      });
      try {
        expect(await useWalletStore.getState().recoverFromMnemonic(words)).toEqual({
          valid: false,
          error: i18n.t("auth.secretStorageUnavailable"),
        });
        const failed = useWalletStore.getState();
        expect(failed.mnemonic === previousWallet.mnemonic).toBe(true);
        expect(failed.walletBackupState).toBe(previousWallet.walletBackupState);
        expect(activeBrowserWalletScopeId()).toBeNull();
        expect(db === databaseBefore).toBe(true);
        expect(persistenceMocks.request).not.toHaveBeenCalled();
        expect(useToastStore.getState().toasts).toHaveLength(0);
        expect(failedWalletWrites).toBe(1);
        expect(localStorage.getItem("bitcaster-wallet") === durableBefore).toBe(true);
      } finally {
        setItem.mockRestore();
      }
      const result = await useWalletStore.getState().recoverFromMnemonic(words);
      expect(result.valid).toBe(true);
      expect(useWalletStore.getState().mnemonic === mnemonic).toBe(true);
      expect(activeBrowserWalletScopeId()).toBe(browserWalletScopeIdFromMnemonic(mnemonic));
      expect(persistenceMocks.request).toHaveBeenCalledOnce();
      const durableSnapshot = window.localStorage.getItem("bitcaster-wallet");
      const storage = useWalletStore.persist.getOptions().storage!;
      try {
        useWalletStore.persist.setOptions({ storage: { ...storage, setItem: () => undefined } });
        useWalletStore.setState({ mnemonic: "", walletBackupState: "none" });
        setActiveBrowserWalletProfile("");
      } finally {
        useWalletStore.persist.setOptions({ storage });
      }
      expect(window.localStorage.getItem("bitcaster-wallet") === durableSnapshot).toBe(true);
      await useWalletStore.persist.rehydrate();
      expect(useWalletStore.getState().mnemonic === mnemonic).toBe(true);
      expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
      expect(activeBrowserWalletScopeId()).toBe(browserWalletScopeIdFromMnemonic(mnemonic));
      expect(window.localStorage.getItem("bitcaster-wallet") === durableSnapshot).toBe(true);
      expect(persistenceMocks.request).toHaveBeenCalledOnce();
    });

    it("accepts a valid phrase", async () => {
      const words = bip39.generate();
      const result = await useWalletStore.getState().recoverFromMnemonic(words);
      expect(result.valid).toBe(true);
      expect(useWalletStore.getState().mnemonic).toBe(words.join(" "));
      expect(persistenceMocks.request).toHaveBeenCalledOnce();
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it("accepts a valid 24-word phrase", async () => {
      const words = [...Array(23).fill("abandon"), "art"];
      const result = await useWalletStore.getState().recoverFromMnemonic(words);
      expect(result.valid).toBe(true);
      expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
      expect(persistenceMocks.request).toHaveBeenCalledOnce();
    });

    it("rejects invalid phrase", async () => {
      const result = await useWalletStore
        .getState()
        .recoverFromMnemonic([
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "zoo",
          "abandon",
        ]);
      expect(result.valid).toBe(false);
      expect(result.error).toBeDefined();
    });

    it("rejects wrong word count", async () => {
      const result = await useWalletStore.getState().recoverFromMnemonic(["abandon", "abandon"]);
      expect(result.valid).toBe(false);
      expect(result.error).toContain("12 or 24");
    });

    it("records a seed entry, so that the seed restore runs for the entered wallet", async () => {
      useWalletStore.setState({ mnemonic: "" });
      const words = bip39.generate();
      const scopeId = browserWalletScopeIdFromMnemonic(words.join(" "))!;

      expect(await useWalletStore.getState().recoverFromMnemonic(words)).toEqual({ valid: true });

      expect(await browserSeedOrigin(scopeId)).toBe("entered");
      setActiveBrowserWalletProfile("");
    });

    it("keeps the generated origin of a seed whose wallet data stayed in this browser", async () => {
      // localStorage was cleared, but the wallet database of the generated seed stayed.
      useWalletStore.setState({ mnemonic: "" });
      const words = bip39.generate();
      const scopeId = browserWalletScopeIdFromMnemonic(words.join(" "))!;
      await recordGeneratedBrowserSeed(scopeId);

      expect(await useWalletStore.getState().recoverFromMnemonic(words)).toEqual({ valid: true });

      expect(await browserSeedOrigin(scopeId)).toBe("generated");
      setActiveBrowserWalletProfile("");
    });

    it("reopens the current seed without changing the profile", async () => {
      const words = bip39.generate();
      const mnemonic = words.join(" ");
      const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
      await setWallet({ mnemonic });
      setActiveBrowserWalletProfile(mnemonic);

      await expect(useWalletStore.getState().recoverFromMnemonic(words)).resolves.toEqual({
        valid: true,
      });
      expect(activeBrowserWalletScopeId()).toBe(scopeId);
    });
  });

  describe("generateMnemonic", () => {
    it("activates a seed-scoped canonical database", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());

      const state = useWalletStore.getState();
      expect(state.mnemonic.split(" ")).toHaveLength(12);
      expect(db.name).toMatch(/^bitcaster-wallet-[0-9a-f]{64}$/);
    });
  });

  describe("testMintConnection", () => {
    it("returns connected on successful fetch", async () => {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(new Response("{}", { status: 200 }));
      const status = await useWalletStore.getState().testMintConnection("http://localhost:8085");
      expect(status).toBe("connected");
      expect(useWalletStore.getState().mintConnectionStatuses["http://localhost:8085"]).toBe(
        "connected",
      );
      vi.restoreAllMocks();
    });

    it("returns failed on fetch error", async () => {
      vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(new Error("network"));
      const status = await useWalletStore.getState().testMintConnection("http://bad:1234");
      expect(status).toBe("failed");
      expect(useWalletStore.getState().mintConnectionStatuses["http://bad:1234"]).toBe("failed");
      vi.restoreAllMocks();
    });
  });

  describe("getWallet cache units", () => {
    it("blocks a profile-bound counter source before keyset recovery", async () => {
      const mnemonic = bip39.generate().join(" ");
      await setWallet({ mnemonic });
      setActiveBrowserWalletProfile(mnemonic);
      const scopeId = browserWalletScopeIdFromMnemonic(mnemonic);
      expect(scopeId).not.toBeNull();
      activateBrowserWalletDatabase(scopeId!);
      const counterSource = createBrowserWalletCounterSource(
        scopeId!,
        "http://localhost:8085",
        "sat",
      );

      await expect(counterSource.reserve(KEYSET_ID, 1)).rejects.toThrow(
        /counter recovery is incomplete/,
      );
    });

    it("does not reuse a base-asset sat msat wallet for a raw-unit sat wallet", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());

      const msatWallet = await useWalletStore.getState().getWallet("http://localhost:8085", "sat");
      const satWallet = await useWalletStore
        .getState()
        .getWalletForUnit("http://localhost:8085", "sat");

      expect(satWallet).not.toBe(msatWallet);
      expect(cashuMocks.walletConstructor).toHaveBeenCalledTimes(2);
      expect(cashuMocks.walletConstructor.mock.calls.map(([, options]) => options?.unit)).toEqual([
        "msat",
        "sat",
      ]);
    });

    it("gives every wallet the shared repeatable proof selection", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());
      await useWalletStore.getState().getWalletForUnit("http://localhost:8085", "msat");
      expect(cashuMocks.walletConstructor.mock.calls.at(-1)?.[1]?.selectProofs).toBe(
        selectWalletProofs,
      );
    });

    it("rejects counter mutation through a wallet from the previous seed", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());
      await useWalletStore.getState().getWalletForUnit("http://localhost:8085", "msat");
      const oldCounterSource = cashuMocks.walletConstructor.mock.calls.at(-1)?.[1]
        ?.counterSource as { reserve(keysetId: string, count: number): Promise<unknown> };

      setActiveBrowserWalletProfile(bip39.generate().join(" "));

      await expect(oldCounterSource.reserve(KEYSET_ID, 1)).rejects.toThrow(
        /wallet profile changed/,
      );
    });
  });

  describe("getExactUnitBalance", () => {
    it("does not count a legacy proof without canonical custody", async () => {
      await withSecretWriterLock(async () => useWalletStore.getState().generateMnemonic());
      const mintUrl = "http://exact-unit-balance.test";
      await db.proofs.put({
        secret: "retired-legacy-msat",
        amount: 100,
        id: KEYSET_ID,
        C: "legacy-C",
        mintUrl,
        baseAsset: "sat",
        unit: "msat",
      });

      await expect(getExactUnitBalance(mintUrl, "msat")).resolves.toBe(0);
    });
  });

  describe("_removeMint", () => {
    it("cannot remove the last mint", () => {
      useWalletStore.setState({
        mints: [{ url: "http://localhost:8085" }],
        activeMintUrl: "http://localhost:8085",
      });
      useWalletStore.getState()._removeMint("http://localhost:8085");
      expect(useWalletStore.getState().mints).toHaveLength(1);
    });

    it("removes a mint when there are multiple", () => {
      useWalletStore.setState({
        mints: [{ url: "http://a.com" }, { url: "http://b.com" }],
        activeMintUrl: "http://a.com",
      });
      useWalletStore.getState()._removeMint("http://b.com");
      expect(useWalletStore.getState().mints).toHaveLength(1);
      expect(useWalletStore.getState().mints[0].url).toBe("http://a.com");
    });
  });

  describe("ensureImplicitWallet", () => {
    it("shows one success message after the new seed is persisted", async () => {
      useWalletStore.setState({
        _addMint: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);
      await useWalletStore.getState().ensureImplicitWallet();

      const mnemonic = useWalletStore.getState().mnemonic;
      const storedWallet = JSON.parse(window.localStorage.getItem("bitcaster-wallet") ?? "{}") as {
        state?: { mnemonic?: string };
      };
      expect(storedWallet.state?.mnemonic === mnemonic).toBe(true);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: "success", message: i18n.t("wallet.created") }),
      ]);

      await useWalletStore.getState().ensureImplicitWallet();
      expect(useToastStore.getState().toasts).toHaveLength(1);
    });

    it("retries seed creation after an initial persistence failure", async () => {
      useWalletStore.setState({
        _addMint: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);
      const activeScopeBeforeFailure = activeBrowserWalletScopeId();
      const originalSetItem = Storage.prototype.setItem;
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === "bitcaster-wallet") throw new Error("wallet storage write failed");
        return originalSetItem.call(this, key, value);
      });

      try {
        await expect(useWalletStore.getState().ensureImplicitWallet()).rejects.toThrow(
          i18n.t("auth.secretStorageUnavailable"),
        );
        expect(useWalletStore.getState().mnemonic === "").toBe(true);
        expect(activeBrowserWalletScopeId()).toBe(activeScopeBeforeFailure);
        expect(useToastStore.getState().toasts).toHaveLength(0);
      } finally {
        setItem.mockRestore();
      }

      expect(persistenceMocks.request).not.toHaveBeenCalled();
      await useWalletStore.getState().ensureImplicitWallet();

      const mnemonic = useWalletStore.getState().mnemonic;
      const storedWallet = JSON.parse(window.localStorage.getItem("bitcaster-wallet") ?? "{}") as {
        state?: { mnemonic?: string };
      };
      expect(storedWallet.state?.mnemonic === mnemonic).toBe(true);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: "success", message: i18n.t("wallet.created") }),
      ]);
    });

    it("commits setup with the seed in a single write", async () => {
      useWalletStore.setState({
        _addMint: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);
      const originalSetItem = Storage.prototype.setItem;
      let walletWrites = 0;
      const setItem = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key: string,
        value: string,
      ) {
        if (key === "bitcaster-wallet" && ++walletWrites === 2) {
          throw new Error("setup wallet storage write failed");
        }
        return originalSetItem.call(this, key, value);
      });

      try {
        await useWalletStore.getState().ensureImplicitWallet();
        expect(walletWrites).toBe(1);
      } finally {
        setItem.mockRestore();
      }

      const mnemonic = useWalletStore.getState().mnemonic;
      const storedWallet = JSON.parse(window.localStorage.getItem("bitcaster-wallet") ?? "{}") as {
        state?: { mnemonic?: string };
      };
      expect(storedWallet.state?.mnemonic === mnemonic).toBe(true);
      expect(useToastStore.getState().toasts).toEqual([
        expect.objectContaining({ type: "success", message: i18n.t("wallet.created") }),
      ]);
    });

    it("creates a mnemonic, marks backup needed, and completes setup when none exists", async () => {
      useWalletStore.setState({
        _addMint: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);

      await useWalletStore.getState().ensureImplicitWallet();

      const state = useWalletStore.getState();
      expect(state.mnemonic.split(" ")).toHaveLength(12);
      expect(state.walletBackupState).toBe("needs_backup");
      expect(state.setupComplete).toBe(true);
      expect(state._addMint).toHaveBeenCalledWith("http://localhost:8085");
    });

    it("does not replace an existing mnemonic", async () => {
      const words = bip39.generate().join(" ");
      await setWallet({
        mnemonic: words,
        walletBackupState: "confirmed",
        mints: [{ url: "http://localhost:8085" }],
        _addMint: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);

      await useWalletStore.getState().ensureImplicitWallet();

      const state = useWalletStore.getState();
      expect(state.mnemonic).toBe(words);
      expect(state.walletBackupState).toBe("confirmed");
      expect(state.setupComplete).toBe(true);
      expect(state._addMint).not.toHaveBeenCalled();
      expect(useToastStore.getState().toasts).toHaveLength(0);
    });

    it("registers the default mint without activating it when another mint is active", async () => {
      const words = bip39.generate().join(" ");
      await setWallet({
        mnemonic: words,
        walletBackupState: "confirmed",
        mints: [{ url: "http://localhost:5273" }],
        activeMintUrl: "http://localhost:5273",
        _addMint: vi.fn().mockResolvedValue(undefined),
        _addMintWithoutActivating: vi.fn().mockResolvedValue(undefined),
      } as Partial<ReturnType<typeof useWalletStore.getState>>);

      await useWalletStore.getState().ensureImplicitWallet();

      const state = useWalletStore.getState();
      expect(state._addMint).not.toHaveBeenCalled();
      expect(state._addMintWithoutActivating).toHaveBeenCalledWith("http://localhost:8085");
      expect(state.activeMintUrl).toBe("http://localhost:5273");
    });

    it("marks a pre-existing unconfirmed mnemonic as needing backup", async () => {
      const words = bip39.generate().join(" ");
      await setWallet({
        mnemonic: words,
        walletBackupState: "none",
        mints: [{ url: "http://localhost:8085" }],
      });

      await useWalletStore.getState().ensureImplicitWallet();

      expect(useWalletStore.getState().mnemonic).toBe(words);
      expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    });

    it("marks wallet backup confirmed explicitly", () => {
      useWalletStore.setState({ walletBackupState: "needs_backup" });
      useWalletStore.getState().markWalletBackupConfirmed();
      expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
    });
  });

  describe("_addMintWithoutActivating + _setActiveMint — P8 Finding 3 split", () => {
    // The activating add-mint side effect that retargets activeMintUrl is the AGENTS.md-
    // documented anti-pattern that bit P8 Issue 4. These tests pin the
    // separation: untrusted-input ingress paths use addMintWithoutActivating;
    // setActiveMint is the explicit user-consent action.
    beforeEach(() => {
      useWalletStore.setState({
        mints: [{ url: "http://staging.example" } as never],
        activeMintUrl: "http://staging.example",
      });
    });

    it("_addMintWithoutActivating registers the mint but leaves activeMintUrl untouched", async () => {
      cashuMocks.mintInfo.mockResolvedValueOnce({
        name: "test mint",
        pubkey: "abc",
        version: "test",
        description_long: "full mint details",
        nuts: { 4: { methods: [] }, 5: { methods: [] } },
      });
      cashuMocks.mintKeysets.mockResolvedValueOnce({
        keysets: [
          { id: KEYSET_ID, unit: "sat", active: true, input_fee_ppk: 0 },
          { id: "older-keyset", unit: "msat", active: false, input_fee_ppk: 123 },
        ],
      });
      cashuMocks.mintKeys.mockResolvedValueOnce({
        keysets: [
          { id: KEYSET_ID, unit: "sat", keys: { 1: "sat-key" } },
          { id: "second-keyset", unit: "msat", keys: { 1: "msat-key" } },
        ],
      });

      await useWalletStore.getState()._addMintWithoutActivating("https://attacker.example");

      const state = useWalletStore.getState();
      const storedMint = state.mints.find((mint) => mint.url === "https://attacker.example");
      expect(storedMint).toMatchObject({
        info: { description_long: "full mint details" },
        keysets: [
          { id: KEYSET_ID, input_fee_ppk: 0 },
          { id: "older-keyset", input_fee_ppk: 123 },
        ],
        keys: { id: KEYSET_ID, keys: { 1: "sat-key" } },
      });
      expect(cashuMocks.mintInfo).toHaveBeenCalledTimes(1);
      expect(cashuMocks.mintKeysets).toHaveBeenCalledTimes(1);
      expect(cashuMocks.mintKeys).toHaveBeenCalledTimes(1);
      // Critical assertion: untrusted-input registration MUST NOT change the
      // user's active mint. If this assertion ever fails, the activating add-mint anti-
      // pattern has been re-introduced — re-read Rule 5 in
      // `.claude/rules/wire-values.md`.
      expect(state.activeMintUrl).toBe("http://staging.example");
    });

    it("_setActiveMint switches activeMintUrl only when the target is already a registered mint", () => {
      useWalletStore.setState({
        mints: [
          { url: "http://staging.example" } as never,
          { url: "https://other.example" } as never,
        ],
      });

      useWalletStore.getState()._setActiveMint("https://other.example");
      expect(useWalletStore.getState().activeMintUrl).toBe("https://other.example");

      // Switching to an unregistered mint is a no-op (no surprise activation
      // from a typo or stale URL).
      useWalletStore.getState()._setActiveMint("https://unknown.example");
      expect(useWalletStore.getState().activeMintUrl).toBe("https://other.example");
    });
  });
});

describe("private uncached wallet construction", () => {
  it("copies a captured seed and keeps the cached source unchanged", async () => {
    const mnemonic = bip39.generate().join(" ");
    setActiveBrowserWalletProfile(mnemonic);
    const scopeId = browserWalletScopeIdFromMnemonic(mnemonic)!;
    activateBrowserWalletDatabase(scopeId);
    const database = new BitcasterDB(browserWalletDatabaseName(scopeId));
    const seed = bip39.toSeed(mnemonic.split(" "));
    const expected = seed.slice();
    const counterSource = { reserve: vi.fn(), advanceToAtLeast: vi.fn() };
    try {
      const cached = await getWalletForMnemonicUnit("https://mint.example", "msat", mnemonic);
      cashuMocks.loadMint.mockImplementationOnce(async () => {
        seed.fill(0);
      });
      const privateWallet = await createUncachedWalletForSeedUnit({
        mintUrl: "https://mint.example",
        unit: "msat",
        seed,
        scopeId,
        database,
        requireCapturedProfile: () => undefined,
        counterSource,
      });
      const options = (
        privateWallet as unknown as { options: { bip39seed: Uint8Array; counterSource: unknown } }
      ).options;
      expect([...options.bip39seed]).toEqual([...expected]);
      expect(options.counterSource).toBe(counterSource);
      expect(privateWallet).not.toBe(cached);
      expect(await getWalletForMnemonicUnit("https://mint.example", "msat", mnemonic)).toBe(cached);
      await expect(
        createUncachedWalletForSeedUnit({
          mintUrl: "https://mint.example",
          unit: "msat",
          seed,
          scopeId,
          database,
          requireCapturedProfile: () => undefined,
          counterSource,
        }),
      ).rejects.toThrow("profile is unavailable");
      const foreign = new BitcasterDB("foreign-seed-draft");
      try {
        await expect(
          createUncachedWalletForSeedUnit({
            mintUrl: "https://mint.example",
            unit: "msat",
            seed: expected,
            scopeId,
            database: foreign,
            requireCapturedProfile: () => undefined,
            counterSource,
          }),
        ).rejects.toThrow("profile is unavailable");
      } finally {
        foreign.close();
      }
      let current = true;
      cashuMocks.loadMint.mockImplementationOnce(async () => {
        current = false;
      });
      await expect(
        createUncachedWalletForSeedUnit({
          mintUrl: "https://mint.example",
          unit: "msat",
          seed: expected,
          scopeId,
          database,
          requireCapturedProfile: () => {
            if (!current) throw new Error("seed profile changed");
          },
          counterSource,
        }),
      ).rejects.toThrow("seed profile changed");
    } finally {
      database.close();
      await database.delete();
    }
  });

  it("uses the exact private source without replacing a cached wallet", async () => {
    const mnemonic = bip39.generate().join(" ");
    setActiveBrowserWalletProfile(mnemonic);
    const scopeId = browserWalletScopeIdFromMnemonic(mnemonic)!;
    activateBrowserWalletDatabase(scopeId);
    const database = new BitcasterDB(browserWalletDatabaseName(scopeId));
    const requireCapturedProfile = vi.fn();
    const counterSource = { reserve: vi.fn(), advanceToAtLeast: vi.fn() };
    try {
      const cached = await getWalletForMnemonicUnit("https://mint.example", "msat", mnemonic);
      const first = await createUncachedWalletForMnemonicUnit({
        mintUrl: "https://mint.example",
        unit: "msat",
        mnemonic,
        scopeId,
        database,
        requireCapturedProfile,
        counterSource,
      });
      const second = await createUncachedWalletForMnemonicUnit({
        mintUrl: "https://mint.example",
        unit: "msat",
        mnemonic,
        scopeId,
        database,
        requireCapturedProfile,
        counterSource,
      });
      expect(first).not.toBe(second);
      expect(first).not.toBe(cached);
      expect(await getWalletForMnemonicUnit("https://mint.example", "msat", mnemonic)).toBe(cached);
      expect(
        (first as unknown as { options: { counterSource: unknown } }).options.counterSource,
      ).toBe(counterSource);
      expect(requireCapturedProfile).toHaveBeenCalledTimes(4);
      await expect(
        createUncachedWalletForMnemonicUnit({
          mintUrl: "https://mint.example",
          unit: "msat",
          mnemonic,
          scopeId: `custody:wallet:${"11".repeat(32)}`,
          database,
          requireCapturedProfile,
          counterSource,
        }),
      ).rejects.toThrow("profile is unavailable");
      const foreign = new BitcasterDB("foreign-private-wallet");
      try {
        await expect(
          createUncachedWalletForMnemonicUnit({
            mintUrl: "https://mint.example",
            unit: "msat",
            mnemonic,
            scopeId,
            database: foreign,
            requireCapturedProfile,
            counterSource,
          }),
        ).rejects.toThrow("profile is unavailable");
      } finally {
        foreign.close();
      }
      let current = true;
      cashuMocks.loadMint.mockImplementationOnce(async () => {
        current = false;
      });
      await expect(
        createUncachedWalletForMnemonicUnit({
          mintUrl: "https://mint.example",
          unit: "msat",
          mnemonic,
          scopeId,
          database,
          requireCapturedProfile: () => {
            if (!current) throw new Error("private profile changed");
          },
          counterSource,
        }),
      ).rejects.toThrow("private profile changed");
    } finally {
      database.close();
      await database.delete();
    }
  });
});
