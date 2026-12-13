import "fake-indexeddb/auto";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hexToBytes } from "@noble/hashes/utils.js";
import {
  derivePasskeySnapshotKeys,
  openPasskeySnapshot,
  passkeySnapshotPrfInput,
} from "@bitcaster/client-sdk/passkeyVault";
import { usePasskeyCard } from "@/hooks/usePasskeyBackup";
import { useSettingsStore } from "@/stores/settings";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import {
  createPasskeyTestBench,
  NOW_MS,
  NSEC,
  NSEC_HEX,
  OTHER_PUBLIC_KEY,
  PUBLIC_KEY,
  REALM,
  SEED_1,
  SEED_1_ENTROPY,
  SEED_2,
  setDevice,
  storedRecord,
  type PasskeyTestBench,
} from "@/test/passkeyRestoreFixture";
import { storedState, storeState } from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import { useWalletStore } from "@/stores/wallet";
import {
  PASSKEY_RECORD_STORAGE_KEY,
  readPasskeyRecord,
  removeReleaseEightPasskeyList,
  writePasskeyRecord,
} from "../browserPasskeyRecord";
import {
  confirmPasskeyEnrollment,
  discardPasskeyEnrollment,
  passkeyDeviceSecrets,
  passkeySaveState,
  passkeyShownSecrets,
  removePasskey,
  startPasskeyEnrollment,
} from "../browserPasskeyVault";
import { browserWalletIdFromMnemonic } from "../browserWalletProfile";
import { holdsSecretWriterLock, withSecretWriterLock } from "../secretWriterLock";

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("../browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));
vi.mock("@bitcaster/client-sdk/passkeyVault", { spy: true });
let bench: PasskeyTestBench;
let locks: ReturnType<typeof installTestLockManager>;
const account = { nsec: NSEC, mnemonic: SEED_1 };

beforeEach(async () => {
  localStorage.clear();
  locks = installTestLockManager();
  bench = createPasskeyTestBench((runtime) => {
    harness.runtime = runtime;
  });
  await setDevice(account);
});

afterEach(() => {
  locks.restore();
  vi.restoreAllMocks();
});

describe("snapshot setup", () => {
  it.each([true, false])(
    "verifies the entire account with creation PRF %s",
    async (prfAtCreate) => {
      const { engine } = bench;
      const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate }));
      const attempted: boolean[] = [];
      engine.onRequest = () => {
        expect(holdsSecretWriterLock()).toBe(true);
        attempted.push(storedRecord()?.pending.writeAttempted);
      };
      const setup = startPasskeyEnrollment();
      expect(fake.credentials.create).toHaveBeenCalledOnce();
      await setup;
      const id = [...fake.passkeys.keys()][0]!;
      expect(fake.credentials.get).not.toHaveBeenCalled();
      if (!prfAtCreate) {
        expect(engine.requests).toHaveLength(0);
        expect(storedRecord()?.pending).toMatchObject({ credentialId: id, writeAttempted: false });
        // A new page has only the durable record and provider.
        await setDevice(account);
        bench.useProvider(fake);
        const save = confirmPasskeyEnrollment();
        expect(fake.credentials.get).toHaveBeenCalledOnce();
        expect(fake.credentials.get.mock.calls[0]![0].publicKey?.allowCredentials).toEqual([
          { type: "public-key", id: hexToBytes(id) },
        ]);
        await save;
      }
      expect(attempted).toEqual([false, true, true]);
      expect(engine.requests.map((r) => r.method)).toEqual(["GET", "PUT", "GET"]);
      const record = readPasskeyRecord();
      expect(record.pending).toBeNull();
      expect(record.passkeys).toEqual([
        expect.objectContaining({
          credentialId: id,
          createdAtSeconds: NOW_MS / 1000,
          nostrPublicKey: PUBLIC_KEY,
          walletId: browserWalletIdFromMnemonic(SEED_1),
        }),
      ]);
      const derivation = vi.mocked(derivePasskeySnapshotKeys);
      const derived = derivation.mock.results.at(-1)!.value;
      for (const bytes of [
        derivation.mock.calls.at(-1)![0],
        derived.encryptionKey,
        derived.locatorSecretKey,
      ]) {
        expect(bytes).toEqual(new Uint8Array(32));
      }
      const keys = derivePasskeySnapshotKeys(
        fake.prfOutput(id, passkeySnapshotPrfInput(REALM)),
        REALM,
      );
      const row = engine.rows.get(keys.locatorPublicKey)!;
      expect(
        openPasskeySnapshot({ keys, document: row.document!, storeVersion: row.version }),
      ).toEqual({
        nostrPublicKey: PUBLIC_KEY,
        nostrSecretKey: hexToBytes(NSEC_HEX),
        recoveryEntropy: hexToBytes(SEED_1_ENTROPY),
        createdAtSeconds: NOW_MS / 1000,
      });
      expect(JSON.stringify(record)).not.toContain(NSEC_HEX);
      await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "already-saved" });
      expect(engine.count("PUT")).toBe(1);
    },
  );

  it("requires a wallet before creating a credential", async () => {
    await setDevice({ nsec: NSEC });
    const { fake } = bench.useProvider();
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "no-secret" });
    expect(fake.credentials.create).not.toHaveBeenCalled();
  });

  it("retains pending setup after cancellation and signals only on abandonment before a write", async () => {
    const { fake } = bench.useProvider();
    await startPasskeyEnrollment();
    const pending = readPasskeyRecord().pending!;
    fake.rejectNext("get", new DOMException("cancel", "NotAllowedError"));
    await expect(confirmPasskeyEnrollment()).rejects.toMatchObject({ kind: "closed" });
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "changed" });
    expect(readPasskeyRecord().pending).toEqual(pending);
    await discardPasskeyEnrollment(pending.credentialId);
    expect(readPasskeyRecord().pending).toBeNull();
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    expect(bench.engine.requests).toHaveLength(0);
  });

  it.each([true, false])(
    "checks a lost PUT reply with interrupted read-back %s",
    async (interrupted) => {
      const { engine } = bench;
      bench.storeOptions = {
        ...bench.storeOptions,
        fetchImpl: async (input, init) => {
          const response = await engine.fetch(input, init);
          if (init?.method === "PUT" || (interrupted && engine.count("PUT") === 1))
            throw new TypeError("offline");
          return response;
        },
      };
      const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
      if (interrupted) {
        await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "network" });
        expect(readPasskeyRecord()).toMatchObject({
          pending: { writeAttempted: true },
          passkeys: [],
        });
        bench.storeOptions = {
          ...bench.storeOptions,
          fetchImpl: engine.fetch,
          nowMs: () => NOW_MS + 5000,
        };
        bench.useProvider(fake);
        await confirmPasskeyEnrollment();
      } else {
        await startPasskeyEnrollment();
      }
      expect(readPasskeyRecord().passkeys).toHaveLength(1);
      expect(engine.count("PUT")).toBe(1);
      expect(fake.credentials.create).toHaveBeenCalledOnce();
    },
  );

  it("signals on discard when the preliminary GET failed before any PUT", async () => {
    const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    bench.engine.interruptions.push(() => {
      throw new TypeError("offline");
    });
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "network" });
    expect(bench.engine.count("PUT")).toBe(0);
    const pending = readPasskeyRecord().pending!;
    expect(pending.writeAttempted).toBe(false);
    await discardPasskeyEnrollment(pending.credentialId);
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
  });

  it("leaves an absent read-back unverified and never signals on discard after an attempt", async () => {
    const { engine } = bench;
    engine.onRequest = ({ method }) => {
      if (method === "PUT")
        engine.interruptions.push(() => {
          throw new TypeError();
        });
    };
    const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "unverified" });
    const { pending, passkeys } = readPasskeyRecord();
    expect(passkeys).toEqual([]);
    expect(pending?.writeAttempted).toBe(true);
    await discardPasskeyEnrollment(pending!.credentialId);
    expect(fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();
  });

  it("never marks a competing write as saved and clears the action keys", async () => {
    const { engine } = bench;
    engine.onRequest = ({ headers, method }) => {
      if (method === "PUT")
        engine.rows.set(headers["x-recovery-index-key"], { version: 2, document: null });
    };
    bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "conflict" });
    expect(readPasskeyRecord()).toMatchObject({ passkeys: [], pending: { writeAttempted: true } });
    const derivation = vi.mocked(derivePasskeySnapshotKeys);
    const keys = derivation.mock.results.at(-1)!.value;
    expect(keys.encryptionKey).toEqual(new Uint8Array(32));
    expect(keys.locatorSecretKey).toEqual(new Uint8Array(32));
    expect(derivation.mock.calls.at(-1)![0]).toEqual(new Uint8Array(32));
    await expect(confirmPasskeyEnrollment()).rejects.toMatchObject({ kind: "conflict" });
    expect(engine.count("PUT")).toBe(1);
  });

  it.each([
    [{ userVerified: false }, "no-uv"],
    [{ zeroPrf: true }, "no-prf"],
  ] as const)("rejects %o without a write", async (fault, kind) => {
    bench.useProvider(new FakePasskeyAuthenticator({ ...fault, prfAtCreate: true }));
    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind });
    expect(storedRecord()).toBeNull();
    expect(bench.engine.requests).toHaveLength(0);
  });

  it("refuses the wrong credential without a write", async () => {
    const { fake } = bench.useProvider();
    await startPasskeyEnrollment();
    fake.passkeys.set("ab", [...fake.passkeys.values()][0]!);
    fake.ignoresAllowList = true;
    fake.picked = "ab";
    await expect(confirmPasskeyEnrollment()).rejects.toMatchObject({ kind: "other-credential" });
    expect(readPasskeyRecord().pending?.writeAttempted).toBe(false);
    expect(bench.engine.requests).toHaveLength(0);
  });

  it("checks account and pending state again under the writer lock", async () => {
    const { fake, assertions } = bench.useProvider();
    await startPasskeyEnrollment();
    await setDevice({ mnemonic: SEED_1 });
    await expect(confirmPasskeyEnrollment()).rejects.toMatchObject({ kind: "changed" });
    await setDevice(account);
    const discard = discardPasskeyEnrollment(readPasskeyRecord().pending!.credentialId);
    const save = confirmPasskeyEnrollment();
    await discard;
    await expect(save).rejects.toMatchObject({ kind: "changed" });
    expect(assertions.at(-1)?.prfOutput).toEqual(new Uint8Array(32));
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    expect(bench.engine.requests).toHaveLength(0);
  });

  it("only lists and removes a Nostr snapshot for the matching NIP-07 signer", async () => {
    bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await startPasskeyEnrollment();
    const entry = readPasskeyRecord().passkeys[0]!;
    await setDevice({ mode: "nip07", mnemonic: SEED_1 });
    const { confirmNostrIdentity } = useSettingsStore.getState();
    confirmNostrIdentity(PUBLIC_KEY);
    const { result, unmount } = renderHook(usePasskeyCard);
    expect(result.current?.passkeys).toEqual([entry]);

    await act(async () => confirmNostrIdentity(OTHER_PUBLIC_KEY));
    expect.soft(result.current?.passkeys).toEqual([]);
    unmount();
    await expect(removePasskey(entry.credentialId)).rejects.toMatchObject({ kind: "changed" });
    expect(bench.engine.count("DELETE")).toBe(0);

    confirmNostrIdentity(PUBLIC_KEY);
    await removePasskey(entry.credentialId);
    expect(bench.engine.count("DELETE")).toBe(1);
  });

  it("does not count either secret as backed up after a lost DELETE response", async () => {
    let pending = false;
    bench.storeOptions = {
      ...bench.storeOptions,
      fetchImpl: async (input, init) => {
        if (init?.method === "DELETE") pending = storedRecord()?.passkeys[0].deletionPending;
        const response = await bench.engine.fetch(input, init);
        if (init?.method === "DELETE") throw new TypeError("lost response");
        return response;
      },
    };
    bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await startPasskeyEnrollment();
    const { credentialId } = readPasskeyRecord().passkeys[0]!;
    await expect(removePasskey(credentialId)).rejects.toThrow();
    expect(pending).toBe(true);
    const device = passkeyDeviceSecrets(passkeyShownSecrets());
    for (const secret of ["nostr-key", "seed"] as const)
      expect(passkeySaveState(readPasskeyRecord(), device, secret)).toBe("save");
    await removePasskey(credentialId);
    expect(readPasskeyRecord().passkeys).toEqual([]);
    expect(bench.engine.count("DELETE")).toBe(1);
  });

  it("removes just the selected snapshot and keeps the other credential", async () => {
    const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await startPasskeyEnrollment();
    const first = readPasskeyRecord().passkeys[0]!;
    bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await startPasskeyEnrollment();
    bench.useProvider(fake);
    await removePasskey(first.credentialId);
    expect(fake.credentials.get.mock.calls[0]![0].publicKey?.allowCredentials).toEqual([
      { type: "public-key", id: hexToBytes(first.credentialId) },
    ]);
    expect(readPasskeyRecord().passkeys).toHaveLength(1);
    expect(readPasskeyRecord().passkeys[0]?.credentialId).not.toBe(first.credentialId);
    expect(bench.engine.count("DELETE")).toBe(1);
    expect(bench.engine.count("PUT")).toBe(2);
  });

  it("requires the writer lock for record writes", async () => {
    const record = readPasskeyRecord();
    expect(() => writePasskeyRecord(record)).toThrow("secret writer lock");
    await withSecretWriterLock(async () => writePasskeyRecord(record));
  });

  it("refuses a stale save after another tab logged out during the prompt", async () => {
    const { assertions } = bench.useProvider();
    await startPasskeyEnrollment();
    const pending = readPasskeyRecord().pending;
    const save = confirmPasskeyEnrollment();
    storeState("bitcaster-settings", { nostrSignerMode: "none", nsecSecret: null });
    await expect(save).rejects.toMatchObject({ kind: "changed" });
    expect(assertions[0]!.prfOutput).toEqual(new Uint8Array(32));
    expect(readPasskeyRecord().pending).toEqual(pending);
    expect(bench.engine.requests).toHaveLength(0);
  });

  it("repairs an empty stored seed during enrollment without losing the in-memory seed", async () => {
    bench.useProvider();
    storeState("bitcaster-wallet", { mnemonic: "" });
    await startPasskeyEnrollment();
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
    expect(storedState("bitcaster-wallet").mnemonic).toBe(SEED_1);
  });

  it("stores no pending enrollment for a seed that another tab replaced after the click", async () => {
    const provider = bench.useProvider();
    await setDevice(account);
    // Another tab stores a new seed. This tab did not get the storage event yet.
    storeState("bitcaster-wallet", { mnemonic: SEED_2 });

    await expect(startPasskeyEnrollment()).rejects.toMatchObject({ kind: "changed" });

    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
    const [created] = provider.fake.passkeys.keys();
    expect(provider.fake.publicKeyCredential.signalUnknownCredential.mock.calls).toEqual([
      [
        {
          rpId: "localhost",
          credentialId: Buffer.from(hexToBytes(created!)).toString("base64url"),
        },
      ],
    ]);
    expect(bench.engine.count("PUT")).toBe(0);
    // This tab loads the stored seed, so that the user sees it before a new try.
    expect(useWalletStore.getState().mnemonic).toBe(SEED_2);
  });
});

describe("obsolete passkey data", () => {
  it("drops legacy records and keeps the snapshot record", () => {
    localStorage.setItem("bitcaster-passkeys", JSON.stringify({ state: { entries: [] } }));
    localStorage.setItem("bitcaster-passkey-vault", "obsolete");
    localStorage.setItem(PASSKEY_RECORD_STORAGE_KEY, "kept");

    removeReleaseEightPasskeyList();

    expect(localStorage.getItem("bitcaster-passkeys")).toBeNull();
    expect(localStorage.getItem("bitcaster-passkey-vault")).toBeNull();
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBe("kept");
  });
});
