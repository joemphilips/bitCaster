import "fake-indexeddb/auto";
import {
  act,
  cleanup,
  fireEvent,
  render as renderInDom,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import type { ReactElement } from "react";
import { MemoryRouter } from "react-router";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hexToBytes } from "@noble/hashes/utils.js";
import { browserWalletIdFromMnemonic } from "@/lib/browserWalletProfile";
import i18n from "@/i18n";
import { RecoveryIndexFakeEngine } from "../../../../../bitcaster-client-sdk/test/support/recoveryIndexFakeEngine";
import { Settings } from "@/components/settings/Settings";
import { passkeyFailureText } from "@/hooks/usePasskeyBackup";
import {
  createPasskeySnapshotCeremonies,
  PASSKEY_FAILURE_KINDS,
  type PasskeyFailure,
  type PasskeyFailureKind,
} from "@/lib/browserPasskey";
import type { PasskeyRuntime } from "@/lib/browserPasskeyRuntime";
import {
  PASSKEY_RECORD_STORAGE_KEY,
  type PasskeyDeviceRecord,
  type PasskeyRecordEntry,
} from "@/lib/browserPasskeyRecord";
import { confirmPasskeyEnrollment, startPasskeyEnrollment } from "@/lib/browserPasskeyVault";
import { guardStoredNostrIdentity } from "@/lib/identityOps";
import { useSettingsStore } from "@/stores/settings";
import { useWalletStore } from "@/stores/wallet";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import { NSEC, PUBLIC_KEY, setDevice as setRestoredDevice } from "@/test/passkeyRestoreFixture";
import { installTestLockManager } from "@/test/webLocks";
import type { SettingsState } from "@/types/settings";
import { SecretBackupDialogs } from "../SecretBackupDialogs";

// Settings links to the own user page, so each render needs a router.
const render = (ui: ReactElement) => renderInDom(ui, { wrapper: MemoryRouter });

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/lib/browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));

guardStoredNostrIdentity();

// Fixed test values only.
const NOW_MS = 1_800_000_000_000;
const SEED =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

/** The ADR-058 failure table, written out so that the test does not reuse the locale files. */
type VisibleFailure = Exclude<PasskeyFailureKind, "no-secret" | "closed">;
const MESSAGES: Record<VisibleFailure, readonly [string, string]> = {
  "already-saved": [
    "This passkey provider already holds a bitCaster passkey for this account. Choose another provider.",
    "このパスキーのプロバイダーには、このアカウントのbitCasterパスキーがすでにあります。別のプロバイダーを選んでください。",
  ],
  "not-supported": [
    "Passkeys are not available in this browser.",
    "このブラウザーではパスキーを使えません。",
  ],
  "no-prf": [
    "This passkey provider cannot protect a backup. Use another provider.",
    "このパスキーのプロバイダーはバックアップを保護できません。別のプロバイダーを使ってください。",
  ],
  "no-uv": ["This passkey did not verify you.", "このパスキーは本人確認をしませんでした。"],
  "other-credential": [
    "Use the passkey that you just made.",
    "作成したばかりのパスキーを使ってください。",
  ],
  configuration: [
    "Passkeys do not work on this address.",
    "このアドレスではパスキーを使えません。",
  ],
  "provider-error": [
    "The passkey provider failed.",
    "パスキーのプロバイダーでエラーが発生しました。",
  ],
  changed: [
    "Your key or wallet changed. Try again.",
    "鍵またはウォレットが変更されました。もう一度お試しください。",
  ],
  unverified: ["We could not verify your backup.", "バックアップを検証できませんでした。"],
  "snapshot-version": [
    "The backup version does not match the stored version.",
    "バックアップのバージョンが保存先のバージョンと一致しません。",
  ],
  "no-backup": [
    "No bitCaster backup for this passkey.",
    "このパスキーにはbitCasterのバックアップがありません。",
  ],
  "invalid-snapshot": [
    "This backup is not available. Use your written seed phrase and key.",
    "このバックアップは利用できません。書き留めたシードフレーズと鍵を使ってください。",
  ],
  "device-secret": [
    "This device has another key or seed phrase. Use a new browser profile.",
    "この端末には別の鍵またはシードフレーズがあります。新しいブラウザープロファイルを使ってください。",
  ],
  conflict: [
    "Your backup changed on another device. Try again.",
    "別の端末でバックアップが変更されました。もう一度お試しください。",
  ],
  limit: ["Try again after 08:05.", "08:05以降にもう一度お試しください。"],
  clock: ["Check the clock of this device.", "この端末の時計を確認してください。"],
  unauthenticated: [
    "The backup server refused this request.",
    "バックアップサーバーがこのリクエストを拒否しました。",
  ],
  network: ["No connection. Try again.", "接続できません。もう一度お試しください。"],
  engine: [
    "The backup server failed. Try again later.",
    "バックアップサーバーでエラーが発生しました。しばらくしてからもう一度お試しください。",
  ],
  internal: ["Something went wrong.", "問題が発生しました。"],
};

let fake: FakePasskeyAuthenticator;
let engine: RecoveryIndexFakeEngine;
let locks: ReturnType<typeof installTestLockManager>;

/** The ceremonies of one passkey provider over the engine of this test. */
function useProvider(provider = new FakePasskeyAuthenticator()): FakePasskeyAuthenticator {
  harness.runtime = {
    realm: "bitcaster-local",
    ceremonies: createPasskeySnapshotCeremonies(
      { realm: "bitcaster-local", rpId: "localhost" },
      provider.credentials,
      provider.publicKeyCredential,
    ),
    offer: Promise.resolve(true),
    store: { engineBaseUrl: engine.baseUrl, fetchImpl: engine.fetch, nowMs: () => NOW_MS },
  } satisfies PasskeyRuntime;
  fake = provider;
  return provider;
}

async function setDevice(device: { readonly nsec?: string | null; readonly mnemonic?: string }) {
  await act(async () => {
    const mode = device.nsec ? "nsec" : device.mnemonic ? "nip07" : "none";
    await setRestoredDevice({ ...device, mode, mnemonic: device.mnemonic ?? "", generated: true });
    if (mode === "nip07") useSettingsStore.getState().confirmNostrIdentity(PUBLIC_KEY);
  });
}

function failure(
  kind: PasskeyFailureKind,
  step: PasskeyFailure["step"] = "create",
): PasskeyFailure {
  return { step, kind, code: `PK-${step}-${kind}`, retryAfterMs: null };
}

const button = (name: string) => screen.findByRole("button", { name });

function settingsState(nostr: Partial<SettingsState["nostr"]> = {}): SettingsState {
  return {
    general: {
      baseCurrency: "BTC",
      language: "en",
      theme: "dark",
      appVersion: "test",
    },
    cashu: { mints: [] },
    nostr: {
      signerMode: "nsec",
      connectionStatus: "connected",
      signerSource: "implicit-generated",
      signerBackupState: "needs_backup",
      canRevealLocalNsec: true,
      profile: null,
      profileFetchStatus: "idle",
      relays: [],
      profileIndexerEnabled: true,
      tradeNotesEnabled: true,
      ...nostr,
    },
  };
}

let timeZone: string | undefined;
beforeAll(() => {
  // The limit message shows a local time.
  timeZone = process.env.TZ;
  process.env.TZ = "UTC";
});
afterAll(() => {
  if (timeZone === undefined) delete process.env.TZ;
  else process.env.TZ = timeZone;
});

beforeEach(async () => {
  localStorage.clear();
  locks = installTestLockManager();
  engine = new RecoveryIndexFakeEngine("bitcaster-local");
  engine.nowSeconds = NOW_MS / 1000;
  useProvider();
  await i18n.changeLanguage("en");
  await setDevice({});
});

afterEach(() => {
  cleanup();
  locks.restore();
  vi.restoreAllMocks();
});

describe.each([
  [
    "en",
    "Also save with passkey",
    "Finish your passkey backup",
    "Your passkey was created. Your backup is not saved yet.",
    "Save backup",
    "Cancel setup",
    "Saved with passkey",
    "I saved it",
    "Check again",
    "Test restore",
    "Restore test passed.",
    "Remove",
  ],
  [
    "ja",
    "パスキーにも保存",
    "パスキーバックアップを完了してください",
    "パスキーを作成しました。バックアップはまだ保存されていません。",
    "バックアップを保存",
    "設定を中止",
    "パスキーに保存済み",
    "保存しました",
    "バックアップを再検証",
    "復元をテスト",
    "復元テストに成功しました。",
    "削除",
  ],
])(
  "passkey setup in %s",
  (language, save, title, pending, finish, cancel, saved, written, retry, test, passed, remove) => {
    beforeEach(async () => {
      await i18n.changeLanguage(language);
      await setDevice({ nsec: NSEC, mnemonic: SEED });
    });

    it.each(["key", "seed"])("replaces the %s dialog until setup finishes", async (secret) => {
      if (secret === "seed") await setDevice({ mnemonic: SEED });
      render(<SecretBackupDialogs />);
      fireEvent.click(await button(save));
      const dialog = await screen.findByRole("dialog", { name: title });
      expect(within(dialog).getByText(pending)).toBeVisible();
      expect(within(dialog).getAllByRole("button")).toHaveLength(2);
      expect(screen.queryByText(written)).toBeNull();
      expect(screen.queryByText("確認")).toBeNull();
      expect(dialog.textContent?.includes(NSEC)).toBe(false);
      expect(screen.queryByTestId("seed-word")).toBeNull();
      cleanup();
      render(<SecretBackupDialogs />);
      fireEvent.click(await button(cancel));
      expect(await button(written)).toBeVisible();
      expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
      fireEvent.click(await button(save));
      fireEvent.click(await button(finish));
      expect(fake.credentials.get).toHaveBeenCalledOnce();
      expect(await screen.findByText(saved)).toBeVisible();
      expect(useWalletStore.getState().walletBackupState).toBe("needs_backup");
      if (secret === "key")
        expect(useSettingsStore.getState().signerBackupState).toBe("needs_backup");
    });

    it("skips the second prompt, tests restore without writing, and removes the backup", async () => {
      useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
      const screens: boolean[] = [];
      engine.onRequest = () => screens.push(screen.queryByText(title) !== null);
      render(<SecretBackupDialogs />);
      fireEvent.click(await button(save));
      expect(await screen.findByText(saved)).toBeVisible();
      expect(screens).toEqual([false, false, false]);
      engine.onRequest = null;
      expect(fake.credentials.get).not.toHaveBeenCalled();
      cleanup();
      render(<Settings activeCategory="passkeys" settings={settingsState()} />);
      const before = localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
      fireEvent.click(await button(test));
      expect(fake.credentials.get).toHaveBeenCalledOnce();
      expect(await screen.findByText(passed)).toBeVisible();
      expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBe(before);
      expect(engine.count("PUT")).toBe(1);
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      fake.rejectNext("get", new DOMException("Closed", "NotAllowedError"));
      fireEvent.click(await button(test));
      await waitFor(() => expect(screen.getByRole("button", { name: test })).toBeEnabled());
      expect(screen.queryByText(/PK-test-/)).toBeNull();
      expect(screen.queryByText(passed)).toBeNull();
      expect(screen.queryByRole("status")).toBeNull();
      fireEvent.click(await button(remove));
      await waitFor(() => expect(engine.count("DELETE")).toBe(1));
    });

    it("reports a different account without suggesting logout", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
      await startPasskeyEnrollment();
      // The provider selects a second, wallet-only backup when testing the local key.
      await setDevice({ mnemonic: SEED });
      await startPasskeyEnrollment();
      await setDevice({ nsec: NSEC, mnemonic: SEED });
      render(<Settings activeCategory="passkeys" settings={settingsState()} />);
      fireEvent.click(await button(test));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent(
        language === "en"
          ? "This backup does not match your current account."
          : "このバックアップは現在のアカウントと一致しません。",
      );
      expect(alert).toHaveTextContent("PK-test-device-secret");
      expect(useSettingsStore.getState().nsecSecret === NSEC).toBe(true);
      expect(engine.count("PUT")).toBe(2);
    });

    it("checks an unverified save after reload", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => undefined);
      useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
      engine.onRequest = ({ method }) => {
        if (method === "PUT")
          engine.interruptions.push(() => {
            throw new TypeError();
          });
      };
      render(<SecretBackupDialogs />);
      fireEvent.click(await button(save));
      expect(await screen.findByText(MESSAGES.unverified[language === "en" ? 0 : 1])).toBeVisible();
      expect(await screen.findByText("PK-create-unverified")).toBeVisible();
      expect(screen.queryByText(written)).toBeNull();
      cleanup();
      engine.onRequest = null;
      render(<SecretBackupDialogs />);
      fireEvent.click(await button(retry));
      expect(await screen.findByText(saved)).toBeVisible();
      expect(fake.credentials.create).toHaveBeenCalledOnce();
    });
  },
);

describe("PasskeySaveButton", () => {
  it("calls create() and the bound get() in the click task, and survives a reload in between", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<SecretBackupDialogs />);

    fireEvent.click(await button("Also save with passkey"));
    expect(fake.credentials.create).toHaveBeenCalledOnce();

    await button("Save backup");
    // A reload keeps the pending enrollment.
    cleanup();
    render(<SecretBackupDialogs />);
    fireEvent.click(await button("Save backup"));
    expect(fake.credentials.get).toHaveBeenCalledOnce();

    expect(await screen.findByText("Saved with passkey")).toBeVisible();
    expect(screen.queryByText("This passkey works only on this device")).toBeNull();
    expect(screen.getByRole("button", { name: "About passkey backup" })).toBeVisible();
  });

  it("saves both secrets with just create when the provider returns a PRF", async () => {
    useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(
      <Settings
        activeCategory="security"
        settings={settingsState()}
        seedPhrase={SEED}
        localNsecSecret={NSEC}
      />,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Back up with passkey" }))[0]!);
    await waitFor(() => expect(screen.getAllByText("Saved with passkey")).toHaveLength(2));
    expect(fake.credentials.get).not.toHaveBeenCalled();
    expect(engine.count("PUT")).toBe(1);
  });

  it("shows that a device-bound passkey works only on this device", async () => {
    useProvider(new FakePasskeyAuthenticator({ backupEligible: false }));
    await setDevice({ mnemonic: SEED });
    render(<Settings activeCategory="security" settings={settingsState()} seedPhrase={SEED} />);

    fireEvent.click(await button("Back up with passkey"));
    fireEvent.click(await button("Save backup"));

    expect(await screen.findByText("This passkey works only on this device")).toBeVisible();
  });

  it("silently re-enables save after cancellation and logs only the code", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    fake.rejectNext("create", new DOMException("The user closed it.", "AbortError"));
    render(<SecretBackupDialogs />);

    fireEvent.click(await button("Also save with passkey"));

    await waitFor(() => expect(warn).toHaveBeenCalledOnce());
    expect(await button("Also save with passkey")).toBeEnabled();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/PK-create-/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(warn.mock.calls).toEqual([["passkey action failed", "PK-create-closed-AbortError"]]);
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
  });

  it("returns to the pending backup after a closed confirmation", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<SecretBackupDialogs />);
    fireEvent.click(await button("Also save with passkey"));
    fake.rejectNext("get", new DOMException("The user closed it.", "NotAllowedError"));

    fireEvent.click(await button("Save backup"));

    expect(await button("Save backup")).toBeEnabled();
    expect(screen.getByText(/Your backup is not saved yet/)).toBeVisible();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/PK-confirm-|another provider/)).toBeNull();
  });

  it("shows an error style for a refused passkey", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    fake.rejectNext("create", new DOMException("Excluded.", "InvalidStateError"));
    render(<SecretBackupDialogs />);

    fireEvent.click(await button("Also save with passkey"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(MESSAGES["already-saved"][0]);
    expect(alert).toHaveTextContent("PK-create-already-saved-InvalidStateError");
  });

  it("shows the lock message when the browser cannot lock, and signals the new passkey", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    locks.restore();
    Reflect.deleteProperty(navigator, "locks");
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<SecretBackupDialogs />);

    fireEvent.click(await button("Also save with passkey"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("auth.secretLockUnavailable"));
    expect(alert).toHaveTextContent("PK-create-internal");
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
  });

  it("shows nothing when the browser offers no passkey or the device has no such secret", async () => {
    await setDevice({ mnemonic: SEED });
    render(<Settings activeCategory="security" settings={settingsState()} />);
    harness.runtime = null;
    render(<Settings activeCategory="security" settings={settingsState()} seedPhrase={SEED} />);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Back up with passkey" })).toBeNull();
  });
});

describe("passkey failure messages", () => {
  it.each(Object.keys(MESSAGES) as VisibleFailure[])(
    "gives %s its message in English and Japanese",
    async (kind) => {
      const value =
        kind === "limit" ? { ...failure(kind), retryAfterMs: 5 * 60_000 } : failure(kind);
      // 2027-01-15T08:00:00Z.
      const nowMs = NOW_MS + 0;
      for (const [language, expected] of [
        ["en", MESSAGES[kind][0]],
        ["ja", MESSAGES[kind][1]],
      ] as const) {
        await i18n.changeLanguage(language);
        expect(passkeyFailureText(value, nowMs).message).toBe(expected);
      }
    },
  );

  it("covers every failure kind, and hides the button for no secret", () => {
    expect(Object.keys(MESSAGES).sort()).toEqual(
      PASSKEY_FAILURE_KINDS.filter((kind) => kind !== "no-secret" && kind !== "closed").sort(),
    );
    expect(passkeyFailureText(failure("no-secret"), NOW_MS).message).toBeNull();
    expect(passkeyFailureText(failure("closed"), NOW_MS).message).toBeNull();
  });

  it("asks for the passkey of the row at a removal with another passkey", async () => {
    const value = failure("other-credential", "remove");
    expect(passkeyFailureText(value, NOW_MS).message).toBe(
      "Use the passkey that you want to remove.",
    );
    await i18n.changeLanguage("ja");
    expect(passkeyFailureText(value, NOW_MS).message).toBe("削除するパスキーを使ってください。");
  });

  it("asks for a later try when a limit gives no time", () => {
    expect(passkeyFailureText(failure("limit"), NOW_MS).message).toBe("Try again later.");
  });
});

describe("passkey save placement", () => {
  it("shows Also save with passkey and its help in both backup dialogs", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<SecretBackupDialogs />);

    const dialog = screen.getByRole("dialog", { name: "Save your Nostr key" });
    expect(
      await within(dialog).findByRole("button", { name: "Also save with passkey" }),
    ).toBeVisible();
    expect(within(dialog).getByRole("button", { name: "About passkey backup" })).toBeVisible();
    cleanup();

    await setDevice({ mnemonic: SEED });
    render(<SecretBackupDialogs />);
    const seedDialog = screen.getByRole("dialog", { name: "Save your seed phrase" });
    expect(
      await within(seedDialog).findByRole("button", { name: "Also save with passkey" }),
    ).toBeVisible();
  });

  it("shows Back up with passkey under View Seed Phrase and beside View nsec in Settings", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(
      <Settings
        activeCategory="security"
        settings={settingsState()}
        seedPhrase={SEED}
        localNsecSecret={NSEC}
      />,
    );
    const [seedBackup, keyBackup] = await screen.findAllByRole("button", {
      name: "Back up with passkey",
    });
    expect(
      screen
        .getByRole("button", { name: "View Seed Phrase" })
        .compareDocumentPosition(seedBackup!) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(seedBackup!.closest("[data-testid='settings-local-nostr-key']")).toBeNull();
    expect(seedBackup!.closest("[data-testid='settings-seed-backup']")).not.toBeNull();
    expect(keyBackup!.closest("[data-testid='settings-local-nostr-key']")).not.toBeNull();
    expect(screen.getByRole("button", { name: "View nsec" })).toBeVisible();
  });

  it("shows Back up with passkey on the security page for an imported key", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(
      <Settings
        activeCategory="security"
        settings={settingsState({ signerSource: "user-nsec", canRevealLocalNsec: false })}
      />,
    );

    expect(await button("Back up with passkey")).toBeVisible();
    expect(screen.queryByRole("button", { name: "View nsec" })).toBeNull();
  });
});

describe("Passkeys card", () => {
  const LABEL = "bitCaster npub1zyg3zyg…xyz0 2027-01-15";

  function entry(credentialId: string, backupEligible = true): PasskeyRecordEntry {
    return {
      credentialId,
      label: LABEL,
      createdAtSeconds: NOW_MS / 1000,
      realm: "bitcaster-local",
      hasNsec: true,
      nostrPublicKey: PUBLIC_KEY,
      walletId: browserWalletIdFromMnemonic(SEED)!,
      backupEligible,
    };
  }

  /** The device record, as an earlier page load stored it. */
  function storeRecord(record: PasskeyDeviceRecord): void {
    localStorage.setItem(PASSKEY_RECORD_STORAGE_KEY, JSON.stringify({ v: 1, ...record }));
  }

  function pendingOf(writeAttempted: boolean): PasskeyDeviceRecord["pending"] {
    return {
      ...entry("0a0b"),
      writeAttempted,
    };
  }

  function storedRecord(): Record<string, unknown> | null {
    const text = localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY);
    return text === null ? null : JSON.parse(text);
  }

  function renderCard(extra: React.ReactNode = null) {
    return render(
      <>
        <Settings activeCategory="passkeys" settings={settingsState()} localNsecSecret={NSEC} />
        {extra}
      </>,
    );
  }

  /** The passkeys page. Its title is a child of the page. */
  const card = async () =>
    (await screen.findByRole("heading", { level: 1, name: "Passkeys" })).parentElement!;

  /** The settled render after the offer of the runtime. */
  async function settled() {
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("opens from the security page, and goes back to it", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    const onCategoryChange = vi.fn();
    const view = render(
      <Settings
        activeCategory="security"
        settings={settingsState()}
        onCategoryChange={onCategoryChange}
      />,
    );
    fireEvent.click(await button("Passkeys"));
    expect(onCategoryChange).toHaveBeenCalledExactlyOnceWith("passkeys");

    view.rerender(
      <Settings
        activeCategory="passkeys"
        settings={settingsState()}
        onCategoryChange={onCategoryChange}
      />,
    );
    expect(await card()).toBeVisible();
    fireEvent.click(await button("Security"));
    expect(onCategoryChange).toHaveBeenLastCalledWith("security");
  });

  it("starts discoverable Test restore without a local credential", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    useProvider(new FakePasskeyAuthenticator({ prfAtCreate: true }));
    await startPasskeyEnrollment();
    localStorage.removeItem(PASSKEY_RECORD_STORAGE_KEY);
    renderCard();
    await settled();
    fireEvent.click(await button("Test restore"));
    expect(fake.credentials.get.mock.calls[0]![0].publicKey?.allowCredentials).toBeUndefined();
    expect(await screen.findByText("Restore test passed.")).toBeVisible();
    expect(storedRecord()).toBeNull();
  });

  it.each([true, false])(
    "removes a known partial match without claiming full coverage (NIP-07 %s)",
    async (extension) => {
      await setDevice({ nsec: extension ? NSEC : null, mnemonic: SEED });
      await startPasskeyEnrollment();
      await confirmPasskeyEnrollment();
      await setRestoredDevice(
        extension ? { mode: "nip07", mnemonic: SEED } : { nsec: NSEC, mnemonic: SEED },
      );
      if (extension) useSettingsStore.getState().confirmNostrIdentity(PUBLIC_KEY);
      // The security page shows the seed backup. An extension signer has no key backup there.
      renderCard(
        <Settings
          activeCategory="security"
          settings={settingsState({ signerMode: "nip07", canRevealLocalNsec: false })}
          seedPhrase={SEED}
        />,
      );
      const remove = await button("Remove");
      expect(await screen.findByText("Saved with passkey")).toBeVisible();
      fireEvent.click(remove);
      await waitFor(() => expect(engine.count("DELETE")).toBe(1));
    },
  );

  it("lists each passkey with its label and day, and marks a device-bound passkey", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    storeRecord({ passkeys: [entry("01"), entry("02", false)], pending: null });
    renderCard();

    const rows = within(await card()).getAllByRole("listitem");

    expect(rows).toHaveLength(2);
    expect(rows[0]).toHaveTextContent("npub1zyg3zyg…xyz0 · 01");
    expect(rows[1]).toHaveTextContent("npub1zyg3zyg…xyz0 · 02");
    expect(rows[0]!.textContent!.match(/2027-01-15/g)).toHaveLength(1);
    expect(within(rows[0]!).queryByText("This passkey works only on this device")).toBeNull();
    expect(within(rows[1]!).getByText("This passkey works only on this device")).toBeVisible();
    for (const row of rows)
      expect(within(row).getByRole("button", { name: "Remove" })).toBeVisible();
    const actions = within(await card());
    expect(actions.getByRole("button", { name: "Back up with passkey" })).toBeVisible();
    expect(actions.getByRole("button", { name: "About passkey backup" })).toBeVisible();
  });

  it("adds a passkey with create() and the bound get() in their click tasks, and shows one action for the pending enrollment", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    const second = useProvider(new FakePasskeyAuthenticator());

    renderCard();

    fireEvent.click(await button("Back up with passkey"));
    expect(second.credentials.create).toHaveBeenCalledOnce();

    const confirm = await button("Save backup");
    expect(await button("Cancel setup")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Back up with passkey" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();

    fireEvent.click(confirm);
    expect(second.credentials.get).toHaveBeenCalledOnce();

    expect(await screen.findAllByRole("button", { name: "Remove" })).toHaveLength(2);
    expect(screen.queryByRole("button", { name: "Save backup" })).toBeNull();
  });

  it("removes a passkey with the bound get() in the click task", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    renderCard(
      <Settings activeCategory="security" settings={settingsState()} localNsecSecret={NSEC} />,
    );

    fireEvent.click(await button("Remove"));
    expect(fake.credentials.get).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Remove" })).toBeNull());
    expect(await button("Back up with passkey")).toBeVisible();
    expect(await button("Test restore")).toBeVisible();
    expect(storedRecord()).toEqual({ v: 1, passkeys: [], pending: null });
  });

  it("silently keeps the passkey when Remove is canceled", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    renderCard();
    fake.rejectNext("get", new DOMException("The user closed it.", "NotAllowedError"));

    fireEvent.click(await button("Remove"));

    await waitFor(() => expect(screen.getByRole("button", { name: "Remove" })).toBeEnabled());
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.queryByText(/PK-remove-/)).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(await card()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("discards a pending enrollment at once when no snapshot write started, also after a reload", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    const settings = (
      <Settings activeCategory="security" settings={settingsState()} localNsecSecret={NSEC} />
    );
    render(settings);
    fireEvent.click(await button("Back up with passkey"));
    expect(await button("Save backup")).toBeVisible();
    const [credentialId] = [...fake.passkeys.keys()];
    cleanup();
    render(settings);
    fireEvent.click(await button("Cancel setup"));
    expect(await button("Back up with passkey")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Save backup" })).toBeNull();
    expect(storedRecord()).toEqual({ v: 1, passkeys: [], pending: null });
    expect(fake.credentials.get).not.toHaveBeenCalled();
    expect(fake.publicKeyCredential.signalUnknownCredential.mock.calls).toEqual([
      [
        {
          rpId: "localhost",
          credentialId: Buffer.from(hexToBytes(credentialId!)).toString("base64url"),
        },
      ],
    ]);
  });

  it("warns before it discards a passkey after an uncertain write", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });

    const passkeys = [entry("01")];
    storeRecord({ passkeys, pending: pendingOf(true) });
    renderCard();

    expect(await screen.findByText(MESSAGES.unverified[0])).toBeVisible();
    fireEvent.click(await button("Cancel setup"));

    const warning = await screen.findByText(
      "A backup may already exist. Canceling setup will not delete it.",
    );
    expect(warning).toBeVisible();
    expect(storedRecord()).toMatchObject({ pending: pendingOf(true) });
    fireEvent.click(await button("Back"));
    expect(screen.queryByText(warning.textContent!)).toBeNull();
    expect(fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();

    fireEvent.click(await button("Cancel setup"));
    const panel = (await screen.findByText(warning.textContent!)).parentElement!;
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel setup" }));

    await waitFor(() => expect(storedRecord()).toEqual({ v: 1, passkeys, pending: null }));
    expect(fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();
    expect(within(await card()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("keeps the list and the other pages during an unfinished setup", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    storeRecord({ passkeys: [entry("01")], pending: pendingOf(true) });
    const page = (category: "security" | "passkeys" | "appearance" | null) => (
      <Settings
        activeCategory={category}
        settings={settingsState()}
        seedPhrase={SEED}
        localNsecSecret={NSEC}
        // A link of the logout dialog asks for both written backups.
        keyBackupRequest="request"
        seedBackupRequest="request"
      />
    );

    // The setup stands in place of the written-backup and passkey controls.
    const view = render(page("security"));
    expect(await screen.findByText(MESSAGES.unverified[0])).toBeVisible();
    expect(screen.getByRole("heading", { level: 1, name: "Security" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "View Seed Phrase" })).toBeNull();
    expect(screen.queryByRole("button", { name: "View nsec" })).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    view.rerender(page("passkeys"));
    expect(await button("Cancel setup")).toBeVisible();
    expect(screen.queryByRole("listitem")).toBeNull();

    // A phone reaches every other place of the account from the list.
    view.rerender(page(null));
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeVisible();
    for (const name of ["Security", "Notifications", "Manage markets", "Log out"])
      expect(await button(name)).toBeVisible();
    expect(screen.getByRole("link", { name: "Help" })).toBeVisible();
    expect(screen.queryByText(MESSAGES.unverified[0])).toBeNull();
    view.rerender(page("appearance"));
    expect(await button("Dark")).toBeVisible();
    expect(screen.queryByText(MESSAGES.unverified[0])).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("shows the card in Japanese", async () => {
    await i18n.changeLanguage("ja");
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    storeRecord({ passkeys: [entry("01")], pending: pendingOf(true) });
    renderCard();

    expect(await button("バックアップを再検証")).toBeVisible();
    fireEvent.click(await button("設定を中止"));
    expect(
      await screen.findByText(
        "バックアップはすでに保存されている可能性があります。設定を中止してもバックアップは削除されません。",
      ),
    ).toBeVisible();
    fireEvent.click(await button("設定を中止"));
    expect(await button("削除")).toBeVisible();
  });
});
