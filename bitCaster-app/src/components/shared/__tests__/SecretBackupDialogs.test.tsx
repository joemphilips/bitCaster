import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import {
  createGeneratedNostrIdentity,
  createImplicitWalletAndNostrIdentity,
  guardStoredNostrIdentity,
  nostrLogoutNeedsBackupConfirmation,
  userConnectNsecIdentity,
} from "@/lib/identityOps";
import { WALLET_STORAGE_KEY } from "@/lib/persistedWalletSecrets";
import { useSettingsStore } from "@/stores/settings";
import { installTestLockManager } from "@/test/webLocks";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { SecretBackupDialogs } from "../SecretBackupDialogs";

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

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

let locks: ReturnType<typeof installTestLockManager>;

beforeEach(async () => {
  localStorage.clear();
  locks = installTestLockManager();
  resetStores();
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.useRealTimers();
  locks.restore();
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
      expect(dialog(KEY_DIALOG)?.textContent?.includes(nsec)).toBe(false);
      expect(screen.getByText("nsec1••••••••••••")).toBeVisible();
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      expect(dialog(KEY_DIALOG)?.textContent?.includes(nsec)).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Hide" }));
      expect(dialog(KEY_DIALOG)?.textContent?.includes(nsec)).toBe(false);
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
    expect(screen.getByText("••••••••••••")).toBeVisible();
    expect(screen.queryByTestId("seed-word")).toBeNull();
    vi.useFakeTimers();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
    act(() => vi.advanceTimersByTime(14_999));
    expect(screen.getAllByTestId("seed-word").map((word) => word.textContent)).toEqual(words);
    act(() => vi.advanceTimersByTime(1));
    expect(screen.queryAllByTestId("seed-word")).toHaveLength(0);
    vi.useRealTimers();
    answer(SEED_DIALOG, "Later");

    expect(dialog(SEED_DIALOG)).toBeNull();
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    await reload();
    expect(dialog(SEED_DIALOG)).toBeNull();

    // The handoff refuses to replace a seed without a confirmed backup.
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

  it("offers a masked copy of the existing phrase after 後で", async () => {
    await i18n.changeLanguage("ja");
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
    useWalletStore.setState({ mnemonic: RESTORED_WORDS.join(" "), walletBackupState: "confirmed" });
    await createGeneratedNostrIdentity();
    render(<SecretBackupDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "後で" }));
    fireEvent.click(screen.getByRole("button", { name: "シードフレーズをコピー" }));
    expect(await screen.findByRole("button", { name: "コピー済み" })).toBeVisible();
    expect(writeText).toHaveBeenCalledWith(RESTORED_WORDS.join(" "));
    expect(screen.queryByTestId("seed-word")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "表示" }));
    expect(screen.getAllByTestId("seed-word")).toHaveLength(12);
    fireEvent.click(screen.getByRole("button", { name: "非表示" }));
    expect(screen.queryByTestId("seed-word")).toBeNull();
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
      expect(screen.queryByTestId("generated-nsec-value")).toBeNull();
      await act(() => vi.advanceTimersByTimeAsync(2000));
      expect(screen.getByRole("button", { name: "Copy nsec" })).toBeVisible();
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
    expect(dialog(KEY_DIALOG)?.textContent?.includes(SETTINGS.nsecSecret)).toBe(false);
    expect(dialog(SEED_DIALOG)).toBeNull();
    answer(KEY_DIALOG, "Later");
    expect(screen.queryByTestId("seed-word")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show" }));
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

    // Once the written backup is confirmed, a new key gets its own dialog.
    await act(async () => {
      useSettingsStore.getState().setSignerBackupState("confirmed");
      expect((await createGeneratedNostrIdentity()).ok).toBe(true);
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
