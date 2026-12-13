import "fake-indexeddb/auto";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { hexToBytes } from "@noble/hashes/utils.js";
import { getPublicKey, nip19 } from "nostr-tools";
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
import { DEFAULT_MINT_URL, useWalletStore } from "@/stores/wallet";
import { FakePasskeyAuthenticator } from "@/test/fakePasskeyAuthenticator";
import { installTestLockManager } from "@/test/webLocks";
import type { SettingsState } from "@/types/settings";
import { PasskeySaveButton } from "../PasskeySaveButton";
import { SecretBackupDialogs } from "../SecretBackupDialogs";

const harness = vi.hoisted(() => ({ runtime: null as unknown }));
vi.mock("@/lib/browserPasskeyRuntime", () => ({ browserPasskeyRuntime: () => harness.runtime }));

guardStoredNostrIdentity();

// Fixed test values only.
const NOW_MS = 1_800_000_000_000;
const NSEC = nip19.nsecEncode(hexToBytes("11".repeat(32)));
const PUBLIC_KEY = getPublicKey(hexToBytes("11".repeat(32)));
const SEED =
  "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";

/** The ADR-058 failure table, written out so that the test does not reuse the locale files. */
const MESSAGES: Record<Exclude<PasskeyFailureKind, "no-secret">, readonly [string, string]> = {
  closed: ["The passkey prompt closed.", "パスキーの画面が閉じました。"],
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
  unverified: [
    "Backup unverified. Save again to check it.",
    "バックアップは未確認です。もう一度保存して確認してください。",
  ],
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
    "This device has another key or seed phrase. Log out first, or restore from your written key and seed phrase.",
    "この端末には別の鍵またはシードフレーズがあります。先にログアウトするか、書き留めた鍵とシードフレーズから復元してください。",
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
  const nsec = device.nsec ?? null;
  localStorage.setItem(
    "bitcaster-settings",
    JSON.stringify({
      state: {
        nostrSignerMode: nsec === null ? "none" : "nsec",
        signerSource: nsec === null ? "none" : "implicit-generated",
        signerBackupState: nsec === null ? "none" : "needs_backup",
        nsecSecret: nsec,
        relays: [],
      },
      version: 0,
    }),
  );
  const mnemonic = device.mnemonic ?? "";
  localStorage.setItem(
    "bitcaster-wallet",
    JSON.stringify({
      state: {
        mnemonic,
        walletBackupState: mnemonic === "" ? "none" : "needs_backup",
        mints: [{ url: DEFAULT_MINT_URL }],
        activeMintUrl: DEFAULT_MINT_URL,
      },
      version: 0,
    }),
  );
  await act(async () => {
    await useSettingsStore.persist.rehydrate();
    await useWalletStore.persist.rehydrate();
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
      likedMarketCloseNotifications: false,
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

describe("PasskeySaveButton", () => {
  it("calls create() and the bound get() in the click task, and survives a reload in between", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);

    fireEvent.click(await button("Also save with passkey"));
    expect(fake.credentials.create).toHaveBeenCalledOnce();

    await button("Save backup");
    // A reload keeps the pending enrollment.
    cleanup();
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);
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
      <>
        <PasskeySaveButton secret="seed" variant="settings" />
        <PasskeySaveButton secret="nostr-key" variant="settings" />
      </>,
    );
    fireEvent.click((await screen.findAllByRole("button", { name: "Back up with passkey" }))[0]!);
    await waitFor(() => expect(screen.getAllByText("Saved with passkey")).toHaveLength(2));
    expect(fake.credentials.get).not.toHaveBeenCalled();
    expect(engine.count("PUT")).toBe(1);
  });

  it("shows that a device-bound passkey works only on this device", async () => {
    useProvider(new FakePasskeyAuthenticator({ backupEligible: false }));
    await setDevice({ mnemonic: SEED });
    render(<PasskeySaveButton secret="seed" variant="settings" />);

    fireEvent.click(await button("Back up with passkey"));
    fireEvent.click(await button("Save backup"));

    expect(await screen.findByText("This passkey works only on this device")).toBeVisible();
  });

  it("shows a closed prompt as a notice with its code, and writes only the code to the console", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    fake.rejectNext("create", new DOMException("The user closed it.", "NotAllowedError"));
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);

    fireEvent.click(await button("Also save with passkey"));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("The passkey prompt closed.");
    expect(notice).toHaveTextContent("PK-create-closed-NotAllowedError");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(warn.mock.calls).toEqual([
      ["passkey action failed", "PK-create-closed-NotAllowedError"],
    ]);
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
  });

  it("keeps Save backup after a closed confirmation and adds the provider hint", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);
    fireEvent.click(await button("Also save with passkey"));
    fake.rejectNext("get", new DOMException("The user closed it.", "NotAllowedError"));

    fireEvent.click(await button("Save backup"));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent(
      "The passkey prompt closed. If this happens again, this provider cannot keep a passkey backup. Discard it and use another provider.",
    );
    expect(notice).toHaveTextContent("PK-confirm-closed-NotAllowedError");
    expect(await button("Save backup")).toBeEnabled();
  });

  it("shows an error style for a refused passkey", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    fake.rejectNext("create", new DOMException("Excluded.", "InvalidStateError"));
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);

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
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);

    fireEvent.click(await button("Also save with passkey"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("auth.secretLockUnavailable"));
    expect(alert).toHaveTextContent("PK-create-internal");
    expect(fake.publicKeyCredential.signalUnknownCredential).toHaveBeenCalledOnce();
    expect(localStorage.getItem(PASSKEY_RECORD_STORAGE_KEY)).toBeNull();
  });

  it("shows nothing when the browser offers no passkey or the device has no such secret", async () => {
    await setDevice({ mnemonic: SEED });
    render(<PasskeySaveButton secret="nostr-key" variant="dialog" />);
    harness.runtime = null;
    render(<PasskeySaveButton secret="seed" variant="dialog" />);
    await act(async () => {
      await Promise.resolve();
    });

    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("passkey failure messages", () => {
  it.each(Object.keys(MESSAGES) as Exclude<PasskeyFailureKind, "no-secret">[])(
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
      PASSKEY_FAILURE_KINDS.filter((kind) => kind !== "no-secret").sort(),
    );
    expect(passkeyFailureText(failure("no-secret"), NOW_MS).message).toBeNull();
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
    render(<Settings activeCategory="cashu" settings={settingsState()} seedPhrase={SEED} />);
    const seedBackup = await button("Back up with passkey");
    expect(
      screen.getByRole("button", { name: "View Seed Phrase" }).compareDocumentPosition(seedBackup) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    cleanup();

    render(<Settings activeCategory="nostr" settings={settingsState()} localNsecSecret={NSEC} />);
    const keyBackup = await button("Back up with passkey");
    expect(keyBackup.closest("[data-testid='settings-local-nostr-key']")).not.toBeNull();
    expect(screen.getByRole("button", { name: "View nsec" })).toBeVisible();
  });

  it("shows Back up with passkey in the Nostr card for an imported key", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    render(
      <Settings
        activeCategory="nostr"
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

  /** The open card. The card header is the first child of the card. */
  const card = async () => (await button("Passkeys")).parentElement!;

  /** The settled render after the offer of the runtime. */
  async function settled() {
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("shows no card without a snapshot or a pending enrollment", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    renderCard();
    await settled();

    expect(screen.queryByRole("button", { name: "Passkeys" })).toBeNull();
  });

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
    expect(actions.getByRole("button", { name: "Add passkey" })).toBeVisible();
    expect(actions.getByRole("button", { name: "About passkey backup" })).toBeVisible();
  });

  it("adds a passkey with create() and the bound get() in their click tasks, and shows one action for the pending enrollment", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    const second = useProvider(new FakePasskeyAuthenticator());

    renderCard();

    fireEvent.click(await button("Add passkey"));
    expect(second.credentials.create).toHaveBeenCalledOnce();

    const actions = within(await card());
    const confirm = await actions.findByRole("button", { name: "Save backup" });
    expect(actions.getByRole("button", { name: "Discard" })).toBeVisible();
    expect(actions.queryByRole("button", { name: "Add passkey" })).toBeNull();

    fireEvent.click(confirm);
    expect(second.credentials.get).toHaveBeenCalledOnce();

    await waitFor(() => expect(actions.getAllByRole("button", { name: "Remove" })).toHaveLength(2));
    expect(actions.queryByRole("button", { name: "Save backup" })).toBeNull();
  });

  it("removes a passkey with the bound get() in the click task", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    renderCard(<PasskeySaveButton secret="nostr-key" variant="settings" />);

    fireEvent.click(await button("Remove"));
    expect(fake.credentials.get).toHaveBeenCalledTimes(2);

    expect(await button("Back up with passkey")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Passkeys" })).toBeNull();
    expect(storedRecord()).toEqual({ v: 1, passkeys: [], pending: null });
  });

  it("shows a closed prompt at Remove as a notice with its code, and keeps the passkey", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    await startPasskeyEnrollment();
    await confirmPasskeyEnrollment();
    renderCard();
    fake.rejectNext("get", new DOMException("The user closed it.", "NotAllowedError"));

    fireEvent.click(await button("Remove"));

    const notice = await screen.findByRole("status");
    expect(notice).toHaveTextContent("The passkey prompt closed.");
    expect(notice).toHaveTextContent("PK-remove-closed-NotAllowedError");
    expect(screen.queryByRole("alert")).toBeNull();
    expect(within(await card()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("discards a pending enrollment at once when no snapshot write started, also after a reload", async () => {
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    renderCard(<PasskeySaveButton secret="nostr-key" variant="settings" />);
    fireEvent.click(await button("Back up with passkey"));
    const actions = within(await card());
    expect(await actions.findByRole("button", { name: "Save backup" })).toBeVisible();
    const [credentialId] = [...fake.passkeys.keys()];
    // A reload keeps the pending enrollment.
    cleanup();
    renderCard(<PasskeySaveButton secret="nostr-key" variant="settings" />);

    fireEvent.click(await button("Discard"));

    expect(await button("Back up with passkey")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Passkeys" })).toBeNull();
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
    fireEvent.click(await button("Discard"));

    const warning = await screen.findByText(
      "A backup may already exist. Discarding setup will not delete it.",
    );
    expect(warning).toBeVisible();
    expect(storedRecord()).toMatchObject({ pending: pendingOf(true) });
    fireEvent.click(await button("Cancel"));
    expect(screen.queryByText(warning.textContent!)).toBeNull();
    expect(fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();

    fireEvent.click(await button("Discard"));
    const panel = (await screen.findByText(warning.textContent!)).parentElement!;
    fireEvent.click(within(panel).getByRole("button", { name: "Discard" }));

    await waitFor(() => expect(storedRecord()).toEqual({ v: 1, passkeys, pending: null }));
    expect(fake.publicKeyCredential.signalUnknownCredential).not.toHaveBeenCalled();
    expect(within(await card()).getAllByRole("listitem")).toHaveLength(1);
  });

  it("shows the card in Japanese", async () => {
    await i18n.changeLanguage("ja");
    await setDevice({ nsec: NSEC, mnemonic: SEED });
    storeRecord({ passkeys: [entry("01")], pending: pendingOf(true) });
    renderCard();

    const actions = within(await button("パスキー").then((header) => header.parentElement!));
    expect(actions.getByRole("button", { name: "削除" })).toBeVisible();
    expect(actions.getByRole("button", { name: "バックアップを保存" })).toBeVisible();
    fireEvent.click(actions.getByRole("button", { name: "破棄" }));
    expect(
      await actions.findByText(
        "バックアップはすでに保存されている可能性があります。設定を破棄してもバックアップは削除されません。",
      ),
    ).toBeVisible();
  });
});
