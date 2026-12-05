import "fake-indexeddb/auto";
import NDK from "@nostr-dev-kit/ndk";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { derivePasskeyVaultKeys } from "@bitcaster/client-sdk/passkeyVault";
import { createPasskeyVaultStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import { disconnectNostrIdentity } from "@/lib/identityOps";
import { getNostrSignerRevision, hasInstalledNostrSigner } from "@/lib/nostr";
import { WALLET_STORAGE_KEY } from "@/lib/persistedWalletSecrets";
import { PASSKEY_LIST_STORAGE_KEY, usePasskeyListStore } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import {
  FakePasskeyAuthenticator,
  fakePasskeyRuntime,
  fakeVaultEngine,
  installFakeLocks,
} from "@/test/fakePasskeyAuthenticator";
import {
  applyPasskeyRestore,
  PasskeyVaultError,
  readPasskeyRestore,
  type PasskeyVaultRuntime,
} from "../browserPasskeyVault";

// The real signer install runs. Only the relay I/O and the oracle module are replaced.
const oracle = vi.hoisted(() => ({ setPendingKormirNsec: vi.fn() }));
vi.mock("../kormir", () => oracle);
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
}));

const VAULT_PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";
const OTHER_TAB_PHRASE =
  "letter advice cage absurd amount doctor acoustic avoid letter advice cage above";

let authenticator: FakePasskeyAuthenticator;
let runtime: PasskeyVaultRuntime;
let vaultKey: Uint8Array;
let connect: ReturnType<typeof vi.spyOn>;

async function failure(action: Promise<unknown>): Promise<string> {
  const error: unknown = await action.catch((reason: unknown) => reason);
  expect(error).toBeInstanceOf(PasskeyVaultError);
  return (error as PasskeyVaultError).failure;
}

function storedMnemonic(): unknown {
  return JSON.parse(localStorage.getItem(WALLET_STORAGE_KEY)!).state.mnemonic;
}

/** Another tab writes its state to the storage. This tab keeps its memory. */
function otherTabStores(name: string, state: Record<string, unknown>) {
  const stored = JSON.parse(localStorage.getItem(name) ?? '{"state":{},"version":0}');
  localStorage.setItem(name, JSON.stringify({ ...stored, state: { ...stored.state, ...state } }));
}

beforeEach(async () => {
  localStorage.clear();
  installFakeLocks();
  oracle.setPendingKormirNsec.mockClear();
  connect = vi.spyOn(NDK.prototype, "connect").mockResolvedValue(undefined);
  useSettingsStore.setState({ relays: [], signerBackupDialogShownPubkey: null });
  disconnectNostrIdentity();
  usePasskeyListStore.getState().clear();
  useWalletStore.setState({
    mnemonic: "",
    walletBackupState: "none",
    // A registered default mint keeps the restore off the network.
    mints: [{ url: DEFAULT_MINT_URL }],
    activeMintUrl: DEFAULT_MINT_URL,
  });
  authenticator = new FakePasskeyAuthenticator();
  const engine = fakeVaultEngine("https://engine.example.com");
  runtime = fakePasskeyRuntime(authenticator, engine);
  authenticator.pickedPasskey = authenticator.addPasskey();
  vaultKey = generateSecretKey();
  await createPasskeyVaultStore({
    engineBaseUrl: engine.baseUrl,
    keys: derivePasskeyVaultKeys(authenticator.prfOutput(), "bitcaster-local"),
    fetchImpl: engine.fetch,
  }).write(
    {
      nostrSecretKey: vaultKey,
      recoveryEntropy: mnemonicToEntropy(VAULT_PHRASE, wordlist),
      writtenAtSeconds: 1_800_000_000,
    },
    0,
  );
  oracle.setPendingKormirNsec.mockClear();
});

afterEach(() => {
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, "locks");
});

describe("passkey restore with the real signer install", () => {
  it("keeps the live signer when another tab stored a key before the confirmation", async () => {
    const pending = await readPasskeyRestore(runtime);
    otherTabStores("bitcaster-settings", {
      nostrSignerMode: "nsec",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    });
    const revision = getNostrSignerRevision();

    expect(await failure(applyPasskeyRestore(pending))).toBe("device-secret");

    expect(hasInstalledNostrSigner()).toBe(false);
    expect(getNostrSignerRevision()).toBe(revision);
    expect(oracle.setPendingKormirNsec).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
  });

  it("does not overwrite the seed that another tab stored during the key commit", async () => {
    const pending = await readPasskeyRestore(runtime);
    // Tab B restores its seed between the key commit and the seed write of this tab.
    const unsubscribe = useSettingsStore.subscribe((state) => {
      if (state.nostrSignerMode !== "nsec") return;
      unsubscribe();
      otherTabStores(WALLET_STORAGE_KEY, { mnemonic: OTHER_TAB_PHRASE });
    });

    expect(await failure(applyPasskeyRestore(pending))).toBe("device-secret");

    expect(storedMnemonic()).toBe(OTHER_TAB_PHRASE);
    expect(useWalletStore.getState().mnemonic).toBe("");
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("finishes the signer install when the passkey list write fails after the key commit", async () => {
    const pending = await readPasskeyRestore(runtime);
    const setItem = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      name,
      value,
    ) {
      if (name === PASSKEY_LIST_STORAGE_KEY) throw new DOMException("full", "QuotaExceededError");
      setItem.call(this, name, value);
    });
    const revision = getNostrSignerRevision();

    expect(await failure(applyPasskeyRestore(pending))).toBe("other");

    const nsec = nip19.nsecEncode(vaultKey);
    expect(useSettingsStore.getState()).toMatchObject({
      nsecSecret: nsec,
      signerPublicKey: getPublicKey(vaultKey),
      signerConnectionStatus: "connected",
    });
    expect(hasInstalledNostrSigner()).toBe(true);
    expect(getNostrSignerRevision()).toBe(revision + 1);
    expect(oracle.setPendingKormirNsec).toHaveBeenCalledWith(nsec);
    expect(connect).toHaveBeenCalled();
  });
});
