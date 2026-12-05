import "fake-indexeddb/auto";
import { bytesToHex } from "@noble/hashes/utils.js";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { derivePasskeyVaultKeys } from "@bitcaster/client-sdk/passkeyVault";
import { createPasskeyVaultStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import type { RecoveryIndexRealm } from "@bitcaster/client-sdk/recoveryIndexEngine";
import { handoffBrowserSeed } from "@/lib/browserSeedHandoff";
import {
  createGeneratedNostrIdentity,
  disconnectNostrIdentity,
  nostrLogoutNeedsBackupConfirmation,
  userConnectNsecIdentity,
} from "@/lib/identityOps";
import { PASSKEY_LIST_STORAGE_KEY, usePasskeyListStore } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import {
  FakePasskeyAuthenticator,
  fakePasskeyRuntime,
  fakeVaultEngine,
  type FakePasskeyGetFailure,
} from "@/test/fakePasskeyAuthenticator";
import {
  alsoSaveWithPasskey,
  confirmPasskey,
  PasskeyVaultError,
  removePasskeyVault,
  updatePasskeyVault,
  type PasskeyVaultRuntime,
} from "../browserPasskeyVault";

// Mock only relay I/O. The identity operations stay real.
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey: publicKeyOf } = await import("nostr-tools/pure");
  const install = (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(nsec, publicKeyOf(codec.decode(nsec).data as Uint8Array));
  };
  return {
    ...actual,
    fetchAndStoreNostrProfile: vi.fn(async () => {}),
    loginWithNsec: vi.fn(async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) =>
      install(nsec, options),
    ),
    loginWithNsecOrNcryptsec: vi.fn(
      async (
        nsec: string,
        _passphrase?: string,
        options?: import("@/lib/nostr").NostrLoginOptions,
      ) => {
        install(nsec, options);
        return { nsec };
      },
    ),
  };
});

// The seed handoff checks wallet work and the recovery index first. This test
// needs only its commit step, which activates the new seed.
vi.mock("@/lib/browserSeedHandoff", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/browserSeedHandoff")>()),
  handoffBrowserSeed: vi.fn(
    async (input: {
      invalidateOldProfile: () => void;
      activateNewProfile: () => Promise<void>;
    }) => {
      input.invalidateOldProfile();
      await input.activateNewProfile();
    },
  ),
}));

const REALM = "bitcaster-local";
const ENGINE_URL = "https://engine.example.com";
const RESTORED_WORDS =
  "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" ");

let authenticator: FakePasskeyAuthenticator;
let engine: ReturnType<typeof fakeVaultEngine>;
let runtime: PasskeyVaultRuntime;

function openVault(credentialIdHex?: string) {
  return createPasskeyVaultStore({
    engineBaseUrl: ENGINE_URL,
    keys: derivePasskeyVaultKeys(authenticator.prfOutput(credentialIdHex), REALM),
    fetchImpl: engine.fetch,
  });
}

/** The secrets of a vault, in hexadecimal. */
async function vaultSecrets(credentialIdHex?: string) {
  const read = await openVault(credentialIdHex).read();
  if (read.status !== "found") return null;
  const hex = (value: Uint8Array | null) => (value === null ? null : bytesToHex(value));
  return { nsec: hex(read.content.nostrSecretKey), entropy: hex(read.content.recoveryEntropy) };
}

/** The device secrets, in hexadecimal, read without the code under test. */
function deviceSecrets() {
  const nsec = useSettingsStore.getState().nsecSecret;
  const mnemonic = useWalletStore.getState().mnemonic;
  return {
    nsec: nsec ? bytesToHex(nip19.decode(nsec).data as Uint8Array) : null,
    entropy: mnemonic ? bytesToHex(mnemonicToEntropy(mnemonic, wordlist)) : null,
  };
}

/** "Also save with passkey" with an empty list: create(), then the Confirm click. */
async function enroll() {
  const pending = await alsoSaveWithPasskey(runtime);
  expect(pending).not.toBeNull();
  await confirmPasskey(runtime, pending!);
  return usePasskeyListStore.getState().entries.at(-1)!;
}

async function failure(action: Promise<unknown>): Promise<string> {
  const error: unknown = await action.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(PasskeyVaultError);
  return (error as PasskeyVaultError).failure;
}

async function createKey() {
  expect((await createGeneratedNostrIdentity()).ok).toBe(true);
}

async function createWallet() {
  await useWalletStore.getState().ensureImplicitWallet();
}

beforeEach(() => {
  localStorage.clear();
  authenticator = new FakePasskeyAuthenticator();
  engine = fakeVaultEngine(ENGINE_URL);
  runtime = fakePasskeyRuntime(authenticator, engine);
  disconnectNostrIdentity();
  usePasskeyListStore.getState().clear();
  useWalletStore.setState({
    mnemonic: "",
    walletBackupState: "none",
    // A registered default mint keeps wallet creation off the network.
    mints: [{ url: DEFAULT_MINT_URL }],
    activeMintUrl: DEFAULT_MINT_URL,
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("passkey enrollment", () => {
  it("saves the current key and seed, and leaves both backups unconfirmed", async () => {
    await createWallet();
    await createKey();

    const entry = await enroll();

    expect(await vaultSecrets(entry.credentialId)).toEqual(deviceSecrets());
    expect(entry).toMatchObject({ holdsNostrKey: true, holdsSeed: true });
    expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    expect(nostrLogoutNeedsBackupConfirmation(useSettingsStore.getState())).toBe(true);
  });

  it.each<FakePasskeyGetFailure>([
    "cancelled",
    "no-prf",
    "other-credential",
    "no-user-verification",
  ])("writes nothing when the verification get() fails (%s)", async (kind) => {
    await createWallet();
    await createKey();
    const pending = await alsoSaveWithPasskey(runtime);
    authenticator.nextGetFailure = kind;

    await failure(confirmPasskey(runtime, pending!));

    expect(engine.requests).toEqual([]);
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("stores no PRF output, KEK, or locator key", async () => {
    await createWallet();
    await createKey();
    const entry = await enroll();
    await updatePasskeyVault(runtime, entry);

    const keys = derivePasskeyVaultKeys(authenticator.prfOutput(), REALM);
    const forbidden = [
      authenticator.prfOutput(),
      keys.kek,
      keys.locatorSecretKey,
      Uint8Array.from(Buffer.from(keys.locatorPublicKey, "hex")),
    ].flatMap((bytes) => [
      bytesToHex(bytes),
      Buffer.from(bytes).toString("base64"),
      Buffer.from(bytes).toString("base64url"),
      JSON.stringify(Array.from(bytes)).slice(1, -1),
    ]);
    const stored = Object.keys(localStorage).map((name) => localStorage.getItem(name)!);
    for (const value of stored) {
      for (const encoding of forbidden) expect(value.includes(encoding)).toBe(false);
    }
    const list = JSON.parse(localStorage.getItem(PASSKEY_LIST_STORAGE_KEY)!).state;
    expect(Object.keys(list).sort()).toEqual(["entries", "epoch", "owner"]);
    expect(Object.keys(list.entries[0]).sort()).toEqual(
      ["credentialId", "day", "holdsNostrKey", "holdsSeed", "label"].sort(),
    );
  });
});

describe("the local passkey list", () => {
  const transitions: Array<[string, () => Promise<unknown>]> = [
    ["logout", async () => disconnectNostrIdentity()],
    [
      "a key change",
      async () =>
        expect((await userConnectNsecIdentity(nip19.nsecEncode(generateSecretKey()))).ok).toBe(
          true,
        ),
    ],
    [
      "a seed handoff",
      async () => {
        useWalletStore.getState().markWalletBackupConfirmed();
        expect(await useWalletStore.getState().recoverFromMnemonic(RESTORED_WORDS)).toEqual({
          valid: true,
        });
      },
    ],
  ];

  it.each(transitions)("is cleared by %s, and the next save calls create()", async (_, change) => {
    await createWallet();
    await createKey();
    const old = await enroll();
    const oldSecrets = await vaultSecrets(old.credentialId);

    await change();

    expect(usePasskeyListStore.getState().entries).toEqual([]);
    expect(JSON.parse(localStorage.getItem(PASSKEY_LIST_STORAGE_KEY)!).state.entries).toEqual([]);
    if (useSettingsStore.getState().nostrSignerMode === "none") await createKey();
    const pending = await alsoSaveWithPasskey(runtime);
    expect(authenticator.container.create).toHaveBeenCalledTimes(2);
    await confirmPasskey(runtime, pending!);
    // The old vault keeps the old secrets.
    expect(await vaultSecrets(old.credentialId)).toEqual(oldSecrets);
  });

  it("keeps the list when a first seed joins the key, and the next save updates the vault", async () => {
    await createKey();
    const entry = await enroll();
    expect(entry).toMatchObject({ holdsNostrKey: true, holdsSeed: false });

    await createWallet();
    expect(await alsoSaveWithPasskey(runtime)).toBeNull();

    expect(authenticator.container.create).toHaveBeenCalledTimes(1);
    expect(await vaultSecrets(entry.credentialId)).toEqual(deviceSecrets());
    expect(usePasskeyListStore.getState().entries).toEqual([
      expect.objectContaining({ credentialId: entry.credentialId, holdsSeed: true }),
    ]);
  });
});

describe("passkey vault update", () => {
  it("keeps each vault secret that the device does not store", async () => {
    await createKey();
    const entry = await enroll();
    const vaultKey = deviceSecrets().nsec;
    const publicKey = useSettingsStore.getState().signerPublicKey!;
    // The same key now signs through an extension, so the device stores no nsec.
    useSettingsStore.getState().commitNostrIdentity(
      {
        nostrSignerMode: "nip07",
        signerSource: "nip07",
        signerBackupState: "confirmed",
        nsecSecret: null,
      },
      publicKey,
    );
    await createWallet();

    expect(await alsoSaveWithPasskey(runtime)).toBeNull();

    expect(await vaultSecrets(entry.credentialId)).toEqual({
      nsec: vaultKey,
      entropy: deviceSecrets().entropy,
    });
  });

  it("refuses a vault that holds another seed, and writes nothing", async () => {
    await createKey();
    const entry = await enroll();
    // Another device added its seed to the same passkey vault.
    const vault = openVault(entry.credentialId);
    const read = await vault.read();
    if (read.status !== "found") throw new Error("the vault is missing");
    const otherEntropy = mnemonicToEntropy(RESTORED_WORDS.join(" "), wordlist);
    await vault.write({ ...read.content, recoveryEntropy: otherEntropy }, read.version);
    await createWallet();
    const writes = engine.count("PUT");

    expect(await failure(updatePasskeyVault(runtime, entry))).toBe("other-secret");

    expect(engine.count("PUT")).toBe(writes);
    expect((await vaultSecrets(entry.credentialId))?.entropy).toBe(bytesToHex(otherEntropy));
  });

  it("does not write a vault again after its removal", async () => {
    await createKey();
    const entry = await enroll();
    // Another device removed the vault, for example because the passkey is compromised.
    const read = await openVault(entry.credentialId).read();
    await openVault(entry.credentialId).remove(read.version);
    await createWallet();
    const writes = engine.count("PUT");

    expect(await failure(updatePasskeyVault(runtime, entry))).toBe("vault-absent");

    expect(engine.count("PUT")).toBe(writes);
    expect(await vaultSecrets(entry.credentialId)).toBeNull();
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("removes the vault with its passkey and drops it from the list", async () => {
    await createKey();
    const entry = await enroll();

    await removePasskeyVault(runtime, entry);

    expect(await vaultSecrets(entry.credentialId)).toBeNull();
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("does not list a vault when the key changes during the ceremony", async () => {
    await createKey();
    const pending = await alsoSaveWithPasskey(runtime);
    disconnectNostrIdentity();
    await createKey();

    expect(await failure(confirmPasskey(runtime, pending!))).toBe("changed");

    expect(engine.count("PUT")).toBe(0);
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("uses the short npub of the current key as the passkey user name", async () => {
    await createKey();
    const npub = nip19.npubEncode(
      getPublicKey(nip19.decode(useSettingsStore.getState().nsecSecret!).data as Uint8Array),
    );

    await enroll();

    const options = authenticator.container.create.mock.calls[0]![0].publicKey!;
    expect(options.user.name).toBe(`bitCaster ${npub.slice(0, 12)}…${npub.slice(-4)}`);
    expect(usePasskeyListStore.getState().entries[0]!.label).toBe(options.user.name);
  });
});

/** Run `action` as another tab: it changes the storage, and this tab keeps its memory. */
async function inOtherTab(action: () => Promise<unknown>) {
  const settings = useSettingsStore.getState();
  const wallet = useWalletStore.getState();
  const list = usePasskeyListStore.getState();
  await action();
  const written = Object.keys(localStorage).map((name) => [name, localStorage.getItem(name)!]);
  useSettingsStore.setState(settings, true);
  useWalletStore.setState(wallet, true);
  usePasskeyListStore.setState(list, true);
  for (const [name, value] of written) localStorage.setItem(name!, value!);
}

function storedList() {
  return JSON.parse(localStorage.getItem(PASSKEY_LIST_STORAGE_KEY)!).state.entries;
}

describe("review fixes", () => {
  it("writes and lists nothing when another tab changed the key and seed during enrollment", async () => {
    await createKey();
    const pending = await alsoSaveWithPasskey(runtime);
    const extensionKey = getPublicKey(generateSecretKey());
    await inOtherTab(async () => {
      useSettingsStore.getState().commitNostrIdentity(
        {
          nostrSignerMode: "nip07",
          signerSource: "nip07",
          signerBackupState: "confirmed",
          nsecSecret: null,
        },
        extensionKey,
      );
      await createWallet();
    });

    expect(await failure(confirmPasskey(runtime, pending!))).toBe("changed");
    expect(engine.count("PUT")).toBe(0);
    expect(storedList()).toEqual([]);

    // The other tab reloads, and its extension connects.
    await useSettingsStore.persist.rehydrate();
    await useWalletStore.persist.rehydrate();
    useSettingsStore.getState().confirmNostrIdentity(extensionKey);
    expect(await alsoSaveWithPasskey(runtime)).not.toBeNull();
    expect(authenticator.container.create).toHaveBeenCalledTimes(2);
  });

  it("does not list a vault of a stale tab after a seed handoff in another tab", async () => {
    await createKey();
    const entry = await enroll();
    await createWallet();
    await inOtherTab(async () => {
      useWalletStore.getState().markWalletBackupConfirmed();
      await useWalletStore.getState().recoverFromMnemonic(RESTORED_WORDS);
    });

    expect(await failure(updatePasskeyVault(runtime, entry))).toBe("changed");
    expect(engine.count("PUT")).toBe(1);
    expect(storedList()).toEqual([]);
  });

  it("drops the list when the extension gives another key after a reload", async () => {
    useSettingsStore.getState().commitNostrIdentity(
      {
        nostrSignerMode: "nip07",
        signerSource: "nip07",
        signerBackupState: "confirmed",
        nsecSecret: null,
      },
      getPublicKey(generateSecretKey()),
    );
    await createWallet();
    await enroll();

    useSettingsStore.setState({ signerPublicKey: null });
    await useSettingsStore.persist.rehydrate();
    useSettingsStore.getState().confirmNostrIdentity(getPublicKey(generateSecretKey()));

    expect(await alsoSaveWithPasskey(runtime)).not.toBeNull();
    expect(authenticator.container.create).toHaveBeenCalledTimes(2);
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("refuses to keep a vault key that is not the key of the active extension", async () => {
    await createWallet();
    const entry = await enroll();
    // Another device added its key to the same passkey vault.
    const vault = openVault(entry.credentialId);
    const read = await vault.read();
    const otherKey = generateSecretKey();
    if (read.status !== "found") throw new Error("the vault is missing");
    await vault.write({ ...read.content, nostrSecretKey: otherKey }, read.version);
    useSettingsStore.getState().commitNostrIdentity(
      {
        nostrSignerMode: "nip07",
        signerSource: "nip07",
        signerBackupState: "confirmed",
        nsecSecret: null,
      },
      getPublicKey(generateSecretKey()),
    );
    const writes = engine.count("PUT");

    expect(await failure(updatePasskeyVault(runtime, entry))).toBe("other-secret");
    expect(engine.count("PUT")).toBe(writes);
    expect((await vaultSecrets(entry.credentialId))?.nsec).toBe(bytesToHex(otherKey));
  });

  it("zeroes the PRF result of the browser after a save and after a key derivation failure", async () => {
    await createKey();
    const entry = await enroll();
    const zero = (buffer: ArrayBuffer) => new Uint8Array(buffer).every((byte) => byte === 0);
    expect(authenticator.prfResults.map(zero)).toEqual([true]);

    const broken = { ...runtime, realm: "" as RecoveryIndexRealm };
    expect(await failure(updatePasskeyVault(broken, entry))).toBe("other");
    expect(authenticator.prfResults.map(zero)).toEqual([true, true]);
  });

  it("keeps the list when a seed handoff restores the old wallet", async () => {
    await createWallet();
    await createKey();
    await enroll();
    const mnemonic = useWalletStore.getState().mnemonic;
    useWalletStore.getState().markWalletBackupConfirmed();
    vi.mocked(handoffBrowserSeed).mockImplementationOnce(async (input) => {
      input.invalidateOldProfile();
      await input.activateNewProfile();
      await input.restoreOldProfile();
      throw new Error("the new seed was not stored");
    });

    expect((await useWalletStore.getState().recoverFromMnemonic(RESTORED_WORDS)).valid).toBe(false);

    expect(useWalletStore.getState().mnemonic).toBe(mnemonic);
    expect(usePasskeyListStore.getState().entries).toHaveLength(1);
    expect(storedList()).toHaveLength(1);
  });

  it("writes nothing when the key changes during the update get()", async () => {
    await createKey();
    const entry = await enroll();
    await createWallet();
    authenticator.duringGet = () => disconnectNostrIdentity();

    expect(await failure(updatePasskeyVault(runtime, entry))).toBe("changed");
    expect(engine.count("PUT")).toBe(1);
  });
});
