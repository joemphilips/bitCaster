import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { nip19 } from "nostr-tools";
import { encrypt as encryptNip49 } from "nostr-tools/nip49";
import { generateSecretKey } from "nostr-tools/pure";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { decodePrivateNostrSignerKey } from "@bitcaster/client-sdk";
import i18n from "@/i18n";
import { useSettingsStore, type NostrIdentityState } from "@/stores/settings";
import { LoginModal } from "../LoginModal";
import {
  LOGIN_METHODS,
  NOSTR_LOGIN_METHOD,
  PASSKEY_LOGIN_METHOD,
  type LoginMethod,
  type LoginStepProps,
} from "../loginMethods";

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
    options?.onCommit?.(nsec, "22".repeat(32));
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

function openNostrStep() {
  fireEvent.click(screen.getByRole("button", { name: "Continue with Nostr" }));
  return screen.getByRole("dialog", { name: "Log in with Nostr" });
}

function setExtension(present: boolean) {
  if (present) {
    (window as { nostr?: unknown }).nostr = { getPublicKey: async () => "11".repeat(32) };
  } else {
    delete (window as { nostr?: unknown }).nostr;
  }
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  window.localStorage.clear();
  setIdentity(LOGGED_OUT);
  setExtension(false);
  nostrNetwork.loginWithExtension.mockClear();
  nostrNetwork.loginWithNsec.mockClear();
});

afterEach(() => {
  cleanup();
  setExtension(false);
  act(() => setIdentity(LOGGED_OUT));
  window.localStorage.clear();
});

describe("LoginModal method list", () => {
  it("lists the registered methods and moves between the list and a method step", () => {
    renderModal();

    const list = screen.getByRole("dialog", { name: "Log in" });
    expect(
      within(list)
        .getAllByRole("button")
        .map((button) => button.textContent || button.getAttribute("aria-label")),
    ).toEqual(["Close", "Continue with Nostr"]);
    // This test browser has no WebAuthn API, so the passkey method is hidden.
    expect(LOGIN_METHODS.map((method) => method.id)).toEqual(["nostr", "passkey"]);

    const step = openNostrStep();
    expect(within(step).getByRole("heading", { name: "Log in with Nostr" })).toHaveFocus();
    fireEvent.click(within(step).getByRole("button", { name: "Back" }));

    expect(screen.getByRole("dialog", { name: "Log in" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Continue with Nostr" })).toBeInTheDocument();
  });

  it("shows the passkey restore as an outline beside the primary Nostr login", () => {
    renderModal([NOSTR_LOGIN_METHOD, { ...PASSKEY_LOGIN_METHOD, isAvailable: () => true }]);

    const nostr = screen.getByRole("button", { name: "Continue with Nostr" });
    const passkey = screen.getByRole("button", { name: "Restore with passkey" });
    expect(nostr).toHaveClass("bg-blue-600");
    expect(passkey).toHaveClass("border");
    expect(passkey).not.toHaveClass("bg-blue-600");
  });

  it("names the list and the Nostr step in Japanese", async () => {
    await i18n.changeLanguage("ja");
    renderModal();

    expect(screen.getByRole("dialog", { name: "ログイン" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Nostrで続ける" }));
    const step = screen.getByRole("dialog", { name: "Nostrでログイン" });
    expect(within(step).getByRole("button", { name: "秘密鍵でログイン" })).toBeInTheDocument();
    expect(within(step).getByRole("button", { name: "アカウントを作成" })).toBeInTheDocument();
    expect(within(step).getByRole("button", { name: "戻る" })).toBeInTheDocument();
  });

  it("adds a method with one registry entry and its step", () => {
    function PasskeyStep({ login }: LoginStepProps) {
      return (
        <button type="button" onClick={() => void login(async () => ({ ok: true }))}>
          Use test passkey
        </button>
      );
    }
    const passkey: LoginMethod = {
      id: "test-passkey",
      labelKey: "Continue with a test passkey",
      titleKey: "Test passkey",
      icon: () => null,
      emphasis: "secondary",
      isAvailable: () => true,
      Step: PasskeyStep,
    };
    const hidden: LoginMethod = { ...passkey, id: "test-hidden", isAvailable: () => false };
    const { onLoggedIn } = renderModal([...LOGIN_METHODS, passkey, hidden]);

    expect(
      within(screen.getByRole("dialog", { name: "Log in" }))
        .getAllByRole("button")
        .map((button) => button.textContent || button.getAttribute("aria-label")),
    ).toEqual(["Close", "Continue with Nostr", "Continue with a test passkey"]);

    fireEvent.click(screen.getByRole("button", { name: "Continue with a test passkey" }));
    fireEvent.click(
      within(screen.getByRole("dialog", { name: "Test passkey" })).getByRole("button", {
        name: "Use test passkey",
      }),
    );

    return waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
  });

  it("closes on Escape and on the close button without a login", () => {
    const { onClose, onLoggedIn } = renderModal();

    fireEvent(
      screen.getByRole("dialog", { name: "Log in" }),
      new Event("cancel", { cancelable: true }),
    );
    expect(onClose).toHaveBeenCalledOnce();

    const step = openNostrStep();
    fireEvent.click(within(step).getByRole("button", { name: "Close" }));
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
  it("logs in with a browser extension when one is installed", async () => {
    setExtension(true);
    const { onLoggedIn } = renderModal();
    const step = openNostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Log in with browser extension" }));

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(nostrNetwork.loginWithExtension).toHaveBeenCalledOnce();
    expect(identity()).toEqual({
      nostrSignerMode: "nip07",
      signerSource: "nip07",
      signerBackupState: "confirmed",
    });
    expect(screen.queryByText("No browser extension found.")).not.toBeInTheDocument();
  });

  it("names the supported extensions when none is installed", () => {
    renderModal();
    const step = openNostrStep();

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
    const step = openNostrStep();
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
    const step = openNostrStep();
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
    const step = openNostrStep();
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

  it("creates a new local account that still needs a backup", async () => {
    const { onLoggedIn } = renderModal();
    const step = openNostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Create account" }));

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(identity()).toEqual({
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
    });
    expect(useSettingsStore.getState().nsecSecret).toMatch(/^nsec1/);
  });

  it("keeps a stored key without a backup until the user confirms its removal", async () => {
    const stored: NostrIdentityState = {
      nostrSignerMode: "nsec",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      nsecSecret: nip19.nsecEncode(generateSecretKey()),
    };
    // A stored key that did not reconnect after a reload offers log in.
    setIdentity(stored, "disconnected");
    const { onLoggedIn } = renderModal();
    const step = openNostrStep();

    fireEvent.click(within(step).getByRole("button", { name: "Create account" }));
    const confirmation = await screen.findByRole("dialog", {
      name: "Your Nostr key is not backed up",
    });
    fireEvent.click(within(confirmation).getByRole("button", { name: "Close" }));

    await waitFor(() =>
      expect(
        screen.queryByRole("dialog", { name: "Your Nostr key is not backed up" }),
      ).not.toBeInTheDocument(),
    );
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nsecSecret === stored.nsecSecret).toBe(true);
    expect(within(step).getByRole("button", { name: "Create account" })).toBeEnabled();
  });
});
