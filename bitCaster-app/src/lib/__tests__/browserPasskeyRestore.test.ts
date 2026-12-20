import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mnemonicToSeedSync } from "@scure/bip39";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import {
  createPasskeyTestBench,
  newDevice,
  NOW_MS,
  NSEC,
  OTHER_NSEC,
  OTHER_PUBLIC_KEY,
  PUBLIC_KEY,
  saveSnapshot,
  SEED_1,
  SEED_2,
  setDevice,
  setExtension,
  storedRecord,
  type PasskeyTestBench,
  type PasskeyTestProvider,
} from "@/test/passkeyRestoreFixture";
import {
  legacySignerOnly,
  legacyWalletOnly,
  openSecretWriterTab,
  storedState,
  storeBrowserAccount,
} from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import { useSettingsStore } from "@/stores/settings";
import { db } from "@/stores/proof-db";
import { browserSeedOrigin } from "@/stores/seed-restore-db";
import * as walletStore from "@/stores/wallet";
import { useWalletStore } from "@/stores/wallet";
import { passkeyFailure, passkeyFailureStyle } from "../browserPasskey";
import {
  PASSKEY_RECORD_STORAGE_KEY,
  passkeyRecordViewSnapshot,
  type PasskeyDeviceRecord,
} from "../browserPasskeyRecord";
import type { PasskeyRuntime } from "../browserPasskeyRuntime";
import {
  applyPasskeyRestore,
  readPasskeyRestore,
  testPasskeyRestore,
} from "../browserPasskeyRestore";
import {
  passkeyDeviceSecrets,
  passkeySaveState,
  passkeyShownSecrets,
  removePasskey,
} from "../browserPasskeyVault";
import {
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "../browserWalletProfile";
import { guardStoredNostrIdentity } from "../identityOps";
import { SECRET_WRITER_LOCK_NAME, withSecretWriterLock } from "../secretWriterLock";

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@scure/bip39", { spy: true });
vi.mock("../browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));
// Mock only relay and signer I/O. The identity operations stay real.
const nostr = vi.hoisted(() => ({
  loginWithNsec: vi.fn(),
}));
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey: publicKeyOf } = await import("nostr-tools/pure");
  const install = async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(nsec, publicKeyOf(codec.decode(nsec).data as Uint8Array));
    return {};
  };
  nostr.loginWithNsec.mockImplementation(install);
  return {
    ...actual,
    fetchAndStoreNostrProfile: vi.fn(async () => {}),
    loginWithNsec: nostr.loginWithNsec,
    loginWithNsecOrNcryptsec: vi.fn(
      async (
        nsec: string,
        _passphrase?: string,
        options?: import("@/lib/nostr").NostrLoginOptions,
      ) => {
        await install(nsec, options);
        return { nsec };
      },
    ),
  };
});

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

const WALLET_1 = browserWalletIdFromMnemonic(SEED_1)!;
const SCOPE_1 = browserWalletScopeIdFromMnemonic(SEED_1)!;

let bench: PasskeyTestBench;
let locks: ReturnType<typeof installTestLockManager>;

function useProvider(fake?: FakePasskeyAuthenticator): PasskeyTestProvider {
  return bench.useProvider(fake);
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("the action was expected to fail");
}

/** One restore: the preview, then the confirmation. */
async function restore(): Promise<void> {
  await applyPasskeyRestore(await readPasskeyRestore());
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

/** The secrets of this tab and of storage, so that a test can show that a refusal changed nothing. */
function secretsNow() {
  const settings = useSettingsStore.getState();
  const wallet = useWalletStore.getState();
  return {
    tab: {
      mode: settings.nostrSignerMode,
      nsec: settings.nsecSecret,
      source: settings.signerSource,
      keyBackup: settings.signerBackupState,
      mnemonic: wallet.mnemonic,
      seedBackup: wallet.walletBackupState,
    },
    settings: storedState("bitcaster-settings"),
    wallet: storedState("bitcaster-wallet"),
    record: storedRecord(),
  };
}

/** The extension gave the snapshot key at this page load. */
function authorizeExtension() {
  useSettingsStore.getState().confirmNostrIdentity(PUBLIC_KEY);
}

/** The control of one secret in the backup dialog and in Settings. */
function saveState(secret: "nostr-key" | "seed") {
  const view = JSON.parse(passkeyRecordViewSnapshot()) as PasskeyDeviceRecord;
  return passkeySaveState(view, passkeyDeviceSecrets(passkeyShownSecrets()), secret);
}

beforeEach(async () => {
  localStorage.clear();
  locks = installTestLockManager();
  bench = createPasskeyTestBench((runtime: PasskeyRuntime) => {
    harness.runtime = runtime;
  });
  nostr.loginWithNsec.mockClear();
  setExtension(null);
  await setDevice({ mode: "none", mnemonic: "" });
});

afterEach(() => {
  setExtension(null);
  locks.restore();
  vi.restoreAllMocks();
});

describe("restore on a clean device", () => {
  it.each(["bitcaster-settings", "bitcaster-wallet", PASSKEY_RECORD_STORAGE_KEY])(
    "rolls back the account when writing %s fails",
    async (failed) => {
      useProvider();
      await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
      await newDevice();
      const before = JSON.stringify(localStorage);
      const write = Storage.prototype.setItem;
      vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
        this: Storage,
        key,
        value,
      ) {
        if (key === failed) throw new Error("storage full");
        write.call(this, key, value);
      });
      await expect(restore()).rejects.toThrow();
      expect(JSON.stringify(localStorage) === before).toBe(true);
      expect(useSettingsStore.getState().nsecSecret).toBeNull();
      expect(useWalletStore.getState().mnemonic).toBe("");
      expect(nostr.loginWithNsec).not.toHaveBeenCalled();
    },
  );

  it("commits signer then seed once under the lock and registers the mint once", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const commit = vi.spyOn(walletStore, "commitBrowserAccount");
    const register = vi.spyOn(useWalletStore.getState(), "registerDefaultMint").mockClear();
    const writes: string[] = [];
    const write = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
      if (key === "bitcaster-settings" || key === "bitcaster-wallet") {
        expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(true);
        writes.push(key);
      }
      write.call(this, key, value);
    });
    await restore();
    expect(commit).toHaveBeenCalledOnce();
    expect(writes).toEqual(["bitcaster-settings", "bitcaster-wallet"]);
    expect(register).toHaveBeenCalledOnce();
  });

  it("restores the key and the seed with needs_backup and no backup dialog", async () => {
    const provider = useProvider();
    const saved = await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const writes = bench.engine.count("PUT");

    const pending = await readPasskeyRestore();

    // A restore names no passkey, so the provider offers each passkey of the RP ID.
    const request = provider.fake.credentials.get.mock.calls.at(-1)![0].publicKey!;
    expect(request.allowCredentials).toBeUndefined();
    expect(pending.view).toEqual({
      publicKey: PUBLIC_KEY,
      walletId: WALLET_1,
      createdAtSeconds: NOW_MS / 1000,
    });
    // The preview writes nothing.
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState().mnemonic).toBe("");
    expect(storedRecord()).toBeNull();

    await applyPasskeyRestore(pending);

    const settings = useSettingsStore.getState();
    expect({
      mode: settings.nostrSignerMode,
      nsec: settings.nsecSecret,
      source: settings.signerSource,
      backup: settings.signerBackupState,
      dialogShown: settings.signerBackupDialogShownPubkey,
      signer: settings.signerPublicKey,
    }).toEqual({
      mode: "nsec",
      nsec: NSEC,
      // Settings shows the backup section of the key, so the user can write it down.
      source: "implicit-generated",
      backup: "needs_backup",
      dialogShown: PUBLIC_KEY,
      signer: PUBLIC_KEY,
    });
    expect(nostr.loginWithNsec).toHaveBeenCalledOnce();
    const wallet = useWalletStore.getState();
    expect({
      mnemonic: wallet.mnemonic,
      backup: wallet.walletBackupState,
      dialogShown: wallet.walletBackupDialogShownScopeId,
    }).toEqual({ mnemonic: SEED_1, backup: "needs_backup", dialogShown: SCOPE_1 });
    expect(storedState("bitcaster-settings")).toMatchObject({ nsecSecret: NSEC });
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: SEED_1 });
    // A restored seed is a seed entry: the ADR-039 seed restore runs for it.
    expect(await browserSeedOrigin(SCOPE_1)).toBe("entered");
    // A restore writes no document.
    expect(bench.engine.count("PUT")).toBe(writes);
    expect(storedRecord()).toEqual({
      v: 1,
      pending: null,
      passkeys: [saved],
    });
    expect(saveState("nostr-key")).toBe("saved");
    expect(saveState("seed")).toBe("saved");
  });

  it("rejects mixed wallet-only restores and pins the key while signed out", async () => {
    useProvider();
    const extension = vi.fn(async () => PUBLIC_KEY);
    setExtension(extension);
    const saved = await saveSnapshot({ mode: "nip07", mnemonic: SEED_1 });
    await testPasskeyRestore();
    for (const device of [
      legacySignerOnly(OTHER_NSEC),
      { mnemonic: SEED_1, pairedPubkey: OTHER_PUBLIC_KEY },
    ]) {
      await newDevice(device);
      const before = secretsNow();
      await expect(restore()).rejects.toMatchObject({ kind: "device-secret" });
      expect(secretsNow()).toEqual(before);
    }
    await newDevice();
    const pending = await readPasskeyRestore();
    expect(pending.view.publicKey).toBe(PUBLIC_KEY);
    const register = vi.spyOn(useWalletStore.getState(), "registerDefaultMint").mockClear();
    await applyPasskeyRestore(pending);
    expect(register).toHaveBeenCalledOnce();
    expect(extension).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nsecSecret).toBeNull();
    expect(useWalletStore.getState()).toMatchObject({ mnemonic: SEED_1, pairedPubkey: PUBLIC_KEY });
    expect(storedRecord()!.passkeys).toEqual([saved]);
  });
});

describe("Test restore", () => {
  it.each([
    ["same account", { nsec: NSEC, mnemonic: SEED_1 }, true],
    ["different key", { nsec: OTHER_NSEC, mnemonic: SEED_1 }, false],
    ["different seed", { nsec: NSEC, mnemonic: SEED_2 }, false],
    ["missing key", legacyWalletOnly(SEED_1), false],
    ["missing wallet", legacySignerOnly(NSEC), false],
  ] as const)(
    "compares the whole account without changes (%s)",
    async (_scenario, device, match) => {
      const provider = useProvider();
      await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
      await newDevice(device);
      const before = secretsNow();
      const get = provider.fake.credentials.get.mockClear();
      const count = bench.engine.requests.length;
      const result = testPasskeyRestore();
      expect(get).toHaveBeenCalledOnce();
      expect(get.mock.calls[0]![0].publicKey!.allowCredentials).toBeUndefined();
      if (match) await expect(result).resolves.toBeUndefined();
      else await expect(result).rejects.toMatchObject({ kind: "device-secret" });
      expect(bench.engine.requests.slice(count).map((r) => r.method)).toEqual(["GET"]);
      expect(secretsNow()).toEqual(before);
      expect(nostr.loginWithNsec).not.toHaveBeenCalled();
      expect(provider.assertions.at(-1)!.prfOutput).toEqual(new Uint8Array(32));
    },
  );
});

describe("the restore rule on a device with secrets", () => {
  it.each([
    ["another key", legacySignerOnly(OTHER_NSEC)],
    ["another seed", legacyWalletOnly(SEED_2)],
    ["the same key and another seed", { nsec: NSEC, mnemonic: SEED_2 }],
  ] as const)("refuses on a device with %s and changes nothing", async (_name, device) => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice(device);
    const before = secretsNow();

    const refused = await rejection(readPasskeyRestore());

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-device-secret");
    expect(secretsNow()).toEqual(before);
    expect(nostr.loginWithNsec).not.toHaveBeenCalled();
  });

  it("keeps an equal key with its backup state and restores the absent seed", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice(legacySignerOnly(NSEC));

    const pending = await readPasskeyRestore();
    await applyPasskeyRestore(pending);

    expect(useSettingsStore.getState()).toMatchObject({
      nsecSecret: NSEC,
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
    });
    expect(nostr.loginWithNsec).not.toHaveBeenCalled();
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "needs_backup",
    });
    expect(storedRecord()!.passkeys[0]).toMatchObject({
      nostrPublicKey: PUBLIC_KEY,
      walletId: WALLET_1,
    });
  });

  it("refuses restore when the stored wallet database failed to open", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice(legacyWalletOnly(SEED_1));
    const before = JSON.stringify(localStorage);
    vi.spyOn(db, "open").mockRejectedValueOnce(new Error("unavailable"));
    expect(await walletStore.openStoredWallet()).toBe(false);
    await expect(restore()).rejects.toThrow();
    expect(JSON.stringify(localStorage) === before).toBe(true);
    expect(await walletStore.openStoredWallet()).toBe(true);
  });

  it("keeps an equal seed with its backup state and restores the absent key", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice(legacyWalletOnly(SEED_1));

    await restore();

    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "confirmed",
    });
    expect(useSettingsStore.getState()).toMatchObject({
      nsecSecret: NSEC,
      signerBackupState: "needs_backup",
    });
  });

  it.each([
    ["is missing", legacySignerOnly(null), null],
    // The page load refuses an extension key that differs from the paired key.
    ["selects another key", { mode: "nip07", mnemonic: SEED_1 }, async () => OTHER_PUBLIC_KEY],
  ] as const)(
    "restores the local key of a NIP-07 account whose extension %s",
    async (_name, device, getPublicKey) => {
      useProvider();
      await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
      // The stored mode is NIP-07, but no extension authorized a signer at this page load.
      await newDevice(device);
      const extension = getPublicKey && vi.fn(getPublicKey);
      setExtension(extension);

      await restore();

      if (extension) expect(extension).not.toHaveBeenCalled();
      expect(useSettingsStore.getState()).toMatchObject({
        nostrSignerMode: "nsec",
        nsecSecret: NSEC,
        signerSource: "implicit-generated",
        signerBackupState: "needs_backup",
        signerPublicKey: PUBLIC_KEY,
      });
      expect(storedState("bitcaster-settings")).toMatchObject({ nsecSecret: NSEC });
      expect(useWalletStore.getState()).toMatchObject({
        mnemonic: SEED_1,
        pairedPubkey: PUBLIC_KEY,
      });
    },
  );

  it("keeps a NIP-07 signer with the snapshot key, asks it before the lock, and restores the seed", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice(legacySignerOnly(null));
    authorizeExtension();
    const lockHeld: boolean[] = [];
    setExtension(async () => {
      lockHeld.push(locks.manager.held(SECRET_WRITER_LOCK_NAME));
      return PUBLIC_KEY;
    });

    const pending = await readPasskeyRestore();
    await applyPasskeyRestore(pending);

    // The extension can wait for the user, so the restore asks it outside the lock.
    expect(lockHeld).toEqual([false]);
    expect(useSettingsStore.getState()).toMatchObject({
      nostrSignerMode: "nip07",
      nsecSecret: null,
    });
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
    expect(storedRecord()!.passkeys[0]).toMatchObject({
      nostrPublicKey: PUBLIC_KEY,
      walletId: WALLET_1,
    });
  });

  it.each([
    ["another key", async () => OTHER_PUBLIC_KEY, "PK-restore-device-secret"],
    ["no key", async () => Promise.reject(new Error("refused")), "PK-restore-changed"],
  ] as const)(
    "refuses when the NIP-07 extension gives %s at the confirmation",
    async (_name, getPublicKey, code) => {
      useProvider();
      await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
      await newDevice(legacySignerOnly(null));
      authorizeExtension();
      setExtension(getPublicKey);
      const pending = await readPasskeyRestore();
      const before = secretsNow();

      const refused = await rejection(applyPasskeyRestore(pending));

      expect(passkeyFailure("restore", refused).code).toBe(code);
      expect(secretsNow()).toEqual(before);
    },
  );
});

describe("restore failures", () => {
  it("shows no backup for a passkey without a snapshot", async () => {
    const provider = useProvider();
    // A passkey that the provider holds, with no snapshot of this design.
    await provider.fake.credentials.create({
      publicKey: {
        rp: { id: "localhost", name: "bitCaster" },
        user: { id: new Uint8Array(16), name: "bitCaster npub1old", displayName: "" },
        challenge: new Uint8Array(32),
        pubKeyCredParams: [{ type: "public-key", alg: -7 }],
      },
    });
    const before = secretsNow();

    const refused = await rejection(readPasskeyRestore());

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-no-backup");
    expect(secretsNow()).toEqual(before);
    expect(bench.engine.count("PUT")).toBe(0);
  });

  it.each(["invalid-snapshot", "snapshot-version", "no-backup"])(
    "changes nothing on %s",
    async (kind) => {
      const provider = useProvider();
      await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
      await newDevice();
      const before = secretsNow();
      const row = [...bench.engine.rows.values()][0]!;
      if (kind === "invalid-snapshot") row.document![21] ^= 1;
      else if (kind === "snapshot-version") row.version++;
      else row.document = null;
      expect(passkeyFailure("restore", await rejection(readPasskeyRestore())).kind).toBe(kind);
      expect(secretsNow()).toEqual(before);
      expect(provider.assertions.at(-1)!.prfOutput).toEqual(new Uint8Array(32));
    },
  );

  it("hides a closed prompt and writes nothing", async () => {
    const provider = useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    provider.fake.rejectNext("get", new DOMException("closed", "NotAllowedError"));

    const closed = await rejection(readPasskeyRestore());

    const failure = passkeyFailure("restore", closed);
    expect(failure.code).toBe("PK-restore-closed-NotAllowedError");
    expect(passkeyFailureStyle(failure.kind)).toBe("hidden");
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
  });

  it("refuses a provider without PRF and writes nothing", async () => {
    const saver = useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    // The same passkey, in a provider that gives no PRF result.
    const provider = useProvider(new FakePasskeyAuthenticator({ prf: false }));
    const [credentialId, passkey] = [...saver.fake.passkeys.entries()][0]!;
    provider.fake.passkeys.set(credentialId, passkey);

    const refused = await rejection(readPasskeyRestore());

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-no-prf");
    expect(storedRecord()).toBeNull();
  });

  it("reads the snapshot outside the secret writer lock and sends no request inside it", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const lockHeld: boolean[] = [];
    bench.engine.onRequest = () => lockHeld.push(locks.manager.held(SECRET_WRITER_LOCK_NAME));

    const pending = await readPasskeyRestore();
    const reads = lockHeld.length;
    await applyPasskeyRestore(pending);

    expect(reads).toBe(1);
    expect(lockHeld).toEqual([false]);
  });

  it("leaves the active seed cache intact and zeroes the preview seed on cancel", async () => {
    useProvider();
    await saveSnapshot({ mode: "nip07", mnemonic: SEED_1 });
    await newDevice();
    browserWalletIdFromMnemonic(SEED_2);
    const derive = vi.mocked(mnemonicToSeedSync).mockClear();
    const pending = await readPasskeyRestore();
    expect(pending.view.walletId).toBe(WALLET_1);
    pending.discard();

    browserWalletIdFromMnemonic(SEED_2);
    expect(derive).toHaveBeenCalledOnce();
    expect(derive.mock.results[0]!.value.every((byte: number) => byte === 0)).toBe(true);
  });

  it("restores nothing from a preview that the user left", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const pending = await readPasskeyRestore();

    pending.discard();
    const refused = await rejection(applyPasskeyRestore(pending));

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-changed");
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState().mnemonic).toBe("");
    expect(storedRecord()).toBeNull();
  });
});

describe("two tabs", () => {
  it("refuses a credential removal between preview and approval", async () => {
    useProvider();
    const saved = await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    const pending = await readPasskeyRestore();
    await removePasskey(saved.credentialId);
    const before = secretsNow();
    await expect(applyPasskeyRestore(pending)).rejects.toMatchObject({ kind: "changed" });
    expect(secretsNow()).toEqual(before);
  });
  it("writes nothing when another tab logged in between the preview and the confirmation", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const pending = await readPasskeyRestore();
    const otherTab = await openSecretWriterTab();
    expect(await otherTab.identity.userConnectNsecIdentity(OTHER_NSEC)).toEqual({ ok: true });

    const refused = await rejection(applyPasskeyRestore(pending));

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-changed");
    expect(storedState("bitcaster-settings")).toMatchObject({ nsecSecret: OTHER_NSEC });
    // This tab loads the stored key, so that the user sees it before a new try.
    expect(useSettingsStore.getState().nsecSecret).toBe(OTHER_NSEC);
    expect(useWalletStore.getState().mnemonic).toBe("");
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: "" });
    expect(storedRecord()).toBeNull();
  });

  it("waits for a secret writer of another tab, then writes nothing over its seed", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const pending = await readPasskeyRestore();
    // The secret writer lock module of another tab, over the shared lock manager.
    await openSecretWriterTab();
    const { withSecretWriterLock: otherTabLock } = await import("../secretWriterLock");
    const held = deferred();
    const release = deferred();
    const otherWriter = otherTabLock(async () => {
      held.resolve();
      await release.promise;
      // The other tab stores a typed phrase inside the lock.
      storeBrowserAccount(legacyWalletOnly(SEED_2));
    });
    await held.promise;
    const arrived = locks.manager.nextRequest(SECRET_WRITER_LOCK_NAME);

    const restoring = applyPasskeyRestore(pending);
    await arrived;
    expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    release.resolve();
    await otherWriter;
    const refused = await rejection(restoring);

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-changed");
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: SEED_2 });
    expect(useWalletStore.getState().mnemonic).toBe(SEED_2);
    expect(storedState("bitcaster-settings")).toMatchObject({ nsecSecret: null });
  });

  it("stops without writes when cancelled while waiting for the lock", async () => {
    useProvider();
    await saveSnapshot({ nsec: NSEC, mnemonic: SEED_1 });
    await newDevice();
    const pending = await readPasskeyRestore();
    const before = JSON.stringify(localStorage);
    const controller = new AbortController();
    let applying!: Promise<void>;
    await withSecretWriterLock(async () => {
      applying = applyPasskeyRestore(pending, controller.signal);
      controller.abort();
    });
    await expect(applying).rejects.toMatchObject({ kind: "changed" });
    expect(JSON.stringify(localStorage) === before).toBe(true);
  });
});
