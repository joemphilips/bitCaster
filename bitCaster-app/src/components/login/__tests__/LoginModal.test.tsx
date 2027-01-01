import {
  legacyWalletOnly,
  legacySignerOnly,
  publicKeyOf,
  storedState,
  storeBrowserAccount,
  registerEmptyIndex,
} from "@/test/secretWriterTabs";
import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { nip19 } from "nostr-tools";
import { encrypt as encryptNip49 } from "nostr-tools/nip49";
import { generateSecretKey, getPublicKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodePrivateNostrSignerKey } from "@bitcaster/client-sdk";
import { SecretBackupDialogs } from "@/components/shared/SecretBackupDialogs";
import i18n from "@/i18n";
import type { PasskeyRuntime } from "@/lib/browserPasskeyRuntime";
import { guardStoredNostrIdentity } from "@/lib/identityOps";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import { clearSignerSession, useSettingsStore, type NostrIdentityState } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore, unusedGeneratedSeed } from "@/stores/wallet";
import { installTestLockManager } from "@/test/webLocks";
import {
  createPasskeyTestBench,
  NSEC,
  OTHER_NSEC,
  OTHER_PUBLIC_KEY,
  PUBLIC_KEY,
  SEED_1,
  SEED_2,
  setDevice,
} from "@/test/passkeyRestoreFixture";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import { readPasskeyRecord } from "@/lib/browserPasskeyRecord";
import { startPasskeyEnrollment } from "@/lib/browserPasskeyVault";
import { getNostrSignerRevision } from "@/lib/nostrSignerRevision";
import { useToastStore } from "@/stores/toast";
import { SettingsPage } from "@/pages/SettingsPage";
import { accountStart, AccountStart } from "../AccountStart";
import { ACCOUNT_REMOVAL_KEY } from "@/lib/browserAccountState";
import { activeBrowserWalletScopeId } from "@/lib/browserWalletProfile";
import { recordGeneratedBrowserSeed } from "@/stores/seed-restore-db";
import { db } from "@/stores/proof-db";
import { LoginModal } from "../LoginModal";
import { LOGIN_METHODS, type LoginMethod, type LoginStepProps } from "../loginMethods";

const passkeys = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/lib/browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => passkeys.runtime }));

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

// Mock only relay and extension I/O. The identity operations and the key
// validation of the import path stay real.
const nostrNetwork = vi.hoisted(() => ({
  fetchAndStoreNostrProfile: vi.fn(async () => {}),
  loginWithExtension: vi.fn(async (options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(null, await window.nostr!.getPublicKey());
    return {};
  }),
  loginWithNsec: vi.fn(async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
    options?.attempt?.requireCurrent();
    options?.onCommit?.(nsec, getPublicKey(nip19.decode(nsec).data as Uint8Array));
    return {};
  }),
}));

vi.mock("@/lib/nostr", async () => {
  const actual = await vi.importActual<typeof import("@/lib/nostr")>("@/lib/nostr");
  return {
    ...actual,
    fetchAndStoreNostrProfile: nostrNetwork.fetchAndStoreNostrProfile,
    loginWithExtension: nostrNetwork.loginWithExtension,
    loginWithNsec: nostrNetwork.loginWithNsec,
    loginWithNsecOrNcryptsec: async (
      input: string,
      passphrase: string | undefined,
      options: import("@/lib/nostr").NostrLoginOptions,
    ) => {
      const { nsec } = decodePrivateNostrSignerKey(input, passphrase);
      return { signer: await nostrNetwork.loginWithNsec(nsec, options), nsec };
    },
  };
});

const LOGGED_OUT: NostrIdentityState = {
  nostrSignerMode: "none",
  signerSource: "none",
  signerBackupState: "none",
  nsecSecret: null,
};

function setIdentity(identity: NostrIdentityState, status?: "disconnected" | "connected") {
  useSettingsStore.setState({
    ...identity,
    signerConnectionStatus:
      status ?? (identity.nostrSignerMode === "none" ? "disconnected" : "connected"),
    nostrProfile: null,
    nostrProfileFetchStatus: "idle",
  });
}

function identity() {
  const s = useSettingsStore.getState();
  return {
    nostrSignerMode: s.nostrSignerMode,
    signerSource: s.signerSource,
    signerBackupState: s.signerBackupState,
  };
}

function renderModal(methods?: readonly LoginMethod[]) {
  const onClose = vi.fn();
  const onLoggedIn = vi.fn();
  render(
    <MemoryRouter>
      <LoginModal onClose={onClose} onLoggedIn={onLoggedIn} methods={methods} />
    </MemoryRouter>,
  );
  return { onClose, onLoggedIn };
}

function TestStep({ login }: LoginStepProps) {
  return (
    <button type="button" onClick={() => void login(async () => ({ ok: true }))}>
      Use test method
    </button>
  );
}

/** A second method, so that the dialog shows its method list. */
const TEST_METHOD: LoginMethod = {
  id: "test-method",
  labelKey: "Continue with a test method",
  titleKey: "Test method",
  icon: () => null,
  emphasis: "secondary",
  isAvailable: () => true,
  Step: TestStep,
};
const HIDDEN_METHOD: LoginMethod = { ...TEST_METHOD, id: "test-hidden", isAvailable: () => false };

/** A browser with WebAuthn. `offer` settles whether it offers passkeys. */
function setPasskeys(offer: Promise<boolean>) {
  passkeys.runtime = { ceremonies: { supported: true }, offer } as unknown as PasskeyRuntime;
}

const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const paste = (phrase = SEED_1) =>
  fireEvent.change(screen.getByLabelText("Seed word 1"), { target: { value: phrase } });
function nostrStep() {
  if (screen.queryByText("Continue with Nostr")) click("Continue with Nostr");
  return screen.getByRole("dialog", { name: "Log in with Nostr" });
}

function buttonNames(container: HTMLElement) {
  return within(container)
    .getAllByRole("button")
    .map((button) => button.textContent || button.getAttribute("aria-label"));
}

function setExtension(present: boolean) {
  if (present) {
    (window as { nostr?: unknown }).nostr = { getPublicKey: async () => PUBLIC_KEY };
  } else {
    delete (window as { nostr?: unknown }).nostr;
  }
}

let locks: ReturnType<typeof installTestLockManager>;

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  locks = installTestLockManager();
  passkeys.runtime = null;
  useToastStore.setState({ toasts: [] });
  await setDevice({ mode: "none", mnemonic: "" });
  setExtension(false);
  nostrNetwork.loginWithExtension.mockClear();
  nostrNetwork.loginWithNsec.mockClear();
});

afterEach(() => {
  cleanup();
  locks.restore();
  setExtension(false);
  act(() => {
    setIdentity(LOGGED_OUT);
    usePendingTradesStore.setState({ byOrderId: {} });
  });
  window.localStorage.clear();
});

describe("LoginModal method list", () => {
  it("opens the step of the only available method at once", () => {
    expect(LOGIN_METHODS.map((method) => method.id)).toEqual(["nostr", "phrase", "passkey"]);
    renderModal([LOGIN_METHODS[0], HIDDEN_METHOD]);

    // No method list and no back button: the login choices, then account creation below the step.
    expect(buttonNames(nostrStep())).toEqual([
      "Close",
      "Show key",
      "Log in with secret key",
      "Create one",
    ]);
    expect(within(nostrStep()).getByText("No Nostr account?")).toBeInTheDocument();
  });

  it("lists several methods and moves between the list and a method step", () => {
    renderModal([...LOGIN_METHODS, TEST_METHOD, HIDDEN_METHOD]);

    const list = screen.getByRole("dialog", { name: "Log in" });
    // Account creation is below the methods.
    expect(buttonNames(list)).toEqual([
      "Close",
      "Continue with Nostr",
      "Restore with recovery phrase",
      "Continue with a test method",
      "Create one",
    ]);
    // Only the main login method is primary. The other methods use the outline.
    expect(within(list).getByRole("button", { name: "Continue with Nostr" })).toHaveClass(
      "bg-blue-600",
    );
    const other = within(list).getByRole("button", { name: "Continue with a test method" });
    expect(other).toHaveClass("border");
    expect(other).not.toHaveClass("bg-blue-600");

    fireEvent.click(within(list).getByRole("button", { name: "Continue with Nostr" }));
    const step = nostrStep();
    expect(within(step).getByRole("heading", { name: "Log in with Nostr" })).toHaveFocus();
    // A Nostr step that the user chose has no create row.
    expect(within(step).queryByRole("button", { name: "Create one" })).not.toBeInTheDocument();
    fireEvent.click(within(step).getByRole("button", { name: "Back" }));

    expect(screen.getByRole("dialog", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue with Nostr" })).toBeInTheDocument();
  });

  it("names the list and the Nostr step in Japanese", async () => {
    await i18n.changeLanguage("ja");
    renderModal([...LOGIN_METHODS, TEST_METHOD]);

    const list = screen.getByRole("dialog", { name: "ログイン" });
    expect(within(list).getByText("Nostrアカウントをお持ちでない場合")).toBeInTheDocument();
    expect(within(list).getByRole("button", { name: "アカウントを作成" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nostrで続ける" }));
    const step = screen.getByRole("dialog", { name: "Nostrでログイン" });
    expect(within(step).getByRole("button", { name: "秘密鍵でログイン" })).toBeInTheDocument();
    expect(
      within(step).queryByRole("button", { name: "アカウントを作成" }),
    ).not.toBeInTheDocument();
    expect(within(step).getByRole("button", { name: "戻る" })).toBeInTheDocument();
  });

  it("lists Restore with passkey as an outline method when the browser offers passkeys", async () => {
    setPasskeys(Promise.resolve(true));
    renderModal();

    const list = screen.getByRole("dialog", { name: "Log in" });
    expect(buttonNames(list)).toEqual([
      "Close",
      "Continue with Nostr",
      "Restore with recovery phrase",
      "Restore with passkey",
      "Create one",
    ]);
    const restore = within(list).getByRole("button", { name: "Restore with passkey" });
    expect(restore).toHaveClass("border");
    expect(restore).not.toHaveClass("bg-blue-600");

    fireEvent.click(restore);
    const step = screen.getByRole("dialog", { name: "Restore with passkey" });
    // The step has one action. A restore is no account creation.
    expect(buttonNames(step)).toEqual(["Back", "Close", "Use passkey"]);
  });

  it("names the passkey method and its step in Japanese", async () => {
    await i18n.changeLanguage("ja");
    setPasskeys(Promise.resolve(true));
    renderModal();

    fireEvent.click(screen.getByRole("button", { name: "パスキーで復元" }));

    const step = screen.getByRole("dialog", { name: "パスキーで復元" });
    expect(within(step).getByRole("button", { name: "パスキーを使う" })).toBeInTheDocument();
  });

  it("keeps the method list while the passkey offer is unknown, and keeps phrase restore when the browser offers none", async () => {
    let settle!: (offered: boolean) => void;
    setPasskeys(new Promise((resolve) => (settle = resolve)));
    renderModal();

    expect(screen.getByRole("button", { name: "Restore with passkey" })).toBeInTheDocument();
    await act(async () => settle(false));

    expect(screen.queryByRole("button", { name: "Restore with passkey" })).not.toBeInTheDocument();
    expect(button("Restore with recovery phrase")).toBeVisible();
  });

  it("adds a method with one registry entry and its step", () => {
    const { onLoggedIn } = renderModal([...LOGIN_METHODS, TEST_METHOD]);

    fireEvent.click(screen.getByRole("button", { name: "Continue with a test method" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Test method" })).getByRole("button", {
        name: "Use test method",
      }),
    );

    return waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  });

  it("closes on Escape and on the close button without a login", () => {
    const { onClose, onLoggedIn } = renderModal();

    fireEvent(nostrStep(), new Event("cancel", { cancelable: true }));
    expect(onClose).toHaveBeenCalledOnce();

    fireEvent.click(within(nostrStep()).getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledTimes(2);
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(identity()).toEqual({
      nostrSignerMode: "none",
      signerSource: "none",
      signerBackupState: "none",
    });
  });
  it("closes on its backdrop but not on a click inside the card", () => {
    const { onClose } = renderModal();

    fireEvent.click(screen.getByRole("heading", { name: "Log in" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("login-dialog-backdrop"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("LoginModal Nostr step", () => {
  async function cancelExtensionInSettings(expectedAction: "Log in" | "Cancel setup") {
    let reply!: (key: string) => void;
    const pending = new Promise<string>((resolve) => (reply = resolve));
    const getPublicKey = vi.fn(() => pending);
    Object.assign(window, { nostr: { getPublicKey } });
    const { onClose, onLoggedIn } = renderModal();
    const choose = screen.queryByRole("button", { name: "Log in with my Nostr key" });
    if (choose) fireEvent.click(choose);
    fireEvent.click(screen.getByRole("button", { name: "Log in with browser extension" }));
    await waitFor(() => expect(getPublicKey).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(onClose).toHaveBeenCalledOnce();
    cleanup();
    // An unfinished passkey setup is on the security page. The account page has the login.
    const page = expectedAction === "Cancel setup" ? "security" : "nostr";
    render(
      <MemoryRouter initialEntries={[`/settings?category=${page}`]}>
        <SettingsPage />
      </MemoryRouter>,
    );
    expect(await screen.findByText(/Connecting to Nostr/)).toBeVisible();
    expect(useSettingsStore.getState().signerConnectionStatus).toBe("disconnected");
    const revision = getNostrSignerRevision();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByText(/Connecting to Nostr/)).toBeNull();
    expect(screen.getByRole("button", { name: expectedAction })).toBeVisible();
    expect(screen.queryByRole("dialog")).toBeNull();
    await act(async () => reply(PUBLIC_KEY));
    expect(getNostrSignerRevision()).toBe(revision);
    expect(nostrNetwork.loginWithExtension).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().signerConnectionStatus).toBe("disconnected");
  }

  it("keeps extension authorization cancellable in Settings after the dialog closes", async () => {
    await setDevice(legacyWalletOnly(SEED_1));
    await cancelExtensionInSettings("Log in");
    expect(identity().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState().pairedPubkey).toBeNull();
  });

  it("cancels an extension retry without interrupting pending passkey enrollment", async () => {
    await setDevice({ mode: "nip07", mnemonic: SEED_1 });
    createPasskeyTestBench((runtime) => {
      passkeys.runtime = runtime;
    }).useProvider();
    useSettingsStore.getState().confirmNostrIdentity(PUBLIC_KEY);
    await startPasskeyEnrollment();
    const pending = readPasskeyRecord().pending;
    expect(pending).not.toBeNull();
    clearSignerSession();

    await cancelExtensionInSettings("Cancel setup");
    expect(identity().nostrSignerMode).toBe("nip07");
    expect(useWalletStore.getState().pairedPubkey).toBe(PUBLIC_KEY);
    expect(readPasskeyRecord().pending).toEqual(pending);
  });

  it("logs in with a browser extension when one is installed", async () => {
    setExtension(true);
    const { onLoggedIn } = renderModal();
    const step = nostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Log in with browser extension" }));

    fireEvent.click(await screen.findByText("Create New Wallet"));
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expectPair(PUBLIC_KEY);
    expect(nostrNetwork.loginWithExtension).toHaveBeenCalledOnce();
    expect(identity()).toEqual({
      nostrSignerMode: "nip07",
      signerSource: "nip07",
      signerBackupState: "confirmed",
    });
    expect(useSettingsStore.getState().nsecSecret === null).toBe(true);
    expect(screen.queryByText("No browser extension found.")).not.toBeInTheDocument();
  });

  it.each([
    [
      "en",
      "About extension login",
      "You can trade and chat with a browser extension. To create markets, this browser needs your Nostr private key.",
    ],
    [
      "ja",
      "拡張機能でのログインについて",
      "ブラウザー拡張機能では取引とチャットができます。マーケットの作成には、このブラウザーにNostr秘密鍵が必要です。",
    ],
  ])(
    "explains the extension limit beside the extension button in %s",
    async (language, label, text) => {
      await i18n.changeLanguage(language);
      setExtension(true);
      renderModal();
      click(i18n.t("login.methods.nostr"));
      const extension = within(screen.getByRole("dialog")).getByRole("button", {
        name: i18n.t("login.nostr.extension"),
      });
      const help = within(screen.getByRole("dialog")).getByRole("button", { name: label });

      // The help is a sibling of the button, not a part of it.
      expect(extension.contains(help)).toBe(false);
      expect(extension.parentElement).toBe(help.parentElement?.parentElement);
      fireEvent.click(help);
      expect(screen.getByRole("tooltip")).toHaveTextContent(text);
      expect(nostrNetwork.loginWithExtension).not.toHaveBeenCalled();
    },
  );

  it("names the supported extensions when none is installed", () => {
    renderModal();
    const step = nostrStep();

    expect(
      within(step).queryByRole("button", { name: "Log in with browser extension" }),
    ).not.toBeInTheDocument();
    expect(within(step).getByText("No browser extension found.")).toBeInTheDocument();
    const help = within(step).getByText("Which extensions can I use?").closest("details");
    expect(help).not.toHaveAttribute("open");
    fireEvent.click(within(step).getByText("Which extensions can I use?"));
    expect(help).toHaveAttribute("open");
    expect(within(help!).getByRole("link", { name: "Alby" })).toHaveAttribute(
      "href",
      "https://getalby.com/",
    );
  });

  it("refuses an invalid secret key next to the field", async () => {
    const { onLoggedIn } = renderModal();
    const step = nostrStep();
    const input = within(step).getByLabelText("Secret key");
    const submit = within(step).getByRole("button", { name: "Log in with secret key" });
    expect(submit).toBeDisabled();

    fireEvent.change(input, { target: { value: "nsec1notakey" } });
    fireEvent.click(submit);

    const error = await within(step).findByRole("alert");
    expect(error.textContent).toBe("Invalid secret key.");
    expect(input).toHaveAttribute("aria-invalid", "true");
    expect(input.getAttribute("aria-describedby")).toBe(error.id);
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(identity().nostrSignerMode).toBe("none");

    // A new value removes the error.
    fireEvent.change(input, { target: { value: "nsec1notakey2" } });
    expect(within(step).queryByRole("alert")).not.toBeInTheDocument();
    expect(input).toHaveAttribute("aria-invalid", "false");
  });

  it("asks for the passphrase of an encrypted key and refuses a wrong one", async () => {
    const { onLoggedIn } = renderModal();
    const step = nostrStep();
    const ncryptsec = encryptNip49(generateSecretKey(), "right", 1);
    fireEvent.change(within(step).getByLabelText("Secret key"), { target: { value: ncryptsec } });
    const submit = within(step).getByRole("button", { name: "Log in with secret key" });
    expect(submit).toBeDisabled();

    fireEvent.change(within(step).getByLabelText("Passphrase"), { target: { value: "wrong" } });
    fireEvent.click(submit);

    expect(await within(step).findByRole("alert")).toHaveTextContent(
      "Invalid secret key or passphrase.",
    );
    expect(onLoggedIn).not.toHaveBeenCalled();
  });

  it("logs in with a valid secret key", async () => {
    const { onLoggedIn } = renderModal();
    const step = nostrStep();
    const nsec = nip19.nsecEncode(generateSecretKey());

    fireEvent.change(within(step).getByLabelText("Secret key"), { target: { value: nsec } });
    fireEvent.click(within(step).getByRole("button", { name: "Log in with secret key" }));

    fireEvent.click(await screen.findByText("Restore Wallet"));
    paste();
    click("Restore Wallet");
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expectPair(publicKeyOf(nsec), SEED_1);
    expect(identity()).toEqual({
      nostrSignerMode: "nsec",
      signerSource: "user-nsec",
      signerBackupState: "confirmed",
    });
    expect(useSettingsStore.getState().nsecSecret === nsec).toBe(true);
  });

  it("offers only self-management when the browser reports no PRF", async () => {
    setPasskeys(Promise.resolve(false));
    renderModal();
    fireEvent.click(
      within(await screen.findByRole("dialog", { name: "Log in" })).getByRole("button", {
        name: "Create one",
      }),
    );
    const chooser = await screen.findByRole("dialog", { name: "Create account" });
    expect(buttonNames(chooser)).toEqual(["Back", "Close", "Manage my keys myself", "?"]);
    const help = within(chooser).getByRole("button", { name: "About account backups" });
    help.getBoundingClientRect = () => new DOMRect(706, 458, 44, 44);
    fireEvent.click(help);
    expect(screen.getByRole("tooltip")).toHaveTextContent(i18n.t("login.nostr.backupHelp"));
    expect(screen.getByRole("tooltip")).toHaveStyle({ top: "502px" });
    expect(identity().nostrSignerMode).toBe("none");
  });

  async function choosePasskey(prfAtCreate: boolean, cancel = false) {
    await setDevice({ mode: "none", mnemonic: "" });
    const bench = createPasskeyTestBench((runtime) => {
      passkeys.runtime = runtime;
    });
    const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate }));
    if (cancel) fake.rejectNext("create", new DOMException("", "NotAllowedError"));
    const { onLoggedIn } = renderModal();
    render(<SecretBackupDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "Create one" }));
    const primary = await screen.findByRole("button", { name: "Create account with passkey" });
    expect(primary).toHaveClass("bg-blue-600");
    expect(screen.getByRole("button", { name: "Manage my keys myself" })).not.toHaveClass(
      "bg-blue-600",
    );
    fireEvent.click(primary);
    expect(fake.credentials.create).toHaveBeenCalledOnce();
    return { fake, onLoggedIn, engine: bench.engine };
  }

  it("saves both secrets in the click flow without opening a written backup", async () => {
    const opened = vi.spyOn(HTMLDialogElement.prototype, "showModal");
    const { fake, onLoggedIn, engine } = await choosePasskey(true);
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(opened).toHaveBeenCalledOnce();
    opened.mockRestore();
    expect(fake.credentials.get).not.toHaveBeenCalled();
    expect(engine.count("PUT")).toBe(1);
    expect(readPasskeyRecord().passkeys[0]?.nostrPublicKey).toBeTruthy();
    expect(useToastStore.getState().toasts.some((t) => t.message === "Saved with passkey")).toBe(
      true,
    );
    expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    cleanup();
    render(<SecretBackupDialogs />);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each([true, false])(
    "retries the save in the click handler (closed create %s)",
    async (closed) => {
      const { fake, onLoggedIn } = await choosePasskey(closed, closed);
      const save = await screen.findByRole("button", {
        name: closed ? "Create account with passkey" : "Save backup",
      });
      await waitFor(() => expect(save).toBeEnabled());
      if (closed) {
        expect(screen.queryByText(/PK-|passkey prompt closed/)).toBeNull();
        expect(screen.queryByText(/Your backup is not saved yet/)).toBeNull();
        await waitFor(() => expect(screen.getByRole("button", { name: "Close" })).toBeEnabled());
      } else expect(screen.getByRole("heading")).toHaveTextContent("Finish your passkey backup");
      const key = useSettingsStore.getState().nsecSecret;
      fireEvent.click(save);
      expect(fake.credentials.create).toHaveBeenCalledTimes(closed ? 2 : 1);
      expect(fake.credentials.get).toHaveBeenCalledTimes(closed ? 0 : 1);
      await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
      expect(useSettingsStore.getState().nsecSecret === key).toBe(true);
      expect(screen.queryByRole("button", { name: "Show" })).toBeNull();
    },
  );

  it.each([true, false])(
    "keeps the same account for manual backup after an incomplete prompt (cancel %s)",
    async (cancel) => {
      const { onLoggedIn } = await choosePasskey(false, cancel);
      if (!cancel)
        expect(await screen.findByRole("button", { name: "Cancel setup" })).toBeEnabled();
      const manual = () => screen.getByRole("button", { name: "Manage my keys myself" });
      await waitFor(() => expect(manual()).toBeEnabled());
      expect(screen.queryByRole("button", { name: "Show" })).toBeNull();
      const key = useSettingsStore.getState().nsecSecret;
      const phrase = useWalletStore.getState().mnemonic;
      expect(document.body.textContent?.includes(key!)).toBe(false);
      expect(screen.queryByTestId("seed-word")).toBeNull();
      fireEvent.click(manual());
      await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
      expect(readPasskeyRecord().pending).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      expect(screen.getByTestId("generated-nsec-value").textContent === key).toBe(true);
      fireEvent.click(screen.getByRole("button", { name: "Later" }));
      fireEvent.click(screen.getByRole("button", { name: "Show" }));
      expect(
        screen
          .getAllByTestId("seed-word")
          .map((w) => w.textContent)
          .join(" ") === phrase,
      ).toBe(true);
    },
  );

  it("opens the new account's written backups in order, key before seed", async () => {
    useWalletStore.setState({ mnemonic: "", mints: [{ url: DEFAULT_MINT_URL }] });
    const { onLoggedIn } = renderModal();
    const step = screen.getByRole("dialog");
    render(<SecretBackupDialogs />);
    const opened = vi.spyOn(HTMLDialogElement.prototype, "showModal");

    fireEvent.click(within(step).getByRole("button", { name: "Create one" }));

    fireEvent.click(await screen.findByRole("button", { name: "Manage my keys myself" }));
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(identity()).toEqual({
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    });
    expectPair(publicKeyOf(useSettingsStore.getState().nsecSecret));
    expect(useWalletStore.getState().mnemonic.split(" ")).toHaveLength(12);
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    const key = screen.getByRole("dialog", { name: "Save your Nostr key" });
    expect(opened).toHaveBeenCalledOnce();
    fireEvent.click(within(key).getByRole("button", { name: "Later" }));
    expect(screen.getByRole("dialog", { name: "Save your seed phrase" })).toBeInTheDocument();
    expect(opened).toHaveBeenCalledTimes(2);
    opened.mockRestore();
  });

  it("does not offer creation for a paired seed", async () => {
    await setDevice({ mnemonic: SEED_1, pairedPubkey: PUBLIC_KEY });
    renderModal();
    expect(screen.queryByRole("button", { name: "Create one" })).toBeNull();
  });
});

function expectPair(publicKey: string, phrase = useWalletStore.getState().mnemonic) {
  const wallet = storedState("bitcaster-wallet");
  expect(wallet.pairedPubkey).toBe(publicKey);
  expect(!!phrase && wallet.mnemonic === phrase).toBe(true);
  const local = storedState("bitcaster-settings").nsecSecret;
  if (local) expect(publicKeyOf(local)).toBe(publicKey);
}

const restore = "Restore with recovery phrase";
const newKey = "Create a new Nostr identity for this wallet";
function submit(key: string, passphrase?: string) {
  fireEvent.change(screen.getByLabelText("Secret key"), { target: { value: key } });
  if (passphrase)
    fireEvent.change(screen.getByLabelText("Passphrase"), { target: { value: passphrase } });
  click("Log in with secret key");
}
it("checks the phrase length, checksum and individual words independently", () => {
  renderModal();
  click(restore);
  const first = screen.getByLabelText("Seed word 1");
  const last = screen.getByLabelText("Seed word 12");
  const submit = button("Restore Wallet");
  expect(submit).toBeDisabled();
  paste("abandon ability");
  expect(screen.getByRole("alert")).toHaveTextContent("12 or 24");
  fireEvent.keyDown(first, { key: "ArrowRight" });
  expect(screen.getByLabelText("Seed word 2")).toHaveFocus();
  paste("zzz");
  expect(first).toHaveAttribute("aria-invalid", "false");
  fireEvent.blur(first);
  expect(first).toHaveAccessibleDescription("Invalid word.");
  const invalid = "zzz " + "abandon ".repeat(10) + "ａｂｏｕｔ";
  fireEvent.paste(first, { clipboardData: { getData: () => invalid } });
  expect(screen.getAllByRole("alert")).toHaveLength(2);
  paste("abandon");
  expect(screen.getByRole("alert")).toHaveTextContent("Invalid word.");
  expect(last).toHaveAttribute("aria-invalid", "true");
  expect(submit).toBeDisabled();
  paste("abandon ".repeat(12));
  expect(first).toHaveAttribute("aria-invalid", "true");
  expect(submit).toBeDisabled();
  fireEvent.paste(first, { clipboardData: { getData: () => "  " + SEED_1.toUpperCase() + "  " } });
  expect(last).toHaveValue("about");
  expect(submit).toBeEnabled();
  fireEvent.paste(first, { clipboardData: { getData: () => SEED_1 + " abandon" } });
  expect(screen.getByRole("alert")).toHaveTextContent("12 or 24");
  expect(submit).toBeDisabled();
  fireEvent.change(screen.getByRole("combobox"), { target: { value: "24" } });
  expect(screen.getAllByRole("textbox")).toHaveLength(24);
});

it("pairs a 24-word phrase with the decrypted key", async () => {
  const { onLoggedIn } = renderModal();
  click(restore);
  const phrase = "abandon ".repeat(23) + "art";
  paste(phrase.replace("art", "about"));
  expect(button("Restore Wallet")).toBeDisabled();
  paste(phrase);
  click("Restore Wallet");
  click("Log in with my Nostr key");
  submit(encryptNip49(new Uint8Array(32).fill(17), "right", 1), "right");
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(PUBLIC_KEY, phrase);
});

it("keeps the validated key when Back returns from phrase entry to wallet choice", async () => {
  const { onLoggedIn } = renderModal();
  nostrStep();
  submit(NSEC);
  fireEvent.click(await screen.findByText("Restore Wallet"));
  click("Back");
  click("Create New Wallet");
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(PUBLIC_KEY);
  expect(storedState("bitcaster-settings").nsecSecret === NSEC).toBe(true);
});

it("requires acknowledgement before recovering with a new key", async () => {
  const { onLoggedIn } = renderModal();
  const before = JSON.stringify(localStorage);
  click(restore);
  paste();
  click("Restore Wallet");
  click("I lost my key");
  expect(button(newKey)).toBeDisabled();
  expect(before === JSON.stringify(localStorage)).toBe(true);
  fireEvent.click(
    screen.getByRole("checkbox", { name: /prepaid fee balance and creator identity/ }),
  );
  click(newKey);
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(publicKeyOf(useSettingsStore.getState().nsecSecret), SEED_1);
});

it.each(["create", "nostr", "wallet", "phrase", "identity", "lost"])(
  "cancels %s without writing",
  async (step) => {
    const before = JSON.stringify(localStorage);
    const { onClose } = renderModal();
    if (step === "create") click("Create one");
    else if (step === "wallet" || step === "nostr") {
      nostrStep();
      submit(NSEC);
      await screen.findByText("Create New Wallet");
      if (step === "wallet") click("Restore Wallet");
    } else {
      click(restore);
      paste();
      if (step !== "phrase") click("Restore Wallet");
      if (step === "lost") click("I lost my key");
    }
    click("Close");
    expect(onClose).toHaveBeenCalledOnce();
    expect(before === JSON.stringify(localStorage)).toBe(true);
  },
);

it("reconnects with an encrypted key only for the paired account and correct passphrase", async () => {
  await setDevice({ pairedPubkey: PUBLIC_KEY });
  const before = JSON.stringify(localStorage);
  const { onLoggedIn } = renderModal();
  expect(screen.getByPlaceholderText("nsec1... or ncryptsec1...")).toBeVisible();
  const encrypted = encryptNip49(nip19.decode(NSEC).data as Uint8Array, "right", 1);
  submit(encrypted, "wrong");
  expect(await screen.findByRole("alert")).toHaveTextContent("Invalid secret key or passphrase.");
  submit(encryptNip49(nip19.decode(OTHER_NSEC).data as Uint8Array, "right", 1), "right");
  expect(await screen.findByRole("alert")).toHaveTextContent("This wallet is paired with");
  expect(onLoggedIn).not.toHaveBeenCalled();
  expect(before === JSON.stringify(localStorage)).toBe(true);
  submit(encrypted, "right");
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(PUBLIC_KEY, SEED_1);
});

it.each(["extension", "nsec"])("reconnects only P via %s", async (method) => {
  await setDevice({ pairedPubkey: PUBLIC_KEY });
  let key = OTHER_PUBLIC_KEY;
  Object.assign(window, { nostr: { getPublicKey: async () => key } });
  const before = JSON.stringify(localStorage);
  const { onLoggedIn } = renderModal();
  expect(screen.getByRole("heading")).toHaveTextContent("Reconnect");
  const connect = (value: string) =>
    method === "nsec" ? submit(value) : click("Log in with browser extension");
  connect(OTHER_NSEC);
  await screen.findByRole("alert");
  expect(before === JSON.stringify(localStorage)).toBe(true);
  key = PUBLIC_KEY;
  connect(NSEC);
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(PUBLIC_KEY, SEED_1);
});

it("offers the checked logout to a browser whose signer did not reconnect", async () => {
  await setDevice({ pairedPubkey: PUBLIC_KEY });
  await registerEmptyIndex();
  const before = JSON.stringify(localStorage);
  const { onClose } = renderModal();
  click("Log out and use another account");
  const confirm = await screen.findByTestId("nostr-logout-confirm-dialog-backdrop");
  // No secret changes before the user confirms.
  expect(before === JSON.stringify(localStorage)).toBe(true);
  fireEvent.click(within(confirm).getByRole("button", { name: "Close" }));
  await waitFor(() =>
    expect(screen.queryByTestId("nostr-logout-confirm-dialog-backdrop")).toBeNull(),
  );
  expect(button("Log out and use another account")).toBeEnabled();
  expect(before === JSON.stringify(localStorage)).toBe(true);
  expect(onClose).not.toHaveBeenCalled();
});

it.each([true, false])("keeps the legacy secret (wallet only %s)", async (wallet) => {
  await setDevice(wallet ? legacyWalletOnly(SEED_1) : legacySignerOnly(NSEC));
  const { onLoggedIn } = renderModal();
  if (wallet) {
    expect(screen.getByText(/until logout/)).toBeVisible();
    click(newKey);
  } else {
    expect(button("Restore Wallet")).toHaveClass("bg-blue-600");
    click("Restore Wallet");
    paste();
    click("Restore Wallet");
  }
  await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  expectPair(wallet ? publicKeyOf(useSettingsStore.getState().nsecSecret) : PUBLIC_KEY, SEED_1);
});

vi.mock("@/hooks/useBrowserCtfRangeOrderRecovery", () => ({
  useBrowserCtfRangeOrderRecovery: vi.fn(),
}));
vi.mock("@/hooks/useBrowserRecoveryIndex", () => ({ useBrowserRecoveryIndex: vi.fn() }));

async function loadRecovery(reason: string) {
  const pairedPubkey = reason === "conflict" ? OTHER_PUBLIC_KEY : PUBLIC_KEY;
  storeBrowserAccount({ nsec: NSEC, pairedPubkey }, DEFAULT_MINT_URL);
  if (reason === "marker") localStorage.setItem(ACCOUNT_REMOVAL_KEY, "?");
  if (reason === "corrupt") localStorage.setItem("bitcaster-settings", "{");
  await useSettingsStore.persist.rehydrate();
  await useWalletStore.persist.rehydrate();
  await registerEmptyIndex();
}

function addPendingOrder() {
  localStorage.setItem(
    usePendingTradesStore.persist.getOptions().name!,
    JSON.stringify({ state: { byOrderId: { open: { orderId: "open" } } } }),
  );
}

it.each(["conflict", "marker", "corrupt"])(
  "limits %s to recovery and guarded logout",
  async (reason) => {
    await loadRecovery(reason);
    const failure = await accountStart();
    expect(failure).toBe("recovery");
    render(<AccountStart failure={failure} retry={vi.fn()} />);
    expect(button("Withdraw")).toBeEnabled();
    expect(useSettingsStore.getState().signerConnectionStatus).toBe("disconnected");
    expect(screen.queryByText("Continue with Nostr")).toBeNull();
    for (const label of ["Nostr private-key backup", "Wallet seed phrase backup"]) {
      if (reason === "corrupt" && label.startsWith("Nostr")) {
        expect(screen.queryByRole("button", { name: label })).toBeNull();
        continue;
      }
      click(label);
      click("Show");
      expect(
        document.body.textContent?.includes(label.startsWith("Nostr") ? NSEC : "abandon"),
      ).toBe(true);
      click("Close");
    }
    click("Log out");
    const danger = await screen.findByText(i18n.t("auth.logoutAnyway"));
    addPendingOrder();
    fireEvent.click(danger);
    await screen.findByText(i18n.t("auth.pendingWork"));
    expect(useWalletStore.getState().mnemonic === SEED_1).toBe(true);
  },
);

it.each(["corrupt", "changed", "unavailable", "pending"])(
  "checks dangerous logout (%s)",
  async (reason) => {
    if (reason === "corrupt" || reason === "changed") await loadRecovery("corrupt");
    else {
      await setDevice();
      await db.open();
      db.close();
      vi.spyOn(db, "open").mockRejectedValueOnce(new Error());
    }
    const database = expect.objectContaining({ name: db.name });
    expect(await indexedDB.databases()).toContainEqual(database);
    render(<AccountStart failure={await accountStart()} retry={vi.fn()} />);
    if (reason === "unavailable" || reason === "pending")
      expect(screen.getByRole("alert")).toHaveTextContent("Cannot open");
    expect(button("Wallet seed phrase backup")).toBeEnabled();
    click("Log out");
    const danger = await screen.findByText(i18n.t("auth.logoutAnyway"));
    expect(screen.getByText(i18n.t("login.unknown"))).toBeVisible();
    if (reason === "changed") localStorage.setItem("bitcaster-settings", "{{");
    if (reason === "pending") addPendingOrder();
    const before = JSON.stringify(localStorage);
    fireEvent.click(danger);
    if (reason === "changed" || reason === "pending") {
      await screen.findByText(
        i18n.t(reason === "changed" ? "auth.secretsChanged" : "auth.pendingWork"),
      );
      expect(JSON.stringify(localStorage) === before).toBe(true);
      expect(await indexedDB.databases()).toContainEqual(database);
      return;
    }
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(localStorage.getItem(ACCOUNT_REMOVAL_KEY)).toBeNull();
    expect(storedState("bitcaster-settings").nsecSecret).toBeNull();
    expect(storedState("bitcaster-wallet")).toMatchObject({ mnemonic: "", pairedPubkey: null });
    expect(await indexedDB.databases()).not.toContainEqual(database);
  },
);

it("retries interrupted removal before startup", async () => {
  localStorage.setItem(ACCOUNT_REMOVAL_KEY, JSON.stringify({ walletId: null, publicKey: null }));
  locks.restore();
  const retry = vi.fn(async () => expect(await accountStart()).toBe("ready"));
  render(<AccountStart failure={await accountStart()} retry={retry} />);
  locks = installTestLockManager();
  click("Retry");
  await act(() => retry.mock.results[0].value);
  expect(localStorage.getItem(ACCOUNT_REMOVAL_KEY)).toBeNull();
});

it.each([false, true])(
  "acknowledges seed replacement and checks for new work (%s)",
  async (used) => {
    await setDevice({ generated: true });
    expect(await accountStart()).toBe("ready");
    const scopeId = activeBrowserWalletScopeId()!;
    await recordGeneratedBrowserSeed(scopeId);
    expect(await unusedGeneratedSeed(SEED_1)).toBe(true);
    const done = vi.fn();
    render(<LoginModal replace onClose={vi.fn()} onLoggedIn={done} />);
    paste(SEED_2);
    expect(button("Restore Wallet")).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    if (used) await db.nut20QuoteKeyCounters.put({ scopeId, next: 1 });
    click("Restore Wallet");
    if (used) await screen.findByText(i18n.t("wallet.usedSeed"));
    else await waitFor(() => expect(done).toHaveBeenCalledOnce());
    expectPair(PUBLIC_KEY, used ? SEED_1 : SEED_2);
  },
);
