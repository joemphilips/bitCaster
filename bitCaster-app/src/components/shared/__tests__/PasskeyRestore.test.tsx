import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { nip19 } from "nostr-tools";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { LoginModal } from "@/components/login/LoginModal";
import {
  PasskeyActionError,
  PasskeyCeremonyError,
  type PasskeyFailureKind,
} from "@/lib/browserPasskey";
import type { PasskeyRuntime } from "@/lib/browserPasskeyRuntime";
import {
  applyPasskeyRestore,
  PendingPasskeyRestore,
  readPasskeyRestore,
} from "@/lib/browserPasskeyRestore";
import { browserWalletIdFromMnemonic } from "@/lib/browserWalletProfile";
import { guardStoredNostrIdentity } from "@/lib/identityOps";
import { hasInstalledNostrSigner } from "@/lib/nostr";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import {
  createPasskeyTestBench,
  newDevice,
  NOW_MS,
  NSEC,
  PUBLIC_KEY,
  saveVault,
  SEED_1,
  SEED_2,
  setExtension,
  type PasskeyTestBench,
  type PasskeyTestProvider,
} from "@/test/passkeyRestoreFixture";
import { installTestLockManager } from "@/test/webLocks";
import { PasskeyRestore } from "../PasskeyRestore";
import { WalletSetupModal } from "../WalletSetupModal";

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/lib/browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));
vi.mock("@/lib/browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));
// A failure test replaces one read or one confirmation. The other calls stay real.
vi.mock("@/lib/browserPasskeyRestore", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/browserPasskeyRestore")>();
  return {
    ...actual,
    readPasskeyRestore: vi.fn(actual.readPasskeyRestore),
    applyPasskeyRestore: vi.fn(actual.applyPasskeyRestore),
  };
});
// Mock only relay and signer I/O. The identity operations stay real.
vi.mock("@/lib/nostr", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/nostr")>();
  const { nip19: codec } = await import("nostr-tools");
  const { getPublicKey } = await import("nostr-tools/pure");
  return {
    ...actual,
    hasInstalledNostrSigner: vi.fn(() => false),
    fetchAndStoreNostrProfile: vi.fn(async () => {}),
    loginWithNsec: vi.fn(
      async (nsec: string, options?: import("@/lib/nostr").NostrLoginOptions) => {
        options?.attempt?.requireCurrent();
        options?.onCommit?.(nsec, getPublicKey(codec.decode(nsec).data as Uint8Array));
        vi.mocked(hasInstalledNostrSigner).mockReturnValue(true);
        return {};
      },
    ),
  };
});

// The app entry installs the identity guard at start.
guardStoredNostrIdentity();

const WALLET_1 = browserWalletIdFromMnemonic(SEED_1)!;
const NPUB = nip19.npubEncode(PUBLIC_KEY);

let bench: PasskeyTestBench;
let provider: PasskeyTestProvider;
let locks: ReturnType<typeof installTestLockManager>;

function renderRestore() {
  const onRestored = vi.fn();
  const view = render(
    <PasskeyRestore label="Restore with passkey" emphasis="secondary" onRestored={onRestored} />,
  );
  return { onRestored, ...view };
}

const start = () => screen.findByRole("button", { name: "Restore with passkey" });

beforeEach(async () => {
  vi.clearAllMocks();
  vi.mocked(hasInstalledNostrSigner).mockReturnValue(false);
  localStorage.clear();
  locks = installTestLockManager();
  bench = createPasskeyTestBench((runtime: PasskeyRuntime) => {
    harness.runtime = runtime;
  });
  provider = bench.useProvider();
  await i18n.changeLanguage("en");
  await newDevice();
});

afterEach(() => {
  cleanup();
  setExtension(null);
  vi.useRealTimers();
  locks.restore();
  vi.restoreAllMocks();
});

describe("PasskeyRestore", () => {
  it("calls the discoverable get() in the click task, then restores after the preview", async () => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice();
    const { onRestored } = renderRestore();
    const calls = provider.fake.credentials.get.mock.calls.length;

    fireEvent.click(await start());

    // ADR-058 decision 7: no await before the ceremony.
    expect(provider.fake.credentials.get.mock.calls.length).toBe(calls + 1);
    expect(
      provider.fake.credentials.get.mock.calls.at(-1)![0].publicKey!.allowCredentials,
    ).toBeUndefined();
    const restore = await screen.findByRole("button", { name: "Restore" });
    expect(screen.getByText(`${NPUB.slice(0, 12)}…${NPUB.slice(-4)}`)).toBeInTheDocument();
    expect(screen.getByText("Wallet ID").nextSibling).toHaveTextContent(WALLET_1.slice(0, 8));
    expect(screen.getByText("Saved").nextSibling).toHaveTextContent(
      new Date(NOW_MS).toLocaleString("en"),
    );
    // A restored key has another copy: the ADR-050 warning.
    expect(screen.getByRole("note")).toHaveTextContent(
      "If this key created markets, sign their results on one device only. Two different outcome signatures for one announcement can reveal your oracle private key.",
    );
    // The preview writes nothing.
    expect(useSettingsStore.getState().nsecSecret).toBeNull();

    fireEvent.click(restore);

    await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
    expect(useSettingsStore.getState()).toMatchObject({
      nsecSecret: NSEC,
      signerBackupState: "needs_backup",
    });
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "needs_backup",
    });
  });

  it("shows no key and no warning for a vault of the seed only", async () => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["seed"]);
    await newDevice();
    renderRestore();

    fireEvent.click(await start());

    await screen.findByRole("button", { name: "Restore" });
    expect(screen.queryByText(/^npub1/)).not.toBeInTheDocument();
    expect(screen.queryByRole("note")).not.toBeInTheDocument();
    expect(screen.getByText("Wallet ID")).toBeInTheDocument();
  });

  it("zeroes the secrets of a preview at Cancel and at unmount", async () => {
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    const discard = vi.spyOn(PendingPasskeyRestore.prototype, "discard");
    const { unmount } = renderRestore();

    fireEvent.click(await start());
    fireEvent.click(await screen.findByRole("button", { name: "Cancel" }));

    expect(discard).toHaveBeenCalledOnce();
    fireEvent.click(await start());
    await screen.findByRole("button", { name: "Cancel" });
    unmount();
    expect(discard).toHaveBeenCalledTimes(2);
    expect(useSettingsStore.getState().nsecSecret).toBeNull();
    expect(applyPasskeyRestore).not.toHaveBeenCalled();
  });

  it("zeroes the secrets of a read that ends after the owner closed", async () => {
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    const discard = vi.spyOn(PendingPasskeyRestore.prototype, "discard");
    const { unmount } = renderRestore();

    fireEvent.click(await start());
    const read = vi.mocked(readPasskeyRestore).mock.results.at(-1)!.value as Promise<unknown>;
    unmount();
    await read;

    await waitFor(() => expect(discard).toHaveBeenCalledOnce());
    expect(useSettingsStore.getState().nsecSecret).toBeNull();
  });

  it("shows a closed prompt as a notice and writes only the code to the console", async () => {
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    provider.fake.rejectNext("get", new DOMException("closed", "NotAllowedError"));
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    renderRestore();

    fireEvent.click(await start());

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("The passkey prompt closed.");
    expect(notice).toHaveTextContent("PK-restore-closed-NotAllowedError");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(warn.mock.calls).toEqual([
      ["passkey action failed", "PK-restore-closed-NotAllowedError"],
    ]);
  });

  it("needs a new read after a failed confirmation", async () => {
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    vi.mocked(applyPasskeyRestore).mockRejectedValueOnce(new PasskeyActionError("changed"));
    const { onRestored } = renderRestore();
    fireEvent.click(await start());

    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(
      "Your key or wallet changed. Try again.",
    );
    expect(await start()).toBeEnabled();
    expect(onRestored).not.toHaveBeenCalled();
  });

  const FAILURES: readonly (readonly [PasskeyFailureKind, () => Error, string, string, string])[] =
    [
      [
        "closed",
        () => new PasskeyCeremonyError("closed", "NotAllowedError"),
        "PK-restore-closed-NotAllowedError",
        "The passkey prompt closed.",
        "パスキーの画面が閉じました。",
      ],
      [
        "no-prf",
        () => new PasskeyCeremonyError("no-prf"),
        "PK-restore-no-prf",
        "This passkey provider cannot protect a backup. Use another provider.",
        "このパスキーのプロバイダーはバックアップを保護できません。別のプロバイダーを使ってください。",
      ],
      [
        "no-backup",
        () => new PasskeyActionError("no-backup"),
        "PK-restore-no-backup",
        "No bitCaster backup for this passkey.",
        "このパスキーにはbitCasterのバックアップがありません。",
      ],
      [
        "vault-unavailable",
        () => new PasskeyActionError("vault-unavailable"),
        "PK-restore-vault-unavailable",
        "This backup is not available. Use your written seed phrase and key.",
        "このバックアップは利用できません。書き留めたシードフレーズと鍵を使ってください。",
      ],
      [
        "device-secret",
        () => new PasskeyActionError("device-secret"),
        "PK-restore-device-secret",
        "This device has another key or seed phrase. Log out first, or restore from your written key and seed phrase.",
        "この端末には別の鍵またはシードフレーズがあります。先にログアウトするか、書き留めた鍵とシードフレーズから復元してください。",
      ],
      [
        "changed",
        () => new PasskeyActionError("changed"),
        "PK-restore-changed",
        "Your key or wallet changed. Try again.",
        "鍵またはウォレットが変更されました。もう一度お試しください。",
      ],
    ];

  it.each(FAILURES)(
    "shows the %s failure in English and Japanese",
    async (kind, error, code, en, ja) => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      const role = kind === "closed" ? "status" : "alert";
      for (const [language, label, message] of [
        ["en", "Restore with passkey", en],
        ["ja", "パスキーで復元", ja],
      ] as const) {
        await i18n.changeLanguage(language);
        vi.mocked(readPasskeyRestore).mockRejectedValueOnce(error());
        const { unmount } = render(
          <PasskeyRestore
            label={i18n.t("passkey.restore.start")}
            emphasis="secondary"
            onRestored={vi.fn()}
          />,
        );

        fireEvent.click(await screen.findByRole("button", { name: label }));

        const shown = await screen.findByRole(role);
        expect(within(shown).getByText(message)).toBeInTheDocument();
        expect(within(shown).getByText(code)).toBeInTheDocument();
        unmount();
      }
    },
  );
});

describe("Restore with passkey in the login dialog", () => {
  function renderLogin() {
    const onClose = vi.fn();
    const onLoggedIn = vi.fn();
    render(
      <MemoryRouter>
        <LoginModal onClose={onClose} onLoggedIn={onLoggedIn} />
      </MemoryRouter>,
    );
    return { onClose, onLoggedIn };
  }

  async function previewInDialog() {
    fireEvent.click(await screen.findByRole("button", { name: "Restore with passkey" }));
    const step = screen.getByRole("dialog", { name: "Restore with passkey" });
    // The step has its own action only: no create row.
    expect(within(step).queryByRole("button", { name: "Create account" })).not.toBeInTheDocument();
    fireEvent.click(within(step).getByRole("button", { name: "Use passkey" }));
    return within(step).findByRole("button", { name: "Restore" });
  }

  async function restoreInDialog() {
    fireEvent.click(await previewInDialog());
  }

  it("closes as a login after it restores a key", async () => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["nostr-key", "seed"]);
    await newDevice();
    const { onClose, onLoggedIn } = renderLogin();

    await restoreInDialog();

    await waitFor(() => expect(onLoggedIn).toHaveBeenCalledOnce());
    expect(onClose).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nsecSecret).toBe(NSEC);
  });

  it("closes with no login after it restores only a seed", async () => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["seed"]);
    await newDevice();
    const { onClose, onLoggedIn } = renderLogin();

    await restoreInDialog();

    // A login on a market page creates a key. A restore creates no secret.
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(useSettingsStore.getState().nostrSignerMode).toBe("none");
    expect(useWalletStore.getState().mnemonic).toBe(SEED_1);
  });

  it("closes without login after a seed restore with a disconnected NIP-07 mode", async () => {
    await saveVault(provider, { mnemonic: SEED_1 }, ["seed"]);
    await newDevice({ mode: "nip07" });
    const { onClose, onLoggedIn } = renderLogin();
    await restoreInDialog();
    await waitFor(() => expect(useWalletStore.getState().mnemonic).toBe(SEED_1));
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledOnce();
  });

  it.each(["timeout", "unmount"])("stops waiting for the extension on %s", async (stop) => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_2 }, ["nostr-key", "seed"]);
    await newDevice({ mode: "nip07" });
    let answer!: (key: string) => void;
    setExtension(() => new Promise<string>((resolve) => (answer = resolve)));
    const take = vi.spyOn(PendingPasskeyRestore.prototype, "take");
    const { onLoggedIn } = renderLogin();
    const confirm = await previewInDialog();
    const close = screen.getByRole("button", { name: "Close" });
    const request = vi.spyOn(locks.manager, "request");
    vi.useFakeTimers();
    fireEvent.click(confirm);
    const { secrets } = take.mock.results[0]!.value;
    expect(close).toBeDisabled();
    if (stop === "unmount") await act(async () => cleanup());
    else {
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(close).toBeEnabled();
      expect(screen.getByRole("alert")).toHaveTextContent("PK-restore-changed");
    }
    for (const bytes of [secrets.vaultKey, secrets.nostrSecretKey, secrets.recoveryEntropy]) {
      expect(bytes.every((byte: number) => byte === 0)).toBe(true);
    }
    await act(async () => answer(PUBLIC_KEY));
    expect(request).not.toHaveBeenCalled();
    expect(onLoggedIn).not.toHaveBeenCalled();
    expect(useWalletStore.getState().mnemonic).toBe("");
  });

  it("keeps the dialog open while the restore writes", async () => {
    await saveVault(provider, { nsec: NSEC }, ["nostr-key"]);
    await newDevice();
    let finish!: () => void;
    vi.mocked(applyPasskeyRestore).mockImplementationOnce(
      (pending) =>
        new Promise<void>((resolve) => {
          finish = () => {
            pending.discard();
            resolve();
          };
        }),
    );
    const { onClose } = renderLogin();

    await restoreInDialog();

    const step = screen.getByRole("dialog", { name: "Restore with passkey" });
    expect(within(step).getByRole("button", { name: "Close" })).toBeDisabled();
    expect(within(step).getByRole("button", { name: "Back" })).toBeDisabled();
    fireEvent(step, new Event("cancel", { cancelable: true }));
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => finish());
    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
  });
});

describe("Restore with passkey in the wallet chooser", () => {
  function renderChooser(mode: "setup" | "replace") {
    const onClose = vi.fn();
    render(
      <WalletSetupModal
        mode={mode}
        onClose={onClose}
        onCreateNew={vi.fn()}
        onImportSeed={vi.fn()}
      />,
    );
    return { onClose };
  }

  it("restores the seed of a vault in setup mode and closes", async () => {
    await saveVault(provider, { nsec: NSEC, mnemonic: SEED_1 }, ["seed"]);
    await newDevice();
    const { onClose } = renderChooser("setup");

    fireEvent.click(await start());
    fireEvent.click(await screen.findByRole("button", { name: "Restore" }));

    await waitFor(() => expect(onClose).toHaveBeenCalledOnce());
    expect(useWalletStore.getState()).toMatchObject({
      mnemonic: SEED_1,
      walletBackupState: "needs_backup",
    });
  });

  it("offers no passkey restore in replace mode or without passkeys", async () => {
    renderChooser("replace");
    expect(screen.queryByRole("button", { name: "Restore with passkey" })).not.toBeInTheDocument();
    cleanup();

    harness.runtime = { ...(harness.runtime as PasskeyRuntime), offer: Promise.resolve(false) };
    renderChooser("setup");
    await screen.findByRole("button", { name: "Create New Wallet" });
    await act(async () => (harness.runtime as PasskeyRuntime).offer);
    expect(screen.queryByRole("button", { name: "Restore with passkey" })).not.toBeInTheDocument();
  });
});
