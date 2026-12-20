import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "fake-indexeddb/auto";
import { createGeneratedNostrIdentity, guardStoredNostrIdentity } from "@/lib/identityOps";
import i18n from "@/i18n";
import * as bip39 from "@/lib/bip39";
import {
  browserWalletIdFromMnemonic,
  setActiveBrowserWalletProfile,
} from "@/lib/browserWalletProfile";
import { captureNostrIdentityAttempt } from "@/lib/nostrIdentityAttempt";
import { loadSettingsComponent } from "@/components/settings/settingsModule";
import { SettingsPage } from "@/pages/SettingsPage";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { useSettingsStore } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { useToastStore } from "@/stores/toast";
import {
  publicKeyOf,
  legacySignerOnly,
  registerEmptyIndex,
  storeBrowserAccount,
  until,
} from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

const nostrNetwork = vi.hoisted(() => ({
  fetchAndStoreNostrProfile: vi.fn(async () => {}),
  loginWithNsec: vi.fn(async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(nsec, publicKeyOf(nsec));
    return {};
  }),
  rehydrateNostrSigner: vi.fn(async () => {}),
}));
const initialEnsureImplicitWallet = useWalletStore.getState().ensureImplicitWallet;
const initialAddMint = useWalletStore.getState()._addMint;
const initialRecoverFromMnemonic = useWalletStore.getState().recoverFromMnemonic;

vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  return {
    ...actual,
    fetchAndStoreNostrProfile: nostrNetwork.fetchAndStoreNostrProfile,
    loginWithNsec: nostrNetwork.loginWithNsec,
    rehydrateNostrSigner: nostrNetwork.rehydrateNostrSigner,
  };
});

async function renderSettingsPage(category = "nostr") {
  await loadSettingsComponent();
  const view = render(
    <MemoryRouter initialEntries={[`/settings?category=${category}`]}>
      <SettingsPage />
    </MemoryRouter>,
  );
  await screen.findByRole("heading", { name: "Settings", level: 1 });
  return view;
}

function makeNsec(): string {
  return nip19.nsecEncode(generateSecretKey());
}

const LOGOUT_DIALOG = "Write down your Nostr key";

async function pairWallet(nsec: string | null, mnemonic = bip39.generate().join(" ")) {
  storeBrowserAccount({ nsec, mode: nsec ? "nsec" : "nip07", mnemonic }, DEFAULT_MINT_URL);
  await useWalletStore.persist.rehydrate();
  await registerEmptyIndex();
}

async function setUnbackedLocalKey(mnemonic?: string) {
  const secret = makeNsec();
  await pairWallet(secret, mnemonic);
  useSettingsStore.setState({
    nostrSignerMode: "nsec",
    signerConnectionStatus: "connected",
    signerSource: "implicit-generated",
    signerBackupState: "needs_backup",
    nostrProfile: null,
    nostrProfileFetchStatus: "not-found",
    nsecSecret: secret,
  });
  return secret;
}

// The settlement lifecycle keeps a submitted order here until it is terminal.
function addPendingOrder(mnemonic: string) {
  act(() =>
    usePendingTradesStore.getState().add({
      orderId: "order-1",
      walletId: browserWalletIdFromMnemonic(mnemonic)!,
      marketId: "condition-a-YES",
      submittedAt: 1,
      baseAsset: "sat",
      divisibility: 1_000,
    }),
  );
}

function expectNoSecretText() {
  expect(/nsec1[a-z0-9]/i.test(document.body.textContent ?? "")).toBe(false);
}

async function finishRevealAndDismiss(expectedNsec: string) {
  expect(await screen.findByRole("button", { name: /view nsec/i })).toBeInTheDocument();
  expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
  expectNoSecretText();

  fireEvent.click(screen.getByRole("button", { name: /view nsec/i }));
  expect(screen.getByRole("heading", { name: "Nostr private-key backup" })).toBeVisible();
  expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
  expectNoSecretText();

  fireEvent.click(screen.getByRole("button", { name: "Show" }));
  const revealedSecret = document.querySelector<HTMLElement>(
    "[data-testid='generated-nsec-value']",
  );
  expect(revealedSecret !== null).toBe(true);
  expect(revealedSecret?.textContent === expectedNsec).toBe(true);

  const wroteButton = [...document.querySelectorAll("button")].find(
    (button) => button.textContent?.trim() === "I wrote it down",
  );
  expect(wroteButton !== undefined).toBe(true);
  if (wroteButton) fireEvent.click(wroteButton);
  expect(document.querySelector("[data-testid='generated-nsec-value']") === null).toBe(true);
  expectNoSecretText();
  const viewButton = [...document.querySelectorAll("button")].find((button) =>
    /view nsec/i.test(button.textContent ?? ""),
  );
  expect(viewButton !== undefined).toBe(true);
  expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
}

async function rehydrateSettingsStore() {
  await act(async () => {
    await useSettingsStore.persist.rehydrate();
  });
}

async function clearMemoryAndRestorePersistedNsec(expectedNsec: string) {
  const persistedSettings = window.localStorage.getItem("bitcaster-settings");
  expect(persistedSettings !== null).toBe(true);

  useSettingsStore.setState({
    nostrSignerMode: "none",
    signerConnectionStatus: "disconnected",
    signerSource: "none",
    signerBackupState: "none",
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
    nsecSecret: null,
  });
  window.localStorage.setItem("bitcaster-settings", persistedSettings ?? "");

  await rehydrateSettingsStore();
  expect(useSettingsStore.getState().nsecSecret === expectedNsec).toBe(true);
  expect(useSettingsStore.getState().nostrSignerMode === "nsec").toBe(true);
  useSettingsStore.getState().setSignerConnectionStatus("connected");
}

describe("SettingsPage local Nostr-key backup", () => {
  let locks: ReturnType<typeof installTestLockManager>;
  beforeEach(() => {
    window.localStorage.clear();
    useToastStore.setState({ toasts: [] });
    locks = installTestLockManager();
    setActiveBrowserWalletProfile("");
    useSettingsStore.setState({
      activeCategory: "general",
      nostrSignerMode: "none",
      signerConnectionStatus: "disconnected",
      signerSource: "none",
      signerBackupState: "none",
      nostrProfile: null,
      nostrProfileFetchStatus: "idle",
      nsecSecret: null,
    });
    useWalletStore.setState({
      mnemonic: "",
      pairedPubkey: null,
      setupComplete: false,
      removed: false,
      walletBackupState: "none",
      mints: [],
      mintConnectionStatuses: {},
      recoverFromMnemonic: initialRecoverFromMnemonic,
    });
    usePendingTradesStore.setState({ byOrderId: {} });
    nostrNetwork.fetchAndStoreNostrProfile.mockClear();
    nostrNetwork.loginWithNsec.mockClear();
    nostrNetwork.rehydrateNostrSigner.mockClear();
  });

  it("cancels rehydration without removing the stored signer and still offers logout", async () => {
    useSettingsStore.setState({ nostrSignerMode: "nip07", signerConnectionStatus: "connecting" });
    const attempt = captureNostrIdentityAttempt();
    await renderSettingsPage();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(attempt.isCurrent()).toBe(false);
    expect(useSettingsStore.getState()).toMatchObject({
      nostrSignerMode: "nip07",
      signerConnectionStatus: "disconnected",
    });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Log out" })).toBeVisible();
  });

  it("sets readable light and dark text on the account removal panel", async () => {
    await setUnbackedLocalKey();
    await renderSettingsPage();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("nav.logout") }));
    const risk = await screen.findByText(i18n.t("auth.removeRisk.key"));
    expect(risk.closest(".rounded-2xl")).toHaveClass("text-slate-900", "dark:text-white");
  });

  afterEach(async () => {
    await i18n.changeLanguage("en");
    act(() => {
      useSettingsStore.setState({
        nostrSignerMode: "none",
        signerConnectionStatus: "disconnected",
        signerSource: "none",
        signerBackupState: "none",
        nostrProfile: null,
        nostrProfileFetchStatus: "idle",
        nsecSecret: null,
      });
      useWalletStore.setState({
        mnemonic: "",
        walletBackupState: "none",
        recoverFromMnemonic: initialRecoverFromMnemonic,
      });
      usePendingTradesStore.setState({ byOrderId: {} });
    });
    locks.restore();
    setActiveBrowserWalletProfile("");
    window.localStorage.clear();
  });

  it("shows the backup controls only for a locally generated key", async () => {
    useWalletStore.setState({ mints: [{ url: DEFAULT_MINT_URL }] });
    await act(async () => {
      const result = await createGeneratedNostrIdentity();
      expect(result.ok).toBe(true);
      useSettingsStore.getState().setProfile(null, "fetching");
    });
    expect(useSettingsStore.getState().signerSource).toBe("implicit-generated");
    const expectedNsec = useSettingsStore.getState().nsecSecret ?? "";

    await rehydrateSettingsStore();
    const view = await renderSettingsPage();
    await finishRevealAndDismiss(expectedNsec);
    view.unmount();

    await locks.manager.request("bitcaster-secret-writer", async () => {});
    await clearMemoryAndRestorePersistedNsec(expectedNsec);
    await renderSettingsPage();
    expect(await screen.findByRole("button", { name: /view nsec/i })).toBeInTheDocument();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    expectNoSecretText();
    expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
  });

  it.each([
    { provenance: "imported", signerSource: "user-nsec" },
    { provenance: "unknown", signerSource: "none" },
  ] as const)("hides the backup controls for $provenance keys", async ({ signerSource }) => {
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      signerConnectionStatus: "connected",
      signerSource,
      signerBackupState: "needs_backup",
      nostrProfile: null,
      nostrProfileFetchStatus: "not-found",
      nsecSecret: makeNsec(),
    });
    await renderSettingsPage();

    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view nsec/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    expectNoSecretText();
  });

  it("does not offer local-key backup when no local key exists", async () => {
    useSettingsStore.setState({
      nostrSignerMode: "nsec",
      signerConnectionStatus: "connected",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
      nostrProfile: null,
      nostrProfileFetchStatus: "not-found",
      nsecSecret: null,
    });
    await renderSettingsPage();

    expect(await screen.findByRole("heading", { name: "Settings" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view nsec/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    expectNoSecretText();
  });

  it.each([
    [
      "en",
      "Log out",
      LOGOUT_DIALOG,
      "Back up key",
      "Nostr private-key backup",
      "Show",
      "Close",
      "I wrote it down",
    ],
    [
      "ja",
      "ログアウト",
      "Nostr鍵を書き留めてください",
      "鍵をバックアップ",
      "Nostr秘密鍵をバックアップ",
      "表示",
      "閉じる",
      "書き留めました",
    ],
  ])(
    "opens written key backup before allowing logout in %s",
    async (language, logout, title, backup, warning, reveal, close, wrote) => {
      await i18n.changeLanguage(language);
      const secret = await setUnbackedLocalKey();
      render(
        <MemoryRouter initialEntries={["/settings?category=nostr"]}>
          <SettingsPage />
        </MemoryRouter>,
      );
      const openWrittenBackup = async () => {
        fireEvent.click(await screen.findByRole("button", { name: logout }));
        const dialog = await screen.findByRole("dialog", { name: title });
        expect(within(dialog).queryByRole("button", { name: logout })).toBeNull();
        fireEvent.click(within(dialog).getByRole("button", { name: backup }));
        const written = await screen.findByRole("dialog", { name: warning });
        expectNoSecretText();
        expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
        fireEvent.click(within(written).getByRole("button", { name: reveal }));
        expect(screen.getByTestId("generated-nsec-value").textContent === secret).toBe(true);
        return written;
      };
      // Close only closes the dialog. The logout guard stays.
      fireEvent.click(within(await openWrittenBackup()).getByRole("button", { name: close }));
      expect(screen.queryByRole("dialog", { name: warning })).toBeNull();
      expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
      fireEvent.click(within(await openWrittenBackup()).getByRole("button", { name: wrote }));
      expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
      fireEvent.click(screen.getByRole("button", { name: logout }));
      fireEvent.click(
        within(await screen.findByRole("dialog", { name: logout })).getByRole("button", {
          name: logout,
        }),
      );
      await act(() => until(useWalletStore, (state) => state.removed));
      expect(useSettingsStore.getState()).toMatchObject({
        nostrSignerMode: "none",
        signerSource: "none",
        signerBackupState: "none",
      });
      expect(useSettingsStore.getState().nsecSecret === null).toBe(true);
      expect(screen.queryByRole("button", { name: logout })).not.toBeInTheDocument();
    },
  );

  it("keeps a local key without a backup while an order is in progress", async () => {
    const mnemonic = bip39.generate().join(" ");
    const secret = await setUnbackedLocalKey(mnemonic);
    addPendingOrder(mnemonic);
    await renderSettingsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toBe(i18n.t("auth.unfinished")),
    );
    expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
  });

  it.each([
    { name: "an imported key", mode: "nsec", signerSource: "user-nsec", local: true },
    {
      name: "a backed-up local key",
      mode: "nsec",
      signerSource: "implicit-generated",
      local: true,
    },
    { name: "an extension signer", mode: "nip07", signerSource: "nip07", local: false },
  ] as const)("checks pending orders for $name", async ({ mode, signerSource, local }) => {
    for (const orderInProgress of [false, true]) {
      const mnemonic = bip39.generate().join(" ");
      act(() => {
        useToastStore.setState({ toasts: [] });
        usePendingTradesStore.setState({ byOrderId: {} });
        useSettingsStore.setState({
          nostrSignerMode: mode,
          signerConnectionStatus: "connected",
          signerSource,
          signerBackupState: "confirmed",
          nostrProfile: null,
          nostrProfileFetchStatus: "not-found",
          nsecSecret: local ? makeNsec() : null,
        });
      });
      await pairWallet(useSettingsStore.getState().nsecSecret, mnemonic);
      if (orderInProgress) addPendingOrder(mnemonic);
      const view = await renderSettingsPage();

      fireEvent.click(await screen.findByRole("button", { name: "Log out" }));

      if (orderInProgress) {
        await waitFor(() =>
          expect(useToastStore.getState().toasts[0]?.message).toBe(i18n.t("auth.unfinished")),
        );
        expect(useSettingsStore.getState().nostrSignerMode).toBe(mode);
        view.unmount();
        continue;
      }
      fireEvent.click(
        within(await screen.findByRole("dialog", { name: "Log out" })).getByRole("button", {
          name: "Log out",
        }),
      );
      await act(() => until(useWalletStore, (state) => state.removed));
      expect(useSettingsStore.getState()).toMatchObject({
        nostrSignerMode: "none",
        signerSource: "none",
        signerBackupState: "none",
      });
      expect(useSettingsStore.getState().nsecSecret === null).toBe(true);
      view.unmount();
    }
  });
});

describe("SettingsPage explicit wallet setup", () => {
  let locks: ReturnType<typeof installTestLockManager>;
  beforeEach(() => {
    localStorage.clear();
    locks = installTestLockManager();
    setActiveBrowserWalletProfile("");
    useSettingsStore.setState({
      activeCategory: "cashu",
      nostrSignerMode: "none",
      signerConnectionStatus: "disconnected",
      signerSource: "none",
      signerBackupState: "none",
      nsecSecret: null,
      nostrProfile: null,
      nostrProfileFetchStatus: "idle",
    });
    useWalletStore.setState({
      mnemonic: "",
      walletBackupState: "none",
      mints: [],
      mintConnectionStatuses: {},
      setupComplete: false,
      recoverFromMnemonic: initialRecoverFromMnemonic,
      ensureImplicitWallet: initialEnsureImplicitWallet,
      _addMint: vi.fn(async () => {}),
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    locks.restore();
    useWalletStore.setState({
      mnemonic: "",
      walletBackupState: "none",
      recoverFromMnemonic: initialRecoverFromMnemonic,
      ensureImplicitWallet: initialEnsureImplicitWallet,
      _addMint: initialAddMint,
    });
    useSettingsStore.setState({
      nostrSignerMode: "none",
      signerConnectionStatus: "disconnected",
      signerSource: "none",
      signerBackupState: "none",
      nsecSecret: null,
    });
    setActiveBrowserWalletProfile("");
    localStorage.clear();
  });
  function readSetup<T>(read: () => T): T {
    try {
      return read();
    } catch {
      throw new Error("Settings wallet setup query failed.");
    }
  }
  function setupElement(read: () => HTMLElement | null): HTMLElement {
    const element = readSetup(read);
    if (!element) throw new Error("Settings wallet setup element is unavailable.");
    return element;
  }
  function setupButton(name: string): HTMLElement {
    return setupElement(() => screen.queryByRole("button", { name }));
  }
  function setupDialog(): HTMLElement {
    return setupElement(() => screen.queryByRole("dialog"));
  }
  function waitForSetup(check: () => void): Promise<void> {
    return waitFor(check, {
      onTimeout: () => new Error("Settings wallet setup state did not reach the expected value."),
    });
  }
  function expectSetupClosed(): void {
    expect(readSetup(() => screen.queryByRole("dialog") === null)).toBe(true);
  }
  function openImport(words: string[]) {
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(setupButton("Import Existing Wallet"));
    fireEvent.change(
      setupElement(() => screen.queryByLabelText("Seed word 1")),
      {
        target: { value: words.join(" ") },
      },
    );
  }
  it("creates a local wallet without creating a signer", async () => {
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(setupButton("Create New Wallet"));
    await waitForSetup(() => expect(Boolean(useWalletStore.getState().mnemonic)).toBe(true));
    await waitForSetup(expectSetupClosed);
    expect(bip39.validate(useWalletStore.getState().mnemonic.split(" "))).toBe(true);
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useSettingsStore.getState().nsecSecret === null).toBe(true);
    expect(readSetup(() => screen.queryByTestId("settings-create-wallet") === null)).toBe(true);
  });
  it("imports a valid wallet and preserves the existing signer", async () => {
    const words = bip39.generate();
    const secret = makeNsec();
    storeBrowserAccount(legacySignerOnly(secret), DEFAULT_MINT_URL);
    await useSettingsStore.persist.rehydrate();
    useSettingsStore.getState().setSignerConnectionStatus("connected");
    await renderSettingsPage("cashu");
    openImport(words);
    fireEvent.click(setupButton("Restore Wallet"));
    await waitForSetup(expectSetupClosed);
    expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
    expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
    expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
    expect(useSettingsStore.getState().nostrSignerMode).toBe("nsec");
  });
  it("keeps setup available after a failed import and retries without ensuring the rejected import", async () => {
    const words = bip39.generate();
    const ensure = vi.fn(initialEnsureImplicitWallet);
    useWalletStore.setState({ ensureImplicitWallet: ensure });
    await renderSettingsPage("cashu");
    openImport(words);
    const originalSetItem = Storage.prototype.setItem;
    const write = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (key === "bitcaster-wallet") throw new Error("storage unavailable");
      return originalSetItem.call(this, key, value);
    });
    try {
      fireEvent.click(setupButton("Restore Wallet"));
      await waitForSetup(() =>
        expect(
          readSetup(() => screen.queryByText(i18n.t("auth.secretStorageUnavailable")) !== null),
        ).toBe(true),
      );
      expect(ensure).not.toHaveBeenCalled();
      expect(useWalletStore.getState().mnemonic === "").toBe(true);
      expect(readSetup(() => screen.queryByTestId("settings-create-wallet") !== null)).toBe(true);
    } finally {
      write.mockRestore();
    }
    fireEvent.click(setupButton("Restore Wallet"));
    await waitForSetup(expectSetupClosed);
    expect(ensure).toHaveBeenCalledOnce();
    expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
    expect(useSettingsStore.getState().nsecSecret === null).toBe(true);
  });
  it("cancels before an action and refuses invalid recovery phrases", async () => {
    const ensure = vi.fn(async () => {});
    const recover = vi.fn(initialRecoverFromMnemonic);
    useWalletStore.setState({ ensureImplicitWallet: ensure, recoverFromMnemonic: recover });
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(
      setupElement(() => within(setupDialog()).queryByRole("button", { name: "Close" })),
    );
    openImport(["invalid"]);
    expect(readSetup(() => (setupButton("Restore Wallet") as HTMLButtonElement).disabled)).toBe(
      true,
    );
    expect(ensure).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();
    expect(useWalletStore.getState().mnemonic === "").toBe(true);
  });
  it("starts only one wallet creation for repeated clicks", async () => {
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const ensure = vi.fn(() => pending);
    useWalletStore.setState({ ensureImplicitWallet: ensure });
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    const create = setupButton("Create New Wallet");
    try {
      fireEvent.click(create);
      fireEvent.click(create);
      expect(create).toBeDisabled();
    } finally {
      await act(async () => finish());
    }
    await waitForSetup(expectSetupClosed);
    expect(ensure).toHaveBeenCalledOnce();
  });

  it("keeps an already saved seed when pending creation is dismissed", async () => {
    let resolve!: () => void;
    const words = bip39.generate();
    useWalletStore.setState({
      ensureImplicitWallet: () => {
        useWalletStore.setState({ mnemonic: words.join(" "), walletBackupState: "needs_backup" });
        return new Promise<void>((done) => {
          resolve = done;
        });
      },
    });
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(setupButton("Create New Wallet"));
    fireEvent.click(
      setupElement(() => within(setupDialog()).queryByRole("button", { name: "Close" })),
    );
    await act(async () => {
      resolve();
    });
    expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
    expectSetupClosed();
    expect(readSetup(() => screen.queryByTestId("settings-create-wallet") === null)).toBe(true);
  });

  it("rechecks the mnemonic before acting and never replaces a newly available wallet", async () => {
    const ensure = vi.fn(async () => {});
    useWalletStore.setState({ ensureImplicitWallet: ensure });
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    act(() => useWalletStore.setState({ mnemonic: bip39.generate().join(" ") }));
    fireEvent.click(setupButton("Create New Wallet"));
    expect(ensure).not.toHaveBeenCalled();
    expectSetupClosed();
  });
  it.each(["dismiss", "unmount"])("ignores a late import after %s", async (boundary) => {
    let resolve!: (value: { valid: boolean }) => void;
    const recover = vi.fn(
      () =>
        new Promise<{ valid: boolean }>((done) => {
          resolve = done;
        }),
    );
    const ensure = vi.fn(async () => {});
    useWalletStore.setState({ recoverFromMnemonic: recover, ensureImplicitWallet: ensure });
    const view = await renderSettingsPage("cashu");
    openImport(bip39.generate());
    fireEvent.click(setupButton("Restore Wallet"));
    if (boundary === "unmount") view.unmount();
    else {
      fireEvent.click(
        setupElement(() => within(setupDialog()).queryByRole("button", { name: "Close" })),
      );
      fireEvent.click(setupButton("Create Wallet"));
    }
    await act(async () => {
      resolve({ valid: true });
    });
    expect(ensure).not.toHaveBeenCalled();
    if (boundary === "dismiss")
      expect(readSetup(() => screen.queryByRole("dialog") !== null)).toBe(true);
  });
});
