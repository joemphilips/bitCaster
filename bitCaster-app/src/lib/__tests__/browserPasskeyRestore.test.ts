import "fake-indexeddb/auto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { mnemonicToSeedSync } from "@scure/bip39";
import {
  derivePasskeyVaultKeys,
  derivePasskeyWrapKeys,
  sealPasskeyVault,
  sealPasskeyWrap,
} from "@bitcaster/client-sdk/passkeyVault";
import { PasskeyVaultStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import {
  createPasskeyTestBench,
  newDevice,
  NOW_MS,
  NSEC,
  NSEC_HEX,
  OTHER_NSEC,
  OTHER_PUBLIC_KEY,
  PRF_INPUT,
  PUBLIC_KEY,
  REALM,
  saveVault,
  SEED_1,
  SEED_1_ENTROPY,
  SEED_2,
  setDevice,
  setExtension,
  storedRecord,
  type PasskeyTestBench,
  type PasskeyTestProvider,
} from "@/test/passkeyRestoreFixture";
import { openSecretWriterTab, storedState, storeState } from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import { useSettingsStore } from "@/stores/settings";
import { browserSeedOrigin } from "@/stores/seed-restore-db";
import { enterPasskeySeed, useWalletStore } from "@/stores/wallet";
import { passkeyFailure, passkeyFailureStyle } from "../browserPasskey";
import {
  passkeyRecordViewSnapshot,
  readPasskeyRecord,
  writePasskeyRecord,
  type PasskeyRecordView,
} from "../browserPasskeyRecord";
import type { PasskeyRuntime } from "../browserPasskeyRuntime";
import { applyPasskeyRestore, readPasskeyRestore } from "../browserPasskeyRestore";
import {
  growPasskeyVault,
  passkeyDeviceSecrets,
  passkeySaveState,
  passkeyShownSecrets,
  removePasskey,
  startNewPasskeyBackup,
} from "../browserPasskeyVault";
import {
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "../browserWalletProfile";
import { commitRestoredNostrKey, guardStoredNostrIdentity } from "../identityOps";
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

function wrapLocatorOf(provider: PasskeyTestProvider, credentialId: string): string {
  return derivePasskeyWrapKeys(provider.fake.prfOutput(credentialId, PRF_INPUT), REALM)
    .locatorPublicKey;
}

function vaultLocatorOf(vaultKey: string): string {
  return derivePasskeyVaultKeys(hexToBytes(vaultKey), REALM).locatorPublicKey;
}

/** The control of one secret in the backup dialog and in Settings. */
function saveState(secret: "nostr-key" | "seed") {
  const view = JSON.parse(passkeyRecordViewSnapshot()) as PasskeyRecordView;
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
  await setDevice({});
});

afterEach(() => {
  setExtension(null);
  locks.restore();
  vi.restoreAllMocks();
});

describe("restore on a clean device", () => {
  it("restores the key and the seed with needs_backup and no backup dialog", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, [
      "nostr-key",
      "seed",
    ]);
    await newDevice();
    const writes = bench.engine.count("PUT");

    const pending = await readPasskeyRestore();

    // A restore names no passkey, so the provider offers each passkey of the RP ID.
    const request = provider.fake.credentials.get.mock.calls.at(-1)![0].publicKey!;
    expect(request.allowCredentials).toBeUndefined();
    expect(pending.view).toEqual({
      publicKey: PUBLIC_KEY,
      walletId: WALLET_1,
      writtenAtSeconds: NOW_MS / 1000,
      restoresNostrKey: true,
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
      vault: {
        key: saved.vaultKey,
        version: saved.version,
        nostrPublicKey: PUBLIC_KEY,
        walletId: WALLET_1,
        passkeys: [
          expect.objectContaining({ credentialId: saved.credentialId, backupEligible: true }),
        ],
      },
    });
    expect(saveState("nostr-key")).toBe("saved");
    expect(saveState("seed")).toBe("saved");
  });

  it("restores only the key of a vault that holds the key only", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key"]);
    await newDevice();

    await restore();

    expect(useSettingsStore.getState().nsecSecret).toBe(NSEC);
    expect(useWalletStore.getState().mnemonic).toBe("");
    expect(storedRecord()!.vault).toMatchObject({
      key: saved.vaultKey,
      nostrPublicKey: PUBLIC_KEY,
      walletId: null,
    });
  });

  it("restores only the seed of a vault that holds the seed only", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["seed"]);
    await newDevice();

    const pending = await readPasskeyRestore();
    expect(pending.view).toMatchObject({ publicKey: null, restoresNostrKey: false });
    await applyPasskeyRestore(pending);

    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "needs_backup",
    });
    expect(nostr.loginWithNsec).not.toHaveBeenCalled();
    expect(storedRecord()!.vault).toMatchObject({
      key: saved.vaultKey,
      nostrPublicKey: null,
      walletId: WALLET_1,
    });
  });
});

describe("the restore rule on a device with secrets", () => {
  it.each([
    ["another key", { nsec: OTHER_NSEC }],
    ["another seed", { mnemonic: SEED_2 }],
    ["the same key and another seed", { nsec: NSEC, mnemonic: SEED_2 }],
  ] as const)("refuses on a device with %s and changes nothing", async (_name, device) => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice(device);
    const before = secretsNow();

    const refused = await rejection(readPasskeyRestore());

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-device-secret");
    expect(secretsNow()).toEqual(before);
    expect(nostr.loginWithNsec).not.toHaveBeenCalled();
  });

  it("keeps an equal key with its backup state and restores the absent seed", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice({ nsec: NSEC });

    const pending = await readPasskeyRestore();
    // No other copy of the key comes to this device, so no ADR-050 warning.
    expect(pending.view.restoresNostrKey).toBe(false);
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
    expect(storedRecord()!.vault).toMatchObject({ nostrPublicKey: PUBLIC_KEY, walletId: WALLET_1 });
  });

  it("keeps an equal seed with its backup state and restores the absent key", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice({ mnemonic: SEED_1 });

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

  it("keeps a NIP-07 signer with the vault key, asks it before the lock, and restores the seed", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice({ mode: "nip07" });
    const lockHeld: boolean[] = [];
    setExtension(async () => {
      lockHeld.push(locks.manager.held(SECRET_WRITER_LOCK_NAME));
      return PUBLIC_KEY;
    });

    const pending = await readPasskeyRestore();
    expect(pending.view.restoresNostrKey).toBe(false);
    await applyPasskeyRestore(pending);

    // The extension can wait for the user, so the restore asks it outside the lock.
    expect(lockHeld).toEqual([false]);
    expect(useSettingsStore.getState()).toMatchObject({
      nostrSignerMode: "nip07",
      nsecSecret: null,
    });
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
    // This device holds no copy of the key, so the record claims the seed only.
    expect(storedRecord()!.vault).toMatchObject({ nostrPublicKey: null, walletId: WALLET_1 });
  });

  it.each([
    ["another key", async () => OTHER_PUBLIC_KEY, "PK-restore-device-secret"],
    ["no key", async () => Promise.reject(new Error("refused")), "PK-restore-changed"],
  ] as const)(
    "refuses when the NIP-07 extension gives %s at the confirmation",
    async (_name, getPublicKey, code) => {
      const provider = useProvider();
      await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
      await newDevice({ mode: "nip07" });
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
  it("shows no backup for a passkey without a release 9 wrap, such as a release 8 passkey", async () => {
    const provider = useProvider();
    // A passkey that the provider holds, with no wrap document of this design.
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

  it.each(["a tombstone", "a document of another key", "another version"] as const)(
    "shows no backup when the wrap is %s",
    async (damage) => {
      const provider = useProvider();
      const saved = await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
      await newDevice();
      const locator = wrapLocatorOf(provider, saved.credentialId);
      const row = bench.engine.rows.get(locator)!;
      switch (damage) {
        case "a tombstone":
          bench.engine.rows.set(locator, { version: row.version + 1, document: null });
          break;
        case "a document of another key":
          // An AEAD failure, as after a provider changed the PRF output.
          bench.engine.rows.set(locator, {
            version: row.version,
            document: sealPasskeyWrap({
              keys: derivePasskeyWrapKeys(new Uint8Array(32).fill(9), REALM),
              vaultKey: hexToBytes(saved.vaultKey),
              writtenVersion: row.version,
            }),
          });
          break;
        case "another version":
          // The engine serves the document at a version that it was not written for.
          bench.engine.rows.set(locator, { version: row.version + 1, document: row.document });
          break;
      }

      const refused = await rejection(readPasskeyRestore());

      expect(passkeyFailure("restore", refused).code).toBe("PK-restore-no-backup");
      expect(storedRecord()).toBeNull();
    },
  );

  // The wrap opened, so a backup existed: the user needs the written phrase and key.
  it.each(["a document of another key", "another version", "a tombstone", "no row"] as const)(
    "shows that the backup is not available when the wrap opens and the vault is %s",
    async (damage) => {
      const provider = useProvider();
      const saved = await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
      await newDevice();
      const locator = vaultLocatorOf(saved.vaultKey);
      const row = bench.engine.rows.get(locator)!;
      switch (damage) {
        case "a document of another key":
          bench.engine.rows.set(locator, {
            version: row.version,
            document: sealPasskeyVault({
              keys: derivePasskeyVaultKeys(new Uint8Array(32).fill(9), REALM),
              content: {
                nostrSecretKey: hexToBytes(NSEC_HEX),
                recoveryEntropy: null,
                writtenAtSeconds: NOW_MS / 1000,
                passkeys: [
                  { credentialId: Uint8Array.of(1), label: "x", day: 1, backupEligible: true },
                ],
              },
              writtenVersion: row.version,
            }),
          });
          break;
        case "another version":
          bench.engine.rows.set(locator, { version: row.version + 1, document: row.document });
          break;
        case "a tombstone":
          bench.engine.rows.set(locator, { version: row.version + 1, document: null });
          break;
        case "no row":
          bench.engine.rows.delete(locator);
          break;
      }
      const before = secretsNow();

      const refused = await rejection(readPasskeyRestore());

      expect(passkeyFailure("restore", refused).code).toBe("PK-restore-vault-unavailable");
      expect(secretsNow()).toEqual(before);
    },
  );

  it("treats a closed prompt as a notice and writes nothing", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    provider.fake.rejectNext("get", new DOMException("closed", "NotAllowedError"));

    const closed = await rejection(readPasskeyRestore());

    const failure = passkeyFailure("restore", closed);
    expect(failure.code).toBe("PK-restore-closed-NotAllowedError");
    expect(passkeyFailureStyle(failure.kind)).toBe("notice");
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
  });

  it("refuses a provider without PRF and writes nothing", async () => {
    const saver = useProvider();
    await saveVault(saver, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    // The same passkey, in a provider that gives no PRF result.
    const provider = useProvider(new FakePasskeyAuthenticator({ prf: false }));
    const [credentialId, passkey] = [...saver.fake.passkeys.entries()][0]!;
    provider.fake.passkeys.set(credentialId, passkey);

    const refused = await rejection(readPasskeyRestore());

    expect(passkeyFailure("restore", refused).code).toBe("PK-restore-no-prf");
    expect(storedRecord()).toBeNull();
  });

  it("zeroes the wrap keys after a success and after each later failure, and shows no secret", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, [
      "nostr-key",
      "seed",
    ]);
    await newDevice({ nsec: OTHER_NSEC });
    const prfOutput = provider.fake.prfOutput(saved.credentialId, PRF_INPUT);
    const wrapKeys = derivePasskeyWrapKeys(prfOutput, REALM);
    const secrets = [
      prfOutput,
      wrapKeys.wrappingKey,
      wrapKeys.locatorSecretKey,
      hexToBytes(saved.vaultKey),
      hexToBytes(NSEC_HEX),
      hexToBytes(SEED_1_ENTROPY),
    ].map(bytesToHex);
    const shown = (error: unknown) =>
      `${String(error)}\n${(error as Error).stack ?? ""}\n${inspect(error)}`;
    const failures: unknown[] = [];

    // A refusal by the restore rule, after both reads.
    failures.push(await rejection(readPasskeyRestore()));
    await newDevice();
    // A vault read that gets no response, after the wrap opened.
    const vaultLocator = vaultLocatorOf(saved.vaultKey);
    bench.engine.onRequest = (request) => {
      if (request.headers["x-recovery-index-key"] === vaultLocator) {
        bench.engine.interruptions.push(() => Promise.reject(new TypeError("fetch failed")));
      }
    };
    failures.push(await rejection(readPasskeyRestore()));
    bench.engine.onRequest = null;
    const pending = await readPasskeyRestore();
    expect(inspect(pending)).not.toContain(NSEC_HEX);
    await applyPasskeyRestore(pending);

    expect(failures.map((error) => passkeyFailure("restore", error).code)).toEqual([
      "PK-restore-device-secret",
      "PK-restore-network",
    ]);
    for (const error of failures) {
      for (const secret of secrets) expect(shown(error).includes(secret)).toBe(false);
    }
    // The confirmation of the save, then three restores.
    expect(provider.assertions).toHaveLength(4);
    for (const { wrapKeys: keys } of provider.assertions) {
      expect(keys.wrappingKey.every((byte) => byte === 0)).toBe(true);
      expect(keys.locatorSecretKey.every((byte) => byte === 0)).toBe(true);
    }
  });

  it("reads both documents outside the secret writer lock and sends no request inside it", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice();
    const lockHeld: boolean[] = [];
    bench.engine.onRequest = () => lockHeld.push(locks.manager.held(SECRET_WRITER_LOCK_NAME));

    const pending = await readPasskeyRestore();
    const reads = lockHeld.length;
    await applyPasskeyRestore(pending);

    expect(reads).toBe(2);
    expect(lockHeld).toEqual([false, false]);
  });

  it("leaves the active seed cache intact and zeroes the preview seed on cancel", async () => {
    await saveVault(useProvider(), { mnemonic: SEED_1 }, ["seed"]);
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
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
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
  it.each(["new backup", "last removal", "newer version", "other key"])(
    "refuses a device vault change after preview (%s) before writing",
    async (change) => {
      const saved = await saveVault(useProvider(), { nsec: NSEC }, ["nostr-key"]);
      const pending = await readPasskeyRestore();
      if (change === "new backup") await startNewPasskeyBackup();
      else if (change === "last removal") await removePasskey(saved.credentialId);
      else {
        await withSecretWriterLock(async () => {
          const vault = readPasskeyRecord().vault!;
          const update =
            change === "other key" ? { key: "33".repeat(32) } : { version: vault.version + 1 };
          writePasskeyRecord({ vault: { ...vault, ...update }, pending: null });
        });
      }
      const before = secretsNow();
      const refused = await rejection(applyPasskeyRestore(pending));
      expect(passkeyFailure("restore", refused).code).toBe("PK-restore-changed");
      expect(secretsNow()).toEqual(before);
    },
  );

  it("writes nothing when another tab logged in between the preview and the confirmation", async () => {
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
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
    const provider = useProvider();
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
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
      storeState("bitcaster-wallet", { mnemonic: SEED_2, walletBackupState: "confirmed" });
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

  it("stores a restored key or seed only under the secret writer lock", async () => {
    expect(() => commitRestoredNostrKey(NSEC, PUBLIC_KEY)).toThrow("secret writer lock");
    expect(() => enterPasskeySeed(SEED_1)).toThrow("secret writer lock");
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState().mnemonic).toBe("");

    await withSecretWriterLock(async () => {
      enterPasskeySeed(SEED_1);
    });
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
  });
});

describe("the device record after a restore", () => {
  it("takes the stored vault version, so that a vault row lost later is never a new vault", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice({ mnemonic: SEED_1 });
    await restore();
    expect(storedRecord()!.vault.version).toBe(saved.version);
    const locator = vaultLocatorOf(saved.vaultKey);
    bench.engine.rows.delete(locator);
    const writes = bench.engine.count("PUT");

    const failed = await rejection(growPasskeyVault("seed"));

    expect(passkeyFailure("grow", failed).code).toBe("PK-grow-vault-unavailable");
    expect(bench.engine.count("PUT")).toBe(writes);
  });

  it("shows Saved with passkey for the restored key, and adds the device seed only by its own click", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice({ mnemonic: SEED_1 });
    const keys = derivePasskeyVaultKeys(hexToBytes(saved.vaultKey), REALM);
    const vaultStore = () =>
      new PasskeyVaultStore({ ...bench.storeOptions, keys, vault: "written" }).read();

    await restore();

    // The restore claims only the vault content that it checked, and writes no seed to the vault.
    expect(storedRecord()!.vault).toMatchObject({ nostrPublicKey: PUBLIC_KEY, walletId: null });
    expect(saveState("nostr-key")).toBe("saved");
    expect(saveState("seed")).toBe("grow");
    expect(await vaultStore()).toMatchObject({
      version: saved.version,
      content: { recoveryEntropy: null },
    });
    const ceremonies = provider.fake.credentials.get.mock.calls.length;

    await growPasskeyVault("seed");

    expect(provider.fake.credentials.get.mock.calls.length).toBe(ceremonies);
    const grown = await vaultStore();
    expect(grown.status === "found" && bytesToHex(grown.content.recoveryEntropy!)).toBe(
      SEED_1_ENTROPY,
    );
    expect(storedRecord()!.vault).toMatchObject({
      key: saved.vaultKey,
      version: saved.version + 1,
      walletId: WALLET_1,
    });
    expect(saveState("seed")).toBe("saved");
  });

  it("takes the newer version of the vault of this device at a second restore", async () => {
    const provider = useProvider();
    const saved = await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    await restore();
    // Another device adds its seed to the vault.
    const keys = derivePasskeyVaultKeys(hexToBytes(saved.vaultKey), REALM);
    const current = await new PasskeyVaultStore({
      ...bench.storeOptions,
      keys,
      vault: "written",
    }).read();
    if (current.status !== "found") throw new Error("the vault is absent");
    bench.engine.rows.set(vaultLocatorOf(saved.vaultKey), {
      version: saved.version + 1,
      document: sealPasskeyVault({
        keys,
        content: { ...current.content, recoveryEntropy: hexToBytes(SEED_1_ENTROPY) },
        writtenVersion: saved.version + 1,
      }),
    });

    await restore();

    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
    expect(storedRecord()!.vault).toMatchObject({
      key: saved.vaultKey,
      version: saved.version + 1,
      nostrPublicKey: PUBLIC_KEY,
      walletId: WALLET_1,
    });
  });

  it("keeps the own vault of this device at a restore from a passkey of another vault", async () => {
    // The first vault holds the key and the seed.
    const first = useProvider();
    const other = await saveVault(first, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    // This device saved its key in its own vault with a second provider.
    await newDevice({ nsec: NSEC });
    const second = useProvider(new FakePasskeyAuthenticator());
    const own = await saveVault(second, { nsec: NSEC }, ["nostr-key"]);
    const record = storedRecord();
    // The first provider gives its passkey at the restore.
    useProvider(first.fake);

    await restore();

    expect(own.vaultKey).not.toBe(other.vaultKey);
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
    expect(storedRecord()).toEqual(record);
    expect(saveState("nostr-key")).toBe("saved");
    expect(saveState("seed")).toBe("grow");
  });
});
