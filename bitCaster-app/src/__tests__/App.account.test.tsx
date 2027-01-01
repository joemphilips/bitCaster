import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { nip19 } from "nostr-tools";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { SECRET_WRITER_LOCK_NAME } from "@/lib/secretWriterLock";
import { registerBrowserRecoveryIndex } from "@/lib/browserRecoveryIndex";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import { readPasskeyRecord } from "@/lib/browserPasskeyRecord";
import { startPasskeyEnrollment } from "@/lib/browserPasskeyVault";
import { createPasskeyTestBench, NSEC, setDevice } from "@/test/passkeyRestoreFixture";
import { guardStoredNostrIdentity } from "@/lib/identityOps";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { useLoginDialogStore } from "@/stores/loginDialog";
import { useSettingsStore, type NostrIdentityState } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import { useToastStore } from "@/stores/toast";
import {
  legacySignerOnly,
  incompleteAccounts,
  publicKeyOf,
  registerEmptyIndex,
  storeBrowserAccount,
  storeState,
  until,
} from "@/test/secretWriterTabs";
import { installTestLockManager } from "@/test/webLocks";
import { AccountDialog } from "@/components/login/LoginModal";
import { ShellRoutes } from "../App";

const passkeys = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/lib/browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => passkeys.runtime }));

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

vi.mock("@/components/shell", async () => {
  const actual = await vi.importActual<typeof import("@/components/shell")>("@/components/shell");
  return { ...actual, DurableWalletErrors: () => null };
});
vi.mock("@/components/shell/NotificationBell", () => ({ NotificationBell: () => null }));
vi.mock("@/components/shell/SettlementProgress", () => ({ SettlementProgress: () => null }));
vi.mock("@/pages/MarketsPage", () => ({ MarketsPage: () => <div>Markets page</div> }));
vi.mock("@/pages/MarketDetailPage", () => ({ MarketDetailPage: () => null }));
vi.mock("@/pages/MyPage", () => ({
  MyPage: () => null,
  UserRoute: () => <div>{useLocation().pathname}</div>,
}));
vi.mock("@/pages/CreatorPage", () => ({ CreatorPage: () => null }));
vi.mock("@/pages/MintDetailPage", () => ({ MintDetailPage: () => null }));
vi.mock("@/pages/SettingsPage", () => ({
  SettingsPage: () => {
    const location = useLocation();
    return (
      <>
        <div data-testid="settings-route">{location.pathname + location.search}</div>
        <output data-testid="settings-request">{JSON.stringify(location.state)}</output>
      </>
    );
  },
}));
// Mock only relay and extension I/O. The identity operations stay real.
const nostrNetwork = vi.hoisted(() => ({
  fetchAndStoreNostrProfile: vi.fn(async () => {}),
  loginWithNsecOrNcryptsec: vi.fn(
    async (
      nsec: string,
      _passphrase?: string,
      options?: import("@/lib/nostr").NostrLoginOptions,
    ) => {
      options?.attempt?.requireCurrent();
      options?.onCommit?.(nsec, publicKeyOf(nsec));
      return { nsec };
    },
  ),
}));
vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  return {
    ...actual,
    fetchAndStoreNostrProfile: nostrNetwork.fetchAndStoreNostrProfile,
    loginWithNsecOrNcryptsec: nostrNetwork.loginWithNsecOrNcryptsec,
  };
});
vi.mock("@/stores/wallet", async () => {
  const actual = await vi.importActual<typeof import("@/stores/wallet")>("@/stores/wallet");
  return { ...actual, useBalance: () => 0 };
});

const WALLET_MNEMONIC =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const LOGGED_OUT: NostrIdentityState = {
  nostrSignerMode: "none",
  signerSource: "none",
  signerBackupState: "none",
  nsecSecret: null,
};

const DIALOG = "Log out";
const UNBACKED_KEY_TEXT = "This deletes the local Nostr key.";

async function setAccount(identity: NostrIdentityState) {
  await setDevice({ nsec: identity.nsecSecret, mode: identity.nostrSignerMode });
  await registerEmptyIndex();
  setIdentity(identity);
}

function setLegacySignerOnly(identity: NostrIdentityState) {
  storeBrowserAccount(legacySignerOnly(identity.nsecSecret));
  setIdentity(identity);
}

function setIdentity(identity: NostrIdentityState) {
  storeState("bitcaster-settings", { ...identity });
  useSettingsStore.setState({
    ...identity,
    signerPublicKey: identity.nsecSecret
      ? publicKeyOf(identity.nsecSecret)
      : useWalletStore.getState().pairedPubkey,
    signerConnectionStatus: identity.nostrSignerMode === "none" ? "disconnected" : "connected",
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
  });
}

// Compare the key by identity, so a failure message does not print it.
function expectIdentity(expected: NostrIdentityState) {
  const state = useSettingsStore.getState();
  expect({
    nostrSignerMode: state.nostrSignerMode,
    signerSource: state.signerSource,
    signerBackupState: state.signerBackupState,
  }).toEqual({
    nostrSignerMode: expected.nostrSignerMode,
    signerSource: expected.signerSource,
    signerBackupState: expected.signerBackupState,
  });
  expect(state.nsecSecret === expected.nsecSecret).toBe(true);
}

function shell(nostrIdentityRestored: boolean, initialEntry = "/markets") {
  return (
    <MemoryRouter initialEntries={[initialEntry]}>
      <AccountDialog />
      <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored={nostrIdentityRestored} />
    </MemoryRouter>
  );
}

async function registerIndex(wait?: () => Promise<void>) {
  // Tests share the module across redirects. A prior logout closed and deleted this database.
  const { db } = await import("@/stores/proof-db");
  await db.open();
  return registerBrowserRecoveryIndex(activeBrowserWalletScopeId()!, {
    subscribe: () => () => {},
    checkRemovalIndex: async () => {
      await wait?.();
      return { kind: "acknowledged", listed: [] };
    },
  } as never);
}

function Place() {
  const location = useLocation();
  return <output data-testid="place">{location.pathname + location.search}</output>;
}

function renderShell(initialEntry = "/markets") {
  return render(shell(true, initialEntry));
}

// The menu is the desktop one. A phone has no menu: its account actions are in the settings list.
function menuControl(): HTMLElement {
  return screen.getByTestId("user-menu-name").closest("button")!;
}

function openMenu() {
  fireEvent.click(menuControl());
}

function clickAccountItem(name: "Log in" | "Reconnect" | "Log out") {
  openMenu();
  fireEvent.click(screen.getByRole("button", { name }));
}

const unbackedLocalKey = (): NostrIdentityState => ({
  nostrSignerMode: "nsec",
  signerSource: "implicit-generated",
  signerBackupState: "needs_backup",
  nsecSecret: nip19.nsecEncode(generateSecretKey()),
});

const BACKED_UP_IDENTITIES: [string, () => NostrIdentityState][] = [
  [
    "an extension signer",
    () => ({
      nostrSignerMode: "nip07",
      signerSource: "nip07",
      signerBackupState: "confirmed",
      nsecSecret: null,
    }),
  ],
  [
    "an imported private key",
    () => ({
      nostrSignerMode: "nsec",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    }),
  ],
  [
    "a backed-up local key",
    () => ({
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "confirmed",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    }),
  ],
];

// The settlement lifecycle keeps a submitted order here until it is terminal.
function addPendingOrder() {
  act(() =>
    usePendingTradesStore.getState().add({
      orderId: "order-1",
      walletId: browserWalletIdFromMnemonic(WALLET_MNEMONIC)!,
      marketId: "condition-a-YES",
      submittedAt: 1,
      baseAsset: "sat",
      divisibility: 1_000,
    }),
  );
}

// A logout writes under the secret writer lock, so it completes after the click.
async function loggedOut() {
  const dialog = await screen.findByRole("dialog", { name: "Log out" });
  fireEvent.click(within(dialog).getByRole("button", { name: "Log out" }));
  await act(() => until(useWalletStore, (state) => state.removed));
}

let locks: ReturnType<typeof installTestLockManager>;

beforeEach(async () => {
  window.localStorage.clear();
  locks = installTestLockManager();
  await i18n.changeLanguage("en");
  setIdentity(LOGGED_OUT);
  useToastStore.setState({ toasts: [] });
  usePendingTradesStore.setState({ byOrderId: {} });
});

afterEach(() => {
  cleanup();
  locks.restore();
  passkeys.runtime = null;
  act(() => {
    setIdentity(LOGGED_OUT);
    useWalletStore.setState({
      mnemonic: "",
      pairedPubkey: null,
      setupComplete: false,
      removed: false,
      walletBackupState: "none",
    });
    usePendingTradesStore.setState({ byOrderId: {} });
    useSettingsStore.setState({ activeCategory: "general" });
    useLoginDialogStore.setState({ isOpen: false });
  });
  window.localStorage.clear();
});

describe("ShellRoutes account item", () => {
  it.each(incompleteAccounts)("opens %s from the header", async (label, device) => {
    await setDevice(device);
    renderShell();
    clickAccountItem(label === "Reconnect" ? label : "Log in");
    expect(within(screen.getByRole("dialog")).getByText(label)).toBeVisible();
  });

  it("logs in through the login dialog and logs out again", async () => {
    await setDevice({ mode: "none", mnemonic: "" });
    nostrNetwork.fetchAndStoreNostrProfile.mockImplementationOnce(async () => {
      useSettingsStore.getState().setProfile(
        {
          pubkey: publicKeyOf(NSEC),
          displayName: "Alice",
          avatar: "",
          nip05: "",
          nip05verified: false,
          bio: "",
        },
        "found",
      );
    });
    renderShell();

    clickAccountItem("Log in");

    fireEvent.click(screen.getByText("Continue with Nostr"));
    expect(screen.getByText("Markets page")).toBeInTheDocument();
    const step = screen.getByRole("dialog", { name: "Log in with Nostr" });
    const nsec = NSEC;
    fireEvent.change(within(step).getByLabelText("Secret key"), { target: { value: nsec } });
    fireEvent.click(within(step).getByRole("button", { name: "Log in with secret key" }));

    fireEvent.click(await screen.findByText("Restore Wallet"));
    fireEvent.change(screen.getByLabelText("Seed word 1"), { target: { value: WALLET_MNEMONIC } });
    fireEvent.click(screen.getByText("Restore Wallet"));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await registerEmptyIndex();
    expectIdentity({
      nostrSignerMode: "nsec",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
      nsecSecret: nsec,
    });
    expect(screen.getByTestId("user-menu-name")).toHaveTextContent("Alice");
    openMenu();
    expect(screen.queryByText("No wallet yet")).toBeNull();
    expect(screen.getAllByText("Manage markets")).toHaveLength(1);
    // The header picture, the menu and the phone bar each open My page. No item is named Portfolio.
    expect(screen.getAllByRole("button", { name: "My page" })).toHaveLength(3);
    expect(screen.queryByRole("button", { name: "Portfolio" })).toBeNull();
    expect(
      screen.getAllByRole("img", { name: "Alice" })[0]?.closest("button"),
    ).toHaveAccessibleName("My page");
    fireEvent.click(screen.getByRole("button", { name: "Log out" }));

    await loggedOut();
    expectIdentity(LOGGED_OUT);
    expect(screen.getByTestId("user-menu-name")).toHaveTextContent("Anon");
    openMenu();
    expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
  });

  it.each(BACKED_UP_IDENTITIES)(
    "confirms logout of %s when the browser has no wallet",
    async (_name, make) => {
      setLegacySignerOnly(make());
      renderShell();

      clickAccountItem("Log out");

      const dialog = await screen.findByRole("dialog", { name: "Log out" });
      if (useSettingsStore.getState().nostrSignerMode === "nip07")
        expect(dialog).toHaveTextContent(i18n.t("auth.removeAccount"));
      await loggedOut();
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expectIdentity(LOGGED_OUT);
      expect(useWalletStore.getState().mnemonic).toBe("");
      // The menu now offers log in.
      openMenu();
      expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
    },
  );

  it("offers backup and deletes the unbacked key only after the dangerous click", async () => {
    const identity = unbackedLocalKey();
    await setAccount(identity);
    renderShell();

    clickAccountItem("Log out");
    const dialog = await screen.findByRole("dialog", { name: DIALOG });
    expect(dialog).toHaveTextContent(i18n.t("auth.removeBoth"));
    expect(dialog).toHaveTextContent(i18n.t("auth.noBackupRisk"));
    expectIdentity(identity);

    // Close keeps the key.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expectIdentity(identity);

    // Back up opens the security page, which has the written backup, and keeps the key.
    clickAccountItem("Log out");
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: DIALOG })).getByRole("button", {
        name: "Back up key",
      }),
    );
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("settings-route")).toHaveTextContent(
      /^\/settings\?category=security$/,
    );
    expect(screen.getByTestId("settings-request")).toHaveTextContent(
      '{"openKeyBackup":true,"openSeedBackup":false}',
    );
    expectIdentity(identity);

    clickAccountItem("Log out");
    const blocked = await screen.findByRole("dialog", { name: DIALOG });
    expect(within(blocked).queryByRole("button", { name: "Log out" })).toBeNull();
    expectIdentity(identity);
    fireEvent.click(
      within(blocked).getByRole("button", { name: "Log out without a backup (dangerous)" }),
    );
    await act(() => until(useWalletStore, (state) => state.removed));
    expectIdentity(LOGGED_OUT);
  });

  it.each(BACKED_UP_IDENTITIES)(
    "warns about an order in progress, then logs out %s",
    async (_name, make) => {
      await setAccount(make());
      addPendingOrder();
      renderShell();

      clickAccountItem("Log out");

      expect(screen.getByText("Checking logout…")).toHaveAttribute("role", "status");
      expect(screen.getByText("Checking logout…").parentElement).toHaveClass("dark:bg-slate-800");
      const confirm = await screen.findByRole("button", { name: i18n.t("auth.logoutAnyway") });
      expect(screen.getByText(i18n.t("auth.pendingWork"))).toBeVisible();
      expect(useSettingsStore.getState().nostrSignerMode).not.toBe("none");
      expect(Object.keys(usePendingTradesStore.getState().byOrderId)).toEqual(["order-1"]);
      fireEvent.click(confirm);
      await act(() => until(useWalletStore, (state) => state.removed));
      expectIdentity(LOGGED_OUT);
    },
  );

  it("shows the order and the missing backup in one dialog", async () => {
    const identity = unbackedLocalKey();
    await setAccount(identity);
    addPendingOrder();
    renderShell();
    clickAccountItem("Log out");
    const dialog = await screen.findByRole("dialog", { name: DIALOG });
    expect(dialog).toHaveTextContent(i18n.t("auth.pendingWork"));
    expect(
      within(dialog).getByRole("button", { name: i18n.t("auth.dangerousLogout") }),
    ).toBeEnabled();
    expectIdentity(identity);
  });
});

describe("ShellRoutes account state", () => {
  const extensionSigner: NostrIdentityState = {
    nostrSignerMode: "nip07",
    signerSource: "nip07",
    signerBackupState: "confirmed",
    nsecSecret: null,
  };

  it.each([
    ["disconnected", true],
    ["connecting", false],
    ["connected", false],
  ] as const)("always offers logout with a %s signer", async (status, reconnect) => {
    await setAccount(extensionSigner);
    useSettingsStore.setState({ signerConnectionStatus: status });
    renderShell();

    openMenu();

    expect(screen.getByRole("button", { name: "Log out" })).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Reconnect" })).toHaveLength(reconnect ? 1 : 0);
    expect(screen.queryByRole("button", { name: "Log in" })).not.toBeInTheDocument();
  });

  it("opens the login dialog for a stored identity that did not reconnect", async () => {
    // An extension that is missing after a reload leaves its stored identity disconnected.
    await setAccount(extensionSigner);
    useSettingsStore.setState({ signerConnectionStatus: "disconnected" });
    renderShell();

    clickAccountItem("Reconnect");

    expect(screen.getByRole("dialog", { name: "Reconnect" })).toBeInTheDocument();
    expectIdentity(extensionSigner);
  });

  it.each([
    ["Back up key", "confirmed", '{"openKeyBackup":true,"openSeedBackup":false}'],
    ["Back up key and seed phrase", "needs_backup", '{"openKeyBackup":true,"openSeedBackup":true}'],
  ] as const)(
    "asks the security page for the written backups of %s, also from another settings page",
    async (action, walletBackupState, request) => {
      await setAccount(unbackedLocalKey());
      useWalletStore.setState({ walletBackupState });
      const stop = await registerIndex();
      try {
        renderShell("/settings?category=nostr");

        clickAccountItem("Log out");
        fireEvent.click(
          within(await screen.findByRole("dialog", { name: DIALOG })).getByRole("button", {
            name: action,
          }),
        );

        expect(screen.getByTestId("settings-route")).toHaveTextContent(
          /^\/settings\?category=security$/,
        );
        expect(screen.getByTestId("settings-request")).toHaveTextContent(request);
      } finally {
        stop();
      }
    },
  );

  it("returns focus to the menu control after the dialog closes", async () => {
    await setAccount(unbackedLocalKey());
    renderShell();
    const control = menuControl();

    for (const action of ["Close", "Back up key"] as const) {
      control.blur();
      clickAccountItem("Log out");
      fireEvent.click(
        within(await screen.findByRole("dialog", { name: DIALOG })).getByRole("button", {
          name: action,
        }),
      );
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(document.activeElement).toBe(control);
    }
  });

  it("announces the text of each dialog variant", async () => {
    setLegacySignerOnly(unbackedLocalKey());
    renderShell();

    clickAccountItem("Log out");
    const dialog = await screen.findByRole("dialog", {
      name: DIALOG,
      description: UNBACKED_KEY_TEXT,
    });
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
  });
});

describe("ShellRoutes startup restore", () => {
  const storedKey: NostrIdentityState = {
    nostrSignerMode: "nsec",
    signerSource: "user-nsec",
    signerBackupState: "confirmed",
    nsecSecret: nip19.nsecEncode(generateSecretKey()),
  };

  function expectAccountItem(name: "Reconnect" | "Log out") {
    openMenu();
    // The account stays in this browser, so log out always shows.
    expect(screen.getByRole("button", { name: "Log out" })).toBeInTheDocument();
    expect(screen.queryAllByRole("button", { name: "Reconnect" })).toHaveLength(
      name === "Reconnect" ? 1 : 0,
    );
    // Close the menu again without an account action.
    fireEvent.click(menuControl());
  }

  function setStatus(status: "disconnected" | "connecting" | "connected") {
    act(() => useSettingsStore.setState({ signerConnectionStatus: status }));
  }

  // A reload starts with a disconnected status until the restore runs.
  function startRestore(identity: NostrIdentityState) {
    setIdentity(identity);
    useSettingsStore.setState({ signerConnectionStatus: "disconnected" });
    return render(shell(false));
  }

  it("shows log in during the restore when no identity is stored", () => {
    startRestore(LOGGED_OUT);

    openMenu();
    expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Log out|Reconnect/ })).toBeNull();
  });

  it("offers Reconnect only after a failed restore completes", async () => {
    await setDevice({ nsec: storedKey.nsecSecret });
    const view = startRestore(storedKey);
    expectAccountItem("Log out");
    setStatus("connecting");
    expectAccountItem("Log out");
    // The status settles first. The restore is not complete yet.
    setStatus("disconnected");
    expectAccountItem("Log out");

    view.rerender(shell(true));
    expectAccountItem("Reconnect");
  });

  it("follows the status after the completion signal comes first", async () => {
    await setDevice({ nsec: storedKey.nsecSecret });
    const view = startRestore(storedKey);
    setStatus("connecting");

    view.rerender(shell(true));
    expectAccountItem("Log out");
    setStatus("connected");
    expectAccountItem("Log out");
    setStatus("disconnected");
    expectAccountItem("Reconnect");
  });
});

describe.each([
  [
    "en",
    "Log out",
    "Finish your passkey backup",
    "Save backup",
    "Cancel setup",
    "Finish or cancel setup before logging out.",
    "Back up key",
  ],
  [
    "ja",
    "ログアウト",
    "パスキーバックアップを完了してください",
    "バックアップを保存",
    "設定を中止",
    "ログアウトするには設定を完了または中止してください。",
    "鍵をバックアップ",
  ],
])("unfinished setup at logout in %s", (language, logout, title, save, cancel, wallet, backup) => {
  function requestLogout() {
    openMenu();
    fireEvent.click(screen.getByRole("button", { name: logout }));
  }

  it.each(["finish", "cancel", "nip07"])(
    "keeps the identity until explicit resolution (%s)",
    async (path) => {
      await i18n.changeLanguage(language);
      const extension = path === "nip07";
      const bench = createPasskeyTestBench((runtime) => {
        passkeys.runtime = runtime;
      });
      const { fake } = bench.useProvider();
      await setDevice({
        mode: extension ? "nip07" : "nsec",
        nsec: extension ? null : NSEC,
        mnemonic: WALLET_MNEMONIC,
      });
      const identity = extension
        ? BACKED_UP_IDENTITIES[0][1]()
        : { ...unbackedLocalKey(), nsecSecret: NSEC };
      setIdentity(identity);
      if (extension)
        useSettingsStore.getState().confirmNostrIdentity(useWalletStore.getState().pairedPubkey!);
      if (path === "cancel") useWalletStore.setState({ walletBackupState: "needs_backup" });
      await startPasskeyEnrollment();
      const stop = await registerIndex();
      renderShell();
      requestLogout();
      const dialog = await screen.findByRole("dialog", { name: title });
      expect(dialog).toHaveTextContent(wallet);
      expect(within(dialog).queryByRole("button", { name: /dangerous|危険/ })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: logout })).toBeNull();
      expect(within(dialog).queryByRole("button", { name: backup })).toBeNull();
      expectIdentity(identity);
      fireEvent(dialog, new Event("cancel", { cancelable: true }));
      expect(readPasskeyRecord().pending).not.toBeNull();
      requestLogout();
      const again = await screen.findByRole("dialog", { name: title });
      fireEvent.click(
        within(again).getByRole("button", { name: path === "cancel" ? cancel : save }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expectIdentity(identity);
      expect(readPasskeyRecord().pending).toBeNull();
      expect(fake.credentials.get).toHaveBeenCalledTimes(path === "cancel" ? 0 : 1);
      if (extension) expect(readPasskeyRecord().passkeys).toMatchObject([{ hasNsec: false }]);
      expect(useWalletStore.getState().mnemonic).toBe(WALLET_MNEMONIC);
      try {
        requestLogout();
        const confirm = path === "cancel" ? i18n.t("auth.dangerousLogout") : logout;
        const ready = await screen.findByRole("dialog", { name: logout });
        if (path === "cancel") {
          const name =
            language === "en" ? "Back up key and seed phrase" : "鍵とシードフレーズをバックアップ";
          expect(within(ready).getByRole("button", { name })).toBeVisible();
        }
        const action = within(ready).getByRole("button", { name: confirm });
        fireEvent.click(action);
        expect(action).toBeDisabled();
        expect(action.querySelector(".animate-spin")).toBeInTheDocument();
        await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
        expectIdentity(LOGGED_OUT);
        expect(useWalletStore.getState().mnemonic).toBe("");
      } finally {
        stop();
      }
    },
  );
});

describe("ShellRoutes logout persistence", () => {
  it("refuses consent for a different account", async () => {
    await setAccount(unbackedLocalKey());
    renderShell();
    clickAccountItem("Log out");
    const dialog = await screen.findByRole("dialog", { name: DIALOG });
    const replacement = unbackedLocalKey();
    await act(() => setAccount(replacement));
    fireEvent.click(within(dialog).getByText(i18n.t("auth.dangerousLogout")));
    await waitFor(() =>
      expect(useToastStore.getState().toasts[0]?.message).toBe(i18n.t("auth.secretsChanged")),
    );
    expectIdentity(replacement);
  });

  it("cancels a pending check and ignores the late index result", async ({ onTestFinished }) => {
    await setDevice({ nsec: NSEC, mnemonic: WALLET_MNEMONIC });
    useSettingsStore.getState().confirmNostrIdentity(useWalletStore.getState().pairedPubkey!);
    let started!: () => void;
    let release!: () => void;
    const checking = new Promise<void>((resolve) => (started = resolve));
    const pending = new Promise<void>((resolve) => (release = resolve));
    onTestFinished(
      await registerIndex(() => {
        started();
        return pending;
      }),
    );
    renderShell();
    clickAccountItem("Log out");
    await checking;
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).toBeNull();
    await navigator.locks.request(SECRET_WRITER_LOCK_NAME, () => {});
    await act(async () => release());
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(useToastStore.getState().toasts).toHaveLength(0);
    expect(useSettingsStore.getState().nsecSecret === NSEC).toBe(true);
    expect(useWalletStore.getState().mnemonic === WALLET_MNEMONIC).toBe(true);
  });

  it("checks the seed separately and clears the wallet only after dangerous consent", async () => {
    await setDevice({ nsec: NSEC, mnemonic: WALLET_MNEMONIC });
    useSettingsStore.getState().confirmNostrIdentity(useWalletStore.getState().pairedPubkey!);
    useWalletStore.setState({ walletBackupState: "needs_backup" });
    const { db } = await import("@/stores/proof-db");
    const stop = await registerIndex();
    try {
      renderShell();
      clickAccountItem("Log out");
      const dialog = await screen.findByRole("dialog", { name: "Log out" });
      expect(within(dialog).getByRole("button", { name: "Back up seed phrase" })).toBeVisible();
      expect(dialog).toHaveTextContent(i18n.t("auth.noBackupRisk"));
      expect(useSettingsStore.getState().nsecSecret === NSEC).toBe(true);
      expect(useWalletStore.getState().mnemonic === WALLET_MNEMONIC).toBe(true);
      const wallet = expect.objectContaining({ name: db.name });
      expect(await indexedDB.databases()).toContainEqual(wallet);
      fireEvent.click(
        within(dialog).getByRole("button", { name: "Log out without a backup (dangerous)" }),
      );
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
      expectIdentity(LOGGED_OUT);
      expect(useWalletStore.getState()).toMatchObject({ mnemonic: "", pairedPubkey: null });
      expect(await indexedDB.databases()).not.toContainEqual(wallet);
    } finally {
      stop();
    }
  });

  it("keeps the logout after the settings store reloads from storage", async () => {
    await setAccount({
      nostrSignerMode: "nsec",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    });
    renderShell();

    clickAccountItem("Log out");
    await loggedOut();
    const persisted = window.localStorage.getItem("bitcaster-settings");
    expect(persisted).not.toBeNull();

    // Model a reload: replace the memory state, then read the stored state.
    // The connection status is runtime state, and a reload starts disconnected.
    act(() => {
      setIdentity(unbackedLocalKey());
      useSettingsStore.setState({ signerConnectionStatus: "disconnected" });
    });
    window.localStorage.setItem("bitcaster-settings", persisted ?? "");
    await act(async () => {
      await useSettingsStore.persist.rehydrate();
    });

    expectIdentity(LOGGED_OUT);
    openMenu();
    expect(screen.getByRole("button", { name: "Log in" })).toBeInTheDocument();
  });
});

describe("ShellRoutes account item in Japanese", () => {
  it("opens My page from the menu", async () => {
    await i18n.changeLanguage("ja");
    setLegacySignerOnly(unbackedLocalKey());
    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
        <Place />
      </MemoryRouter>,
    );
    openMenu();
    expect(screen.getAllByText("マーケット管理")).toHaveLength(1);
    expect(screen.getAllByText("ウォレット未作成")).toHaveLength(1);
    // The first is the header picture, the second the menu item.
    fireEvent.click(screen.getAllByRole("button", { name: "マイページ" })[1]!);
    expect(screen.getByTestId("place")).toHaveTextContent("/portfolio");
    // The menu closed.
    expect(screen.queryByText("マーケット管理")).toBeNull();
  });

  it("names the confirmation and its actions in Japanese", async () => {
    await i18n.changeLanguage("ja");
    setLegacySignerOnly(unbackedLocalKey());
    renderShell();

    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "ログアウト" }));

    const dialog = await screen.findByRole("dialog", { name: "ログアウト" });
    expect(within(dialog).getByRole("button", { name: "鍵をバックアップ" })).toBeInTheDocument();
    expect(within(dialog).queryByRole("button", { name: "ログアウト" })).toBeNull();
    expect(dialog).toHaveTextContent("このブラウザーの Nostr 秘密鍵を削除します。");
  });

  it("states the orders in progress in Japanese", async () => {
    await i18n.changeLanguage("ja");
    await setAccount(unbackedLocalKey());
    addPendingOrder();
    renderShell();

    openMenu();
    fireEvent.click(screen.getByRole("button", { name: "ログアウト" }));

    expect(
      await screen.findByText("処理中の注文や入出金の資金を失うおそれがあります。"),
    ).toBeVisible();
  });
});

describe("ShellRoutes phone bar", () => {
  function renderBar() {
    render(
      <MemoryRouter initialEntries={["/markets"]}>
        <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
        <Place />
      </MemoryRouter>,
    );
    return within(screen.getByTestId("mobile-nav"));
  }

  it("has markets, search, create, and My page, and no menu", () => {
    const bar = renderBar();
    expect(bar.getAllByRole("button").map((button) => button.getAttribute("aria-label"))).toEqual([
      "Markets",
      "Search",
      "New market",
      "My page",
    ]);
    fireEvent.click(bar.getByRole("button", { name: "My page" }));
    expect(screen.getByTestId("place")).toHaveTextContent("/portfolio");
    // The account actions are in the settings list, behind the gear of My page.
    expect(screen.queryByRole("button", { name: /Log in|Log out|Settings/ })).toBeNull();
    expect(bar.getByRole("button", { name: "My page" })).toHaveAttribute("aria-current", "page");
  });

  it("opens the creation page from the plus of the bar and of the header", () => {
    const bar = renderBar();
    fireEvent.click(bar.getByRole("button", { name: "New market" }));
    expect(screen.getByTestId("place")).toHaveTextContent("/creator/new");

    fireEvent.click(bar.getByRole("button", { name: "Markets" }));
    expect(screen.getByTestId("place")).toHaveTextContent("/markets");
    // The first one is the header's.
    fireEvent.click(screen.getAllByRole("button", { name: "New market" })[0]!);
    expect(screen.getByTestId("place")).toHaveTextContent("/creator/new");
  });

  it("marks My page on the own profile address", async () => {
    setLegacySignerOnly(unbackedLocalKey());
    const npub = nip19.npubEncode(useSettingsStore.getState().signerPublicKey!);
    render(
      <MemoryRouter initialEntries={[`/user/${npub}`]}>
        <ShellRoutes canReadOrderStatus={false} nostrIdentityRestored />
      </MemoryRouter>,
    );
    expect(
      within(screen.getByTestId("mobile-nav")).getByRole("button", { name: "My page" }),
    ).toHaveAttribute("aria-current", "page");
  });
});
