import "fake-indexeddb/auto";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { mnemonicToEntropy } from "@scure/bip39";
import { wordlist } from "@scure/bip39/wordlists/english.js";
import { nip19 } from "nostr-tools";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { derivePasskeyVaultKeys } from "@bitcaster/client-sdk/passkeyVault";
import { createPasskeyVaultStore } from "@bitcaster/client-sdk/passkeyVaultStore";
import i18n from "@/i18n";
import { browserWalletIdFromMnemonic } from "@/lib/browserWalletProfile";
import { createGeneratedNostrIdentity, disconnectNostrIdentity } from "@/lib/identityOps";
import {
  applyPasskeyRestore,
  readPasskeyRestore,
  type PasskeyVaultRuntime,
  type PendingPasskeyRestore,
} from "@/lib/browserPasskeyVault";
import { PasskeyVaultRuntimeContext } from "@/hooks/usePasskeyVault";
import { LoginModal } from "@/components/login/LoginModal";
import { PASSKEY_LOGIN_METHOD } from "@/components/login/loginMethods";
import { usePasskeyListStore } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import {
  FakePasskeyAuthenticator,
  fakePasskeyRuntime,
  fakeVaultEngine,
  installFakeLocks,
} from "@/test/fakePasskeyAuthenticator";
import { WalletSetupModal } from "../WalletSetupModal";

// Mock only relay I/O. The identity operations stay real.
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey } = await import("nostr-tools/pure");
  return {
    ...actual,
    fetchAndStoreNostrProfile: vi.fn(async () => {}),
    loginWithNsec: vi.fn(
      async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
        options?.attempt?.requireCurrent();
        options?.onCommit?.(nsec, getPublicKey(codec.decode(nsec).data as Uint8Array));
      },
    ),
  };
});

// The vault actions stay real. A test can hold one of them open.
vi.mock("@/lib/browserPasskeyVault", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browserPasskeyVault")>();
  return {
    ...actual,
    readPasskeyRestore: vi.fn(actual.readPasskeyRestore),
    applyPasskeyRestore: vi.fn(actual.applyPasskeyRestore),
  };
});

/** A promise that the test settles. */
function held<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => (resolve = settle));
  return { promise, resolve };
}

const PHRASE = "legal winner thank year wave sausage worth useful legal winner thank yellow";

let authenticator: FakePasskeyAuthenticator;
let runtime: PasskeyVaultRuntime;
let vaultKey: Uint8Array;

/** Another device saved its secrets with a synced passkey. */
async function vaultOfOtherDevice({ nsec = true } = {}) {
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
      nostrSecretKey: nsec ? vaultKey : null,
      recoveryEntropy: mnemonicToEntropy(PHRASE, wordlist),
      writtenAtSeconds: 1_800_000_000,
    },
    0,
  );
}

function renderWithRuntime(children: React.ReactNode) {
  render(
    <MemoryRouter>
      <PasskeyVaultRuntimeContext.Provider value={runtime}>
        {children}
      </PasskeyVaultRuntimeContext.Provider>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  localStorage.clear();
  installFakeLocks();
  await i18n.changeLanguage("en");
  authenticator = new FakePasskeyAuthenticator();
  disconnectNostrIdentity();
  usePasskeyListStore.getState().clear();
  useSettingsStore.setState({ signerBackupDialogShownPubkey: null });
  useWalletStore.setState({
    mnemonic: "",
    walletBackupState: "none",
    walletBackupDialogShownScopeId: null,
    // A registered default mint keeps the restore off the network.
    mints: [{ url: DEFAULT_MINT_URL }],
    activeMintUrl: DEFAULT_MINT_URL,
  });
});

afterEach(async () => {
  Reflect.deleteProperty(navigator, "locks");
  await i18n.changeLanguage("en");
});

describe("Restore with passkey", () => {
  it("restores the key and the seed from the login dialog, with the oracle key warning", async () => {
    await vaultOfOtherDevice();
    const onLoggedIn = vi.fn();
    renderWithRuntime(
      <LoginModal
        onClose={vi.fn()}
        onLoggedIn={onLoggedIn}
        methods={[{ ...PASSKEY_LOGIN_METHOD, isAvailable: () => true }]}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Restore with passkey" }));
    fireEvent.click(screen.getByRole("button", { name: "Use passkey" }));

    const npub = nip19.npubEncode(getPublicKey(vaultKey));
    expect(await screen.findByText(`${npub.slice(0, 12)}…${npub.slice(-4)}`)).toBeTruthy();
    expect(screen.getByText(browserWalletIdFromMnemonic(PHRASE)!.slice(0, 8))).toBeTruthy();
    expect(screen.getByRole("note").textContent).toContain("Never sign different outcomes");
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");

    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    });

    expect(onLoggedIn).toHaveBeenCalledTimes(1);
    expect(useSettingsStore.getState()).toMatchObject({
      nostrSignerMode: "nsec",
      signerBackupState: "needs_backup",
    });
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: PHRASE,
      walletBackupState: "needs_backup",
    });
  });

  it("restores the seed from the wallet chooser, without the oracle key warning", async () => {
    await vaultOfOtherDevice({ nsec: false });
    const onClose = vi.fn();
    renderWithRuntime(
      <WalletSetupModal onClose={onClose} onCreateNew={vi.fn()} onImportSeed={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Restore with passkey" }));
    await screen.findByRole("button", { name: "Restore" });
    expect(screen.queryByRole("note")).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Restore" }));
    });

    expect(onClose).toHaveBeenCalledTimes(1);
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: PHRASE,
      walletBackupState: "needs_backup",
    });
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
  });

  it("shows the refusal in Japanese and keeps the key of this device", async () => {
    await vaultOfOtherDevice();
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    const nsec = useSettingsStore.getState().nsecSecret;
    await i18n.changeLanguage("ja");
    renderWithRuntime(
      <WalletSetupModal onClose={vi.fn()} onCreateNew={vi.fn()} onImportSeed={vi.fn()} />,
    );

    fireEvent.click(screen.getByRole("button", { name: "パスキーで復元" }));

    expect((await screen.findByRole("alert")).textContent).toBe(i18n.t("passkey.restoreRefused"));
    expect(i18n.t("passkey.restoreRefused")).not.toBe(
      i18n.getFixedT("en")("passkey.restoreRefused"),
    );
    expect(useSettingsStore.getState().nsecSecret).toBe(nsec);
    expect(useWalletStore.getState().mnemonic).toBe("");
  });

  it("zeroes a vault that the read returns after the dialog closed", async () => {
    await vaultOfOtherDevice();
    const read = held<PendingPasskeyRestore>();
    vi.mocked(readPasskeyRestore).mockReturnValueOnce(read.promise);
    const { unmount } = render(
      <PasskeyVaultRuntimeContext.Provider value={runtime}>
        <WalletSetupModal onClose={vi.fn()} onCreateNew={vi.fn()} onImportSeed={vi.fn()} />
      </PasskeyVaultRuntimeContext.Provider>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Restore with passkey" }));
    unmount();
    const late: PendingPasskeyRestore = {
      credentialId: "00",
      publicKey: null,
      walletId: null,
      writtenAtSeconds: 1_800_000_000,
      restoresNostrKey: false,
      restoresSeed: true,
      devicePublicKey: null,
      content: {
        nostrSecretKey: null,
        recoveryEntropy: mnemonicToEntropy(PHRASE, wordlist),
        writtenAtSeconds: 1_800_000_000,
      },
    };

    // The dialog awaited the read before this test did, so its continuation runs first.
    read.resolve(late);
    await read.promise;

    expect(late.content.recoveryEntropy!.every((byte) => byte === 0)).toBe(true);
  });

  it.each<[string, (onClose: () => void) => React.ReactNode, string]>([
    [
      "the login dialog",
      (onClose) => (
        <LoginModal
          onClose={onClose}
          onLoggedIn={vi.fn()}
          methods={[{ ...PASSKEY_LOGIN_METHOD, isAvailable: () => true }]}
        />
      ),
      "Use passkey",
    ],
    [
      "the wallet chooser",
      (onClose) => (
        <WalletSetupModal onClose={onClose} onCreateNew={vi.fn()} onImportSeed={vi.fn()} />
      ),
      "Restore with passkey",
    ],
  ])("blocks the close of %s while the restore runs", async (_, dialog, start) => {
    await vaultOfOtherDevice();
    const restore = held<void>();
    vi.mocked(applyPasskeyRestore).mockReturnValueOnce(restore.promise);
    const onClose = vi.fn();
    renderWithRuntime(dialog(onClose));
    if (start === "Use passkey") {
      fireEvent.click(screen.getByRole("button", { name: "Restore with passkey" }));
    }
    fireEvent.click(screen.getByRole("button", { name: start }));
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toBeDisabled();
    fireEvent.click(close);
    fireEvent(screen.getByRole("dialog"), new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => restore.resolve());
  });
});
