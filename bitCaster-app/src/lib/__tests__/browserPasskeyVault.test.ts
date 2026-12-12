import "fake-indexeddb/auto";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { nip19 } from "nostr-tools";
import { getPublicKey } from "nostr-tools/pure";
import {
  derivePasskeyVaultKeys,
  derivePasskeyWrapKeys,
  PASSKEY_WRAP_DOCUMENT_BYTES,
  sealPasskeyVault,
  type PasskeyVaultContent,
} from "@bitcaster/client-sdk/passkeyVault";
import {
  PasskeyVaultStore,
  PasskeyWrapStore,
  type PasskeyStoreOptions,
} from "@bitcaster/client-sdk/passkeyVaultStore";
import {
  RecoveryIndexFakeEngine,
  problem,
} from "../../../../bitcaster-client-sdk/test/support/recoveryIndexFakeEngine";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import { openSecretWriterTab } from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import {
  createPasskeyCeremonies,
  passkeyFailure,
  type PasskeyAssertion,
  type PasskeyCeremonies,
} from "../browserPasskey";
import type { PasskeyRuntime } from "../browserPasskeyRuntime";
import {
  PASSKEY_RECORD_STORAGE_KEY,
  readPasskeyRecord,
  removeReleaseEightPasskeyList,
  writePasskeyRecord,
} from "../browserPasskeyRecord";
import {
  addPasskey,
  confirmPasskeyEnrollment,
  discardPasskeyEnrollment,
  growPasskeyVault,
  PasskeyTargetChangedError,
  removePasskey,
  startNewPasskeyBackup,
  startPasskeyEnrollment,
} from "../browserPasskeyVault";
import { browserWalletIdFromMnemonic } from "../browserWalletProfile";
import {
  disconnectNostrIdentity,
  guardStoredNostrIdentity,
  userConnectNsecIdentity,
} from "../identityOps";
import { SECRET_WRITER_LOCK_NAME, SecretWriterLockUnavailableError } from "../secretWriterLock";

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("../browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));

const mocks = vi.hoisted(() => ({ handoff: vi.fn() }));
vi.mock("../browserSeedHandoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browserSeedHandoff")>()),
  handoffBrowserSeed: mocks.handoff,
}));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));
// Mock only relay I/O. The identity operations stay real.
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey: publicKeyOf } = await import("nostr-tools/pure");
  return {
    ...actual,
    fetchAndStoreNostrProfile: vi.fn(async () => {}),
    loginWithNsecOrNcryptsec: vi.fn(
      async (
        nsec: string,
        _passphrase?: string,
        options?: import("@/lib/nostr").NostrLoginOptions,
      ) => {
        options?.attempt?.requireCurrent();
        options?.onCommit?.(nsec, publicKeyOf(codec.decode(nsec).data as Uint8Array));
        return { nsec };
      },
    ),
  };
});

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

// Fixed test values only.
const REALM = "bitcaster-local";
const NOW_MS = 1_800_000_000_000;
const DAY = "2027-01-15";
const PRF_INPUT = new TextEncoder().encode("bitcaster/passkey/v2/prf/bitcaster-local");
const NSEC_HEX = "11".repeat(32);
const NSEC = nip19.nsecEncode(hexToBytes(NSEC_HEX));
const PUBLIC_KEY = getPublicKey(hexToBytes(NSEC_HEX));
const OTHER_NSEC = nip19.nsecEncode(hexToBytes("44".repeat(32)));
const SEED_1 =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const SEED_1_ENTROPY = "00".repeat(16);
const SEED_2 = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const SEED_2_ENTROPY = "7f".repeat(16);
const WRITE_INTERVAL = "recovery-index-write-interval";

interface Provider {
  readonly fake: FakePasskeyAuthenticator;
  readonly assertions: PasskeyAssertion[];
}

let engine: RecoveryIndexFakeEngine;
let storeOptions: PasskeyStoreOptions;
let locks: ReturnType<typeof installTestLockManager>;

/** The ceremonies of one passkey provider. Each assertion that `get()` gives is kept for checks. */
function useProvider(fake = new FakePasskeyAuthenticator()): Provider {
  const assertions: PasskeyAssertion[] = [];
  const ceremonies = createPasskeyCeremonies(
    { realm: REALM, rpId: "localhost" },
    fake.credentials,
    fake.publicKeyCredential,
  );
  const recorded: PasskeyCeremonies = {
    ...ceremonies,
    get: (input) => {
      const assertion = ceremonies.get(input);
      void assertion.then(
        (value) => assertions.push(value),
        () => undefined,
      );
      return assertion;
    },
  };
  harness.runtime = {
    realm: REALM,
    ceremonies: recorded,
    offer: Promise.resolve(true),
    store: storeOptions,
  } satisfies PasskeyRuntime;
  return { fake, assertions };
}

/** The secrets of this device, as an earlier page load stored them. */
async function setDevice(device: {
  readonly nsec?: string | null;
  readonly mnemonic?: string;
  readonly mode?: "nsec" | "nip07" | "none";
}) {
  const nsec = device.nsec ?? null;
  const mode = device.mode ?? (nsec === null ? "none" : "nsec");
  localStorage.setItem(
    "bitcaster-settings",
    JSON.stringify({
      state: {
        nostrSignerMode: mode,
        signerSource: mode === "nsec" ? "user-nsec" : mode === "nip07" ? "nip07" : "none",
        signerBackupState: mode === "none" ? "none" : "confirmed",
        nsecSecret: nsec,
      },
      version: 0,
    }),
  );
  const mnemonic = device.mnemonic ?? "";
  localStorage.setItem(
    "bitcaster-wallet",
    JSON.stringify({
      state: {
        mnemonic,
        walletBackupState: mnemonic === "" ? "none" : "confirmed",
        mints: [{ url: DEFAULT_MINT_URL }],
        activeMintUrl: DEFAULT_MINT_URL,
      },
      version: 0,
    }),
  );
  await useSettingsStore.persist.rehydrate();
  await useWalletStore.persist.rehydrate();
  useSettingsStore.setState({ signerPublicKey: null });
}

/** The stored device record, as JSON. */
function stored(): Record<string, any> | null {
  const text = localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
  return text === null ? null : JSON.parse(text);
}

function passkeyIds(fake: FakePasskeyAuthenticator): string[] {
  return [...fake.passkeys.keys()];
}

/** The vault key that the wrap document of one passkey holds, or null. */
async function wrapOf(fake: FakePasskeyAuthenticator, credentialId: string) {
  const keys = derivePasskeyWrapKeys(fake.prfOutput(credentialId, PRF_INPUT), REALM);
  const read = await new PasskeyWrapStore({ ...storeOptions, keys }).read();
  return read.status === "found" ? bytesToHex(read.vaultKey) : null;
}

function locatorOf(vaultKey: string): string {
  return derivePasskeyVaultKeys(hexToBytes(vaultKey), REALM).locatorPublicKey;
}

/** The content of the vault of one vault key, in small values, or null. */
async function vaultOf(vaultKey: string) {
  const keys = derivePasskeyVaultKeys(hexToBytes(vaultKey), REALM);
  const read = await new PasskeyVaultStore({ ...storeOptions, keys, vault: "written" }).read();
  if (read.status !== "found") return null;
  const { content } = read;
  return {
    version: read.version,
    nsec: content.nostrSecretKey === null ? null : bytesToHex(content.nostrSecretKey),
    entropy: content.recoveryEntropy === null ? null : bytesToHex(content.recoveryEntropy),
    passkeys: content.passkeys.map((entry) => ({
      credentialId: bytesToHex(entry.credentialId),
      label: entry.label,
      backupEligible: entry.backupEligible,
    })),
  };
}

function puts(locator: string): number {
  return engine.requests.filter(
    (request) => request.method === "PUT" && request.headers["x-recovery-index-key"] === locator,
  ).length;
}

/** Each later request of `method` to `locator` fails with no response, `count` times. */
function failRequests(locator: string, method: "GET" | "PUT", count: number): void {
  let left = count;
  engine.onRequest = (request) => {
    if (request.method !== method || request.headers["x-recovery-index-key"] !== locator) return;
    if (left === 0) return;
    left -= 1;
    engine.interruptions.push(() => {
      throw new TypeError("fetch failed");
    });
  };
}

/** Enroll one passkey of `provider` for `secret`: `create()`, then the confirmation. */
async function enroll(provider: Provider, secret: "nostr-key" | "seed") {
  await startPasskeyEnrollment(secret);
  await confirmPasskeyEnrollment();
  return passkeyIds(provider.fake).at(-1)!;
}

async function rejection(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise;
  } catch (error) {
    return error;
  }
  throw new Error("the action was expected to fail");
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((yes) => {
    resolve = yes;
  });
  return { promise, resolve };
}

beforeEach(async () => {
  localStorage.clear();
  mocks.handoff.mockReset();
  locks = installTestLockManager();
  engine = new RecoveryIndexFakeEngine(REALM);
  engine.nowSeconds = NOW_MS / 1000;
  storeOptions = { engineBaseUrl: engine.baseUrl, fetchImpl: engine.fetch, nowMs: () => NOW_MS };
  await setDevice({});
});

afterEach(() => {
  locks.restore();
  vi.restoreAllMocks();
});

describe("passkey enrollment", () => {
  it("stores a pending enrollment after create() and writes both documents only after the bound get()", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });

    await startPasskeyEnrollment("nostr-key");

    const [credentialId] = passkeyIds(provider.fake);
    const created = provider.fake.credentials.create.mock.calls[0]![0].publicKey!;
    const npub = nip19.npubEncode(PUBLIC_KEY);
    const walletId = browserWalletIdFromMnemonic(SEED_1)!;
    expect(created.user.name).toBe(
      `bitCaster ${npub.slice(0, 12)}…${npub.slice(-4)} ${walletId.slice(0, 8)} ${DAY}`,
    );
    expect(created.excludeCredentials).toEqual([]);
    const pending = stored()!.pending;
    expect(pending.credentialId).toBe(credentialId);
    expect(pending.wrapAttempted).toBe(false);
    expect(pending.newVault.version).toBe(0);
    expect(pending.vaultLocator).toBe(locatorOf(pending.newVault.key));
    expect(stored()!.vault).toBeNull();
    expect(engine.count("PUT")).toBe(0);

    await confirmPasskeyEnrollment();

    // The keys come only from a get() bound to the new passkey.
    const request = provider.fake.credentials.get.mock.calls[0]![0].publicKey!;
    expect(request.allowCredentials!.map(({ id }) => bytesToHex(id as Uint8Array))).toEqual([
      credentialId,
    ]);
    const vaultKey = pending.newVault.key;
    expect(await wrapOf(provider.fake, credentialId!)).toBe(vaultKey);
    // The key dialog saves the key only. The seed waits for its own click.
    expect(await vaultOf(vaultKey)).toEqual({
      version: 1,
      nsec: NSEC_HEX,
      entropy: null,
      passkeys: [{ credentialId, label: created.user.name, backupEligible: true }],
    });
    expect(stored()).toEqual({
      v: 1,
      pending: null,
      vault: {
        key: vaultKey,
        version: 1,
        nostrPublicKey: PUBLIC_KEY,
        walletId: null,
        passkeys: [
          // UTC days since 1970-01-01.
          { credentialId, label: created.user.name, day: 20_833, backupEligible: true },
        ],
      },
    });
  });

  it("adds a later secret to the vault with one click and no passkey prompt", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(provider, "nostr-key");
    const vaultKey = stored()!.vault.key;
    // A wallet after the key.
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });

    await growPasskeyVault("seed");

    expect(provider.fake.credentials.create).toHaveBeenCalledOnce();
    expect(provider.fake.credentials.get).toHaveBeenCalledOnce();
    expect(await vaultOf(vaultKey)).toMatchObject({
      version: 2,
      nsec: NSEC_HEX,
      entropy: SEED_1_ENTROPY,
    });
    expect(stored()!.vault).toMatchObject({
      key: vaultKey,
      version: 2,
      nostrPublicKey: PUBLIC_KEY,
      walletId: browserWalletIdFromMnemonic(SEED_1),
    });
  });

  it("finds a growth done when another device wrote it first (a 409 replay)", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(provider, "nostr-key");
    const vaultKey = stored()!.vault.key;
    const keys = derivePasskeyVaultKeys(hexToBytes(vaultKey), REALM);
    const current = await new PasskeyVaultStore({ ...storeOptions, keys, vault: "written" }).read();
    if (current.status !== "found") throw new Error("the vault is absent");
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    // Another device adds the same seed between the read and the write of this device.
    engine.onRequest = (request) => {
      if (request.method !== "PUT" || engine.rows.get(keys.locatorPublicKey)!.version !== 1) return;
      engine.rows.set(keys.locatorPublicKey, {
        version: 2,
        document: sealPasskeyVault({
          keys,
          content: { ...current.content, recoveryEntropy: hexToBytes(SEED_1_ENTROPY) },
          writtenVersion: 2,
        }),
      });
    };

    await growPasskeyVault("seed");

    expect(puts(keys.locatorPublicKey)).toBe(2);
    expect(await vaultOf(vaultKey)).toMatchObject({ version: 2, entropy: SEED_1_ENTROPY });
    expect(stored()!.vault).toMatchObject({
      version: 2,
      walletId: browserWalletIdFromMnemonic(SEED_1),
    });
  });

  it("writes only the missing documents at a second confirmation", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const [credentialId] = passkeyIds(provider.fake);
    const { vaultLocator, newVault } = stored()!.pending;
    const wrapLocator = derivePasskeyWrapKeys(
      provider.fake.prfOutput(credentialId!, PRF_INPUT),
      REALM,
    ).locatorPublicKey;
    // The vault write and its exact retry get no response.
    failRequests(vaultLocator, "PUT", 2);

    const failed = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", failed).code).toBe("PK-confirm-network");
    expect(stored()!.pending).toMatchObject({ credentialId, wrapAttempted: true, newVault });
    expect(puts(wrapLocator)).toBe(1);

    await confirmPasskeyEnrollment();

    expect(puts(wrapLocator)).toBe(1);
    expect(puts(vaultLocator)).toBe(3);
    expect(stored()!.pending).toBeNull();
    expect(stored()!.vault.key).toBe(newVault.key);
    expect(await vaultOf(newVault.key)).toMatchObject({ version: 1, nsec: NSEC_HEX });
  });

  it("finishes a confirmation with no write when both documents exist", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const { vaultLocator, newVault } = stored()!.pending;
    // The vault write lands, and the read-back after it gets no response.
    let written = false;
    engine.onRequest = (request) => {
      if (request.headers["x-recovery-index-key"] !== vaultLocator) return;
      if (request.method === "PUT") written = true;
      else if (written)
        engine.interruptions.push(() => Promise.reject(new TypeError("fetch failed")));
    };

    await rejection(confirmPasskeyEnrollment());

    // ADR-058 decision 6: the device keeps the version of its first vault write.
    expect(stored()!.pending.newVault).toEqual({ key: newVault.key, version: 1 });
    engine.onRequest = null;
    const writes = engine.count("PUT");

    await confirmPasskeyEnrollment();

    expect(engine.count("PUT")).toBe(writes);
    expect(stored()!.vault).toMatchObject({ key: newVault.key, version: 1 });
    expect(passkeyIds(provider.fake)).toHaveLength(1);
  });

  it.each(["new vault", "added passkey"] as const)(
    "refuses the confirmation of a %s with changed when the device uses another vault",
    async (target) => {
      const first = useProvider();
      await setDevice({ nsec: NSEC });
      if (target === "added passkey") await enroll(first, "nostr-key");
      const second = useProvider(new FakePasskeyAuthenticator());
      await startPasskeyEnrollment("nostr-key");
      const before = stored()!;
      // Another tab made another vault for this device.
      const otherKey = "5a".repeat(32);
      localStorage.setItem(
        PASSKEY_RECORD_STORAGE_KEY,
        JSON.stringify({
          ...before,
          vault: {
            key: otherKey,
            version: 1,
            nostrPublicKey: PUBLIC_KEY,
            walletId: null,
            passkeys: [{ credentialId: "0102", label: "bitCaster", day: 1, backupEligible: true }],
          },
        }),
      );
      const writes = engine.count("PUT");

      const refused = await rejection(confirmPasskeyEnrollment());

      expect(refused).toBeInstanceOf(PasskeyTargetChangedError);
      expect(passkeyFailure("confirm", refused).code).toBe("PK-confirm-changed");
      expect(engine.count("PUT")).toBe(writes);
      expect(stored()!.pending).toEqual(before.pending);
      expect(second.fake.credentials.get).toHaveBeenCalledOnce();
    },
  );

  it("starts a new vault at a confirmation on a tombstoned vault and rewraps the passkey", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(first, "nostr-key");
    const oldKey = stored()!.vault.key;
    const oldLocator = locatorOf(oldKey);
    // A second passkey in another provider. Its wrap lands, its vault write does not.
    const second = useProvider(new FakePasskeyAuthenticator());
    await startPasskeyEnrollment("nostr-key");
    const [secondId] = passkeyIds(second.fake);
    expect(stored()!.pending).toMatchObject({ vaultLocator: oldLocator, newVault: null });
    failRequests(oldLocator, "PUT", 2);
    await rejection(confirmPasskeyEnrollment());
    expect(await wrapOf(second.fake, secondId!)).toBe(oldKey);
    engine.onRequest = null;
    // A removal on another device deletes the vault.
    const row = engine.rows.get(oldLocator)!;
    engine.rows.set(oldLocator, { version: row.version + 1, document: null });
    const oldWrites = puts(oldLocator);

    await confirmPasskeyEnrollment();

    const newKey = stored()!.vault.key;
    expect(newKey).not.toBe(oldKey);
    expect(puts(oldLocator)).toBe(oldWrites);
    expect(engine.rows.get(oldLocator)!.document).toBeNull();
    expect(await wrapOf(second.fake, secondId!)).toBe(newKey);
    expect(await vaultOf(newKey)).toMatchObject({
      version: 1,
      nsec: NSEC_HEX,
      passkeys: [{ credentialId: secondId }],
    });
    expect(stored()!.pending).toBeNull();
  });

  it.each(["a tombstone", "no row"] as const)(
    "writes no vault on %s after its first write, and drops the vault key and the list",
    async (absence) => {
      const provider = useProvider();
      await setDevice({ nsec: NSEC });
      await enroll(provider, "nostr-key");
      const locator = locatorOf(stored()!.vault.key);
      if (absence === "a tombstone") {
        engine.rows.set(locator, { version: 2, document: null });
      } else {
        engine.rows.delete(locator);
      }
      await setDevice({ nsec: NSEC, mnemonic: SEED_1 });

      const failed = await rejection(growPasskeyVault("seed"));

      expect(passkeyFailure("grow", failed).code).toBe("PK-grow-vault-unavailable");
      expect(puts(locator)).toBe(1);
      expect(stored()).toEqual({ v: 1, vault: null, pending: null });
    },
  );

  it("saves the seed with a NIP-07 signer whose key this device does not know", async () => {
    const provider = useProvider();
    await setDevice({ mode: "nip07", mnemonic: SEED_1 });

    await enroll(provider, "seed");

    const walletId = browserWalletIdFromMnemonic(SEED_1)!;
    const created = provider.fake.credentials.create.mock.calls[0]![0].publicKey!;
    expect(created.user.name).toBe(`bitCaster ${walletId.slice(0, 8)} ${DAY}`);
    expect(await vaultOf(stored()!.vault.key)).toMatchObject({
      nsec: null,
      entropy: SEED_1_ENTROPY,
    });
    expect(stored()!.vault).toMatchObject({ nostrPublicKey: null, walletId });
  });

  it("waits for a write-interval Retry-After and writes once more", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(provider, "nostr-key");
    const locator = locatorOf(stored()!.vault.key);
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    const waits: number[] = [];
    const waitStarted = deferred();
    const endWait = deferred();
    storeOptions = {
      ...storeOptions,
      sleep: (ms) => {
        waits.push(ms);
        waitStarted.resolve();
        return endWait.promise;
      },
    };
    useProvider(provider.fake);
    let refused = false;
    engine.onRequest = (request) => {
      if (refused || request.method !== "PUT") return;
      refused = true;
      engine.interruptions.push(() =>
        problem(429, WRITE_INTERVAL, { limitCode: WRITE_INTERVAL }, { "Retry-After": "2" }),
      );
    };

    const growth = growPasskeyVault("seed");
    await waitStarted.promise;

    expect(puts(locator)).toBe(2);
    endWait.resolve();
    await growth;
    expect(waits).toEqual([2_000]);
    expect(puts(locator)).toBe(3);
    expect(stored()!.vault.version).toBe(2);
  });

  it("keeps a pending enrollment after a closed or failed confirmation", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const pending = stored()!.pending;
    provider.fake.rejectNext("get", new DOMException("closed", "NotAllowedError"));

    const closed = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", closed).code).toBe("PK-confirm-closed-NotAllowedError");
    expect(stored()!.pending).toEqual(pending);
    expect(engine.count("PUT")).toBe(0);

    engine.onRequest = (request) => {
      if (request.method === "PUT") engine.interruptions.push(() => problem(503, "unavailable"));
    };
    const failed = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", failed).code).toBe("PK-confirm-engine");
    expect(stored()!.pending).toEqual({ ...pending, wrapAttempted: true });
  });

  it("saves only the secret that the user agreed to at create(), and adds the other by growth", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    await startPasskeyEnrollment("seed");

    // Q15m: the user agreed to the seed only, so the confirmation saves only the seed.
    await confirmPasskeyEnrollment();

    const vaultKey = stored()!.vault.key;
    expect(await vaultOf(vaultKey)).toMatchObject({ nsec: null, entropy: SEED_1_ENTROPY });
    expect(stored()!.vault).toMatchObject({
      nostrPublicKey: null,
      walletId: browserWalletIdFromMnemonic(SEED_1),
    });

    await growPasskeyVault("nostr-key");

    expect(await vaultOf(vaultKey)).toMatchObject({ nsec: NSEC_HEX, entropy: SEED_1_ENTROPY });
    expect(stored()!.vault).toMatchObject({ nostrPublicKey: PUBLIC_KEY });
    expect(provider.fake.credentials.create).toHaveBeenCalledOnce();
    expect(provider.fake.credentials.get).toHaveBeenCalledOnce();
  });

  it("signals the passkey as unknown and keeps the pending enrollment when the provider gives no PRF", async () => {
    const provider = useProvider(new FakePasskeyAuthenticator({ prf: false }));
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const pending = stored()!.pending;

    const failed = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", failed).code).toBe("PK-confirm-no-prf");
    expect(provider.fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    expect(stored()!.pending).toEqual(pending);
    expect(engine.count("PUT")).toBe(0);
  });

  it("zeroes the keys of each get() after a success and after a failure, and shows no key", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const [credentialId] = passkeyIds(provider.fake);
    const prfOutput = provider.fake.prfOutput(credentialId!, PRF_INPUT);
    const wrapKeys = derivePasskeyWrapKeys(prfOutput, REALM);
    const secrets = [
      prfOutput,
      wrapKeys.wrappingKey,
      wrapKeys.locatorSecretKey,
      hexToBytes(stored()!.pending.newVault.key),
      hexToBytes(NSEC_HEX),
    ].map(bytesToHex);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    failRequests(stored()!.pending.vaultLocator, "PUT", 2);

    const failed = await rejection(confirmPasskeyEnrollment());
    const shown = `${String(failed)}\n${(failed as Error).stack ?? ""}\n${inspect(failed)}`;
    for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
    engine.onRequest = null;
    await confirmPasskeyEnrollment();

    expect(provider.assertions).toHaveLength(2);
    for (const { wrapKeys: keys } of provider.assertions) {
      expect(keys.wrappingKey.every((byte) => byte === 0)).toBe(true);
      expect(keys.locatorSecretKey.every((byte) => byte === 0)).toBe(true);
    }
    expect(warn).not.toHaveBeenCalled();
  });
});

describe("secret replacement", () => {
  beforeEach(() => {
    mocks.handoff.mockImplementation(
      async (input: Parameters<typeof import("../browserSeedHandoff").handoffBrowserSeed>[0]) => {
        input.invalidateOldProfile();
        await input.activateNewProfile();
      },
    );
  });

  it.each([
    ["a logout", "seed", () => disconnectNostrIdentity()],
    ["a key change", "nostr-key", () => userConnectNsecIdentity(OTHER_NSEC)],
    [
      "a seed handoff",
      "seed",
      () => useWalletStore.getState().recoverFromMnemonic(SEED_2.split(" ")),
    ],
  ] as const)(
    "%s drops the vault key, the list, and a pending enrollment, and signals the pending passkey",
    async (_name, next, replace) => {
      const first = useProvider();
      await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
      await enroll(first, "seed");
      const oldKey = stored()!.vault.key;
      const second = useProvider(new FakePasskeyAuthenticator());
      await startPasskeyEnrollment("seed");
      const [pendingId] = passkeyIds(second.fake);

      await replace();

      expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
      const signal = second.fake.publicKeyCredential.signalUnknownCredential;
      expect(signal).toHaveBeenCalledOnce();
      expect(signal.mock.calls[0]![0]).toEqual({
        rpId: "localhost",
        credentialId: Buffer.from(hexToBytes(pendingId!)).toString("base64url"),
      });
      expect(first.fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();
      // The old vault keeps the old secret.
      expect(await vaultOf(oldKey)).toMatchObject({ version: 1, entropy: SEED_1_ENTROPY });

      // The next save starts a new vault.
      const third = useProvider(new FakePasskeyAuthenticator());
      await enroll(third, next);
      expect(stored()!.vault.key).not.toBe(oldKey);
      expect(await vaultOf(stored()!.vault.key)).toMatchObject({
        nsec: next === "nostr-key" ? bytesToHex(nip19.decode(OTHER_NSEC).data as Uint8Array) : null,
        entropy:
          next === "seed" ? (_name === "a seed handoff" ? SEED_2_ENTROPY : SEED_1_ENTROPY) : null,
      });
    },
  );

  it("a record write needs the secret writer lock", () => {
    expect(() => writePasskeyRecord({ vault: null, pending: null })).toThrow("secret writer lock");
  });

  it("never reads a vault without its stored version as a new vault", () => {
    const vault = {
      key: "5a".repeat(32),
      nostrPublicKey: PUBLIC_KEY,
      walletId: null,
      passkeys: [{ credentialId: "0102", label: "bitCaster", day: 1, backupEligible: true }],
    };
    const pending = {
      credentialId: "0304",
      label: "bitCaster",
      vaultLocator: locatorOf("6b".repeat(32)),
      newVault: { key: "6b".repeat(32) },
      wrapAttempted: true,
      nostrPublicKey: PUBLIC_KEY,
      walletId: null,
    };
    localStorage.setItem(PASSKEY_RECORD_STORAGE_KEY, JSON.stringify({ v: 1, vault, pending }));

    expect(readPasskeyRecord()).toEqual({ vault: null, pending: null });
  });

  it("reads a pending enrollment that covers no secret as no enrollment", () => {
    const pending = {
      credentialId: "0304",
      label: "bitCaster",
      vaultLocator: locatorOf("6b".repeat(32)),
      newVault: { key: "6b".repeat(32), version: 0 },
      wrapAttempted: false,
      nostrPublicKey: null,
      walletId: null,
    };
    const store = (value: object) =>
      localStorage.setItem(
        PASSKEY_RECORD_STORAGE_KEY,
        JSON.stringify({ v: 1, vault: null, pending: value }),
      );

    store(pending);
    expect(readPasskeyRecord().pending).toBeNull();

    store({ ...pending, nostrPublicKey: PUBLIC_KEY });
    expect(readPasskeyRecord().pending).not.toBeNull();
  });
});

describe("two tabs", () => {
  it("a logout in another tab waits for a confirmation that holds the secret writer lock", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    await startPasskeyEnrollment("seed");
    const vaultKey = stored()!.pending.newVault.key;
    const otherTab = await openSecretWriterTab();
    // Hold the first engine write of the confirmation.
    const reached = deferred();
    const release = deferred();
    storeOptions = {
      ...storeOptions,
      fetchImpl: async (input, init) => {
        if (init?.method === "PUT") {
          reached.resolve();
          await release.promise;
        }
        return engine.fetch(input, init);
      },
    };
    useProvider(provider.fake);

    const confirmation = confirmPasskeyEnrollment();
    await reached.promise;
    expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(true);
    const logout = otherTab.identity.disconnectNostrIdentity();
    expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    expect(stored()!.pending).not.toBeNull();
    release.resolve();

    await confirmation;
    expect(await logout).toEqual({ ok: true });
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
    expect(await vaultOf(vaultKey)).toMatchObject({ entropy: SEED_1_ENTROPY });
  });

  it("stores no pending enrollment for a seed that another tab replaced after the click", async () => {
    const provider = useProvider();
    await setDevice({ mnemonic: SEED_1 });
    // Another tab stores a new seed. This tab did not get the storage event yet.
    const wallet = JSON.parse(localStorage.getItem("bitcaster-wallet")!);
    localStorage.setItem(
      "bitcaster-wallet",
      JSON.stringify({ ...wallet, state: { ...wallet.state, mnemonic: SEED_2 } }),
    );

    const refused = await rejection(startPasskeyEnrollment("seed"));

    expect(passkeyFailure("create", refused).code).toBe("PK-create-changed");
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
    const [created] = passkeyIds(provider.fake);
    expect(provider.fake.publicKeyCredential.signalUnknownCredential.mock.calls).toEqual([
      [
        {
          rpId: "localhost",
          credentialId: Buffer.from(hexToBytes(created!)).toString("base64url"),
        },
      ],
    ]);
    expect(engine.count("PUT")).toBe(0);
    // This tab loads the stored seed, so that the user sees it before a new try.
    expect(useWalletStore.getState().mnemonic).toBe(SEED_2);
  });
});

describe("release 8 data", () => {
  it("deletes the release 8 passkey list and nothing else", () => {
    localStorage.setItem("bitcaster-passkeys", JSON.stringify({ state: { entries: [] } }));
    localStorage.setItem("bitcaster-other", "kept");

    removeReleaseEightPasskeyList();

    expect(localStorage.getItem("bitcaster-passkeys")).toBeNull();
    expect(localStorage.getItem("bitcaster-other")).toBe("kept");
  });
});

describe("passkeys card", () => {
  function wrapLocatorOf(fake: FakePasskeyAuthenticator, credentialId: string): string {
    return derivePasskeyWrapKeys(fake.prfOutput(credentialId, PRF_INPUT), REALM).locatorPublicKey;
  }

  /** Each delete request as [locator, expected version]. */
  function deletes(): string[][] {
    return engine.requests
      .filter((request) => request.method === "DELETE")
      .map((request) => [
        request.headers["x-recovery-index-key"]!,
        request.headers["x-recovery-index-expected-version"]!,
      ]);
  }

  /**
   * A vault write of another device, sealed now from the stored content. The
   * returned function stores it, so that an engine hook can apply it between
   * two requests of this device.
   */
  async function otherDeviceWrite(
    vaultKey: string,
    change: (content: PasskeyVaultContent) => PasskeyVaultContent,
  ): Promise<() => void> {
    const keys = derivePasskeyVaultKeys(hexToBytes(vaultKey), REALM);
    const read = await new PasskeyVaultStore({ ...storeOptions, keys, vault: "written" }).read();
    if (read.status !== "found") throw new Error("the vault is absent");
    const document = sealPasskeyVault({
      keys,
      content: change(read.content),
      writtenVersion: read.version + 1,
    });
    return () => engine.rows.set(keys.locatorPublicKey, { version: read.version + 1, document });
  }

  /** Passkeys of other devices, to fill a vault. */
  function otherPasskeys(count: number) {
    return Array.from({ length: count }, (_, index) => ({
      credentialId: Uint8Array.of(0xa0 + index),
      label: "bitCaster other device",
      day: 20_000,
      backupEligible: true,
    }));
  }

  /** Both documents of a first passkey and the wrap of an added passkey in another provider. */
  async function twoPasskeys() {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    const firstId = await enroll(first, "nostr-key");
    const second = useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    await confirmPasskeyEnrollment();
    const [secondId] = passkeyIds(second.fake);
    return { first, firstId, second, secondId: secondId!, vaultKey: stored()!.vault.key as string };
  }

  function expectZeroed(provider: Provider, count: number): void {
    expect(provider.assertions).toHaveLength(count);
    for (const { wrapKeys } of provider.assertions) {
      expect(wrapKeys.wrappingKey.every((byte) => byte === 0)).toBe(true);
      expect(wrapKeys.locatorSecretKey.every((byte) => byte === 0)).toBe(true);
    }
  }

  it.each(["nostr-key", "seed"] as const)(
    "adds a passkey that covers exactly the secrets of a vault of the %s: one wrap document and no new vault",
    async (saved) => {
      const first = useProvider();
      // The vault holds one secret. The other secret of this device is not in it.
      await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
      const firstId = await enroll(first, saved);
      const vaultKey = stored()!.vault.key;
      const walletId = browserWalletIdFromMnemonic(SEED_1)!;
      const locator = locatorOf(vaultKey);
      const second = useProvider(new FakePasskeyAuthenticator());
      const writes = engine.count("PUT");

      await addPasskey();

      const created = second.fake.credentials.create.mock.calls[0]![0].publicKey!;
      expect(created.excludeCredentials!.map(({ id }) => bytesToHex(id as Uint8Array))).toEqual([
        firstId,
      ]);
      // Q15m: the enrollment covers the secret that the vault holds, and adds no secret.
      expect(stored()!.pending).toMatchObject({
        vaultLocator: locator,
        newVault: null,
        nostrPublicKey: saved === "nostr-key" ? PUBLIC_KEY : null,
        walletId: saved === "seed" ? walletId : null,
      });

      await confirmPasskeyEnrollment();

      const [secondId] = passkeyIds(second.fake);
      expect(await wrapOf(second.fake, secondId!)).toBe(vaultKey);
      expect(engine.count("PUT") - writes).toBe(2);
      expect(puts(wrapLocatorOf(second.fake, secondId!))).toBe(1);
      expect(puts(locator)).toBe(2);
      // One vault and two wrap documents.
      expect(engine.rows.size).toBe(3);
      expect(await vaultOf(vaultKey)).toMatchObject({
        version: 2,
        nsec: saved === "nostr-key" ? NSEC_HEX : null,
        entropy: saved === "seed" ? SEED_1_ENTROPY : null,
        passkeys: [{ credentialId: firstId }, { credentialId: secondId }],
      });
      expect(stored()).toMatchObject({
        pending: null,
        vault: {
          key: vaultKey,
          version: 2,
          nostrPublicKey: saved === "nostr-key" ? PUBLIC_KEY : null,
          walletId: saved === "seed" ? walletId : null,
        },
      });
    },
  );

  it("refuses an added passkey in a provider that holds a passkey of the list", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(provider, "nostr-key");

    const refused = await rejection(addPasskey());

    expect(passkeyFailure("create", refused).code).toBe(
      "PK-create-already-saved-InvalidStateError",
    );
    expect(stored()!.pending).toBeNull();
  });

  it("refuses a confirmation of an added passkey with other-secret when the vault holds a secret that this device lacks", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(first, "nostr-key");
    const vaultKey = stored()!.vault.key;
    // Another device adds its seed to the vault.
    (
      await otherDeviceWrite(vaultKey, (content) => ({
        ...content,
        recoveryEntropy: hexToBytes(SEED_2_ENTROPY),
      }))
    )();
    useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    const vaultWrites = puts(locatorOf(vaultKey));

    const refused = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", refused).code).toBe("PK-confirm-other-secret");
    expect(puts(locatorOf(vaultKey))).toBe(vaultWrites);
    expect(await vaultOf(vaultKey)).toMatchObject({ version: 2, passkeys: [{}] });
  });

  it("refuses a sixth passkey with full before create()", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(provider, "nostr-key");
    const record = stored()!;
    const listed = record.vault.passkeys[0];
    const full = Array.from({ length: 5 }, (_, index) => ({
      ...listed,
      credentialId: index === 0 ? listed.credentialId : `0${index}`,
    }));
    localStorage.setItem(
      PASSKEY_RECORD_STORAGE_KEY,
      JSON.stringify({ ...record, vault: { ...record.vault, passkeys: full } }),
    );
    const other = useProvider(new FakePasskeyAuthenticator());

    const refused = await rejection(addPasskey());

    expect(passkeyFailure("create", refused).code).toBe("PK-create-full");
    expect(other.fake.credentials.create).not.toHaveBeenCalled();
  });

  it("refuses a confirmation with full before the wrap write when other devices filled the vault", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(first, "nostr-key");
    const vaultKey = stored()!.vault.key;
    useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    (
      await otherDeviceWrite(vaultKey, (content) => ({
        ...content,
        passkeys: [...content.passkeys, ...otherPasskeys(4)],
      }))
    )();
    const writes = engine.count("PUT");

    const refused = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", refused).code).toBe("PK-confirm-full");
    expect(engine.count("PUT")).toBe(writes);
    expect(stored()!.pending).toMatchObject({ wrapAttempted: false });
  });

  it("refuses a confirmation with full when another device fills the vault after the wrap write", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(first, "nostr-key");
    const vaultKey = stored()!.vault.key;
    const locator = locatorOf(vaultKey);
    const second = useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    const fill = await otherDeviceWrite(vaultKey, (content) => ({
      ...content,
      passkeys: [...content.passkeys, ...otherPasskeys(4)],
    }));
    const [secondId] = passkeyIds(second.fake);
    const wrapLocator = wrapLocatorOf(second.fake, secondId!);
    engine.onRequest = (request) => {
      if (request.method === "PUT" && request.headers["x-recovery-index-key"] === wrapLocator) {
        fill();
      }
    };
    const vaultWrites = puts(locator);

    const refused = await rejection(confirmPasskeyEnrollment());

    expect(passkeyFailure("confirm", refused).code).toBe("PK-confirm-full");
    expect(puts(locator)).toBe(vaultWrites);
    expect(stored()!.pending).toMatchObject({ wrapAttempted: true });
  });

  it("removes a passkey with its bound get(): a wrap delete at the version that it read, then a vault rewrite", async () => {
    const { first, firstId, second, secondId, vaultKey } = await twoPasskeys();
    const wrapLocator = wrapLocatorOf(second.fake, secondId);

    await removePasskey(secondId);

    const request = second.fake.credentials.get.mock.calls.at(-1)![0].publicKey!;
    expect(request.allowCredentials!.map(({ id }) => bytesToHex(id as Uint8Array))).toEqual([
      secondId,
    ]);
    expect(deletes()).toEqual([[wrapLocator, "1"]]);
    expect(engine.rows.get(wrapLocator)).toEqual({ version: 2, document: null });
    expect(await vaultOf(vaultKey)).toMatchObject({
      version: 3,
      nsec: NSEC_HEX,
      passkeys: [{ credentialId: firstId }],
    });
    expect(await wrapOf(first.fake, firstId)).toBe(vaultKey);
    expect(stored()).toMatchObject({
      pending: null,
      vault: { key: vaultKey, version: 3, passkeys: [{ credentialId: firstId }] },
    });
    expectZeroed(second, 2);
  });

  it("removes the last passkey and its vault, and then never writes that vault again", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    const credentialId = await enroll(provider, "nostr-key");
    const vaultKey = stored()!.vault.key;
    const locator = locatorOf(vaultKey);

    await removePasskey(credentialId);

    expect(deletes()).toEqual([
      [wrapLocatorOf(provider.fake, credentialId), "1"],
      [locator, "1"],
    ]);
    expect(engine.rows.get(locator)).toEqual({ version: 2, document: null });
    expect(stored()).toEqual({ v: 1, vault: null, pending: null });
    expectZeroed(provider, 2);

    // ADR-058 decision 5: a later secret of this device goes to a new vault, not the tombstone.
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    const grown = await rejection(growPasskeyVault("seed"));
    expect(passkeyFailure("grow", grown).code).toBe("PK-grow-changed");
    await enroll(useProvider(new FakePasskeyAuthenticator()), "seed");
    expect(stored()!.vault.key).not.toBe(vaultKey);
    expect(puts(locator)).toBe(1);
    expect(engine.rows.get(locator)!.document).toBeNull();
  });

  it("keeps a wrap that holds another vault key, and removes the passkey from this vault", async () => {
    const { first, firstId, second, secondId, vaultKey } = await twoPasskeys();
    const wrapKeys = derivePasskeyWrapKeys(second.fake.prfOutput(secondId, PRF_INPUT), REALM);
    await new PasskeyWrapStore({ ...storeOptions, keys: wrapKeys }).put(
      hexToBytes("6b".repeat(32)),
    );

    await removePasskey(secondId);

    expect(deletes()).toEqual([]);
    expect(await wrapOf(second.fake, secondId)).toBe("6b".repeat(32));
    expect(await vaultOf(vaultKey)).toMatchObject({ passkeys: [{ credentialId: firstId }] });
    expect(await wrapOf(first.fake, firstId)).toBe(vaultKey);
    expect(stored()!.vault.passkeys).toEqual([expect.objectContaining({ credentialId: firstId })]);
  });

  it("deletes nothing when the wrap does not open", async () => {
    const { second, secondId, vaultKey } = await twoPasskeys();
    const wrapLocator = wrapLocatorOf(second.fake, secondId);
    engine.rows.set(wrapLocator, {
      version: 4,
      document: new Uint8Array(PASSKEY_WRAP_DOCUMENT_BYTES),
    });
    const writes = engine.count("PUT");

    const failed = await rejection(removePasskey(secondId));

    expect(passkeyFailure("remove", failed).code).toBe("PK-remove-internal");
    expect(deletes()).toEqual([]);
    expect(engine.count("PUT")).toBe(writes);
    expect(await vaultOf(vaultKey)).toMatchObject({ version: 2, passkeys: [{}, {}] });
    expectZeroed(second, 2);
  });

  it("never deletes with the version of a 409", async () => {
    const { second, secondId, vaultKey } = await twoPasskeys();
    const wrapLocator = wrapLocatorOf(second.fake, secondId);
    // Another device writes the wrap between the read and the delete of this device.
    engine.onRequest = (request) => {
      const row = engine.rows.get(wrapLocator)!;
      if (request.method === "DELETE" && row.version === 1) row.version = 2;
    };
    const writes = engine.count("PUT");

    const failed = await rejection(removePasskey(secondId));

    expect(passkeyFailure("remove", failed).code).toBe("PK-remove-conflict");
    expect(deletes()).toEqual([[wrapLocator, "1"]]);
    expect(engine.count("PUT")).toBe(writes);
    expect(await vaultOf(vaultKey)).toMatchObject({ version: 2, passkeys: [{}, {}] });
    expect(stored()!.vault.passkeys).toHaveLength(2);
    expectZeroed(second, 2);
  });

  it("writes no vault when a removal finds it a tombstone, and drops the vault key and the list", async () => {
    const { second, secondId, vaultKey } = await twoPasskeys();
    const locator = locatorOf(vaultKey);
    engine.rows.set(locator, { version: 3, document: null });
    const pending = stored()!.pending;

    const failed = await rejection(removePasskey(secondId));

    expect(passkeyFailure("remove", failed).code).toBe("PK-remove-vault-unavailable");
    expect(puts(locator)).toBe(2);
    expect(deletes()).toEqual([[wrapLocatorOf(second.fake, secondId), "1"]]);
    expect(stored()).toEqual({ v: 1, vault: null, pending });
    expectZeroed(second, 2);
  });

  it("refuses a removal when the provider answers with another passkey", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    const credentialId = await enroll(provider, "nostr-key");
    // A faulty provider offers another passkey of the RP ID.
    await provider.fake.credentials.create({
      publicKey: {
        rp: { id: "localhost", name: "bitCaster" },
        user: { id: new Uint8Array(16), name: "other", displayName: "other" },
        challenge: new Uint8Array(32),
        pubKeyCredParams: [],
      },
    });
    provider.fake.picked = passkeyIds(provider.fake).at(-1)!;
    provider.fake.ignoresAllowList = true;
    const record = stored();

    const failed = await rejection(removePasskey(credentialId));

    expect(passkeyFailure("remove", failed).code).toBe("PK-remove-other-credential");
    expect(deletes()).toEqual([]);
    expect(stored()).toEqual(record);
  });

  it("keeps the keys of a removal out of its error", async () => {
    const { second, secondId, vaultKey } = await twoPasskeys();
    const prfOutput = second.fake.prfOutput(secondId, PRF_INPUT);
    const wrapKeys = derivePasskeyWrapKeys(prfOutput, REALM);
    const secrets = [
      prfOutput,
      wrapKeys.wrappingKey,
      wrapKeys.locatorSecretKey,
      hexToBytes(vaultKey),
      hexToBytes(NSEC_HEX),
    ].map(bytesToHex);
    engine.rows.set(locatorOf(vaultKey), { version: 3, document: null });

    const failed = await rejection(removePasskey(secondId));

    const shown = `${String(failed)}\n${(failed as Error).stack ?? ""}\n${inspect(failed)}`;
    for (const secret of secrets) expect(shown.includes(secret)).toBe(false);
  });

  it("discards a pending enrollment with no ceremony and signals its passkey as unknown", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const [credentialId] = passkeyIds(provider.fake);

    await discardPasskeyEnrollment(credentialId!);

    expect(stored()).toEqual({ v: 1, vault: null, pending: null });
    expect(provider.fake.credentials.create).toHaveBeenCalledOnce();
    expect(provider.fake.credentials.get).not.toHaveBeenCalled();
    expect(provider.fake.publicKeyCredential.signalUnknownCredential.mock.calls).toEqual([
      [
        {
          rpId: "localhost",
          credentialId: Buffer.from(hexToBytes(credentialId!)).toString("base64url"),
        },
      ],
    ]);
    expect(engine.requests).toEqual([]);
  });

  it("discards an added passkey after its wrap write and keeps the vault of the device", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    await enroll(first, "nostr-key");
    const vault = stored()!.vault;
    const second = useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    const [credentialId] = passkeyIds(second.fake);
    failRequests(locatorOf(vault.key), "PUT", 2);
    await rejection(confirmPasskeyEnrollment());
    expect(stored()!.pending).toMatchObject({ wrapAttempted: true });

    await discardPasskeyEnrollment(credentialId!);

    expect(stored()).toEqual({ v: 1, vault, pending: null });
    expect(second.fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    // ADR-058 accepted risk 7: the wrap still opens the vault until the provider deletes the passkey.
    expect(await wrapOf(second.fake, credentialId!)).toBe(vault.key);
  });

  it("starts a new backup on this device only: a later save makes a new vault, and the old vault stays", async () => {
    const first = useProvider();
    await setDevice({ nsec: NSEC });
    const firstId = await enroll(first, "nostr-key");
    const oldKey = stored()!.vault.key;
    const second = useProvider(new FakePasskeyAuthenticator());
    await addPasskey();
    const [pendingId] = passkeyIds(second.fake);
    const requests = engine.requests.length;

    await startNewPasskeyBackup();

    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
    expect(engine.requests).toHaveLength(requests);
    expect(second.fake.publicKeyCredential.signalUnknownCredential.mock.calls).toEqual([
      [
        {
          rpId: "localhost",
          credentialId: Buffer.from(hexToBytes(pendingId!)).toString("base64url"),
        },
      ],
    ]);

    // A wallet after the new backup reaches only the new vault.
    await setDevice({ nsec: NSEC, mnemonic: SEED_1 });
    await enroll(useProvider(new FakePasskeyAuthenticator()), "seed");
    const newKey = stored()!.vault.key;
    expect(newKey).not.toBe(oldKey);
    expect(await vaultOf(newKey)).toMatchObject({ nsec: null, entropy: SEED_1_ENTROPY });
    expect(await wrapOf(first.fake, firstId)).toBe(oldKey);
    expect(await vaultOf(oldKey)).toMatchObject({
      version: 1,
      nsec: NSEC_HEX,
      entropy: null,
      passkeys: [{ credentialId: firstId }],
    });
    expect(puts(locatorOf(oldKey))).toBe(1);
  });

  it("a discard and a new backup write nothing without the secret writer lock", async () => {
    const provider = useProvider();
    await setDevice({ nsec: NSEC });
    await startPasskeyEnrollment("nostr-key");
    const [credentialId] = passkeyIds(provider.fake);
    const record = stored();
    locks.restore();
    Reflect.deleteProperty(navigator, "locks");

    expect(await rejection(discardPasskeyEnrollment(credentialId!))).toBeInstanceOf(
      SecretWriterLockUnavailableError,
    );
    expect(await rejection(startNewPasskeyBackup())).toBeInstanceOf(
      SecretWriterLockUnavailableError,
    );
    expect(stored()).toEqual(record);
    expect(provider.fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();
  });

  it("a logout in another tab waits for a removal that holds the secret writer lock", async () => {
    const { first, firstId, vaultKey } = await twoPasskeys();
    const otherTab = await openSecretWriterTab();
    const reached = deferred();
    const release = deferred();
    storeOptions = {
      ...storeOptions,
      fetchImpl: async (input, init) => {
        if (init?.method === "DELETE") {
          reached.resolve();
          await release.promise;
        }
        return engine.fetch(input, init);
      },
    };
    useProvider(first.fake);

    const removal = removePasskey(firstId);
    await reached.promise;
    expect(locks.manager.held(SECRET_WRITER_LOCK_NAME)).toBe(true);
    const logout = otherTab.identity.disconnectNostrIdentity();
    expect(locks.manager.waiting(SECRET_WRITER_LOCK_NAME)).toBe(1);
    expect(stored()!.vault.passkeys).toHaveLength(2);
    release.resolve();

    await removal;
    expect(await logout).toEqual({ ok: true });
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
    expect(await vaultOf(vaultKey)).toMatchObject({ passkeys: [{}] });
  });
});
