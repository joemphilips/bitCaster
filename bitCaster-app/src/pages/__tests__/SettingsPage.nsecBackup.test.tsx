import "fake-indexeddb/auto";
import { AccountDialog } from "@/components/login/LoginModal";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { BrowserRouter, MemoryRouter, useLocation } from "react-router";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
  incompleteAccounts,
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
      <AccountDialog />
    </MemoryRouter>,
  );
  // Each page has its own title.
  await screen.findByRole("heading", { level: 1 });
  return view;
}

function makeNsec(): string {
  return nip19.nsecEncode(generateSecretKey());
}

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
    const risk = await screen.findByText(i18n.t("auth.noBackupRisk"));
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
    const view = await renderSettingsPage("security");
    await finishRevealAndDismiss(expectedNsec);
    view.unmount();

    await locks.manager.request("bitcaster-secret-writer", async () => {});
    await clearMemoryAndRestorePersistedNsec(expectedNsec);
    await renderSettingsPage("security");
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
    await renderSettingsPage("security");

    expect(await screen.findByRole("heading", { name: "Security" })).toBeInTheDocument();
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
    await renderSettingsPage("security");

    expect(await screen.findByRole("heading", { name: "Security" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /view nsec/i })).not.toBeInTheDocument();
    expect(screen.queryByTestId("generated-nsec-value")).not.toBeInTheDocument();
    expectNoSecretText();
  });

  it.each([
    [
      "en",
      "Log out",
      "Back up key",
      "Nostr private-key backup",
      "Show",
      "Close",
      "I wrote it down",
      "Back",
    ],
    [
      "ja",
      "ログアウト",
      "鍵をバックアップ",
      "Nostr秘密鍵をバックアップ",
      "表示",
      "閉じる",
      "書き留めました",
      "戻る",
    ],
  ])(
    "opens written key backup before allowing logout in %s",
    async (language, logout, backup, warning, reveal, close, wrote, back) => {
      await i18n.changeLanguage(language);
      const secret = await setUnbackedLocalKey();
      render(
        <MemoryRouter initialEntries={["/settings?category=nostr"]}>
          <SettingsPage />
        </MemoryRouter>,
      );
      const openWrittenBackup = async () => {
        fireEvent.click(await screen.findByRole("button", { name: logout }));
        const dialog = await screen.findByRole("dialog", { name: logout });
        expect(within(dialog).queryByRole("button", { name: logout })).toBeNull();
        fireEvent.click(within(dialog).getByRole("button", { name: backup }));
        const written = await screen.findByRole("dialog", { name: warning });
        expectNoSecretText();
        expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
        fireEvent.click(within(written).getByRole("button", { name: reveal }));
        expect(screen.getByTestId("generated-nsec-value").textContent === secret).toBe(true);
        return written;
      };
      // The written backup is on the security page. The list has the logout again.
      const toList = () => fireEvent.click(screen.getByRole("button", { name: back }));
      // Close only closes the dialog. The logout guard stays.
      fireEvent.click(within(await openWrittenBackup()).getByRole("button", { name: close }));
      expect(screen.queryByRole("dialog", { name: warning })).toBeNull();
      expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
      toList();
      fireEvent.click(within(await openWrittenBackup()).getByRole("button", { name: wrote }));
      expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
      toList();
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

  it("backs up the key and then the recovery words from the logout dialog, each with its own confirmation", async () => {
    const secret = await setUnbackedLocalKey();
    act(() => useWalletStore.setState({ walletBackupState: "needs_backup" }));
    function Place() {
      const location = useLocation();
      return <output data-testid="place">{location.pathname + location.search}</output>;
    }
    await loadSettingsComponent();
    render(
      <MemoryRouter initialEntries={["/settings"]}>
        <SettingsPage />
        <Place />
      </MemoryRouter>,
    );

    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    const logout = await screen.findByRole("dialog", { name: "Log out" });
    fireEvent.click(within(logout).getByRole("button", { name: "Back up key and seed phrase" }));

    // The security page has the controls of both secrets. The key comes first.
    expect(screen.getByTestId("place")).toHaveTextContent(/^\/settings\?category=security$/);
    const key = await screen.findByRole("dialog", { name: "Nostr private-key backup" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    fireEvent.click(within(key).getByRole("button", { name: "Show" }));
    expect(screen.getByTestId("generated-nsec-value").textContent === secret).toBe(true);
    fireEvent.click(within(key).getByRole("button", { name: "I wrote it down" }));
    expect(useSettingsStore.getState().signerBackupState).toBe("confirmed");
    // The key confirmation says nothing about the recovery words.
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");

    const seed = await screen.findByRole("dialog", { name: "Wallet seed phrase backup" });
    expect(screen.getAllByRole("dialog")).toHaveLength(1);
    expect(within(seed).getByRole("button", { name: "I wrote it down" })).toBeDisabled();
    fireEvent.click(within(seed).getByRole("button", { name: "Show" }));
    fireEvent.click(within(seed).getByRole("button", { name: "I wrote it down" }));
    expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("does not open the recovery words when the key dialog closes without a confirmation", async () => {
    await setUnbackedLocalKey();
    act(() => useWalletStore.setState({ walletBackupState: "needs_backup" }));
    await renderSettingsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    const logout = await screen.findByRole("dialog", { name: "Log out" });
    fireEvent.click(within(logout).getByRole("button", { name: "Back up key and seed phrase" }));
    const key = await screen.findByRole("dialog", { name: "Nostr private-key backup" });
    fireEvent.click(within(key).getByRole("button", { name: "Close" }));

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
    // Both controls are on the page, so the person can still open each one.
    expect(screen.getByRole("button", { name: "View nsec" })).toBeVisible();
    expect(screen.getByRole("button", { name: "View Seed Phrase" })).toBeVisible();
  });

  it("opens only the recovery words when the key has its backup", async () => {
    await setUnbackedLocalKey();
    act(() => {
      useSettingsStore.setState({ signerBackupState: "confirmed" });
      useWalletStore.setState({ walletBackupState: "needs_backup" });
    });
    await renderSettingsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    const logout = await screen.findByRole("dialog", { name: "Log out" });
    fireEvent.click(within(logout).getByRole("button", { name: "Back up seed phrase" }));

    expect(await screen.findByRole("dialog", { name: "Wallet seed phrase backup" })).toBeVisible();
    expect(screen.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
  });

  it("goes back from a directly opened page to its parent, the list and My page, without a loop", async () => {
    window.history.replaceState(null, "", "/settings?category=passkeys");
    const entries = window.history.length;
    await loadSettingsComponent();
    render(
      <BrowserRouter>
        <SettingsPage />
      </BrowserRouter>,
    );
    try {
      for (const [title, parent] of [
        ["Passkeys", "/settings?category=security"],
        ["Security", "/settings"],
        ["Settings", "/portfolio"],
      ]) {
        expect(await screen.findByRole("heading", { level: 1, name: title })).toBeVisible();
        fireEvent.click(screen.getByRole("button", { name: "Back" }));
        expect(window.location.pathname + window.location.search).toBe(parent);
        // The parent took the place of the page, so the way back of the browser
        // leaves the app. It cannot return to the page and start a loop.
        expect(window.history.length).toBe(entries);
        expect(window.history.state.idx).toBe(0);
      }
    } finally {
      window.history.replaceState(null, "", "/");
    }
  });

  it("returns the focus to the Log out row of the list when the logout dialog closes", async () => {
    await setUnbackedLocalKey();
    render(
      <MemoryRouter initialEntries={["/settings"]}>
        <SettingsPage />
      </MemoryRouter>,
    );
    const row = await screen.findByRole("button", { name: "Log out" });
    fireEvent.click(row);
    const dialog = await screen.findByRole("dialog", { name: "Log out" });
    await within(dialog).findByRole("button", { name: "Back up key" });
    expect(row).not.toHaveFocus();
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(row).toHaveFocus();
  });

  it("keeps a local key without a backup until the user accepts the risks", async () => {
    const mnemonic = bip39.generate().join(" ");
    const secret = await setUnbackedLocalKey(mnemonic);
    addPendingOrder(mnemonic);
    await renderSettingsPage();

    fireEvent.click(await screen.findByRole("button", { name: "Log out" }));
    expect(await screen.findByText(i18n.t("auth.pendingWork"))).toBeVisible();
    expect(screen.getByRole("button", { name: i18n.t("auth.dangerousLogout") })).toBeEnabled();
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
        expect(
          await screen.findByRole("button", { name: i18n.t("auth.logoutAnyway") }),
        ).toBeEnabled();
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
  const secret = makeNsec();
  beforeEach(async () => {
    localStorage.clear();
    locks = installTestLockManager();
    setActiveBrowserWalletProfile("");
    useSettingsStore.setState({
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
      _addMint: vi.fn(async () => {}),
    });
    storeBrowserAccount(legacySignerOnly(secret), DEFAULT_MINT_URL);
    await useWalletStore.persist.rehydrate();
    await useSettingsStore.persist.rehydrate();
    useLoginDialogStore.getState().closeLogin();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    locks.restore();
    useWalletStore.setState({
      mnemonic: "",
      walletBackupState: "none",
      recoverFromMnemonic: initialRecoverFromMnemonic,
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
    fireEvent.click(setupButton("Restore Wallet"));
    fireEvent.change(
      setupElement(() => screen.queryByLabelText("Seed word 1")),
      {
        target: { value: words.join(" ") },
      },
    );
  }
  it.each(incompleteAccounts)("opens %s from Settings", async (label, device) => {
    await renderSettingsPage(device.mnemonic ? "nostr" : "cashu");
    storeBrowserAccount(device);
    fireEvent.click(setupButton(device.mnemonic ? "Log in" : "Create Wallet"));
    expect(screen.getByText(label)).toBeVisible();
  });
  it("creates a local wallet for a legacy signer", async () => {
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(setupButton("Create New Wallet"));
    await waitForSetup(() => expect(Boolean(useWalletStore.getState().mnemonic)).toBe(true));
    await waitForSetup(expectSetupClosed);
    expect(bip39.validate(useWalletStore.getState().mnemonic.split(" "))).toBe(true);
    expect(useSettingsStore.getState().nostrSignerMode).toBe("nsec");
    expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
    expect(readSetup(() => screen.queryByTestId("settings-create-wallet") === null)).toBe(true);
  });
  it("imports a valid wallet and preserves the existing signer", async () => {
    const words = bip39.generate();
    await renderSettingsPage("cashu");
    openImport(words);
    fireEvent.click(setupButton("Restore Wallet"));
    await waitForSetup(expectSetupClosed);
    expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
    expect(useWalletStore.getState().walletBackupState).toBe("confirmed");
    expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
    expect(useSettingsStore.getState().nostrSignerMode).toBe("nsec");
  });
  it("keeps setup available after a failed import and retries on request", async () => {
    const words = bip39.generate();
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
      expect(useWalletStore.getState().mnemonic === "").toBe(true);
      expect(readSetup(() => screen.queryByTestId("settings-create-wallet") !== null)).toBe(true);
    } finally {
      write.mockRestore();
    }
    fireEvent.click(setupButton("Restore Wallet"));
    await waitForSetup(expectSetupClosed);
    expect(useWalletStore.getState().mnemonic === words.join(" ")).toBe(true);
    expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
  });
  it("cancels before an action and refuses invalid recovery phrases", async () => {
    const recover = vi.fn(initialRecoverFromMnemonic);
    useWalletStore.setState({ recoverFromMnemonic: recover });
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    fireEvent.click(
      setupElement(() => within(setupDialog()).queryByRole("button", { name: "Close" })),
    );
    openImport(["invalid"]);
    expect(readSetup(() => (setupButton("Restore Wallet") as HTMLButtonElement).disabled)).toBe(
      true,
    );
    expect(recover).not.toHaveBeenCalled();
    expect(useWalletStore.getState().mnemonic === "").toBe(true);
  });
  it("starts only one wallet creation for repeated clicks", async () => {
    const generate = vi.spyOn(useWalletStore.getState(), "generateMnemonic");
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    const create = setupButton("Create New Wallet");
    fireEvent.click(create);
    fireEvent.click(create);
    expect(create).toBeDisabled();
    await waitForSetup(expectSetupClosed);
    expect(generate).toHaveBeenCalledOnce();
  });

  it("rechecks the mnemonic before acting and never replaces a newly available wallet", async () => {
    await renderSettingsPage("cashu");
    fireEvent.click(setupButton("Create Wallet"));
    act(() => useWalletStore.setState({ mnemonic: bip39.generate().join(" ") }));
    fireEvent.click(setupButton("Create New Wallet"));
    await screen.findByText(i18n.t("auth.secretsChanged"));
  });
});
