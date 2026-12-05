import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  createGeneratedNostrIdentity,
  createImplicitWalletAndNostrIdentity,
  nostrLogoutNeedsBackupConfirmation,
  userConnectNsecIdentity,
} from "@/lib/identityOps";
import type { PasskeyVaultRuntime } from "@/lib/browserPasskeyVault";
import { WALLET_STORAGE_KEY } from "@/lib/persistedWalletSecrets";
import { PasskeyVaultRuntimeContext } from "@/hooks/usePasskeyVault";
import { usePasskeyListStore } from "@/stores/passkeys";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import {
  FakePasskeyAuthenticator,
  fakePasskeyRuntime,
  fakeVaultEngine,
} from "@/test/fakePasskeyAuthenticator";
import { SecretBackupDialogs } from "../SecretBackupDialogs";

// Mock only relay I/O. The identity and wallet operations stay real.
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey } = await import("nostr-tools/pure");
  const install = (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(nsec, getPublicKey(codec.decode(nsec).data as Uint8Array));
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

const KEY_DIALOG = "Save your Nostr key";
const SEED_DIALOG = "Save your seed phrase";
const RESTORED_WORDS =
  "legal winner thank year wave sausage worth useful legal winner thank yellow".split(" ");

const dialog = (name: string) => screen.queryByRole("dialog", { name });

function answer(name: string, action: "I saved it" | "Later" | "Escape") {
  const target = screen.getByRole("dialog", { name });
  if (action === "Escape") fireEvent(target, new Event("cancel", { cancelable: true }));
  else fireEvent.click(screen.getByRole("button", { name: action }));
}

/** Model a reload: clear the memory state, then read both stores from storage. */
async function reload() {
  const settings = localStorage.getItem("bitcaster-settings") ?? "";
  const wallet = localStorage.getItem(WALLET_STORAGE_KEY) ?? "";
  cleanup();
  resetStores();
  localStorage.setItem("bitcaster-settings", settings);
  localStorage.setItem(WALLET_STORAGE_KEY, wallet);
  await hydrate();
  render(<SecretBackupDialogs />);
}

async function hydrate() {
  await act(async () => {
    await useSettingsStore.persist.rehydrate();
    await useWalletStore.persist.rehydrate();
  });
}

/** Write state as a build before the backup dialog did, and return the stored text. */
function storeOldState(name: string, state: object): string {
  const value = JSON.stringify({ state, version: 0 });
  localStorage.setItem(name, value);
  return value;
}

function storedState(name: string): Record<string, unknown> {
  return JSON.parse(localStorage.getItem(name)!).state;
}

/** Any later write of the stores persists their state again. */
function writeStores() {
  act(() => {
    useSettingsStore.setState({});
    useWalletStore.setState({});
  });
}

function resetStores() {
  useSettingsStore.setState({
    nostrSignerMode: "none",
    signerSource: "none",
    signerBackupState: "none",
    nsecSecret: null,
    signerBackupDialogShownPubkey: null,
    relays: [],
  });
  useWalletStore.setState({
    mnemonic: "",
    walletBackupState: "none",
    walletBackupDialogShownScopeId: null,
    // A registered default mint keeps wallet creation off the network.
    mints: [{ url: DEFAULT_MINT_URL }],
    activeMintUrl: DEFAULT_MINT_URL,
  });
}

beforeEach(async () => {
  localStorage.clear();
  resetStores();
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(navigator, "locks");
  Reflect.deleteProperty(navigator, "clipboard");
});

describe("SecretBackupDialogs", () => {
  it.each(["Later", "Escape"] as const)(
    "shows a generated key once, and %s leaves its backup unconfirmed",
    async (action) => {
      render(<SecretBackupDialogs />);
      await act(async () => {
        expect((await createGeneratedNostrIdentity()).ok).toBe(true);
      });

      const nsec = useSettingsStore.getState().nsecSecret!;
      expect(dialog(KEY_DIALOG)?.textContent?.includes(nsec)).toBe(true);
      answer(KEY_DIALOG, action);

      expect(dialog(KEY_DIALOG)).toBeNull();
      expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
      // The logout guard still protects the key.
      expect(nostrLogoutNeedsBackupConfirmation(useSettingsStore.getState())).toBe(true);
      await reload();
      expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
      expect(dialog(KEY_DIALOG)).toBeNull();
    },
  );

  it("confirms the key backup when the user saved the generated key", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      await createGeneratedNostrIdentity();
    });

    answer(KEY_DIALOG, "I saved it");

    expect(dialog(KEY_DIALOG)).toBeNull();
    expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
    expect(nostrLogoutNeedsBackupConfirmation(useSettingsStore.getState())).toBe(false);
  });

  it("shows a created seed phrase once, and Later keeps the seed handoff gate closed", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      await useWalletStore.getState().ensureImplicitWallet();
    });

    const words = useWalletStore.getState().mnemonic.split(" ");
    expect(screen.getAllByTestId("seed-word").map((word) => word.textContent)).toEqual(words);
    answer(SEED_DIALOG, "Later");

    expect(dialog(SEED_DIALOG)).toBeNull();
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    await reload();
    expect(dialog(SEED_DIALOG)).toBeNull();

    // The handoff refuses to replace a seed without a confirmed backup.
    Object.defineProperty(navigator, "locks", { configurable: true, value: { request: vi.fn() } });
    const result = await useWalletStore.getState().recoverFromMnemonic(RESTORED_WORDS);
    expect(result).toEqual({ valid: false, error: i18n.t("wallet.replaceBlockedSeedBackup") });
    expect(useWalletStore.getState().mnemonic.split(" ")).toEqual(words);
  });

  it("confirms the wallet backup when the user saved the created seed phrase", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      await useWalletStore.getState().ensureImplicitWallet();
    });

    answer(SEED_DIALOG, "I saved it");

    expect(dialog(SEED_DIALOG)).toBeNull();
    expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
  });

  it("shows the key and then the seed phrase when one action creates both", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      expect((await createImplicitWalletAndNostrIdentity()).ok).toBe(true);
    });

    expect(dialog(SEED_DIALOG)).toBeNull();
    answer(KEY_DIALOG, "Later");
    answer(SEED_DIALOG, "Later");

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows a dialog again after a reload that came before any answer", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      await createGeneratedNostrIdentity();
    });

    await reload();

    expect(dialog(KEY_DIALOG)).not.toBeNull();
  });

  it("shows no dialog for an imported key or a restored seed phrase", async () => {
    render(<SecretBackupDialogs />);
    await act(async () => {
      expect((await userConnectNsecIdentity(nip19.nsecEncode(generateSecretKey()))).ok).toBe(true);
      expect((await useWalletStore.getState().recoverFromMnemonic(RESTORED_WORDS)).valid).toBe(
        true,
      );
    });

    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([
    [true, "Copied"],
    [false, "Copy nsec"],
  ])(
    "shows Copied only when the clipboard accepted the key (accepted: %s)",
    async (accepted, label) => {
      const writeText = vi.fn(async () => {
        if (!accepted) throw new Error("denied");
      });
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText, readText: vi.fn() },
      });
      render(<SecretBackupDialogs />);
      await act(async () => {
        await createGeneratedNostrIdentity();
      });
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

      fireEvent.click(screen.getByRole("button", { name: "Copy nsec" }));
      // Advancing the fake clock by 0 drains the copy.
      await act(() => vi.advanceTimersByTimeAsync(0));

      expect(writeText).toHaveBeenCalledWith(useSettingsStore.getState().nsecSecret);
      expect(screen.getByRole("button", { name: label })).toBeDefined();
    },
  );
});

describe("state that a build before the backup dialog stored", () => {
  const SETTINGS = {
    language: "en",
    theme: "dark",
    nostrSignerMode: "nsec",
    signerSource: "implicit-generated",
    signerBackupState: "needs_backup",
    nsecSecret: nip19.nsecEncode(generateSecretKey()),
    relays: [{ url: "wss://relay.example.com", connectionStatus: "disconnected" }],
  };
  const WALLET = {
    mnemonic: RESTORED_WORDS.join(" "),
    setupComplete: true,
    walletBackupState: "needs_backup",
    mints: [{ url: "https://mint.example.com" }],
    activeMintUrl: "https://mint.example.com",
  };

  function expectStoredFields(name: string, state: object) {
    const stored = storedState(name);
    for (const [field, value] of Object.entries(state)) {
      expect(JSON.stringify(stored[field])).toBe(JSON.stringify(value));
    }
    // A build before the dialog reads the same version and ignores the flag.
    expect(JSON.parse(localStorage.getItem(name)!).version).toBe(0);
  }

  it("shows each unconfirmed stored secret once, key first, and keeps every stored field", async () => {
    const settings = storeOldState("bitcaster-settings", SETTINGS);
    const wallet = storeOldState(WALLET_STORAGE_KEY, WALLET);

    await hydrate();
    render(<SecretBackupDialogs />);

    expect(localStorage.getItem("bitcaster-settings")).toBe(settings);
    expect(localStorage.getItem(WALLET_STORAGE_KEY)).toBe(wallet);
    expect(dialog(KEY_DIALOG)?.textContent?.includes(SETTINGS.nsecSecret)).toBe(true);
    expect(dialog(SEED_DIALOG)).toBeNull();
    answer(KEY_DIALOG, "Later");
    expect(screen.getAllByTestId("seed-word").map((word) => word.textContent)).toEqual(
      RESTORED_WORDS,
    );
    answer(SEED_DIALOG, "Later");
    expect(screen.queryByRole("dialog")).toBeNull();
    expectStoredFields("bitcaster-settings", SETTINGS);
    expectStoredFields(WALLET_STORAGE_KEY, WALLET);

    await reload();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows no dialog for a confirmed stored key and seed phrase", async () => {
    const confirmedSettings = { ...SETTINGS, signerBackupState: "confirmed" };
    const confirmedWallet = { ...WALLET, walletBackupState: "confirmed" };
    storeOldState("bitcaster-settings", confirmedSettings);
    storeOldState(WALLET_STORAGE_KEY, confirmedWallet);

    await hydrate();
    render(<SecretBackupDialogs />);
    writeStores();

    expect(screen.queryByRole("dialog")).toBeNull();
    expectStoredFields("bitcaster-settings", confirmedSettings);
    expectStoredFields(WALLET_STORAGE_KEY, confirmedWallet);
    // A confirmed secret stays without a dialog if its backup state changes later.
    act(() => {
      useSettingsStore.setState({ signerBackupState: "needs_backup" });
      useWalletStore.setState({ walletBackupState: "needs_backup" });
    });
    expect(screen.queryByRole("dialog")).toBeNull();

    // A key that this build creates gets its dialog.
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    expect(dialog(KEY_DIALOG)).not.toBeNull();
  });

  it.each(["not a seed phrase", Array(12).fill("abandon").join(" "), 42])(
    "keeps the malformed stored seed %j, and shows it no dialog",
    async (mnemonic) => {
      const wallet = storeOldState(WALLET_STORAGE_KEY, { ...WALLET, mnemonic });
      storeOldState("bitcaster-settings", { ...SETTINGS, nsecSecret: "nsec1malformed" });

      await hydrate();
      render(<SecretBackupDialogs />);

      expect(localStorage.getItem(WALLET_STORAGE_KEY)).toBe(wallet);
      expect(useWalletStore.getState().mnemonic).toBe(mnemonic);
      writeStores();
      expect(storedState(WALLET_STORAGE_KEY).mnemonic).toBe(mnemonic);
      expect(storedState("bitcaster-settings").nsecSecret).toBe("nsec1malformed");
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );
});

describe("Also save with passkey", () => {
  const SAVE = "Also save with passkey";
  const CONFIRM = "Confirm passkey";
  const SAVED = "Saved with passkey";
  let authenticator: FakePasskeyAuthenticator;
  let engine: ReturnType<typeof fakeVaultEngine>;

  beforeEach(() => {
    usePasskeyListStore.getState().clear();
    authenticator = new FakePasskeyAuthenticator();
    engine = fakeVaultEngine("https://engine.example.com");
  });

  async function renderDialogs(runtime: PasskeyVaultRuntime | null) {
    render(
      <PasskeyVaultRuntimeContext.Provider value={runtime}>
        <SecretBackupDialogs />
      </PasskeyVaultRuntimeContext.Provider>,
    );
    // The dialog subscribed to the offer first, so it has its answer after this.
    await act(async () => {
      await runtime?.enrollmentOffer;
    });
  }

  it.each([
    ["is shown when the browser offers PRF", true],
    ["is not shown when the browser reports no PRF", false],
  ])("%s", async (_, prf) => {
    const runtime = fakePasskeyRuntime(authenticator, engine, { prf });
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    await renderDialogs(runtime);

    expect(screen.queryByRole("button", { name: SAVE }) !== null).toBe(prf);
  });

  it("is not shown without a WebAuthn API or a realm", async () => {
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    await renderDialogs(null);

    expect(dialog(KEY_DIALOG)).not.toBeNull();
    expect(screen.queryByRole("button", { name: SAVE })).toBeNull();
  });

  it("saves the key and the seed with one passkey in the combined funnel, and confirms no backup", async () => {
    await act(async () => {
      expect((await createImplicitWalletAndNostrIdentity()).ok).toBe(true);
    });
    await renderDialogs(fakePasskeyRuntime(authenticator, engine));

    fireEvent.click(screen.getByRole("button", { name: SAVE }));
    fireEvent.click(await screen.findByRole("button", { name: CONFIRM }));
    expect(await screen.findByText(SAVED)).toBeDefined();
    answer(KEY_DIALOG, "Later");

    // The seed dialog follows. The vault already holds the seed.
    expect(dialog(SEED_DIALOG)?.textContent?.includes(SAVED)).toBe(true);
    answer(SEED_DIALOG, "Later");
    expect(authenticator.container.create).toHaveBeenCalledTimes(1);
    expect(authenticator.container.get).toHaveBeenCalledTimes(1);
    expect(engine.count("PUT")).toBe(1);
    expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    expect(nostrLogoutNeedsBackupConfirmation(useSettingsStore.getState())).toBe(true);
  });

  it("shows that a passkey without PRF is not available, and writes nothing", async () => {
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    await renderDialogs(fakePasskeyRuntime(authenticator, engine));

    fireEvent.click(screen.getByRole("button", { name: SAVE }));
    authenticator.nextGetFailure = "no-prf";
    fireEvent.click(await screen.findByRole("button", { name: CONFIRM }));

    expect(await screen.findByText("Passkey not available")).toBeDefined();
    expect(screen.queryByRole("button", { name: SAVE })).toBeNull();
    expect(engine.requests).toEqual([]);
    expect(usePasskeyListStore.getState().entries).toEqual([]);
  });

  it("has Japanese text", async () => {
    await i18n.changeLanguage("ja");
    await act(async () => {
      await createGeneratedNostrIdentity();
    });
    await renderDialogs(fakePasskeyRuntime(authenticator, engine));

    fireEvent.click(screen.getByRole("button", { name: "パスキーにも保存" }));
    fireEvent.click(await screen.findByRole("button", { name: "パスキーを確認" }));
    expect(await screen.findByText("パスキーに保存済み")).toBeDefined();
  });
});
