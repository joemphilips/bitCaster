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
import { useSettingsStore, type NostrIdentityState } from "@/stores/settings";
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { installTestLockManager } from "@/test/webLocks";
import { createPasskeyTestBench, setDevice } from "@/test/passkeyRestoreFixture";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import { readPasskeyRecord } from "@/lib/browserPasskeyRecord";
import { useToastStore } from "@/stores/toast";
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
    options?.onCommit?.(null, "11".repeat(32));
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

/** Without passkeys, Nostr is the only default method, so the dialog opens its step at once. */
function nostrStep() {
  return screen.getByRole("dialog", { name: "Log in with Nostr" });
}

function buttonNames(container: HTMLElement) {
  return within(container)
    .getAllByRole("button")
    .map((button) => button.textContent || button.getAttribute("aria-label"));
}

function setExtension(present: boolean) {
  if (present) {
    (window as { nostr?: unknown }).nostr = { getPublicKey: async () => "11".repeat(32) };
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
  setIdentity(LOGGED_OUT);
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
    expect(LOGIN_METHODS.map((method) => method.id)).toEqual(["nostr", "passkey"]);
    renderModal([...LOGIN_METHODS, HIDDEN_METHOD]);

    // No method list and no back button: the login choices, then account creation below the step.
    expect(buttonNames(nostrStep())).toEqual([
      "Close",
      "Show key",
      "Log in with secret key",
      "Create account",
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
      "Continue with a test method",
      "Create account",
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
    expect(within(step).queryByRole("button", { name: "Create account" })).not.toBeInTheDocument();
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
      "Restore with passkey",
      "Create account",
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

  it("keeps the method list while the passkey offer is unknown, and opens the Nostr step when the browser offers none", async () => {
    let settle!: (offered: boolean) => void;
    setPasskeys(new Promise((resolve) => (settle = resolve)));
    renderModal();

    expect(screen.getByRole("button", { name: "Restore with passkey" })).toBeInTheDocument();
    await act(async () => settle(false));

    expect(screen.queryByRole("button", { name: "Restore with passkey" })).not.toBeInTheDocument();
    expect(nostrStep()).toBeInTheDocument();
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

    fireEvent.click(screen.getByRole("heading", { name: "Log in with Nostr" }));
    expect(onClose).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("login-dialog-backdrop"));
    expect(onClose).toHaveBeenCalledOnce();
  });
});

describe("LoginModal Nostr step", () => {
  it("logs in with a browser extension when one is installed", async () => {
    setExtension(true);
    // A stale local secret goes away with the extension login.
    setIdentity({ ...LOGGED_OUT, nsecSecret: nip19.nsecEncode(generateSecretKey()) });
    const { onLoggedIn } = renderModal();
    const step = nostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Log in with browser extension" }));

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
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
      "With a browser extension, you can trade and chat, but you cannot create markets yet. Market creation needs a Nostr private key in this browser, because that key signs the market result.",
    ],
    [
      "ja",
      "拡張機能でのログインについて",
      "ブラウザー拡張機能でログインすると、取引とチャットはできますが、マーケットはまだ作成できません。マーケットの作成には、このブラウザーにNostr秘密鍵が必要です。この鍵がマーケットの結果に署名するためです。",
    ],
  ])(
    "explains the extension limit beside the extension button in %s",
    async (language, label, text) => {
      await i18n.changeLanguage(language);
      setExtension(true);
      renderModal();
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
    expect(error).toHaveTextContent("Invalid secret key.");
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

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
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
      within(await screen.findByRole("dialog", { name: "Log in with Nostr" })).getByRole("button", {
        name: "Create account",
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
    await setDevice({});
    const bench = createPasskeyTestBench((runtime) => {
      passkeys.runtime = runtime;
    });
    const { fake } = bench.useProvider(new FakePasskeyAuthenticator({ prfAtCreate }));
    if (cancel) fake.rejectNext("create", new DOMException("", "NotAllowedError"));
    const { onLoggedIn } = renderModal();
    render(<SecretBackupDialogs />);
    fireEvent.click(screen.getByRole("button", { name: "Create account" }));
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
    const step = nostrStep();
    render(<SecretBackupDialogs />);
    const opened = vi.spyOn(HTMLDialogElement.prototype, "showModal");

    fireEvent.click(within(step).getByRole("button", { name: "Create account" }));

    fireEvent.click(await screen.findByRole("button", { name: "Manage my keys myself" }));
    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(identity()).toEqual({
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    });
    expect(useSettingsStore.getState().nsecSecret).toMatch(/^nsec1/);
    expect(useWalletStore.getState().mnemonic.split(" ")).toHaveLength(12);
    expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
    const key = screen.getByRole("dialog", { name: "Save your Nostr key" });
    expect(opened).toHaveBeenCalledOnce();
    fireEvent.click(within(key).getByRole("button", { name: "Later" }));
    expect(screen.getByRole("dialog", { name: "Save your seed phrase" })).toBeInTheDocument();
    expect(opened).toHaveBeenCalledTimes(2);
    opened.mockRestore();
  });

  describe.each(["extension", "secret key"] as const)("%s login over a stored key", (method) => {
    // A stored key that did not reconnect after a reload offers log in.
    function setStoredKey(backup: "needs_backup" | "confirmed"): string {
      const secret = nip19.nsecEncode(generateSecretKey());
      setIdentity(
        {
          nostrSignerMode: "nsec",
          signerSource: "implicit-generated",
          signerBackupState: backup,
          nsecSecret: secret,
        },
        "disconnected",
      );
      return secret;
    }

    const replacementKey = nip19.nsecEncode(generateSecretKey());

    function startLogin() {
      const step = nostrStep();
      if (method === "extension") {
        fireEvent.click(
          within(step).getByRole("button", { name: "Log in with browser extension" }),
        );
        return;
      }
      fireEvent.change(within(step).getByLabelText("Secret key"), {
        target: { value: replacementKey },
      });
      fireEvent.click(within(step).getByRole("button", { name: "Log in with secret key" }));
    }

    function login() {
      return method === "extension" ? nostrNetwork.loginWithExtension : nostrNetwork.loginWithNsec;
    }

    async function expectReplaced(onLoggedIn: () => void) {
      await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
      expect(login()).toHaveBeenCalledOnce();
      expect(useSettingsStore.getState().signerSource).toBe(
        method === "extension" ? "nip07" : "user-nsec",
      );
      expect(
        useSettingsStore.getState().nsecSecret === (method === "extension" ? null : replacementKey),
      ).toBe(true);
    }

    beforeEach(() => setExtension(true));

    it("refuses to replace a local key that has no written backup", async () => {
      const secret = setStoredKey("needs_backup");
      const { onLoggedIn } = renderModal();

      startLogin();
      const dialog = await screen.findByRole("dialog", {
        name: "Write down your Nostr key",
        description: /removes your Nostr key/i,
      });
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Write down your Nostr key" }),
        ).not.toBeInTheDocument(),
      );
      expect(login()).not.toHaveBeenCalled();
      expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);

      startLogin();
      const blocked = await screen.findByRole("dialog", {
        name: "Write down your Nostr key",
      });
      expect(within(blocked).queryByRole("button", { name: /Log out/ })).toBeNull();
      fireEvent.click(within(blocked).getByRole("button", { name: "Back up key" }));
      expect(onLoggedIn).not.toHaveBeenCalled();
      expect(login()).not.toHaveBeenCalled();
      expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
    });

    it("keeps a local key without a backup while an order is in progress", async () => {
      const secret = setStoredKey("needs_backup");
      usePendingTradesStore.setState({
        byOrderId: {
          "order-1": {
            orderId: "order-1",
            walletId: "a".repeat(64),
            marketId: "condition-a-YES",
            submittedAt: 1,
            baseAsset: "sat",
            divisibility: 1_000,
          },
        },
      });
      renderModal();

      startLogin();
      const dialog = await screen.findByRole("dialog", {
        name: "Write down your Nostr key",
        description: /orders are in progress/i,
      });
      expect(within(dialog).queryByRole("button", { name: "Log out" })).not.toBeInTheDocument();
      fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
      await waitFor(() =>
        expect(
          screen.queryByRole("dialog", { name: "Write down your Nostr key" }),
        ).not.toBeInTheDocument(),
      );
      expect(login()).not.toHaveBeenCalled();
      expect(useSettingsStore.getState().nsecSecret === secret).toBe(true);
    });

    it("replaces a backed-up local key at once", async () => {
      setStoredKey("confirmed");
      const { onLoggedIn } = renderModal();

      startLogin();

      await expectReplaced(onLoggedIn);
      expect(
        screen.queryByRole("dialog", { name: "Write down your Nostr key" }),
      ).not.toBeInTheDocument();
    });
  });

  it("keeps an unbacked stored key when the user requests account creation", async () => {
    const stored: NostrIdentityState = {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    };
    // A stored key that did not reconnect after a reload offers log in.
    setIdentity(stored, "disconnected");
    const { onLoggedIn } = renderModal();
    const step = nostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Create account" }));
    const confirmation = await screen.findByRole("dialog", {
      name: "Write down your Nostr key",
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Close" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Write down your Nostr key" }),
      ).not.toBeInTheDocument(),
    );
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nsecSecret === stored.nsecSecret).toBe(true);
    expect(within(step).getByRole("button", { name: "Create account" })).toBeEnabled();
  });
});
