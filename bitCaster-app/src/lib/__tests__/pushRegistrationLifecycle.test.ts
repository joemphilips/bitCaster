import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { hexToBytes } from "@noble/hashes/utils.js";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { renderHook } from "@testing-library/react";
import { installTestLockManager } from "@/test/webLocks";
import { openSecretWriterTab, publicKeyOf, storedState, until } from "@/test/secretWriterTabs";
import { installFakePushManager, pushKey } from "@/test/fakePushManager";
import { registerEmptyIndex, storeBrowserAccount, storeState } from "@/test/secretWriterTabs";
import { ACCOUNT_REMOVAL_KEY as marker, readBrowserAccountState } from "../browserAccountState";
import { SEED_2 } from "@/test/passkeyRestoreFixture";
import type { Notification } from "@/stores/notifications";

// ADR-059 decision 4: logout ends the push registration of this browser.
// Each tab of this file has its own modules over one localStorage and one push manager.
vi.mock("../kormir", () => ({ setPendingKormirNsec: vi.fn() }));
vi.mock("@nostr-dev-kit/ndk-wallet", () => ({ NDKNWCWallet: class {} }));
vi.mock("../browserNostrProfile", () => ({
  captureBrowserNostrProfileSelection: vi.fn().mockRejectedValue(new Error("No relay fixture")),
}));
vi.mock("../browserWalletStoragePersistence", () => ({
  requestBrowserWalletStoragePersistence: vi.fn(),
}));

const NSEC = nip19.nsecEncode(hexToBytes("11".repeat(32)));
const OTHER = publicKeyOf(nip19.nsecEncode(hexToBytes("22".repeat(32))));
const ACCOUNT = publicKeyOf(NSEC);
const R1 = "00000000-0000-4000-8000-000000000001";
const R2 = "00000000-0000-4000-8000-000000000002";
const registration = (registrationId: string) =>
  Response.json({
    registrationId,
    pushServiceHost: "fcm.googleapis.com",
    registeredAt: "2026-12-15T00:00:00Z",
  });

/** A suspended tab runs its queued messages only when the test wakes it. */
class HeldChannel {
  static opened: HeldChannel[] = [];
  private readonly held: unknown[] = [];
  private readonly listeners: ((event: MessageEvent) => void)[] = [];
  constructor(readonly name: string) {
    HeldChannel.opened.push(this);
  }
  postMessage(data: unknown) {
    for (const other of HeldChannel.opened)
      if (other !== this && other.name === this.name) other.held.push(data);
  }
  addEventListener(_type: "message", listener: (event: MessageEvent) => void) {
    this.listeners.push(listener);
  }
  close() {}
  wake() {
    for (const data of this.held.splice(0))
      for (const listener of this.listeners) listener(new MessageEvent("message", { data }));
  }
}

let locks: ReturnType<typeof installTestLockManager>;
let push: ReturnType<typeof installFakePushManager>;
let engineReachable: boolean;
let requests: { method: string; path: string; signer: string | null }[];
let vapidKey: string;
let register: () => Response | Promise<Response>;

function stubTabChannelAndEngine() {
  vi.stubGlobal("BroadcastChannel", HeldChannel);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init: RequestInit = {}) => {
      const { pathname: path } = new URL(input);
      // The mint is not reachable in unit tests. A wallet keeps its seed without it.
      if (!path.startsWith("/api/v1/") || !engineReachable) throw new TypeError("unreachable");
      const method = init.method ?? "GET";
      const header = new Headers(init.headers).get("authorization");
      const signer = header
        ? (JSON.parse(atob(header.slice(6))) as { pubkey: string }).pubkey
        : null;
      requests.push({ method, path, signer });
      if (path === "/api/v1/web-push/vapid-public-key")
        return Response.json({ publicKey: vapidKey });
      if (method === "POST") return register();
      return new Response(null, { status: 204 });
    }),
  );
}

/** Open a tab. A tab opened after a login loads the stored key, as at a page load. */
async function openTab(login: "login" | "stored") {
  const channels = HeldChannel.opened.length;
  const tab = await openSecretWriterTab();
  if (login === "login")
    expect(await tab.identity.userConnectNsecIdentity(NSEC)).toEqual({ ok: true });
  else await tab.identity.rehydratePersistedNostrIdentity();
  const { getNdk } = await import("../nostr");
  const { createAuthenticatedBrowserEngineClient } = await import("../markets");
  const { useNotificationsStore } = await import("@/stores/notifications");
  return {
    ...tab,
    notices: useNotificationsStore,
    channel: HeldChannel.opened.at(channels) as HeldChannel | undefined,
    push: await import("../pushRegistration"),
    account: () => {
      const signer = getNdk().signer!;
      return { signer, engine: createAuthenticatedBrowserEngineClient(signer) };
    },
  };
}

async function confirmRemoval(tab: Awaited<ReturnType<typeof openTab>>) {
  const remove = tab.identity.prepareAccountRemoval();
  return remove((await remove())!);
}

async function removeAccount(tab: Awaited<ReturnType<typeof openTab>>) {
  expect(await confirmRemoval(tab)).toBeNull();
}

function notice(id: string): Notification {
  return {
    id,
    kind: "Filled",
    orderId: id,
    marketId: "condition-yes",
    filledAmountSubunits: 1,
    remainingAmountSubunits: 0,
    unit: "sat",
    occurredAt: 1,
    read: false,
  };
}

beforeAll(async () => {
  // The first load transforms the store and signer modules. Later tabs reuse the transform.
  stubTabChannelAndEngine();
  await openSecretWriterTab();
}, 60_000);

beforeEach(() => {
  localStorage.clear();
  locks = installTestLockManager();
  push = installFakePushManager();
  engineReachable = true;
  requests = [];
  vapidKey = pushKey(1).text;
  register = () => registration(R1);
  stubTabChannelAndEngine();
});
afterEach(() => {
  push.restore();
  locks.restore();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it("logout ends the registration with the account signer and unsubscribes the browser", async () => {
  const tab = await openTab("login");
  expect(await tab.push.enablePushNotifications(tab.account())).toBe("registered");
  requests = [];
  const signer = tab.account().signer;
  const guard = vi.fn();
  const revoke = tab.push.revokePushRegistration;
  vi.spyOn(tab.push, "revokePushRegistration").mockImplementationOnce((account, check) =>
    revoke(account, async () => {
      await check!();
      guard();
    }),
  );
  const write = vi.spyOn(Storage.prototype, "setItem");
  let cleared = false;
  const clear = tab.notices.getState().clearAccountNotices;
  vi.spyOn(tab.notices.getState(), "clearAccountNotices").mockImplementation(() => {
    expect(requests.at(-1)?.method).toBe("DELETE");
    expect(push.manager.current).toBeNull();
    expect(tab.account().signer === signer).toBe(true);
    const index = write.mock.calls.findIndex(([name]) => name === marker);
    expect(guard).toHaveBeenCalledTimes(2);
    const lastGuard = guard.mock.invocationCallOrder[1];
    expect(write.mock.invocationCallOrder[index]).toBeGreaterThan(lastGuard);
    expect(JSON.parse(localStorage.getItem(marker)!)).toEqual({
      walletId: null,
      publicKey: ACCOUNT,
    });
    cleared = true;
    clear();
  });

  await removeAccount(tab);
  expect(cleared).toBe(true);

  expect(requests).toEqual([
    { method: "DELETE", path: `/api/v1/account/push-registrations/${R1}`, signer: ACCOUNT },
  ]);
  expect(push.manager.current).toBeNull();
  expect(storedState("bitcaster-settings").nsecSecret).toBeNull();
});

/** A bell notice of the account (ADR-059 decision 4): a followed creator's market or a bookmark notice. */
function accountNotice(kind: "market_created" | "market_resolved" | "market_closed"): Notification {
  return { ...notice(`condition-${kind}`), kind, orderId: "", marketId: "condition" };
}

it("logout clears the account bell notices and wallet order notices", async () => {
  const tab = await openTab("login");
  tab.notices.getState().add(notice("order"));
  tab.notices.getState().add(accountNotice("market_closed"));
  tab.notices
    .getState()
    .addAccountNotices(ACCOUNT, [
      accountNotice("market_created"),
      accountNotice("market_resolved"),
    ]);

  await removeAccount(tab);

  expect(tab.notices.getState()).toMatchObject({ items: [], accountNotices: null });
});

it("logout finishes and unsubscribes when the engine cannot be reached", async () => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  engineReachable = false;

  await removeAccount(tab);

  expect(push.manager.current).toBeNull();
  expect(storedState("bitcaster-settings").nsecSecret).toBeNull();
});

it("a removed account gets no push: its registration ends and no tab subscribes it again", async () => {
  const removing = await openTab("login");
  await removing.push.enablePushNotifications(removing.account());
  // A suspended tab still signs for the account.
  const suspended = await openTab("stored");
  requests = [];

  await removeAccount(removing);

  expect(requests).toEqual([
    { method: "DELETE", path: `/api/v1/account/push-registrations/${R1}`, signer: ACCOUNT },
  ]);
  expect(push.manager.current).toBeNull();
  // The suspended tab wakes and checks its subscription before it reads the storage events.
  expect(await suspended.push.syncPushRegistration(suspended.account())).toBe("off");
  expect(push.manager.subscribe).toHaveBeenCalledOnce();
  expect(requests).toHaveLength(1);
});

it("a suspended tab does not store old notifications again after it wakes", async () => {
  localStorage.setItem(
    "bitcaster-notifications",
    JSON.stringify({ state: { items: [notice("old")] }, version: 0 }),
  );
  const removing = await openTab("login");
  const suspended = await openTab("stored");
  const current = await openTab("stored");
  expect(suspended.notices.getState().items).toEqual([notice("old")]);

  await removeAccount(removing);
  // Another account and wallet are installed before the suspended tab reads a storage event.
  expect(await removing.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });

  removing.notices.getState().add(notice("current"));
  await current.wallet.persist.rehydrate();
  await current.identity.reloadStoredIdentity();
  expect(current.notices.getState().items).toEqual([notice("current")]);
  current.channel!.wake();
  // The tab wakes. It runs its queued message, then it reads the storage events.
  suspended.channel!.wake();
  await until(suspended.notices, (state) => state.items[0]?.id === "current");
  expect(current.notices.getState().items).toEqual([notice("current")]);
  for (const key of ["bitcaster-wallet", "bitcaster-settings"])
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  const seed = storedState("bitcaster-wallet").mnemonic;
  await until(suspended.wallet, (state) => state.mnemonic === seed);
  // The tab also installs the signer of the new account. Its writes end before the next test.
  await until(suspended.settings, (state) => state.signerConnectionStatus === "connected");
  suspended.notices.getState().add(notice("new"));

  const stored = JSON.parse(localStorage.getItem("bitcaster-notifications") ?? "{}");
  expect(stored.state.items).toEqual([notice("new"), notice("current")]);
});

it("marker quota failure preserves the account and reports a safe error", async () => {
  storeBrowserAccount({});
  const tab = await openTab("stored");
  await registerEmptyIndex();
  const before = tab.wallet.getState().mnemonic;
  const write = Storage.prototype.setItem;
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, value) {
    if (key === marker) throw new Error("sensitive detail");
    write.call(this, key, value);
  });
  await expect(removeAccount(tab)).rejects.toThrow(
    (await import("@/i18n")).default.t("auth.secretStorageUnavailable"),
  );
  expect(localStorage.getItem(marker)).toBeNull();
  expect(storedState("bitcaster-wallet").mnemonic === before).toBe(true);
  expect(storedState("bitcaster-settings").nsecSecret === NSEC).toBe(true);
});

const steps = [
  "notifications",
  "settings",
  "settings-2",
  "restore-db",
  "wallet-db",
  "pending-trades",
  "held-position-close-markers",
  "activity-log",
  "notifications-2",
  "held-position-close-markers-2",
  "activity-log-2",
  "notifications-3",
  "passkey-snapshots",
  "wallet",
  "order-failures",
  "onchain-deposit-waits",
  "onchain-deposit-notices",
];
it.each(steps)("resumes on reload after deleting %s", async (step) => {
  storeBrowserAccount({});
  const tab = await openTab("stored");
  await registerEmptyIndex();
  const { db } = await import("@/stores/proof-db");
  const { activeBrowserWalletScopeId, browserWalletIdFromMnemonic } =
    await import("../browserWalletProfile");
  const restore = (await import("@/stores/seed-restore-db")).seedRestoreDatabase(
    activeBrowserWalletScopeId()!,
  );
  await restore.open();
  const walletId = browserWalletIdFromMnemonic(tab.wallet.getState().mnemonic);
  const counts = new Map<string, number>();
  function stop(key: string) {
    if (!localStorage.getItem(marker)) return;
    const n = (counts.get(key) ?? 0) + 1;
    counts.set(key, n);
    if ((n === 1 ? key : key + "-" + n) === "bitcaster-" + step) throw new Error("stop");
  }
  const { setItem, removeItem } = Storage.prototype;
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation((key, value) => {
    setItem.call(localStorage, key, value);
    stop(key);
  });
  const remove = vi.spyOn(Storage.prototype, "removeItem").mockImplementation((key) => {
    if (key === "bitcaster-pending-trades") stop("bitcaster-wallet-db");
    removeItem.call(localStorage, key);
    stop(key);
  });
  if (step === "restore-db")
    vi.spyOn(db, "close").mockImplementationOnce(() => stop("bitcaster-restore-db"));
  await expect(removeAccount(tab)).rejects.toThrow();
  expect(JSON.parse(localStorage.getItem(marker)!)).toEqual({ walletId, publicKey: ACCOUNT });
  db.close();
  restore.close();
  if (step === "notifications") {
    counts.clear();
    const failed = await openSecretWriterTab();
    expect(await failed.identity.resumeAccountRemoval()).toBe(false);
    const { useToastStore } = await import("@/stores/toast");
    expect(useToastStore.getState().toasts[0].type).toBe("error");
    expect(localStorage.getItem(marker)).not.toBeNull();
  }
  set.mockRestore();
  remove.mockRestore();
  const next = await openSecretWriterTab();
  expect(await next.identity.resumeAccountRemoval()).toBe(true);
  expect(readBrowserAccountState(localStorage)).toEqual({ kind: "visitor" });
  for (const name of [db.name, restore.name])
    expect(await indexedDB.databases()).not.toContainEqual(expect.objectContaining({ name }));
});

it.each(["seed", "pair", "key", "unreadable"])("preserves other secrets (%s)", async (change) => {
  storeBrowserAccount({});
  const { browserWalletIdFromMnemonic } = await import("../browserWalletProfile");
  const walletId = browserWalletIdFromMnemonic(storedState("bitcaster-wallet").mnemonic as string);
  const raw = change === "unreadable" ? "{" : JSON.stringify({ walletId, publicKey: ACCOUNT });
  localStorage.setItem(marker, raw);
  if (change === "seed") storeState("bitcaster-wallet", { mnemonic: SEED_2 });
  if (change === "pair") storeState("bitcaster-wallet", { pairedPubkey: OTHER });
  if (change === "key") storeState("bitcaster-settings", { nsecSecret: "22".repeat(32) });
  const tab = await openSecretWriterTab();
  const before = ["bitcaster-settings", "bitcaster-wallet"].map((k) => localStorage.getItem(k));
  const deleted = vi.spyOn(indexedDB, "deleteDatabase");
  expect(await tab.identity.resumeAccountRemoval()).toBe(change !== "unreadable");
  expect(localStorage.getItem(marker)).toBe(change === "unreadable" ? raw : null);
  expect(deleted).not.toHaveBeenCalled();
  expect(localStorage.getItem("bitcaster-settings") === before[0]).toBe(true);
  expect(localStorage.getItem("bitcaster-wallet") === before[1]).toBe(true);
});

it("a resume that waits too long for the wallet keeps the marker and the account", async () => {
  storeBrowserAccount({});
  const { browserWalletIdFromMnemonic } = await import("../browserWalletProfile");
  const { deriveDurableCustodyScopeId } = await import("@bitcaster/client-sdk/durableCustody");
  const walletId = browserWalletIdFromMnemonic(storedState("bitcaster-wallet").mnemonic as string)!;
  const raw = JSON.stringify({ walletId, publicKey: ACCOUNT });
  localStorage.setItem(marker, raw);
  const before = localStorage.getItem("bitcaster-wallet");
  const name = `bitcaster:wallet-profile:${deriveDurableCustodyScopeId({ scopeKind: "wallet", walletId })}`;
  // Another tab holds the wallet for a payment. The test stops the wait in place of its timer.
  let release!: () => void;
  const payment = locks.manager.request(name, () => new Promise<void>((r) => (release = r)));
  const wait = new AbortController();
  vi.spyOn(AbortSignal, "timeout")
    .mockReturnValueOnce(new AbortController().signal)
    .mockReturnValueOnce(wait.signal);
  try {
    const tab = await openSecretWriterTab();
    const requested = locks.manager.nextRequest(name);
    const resume = tab.identity.resumeAccountRemoval();
    await requested;
    wait.abort(new DOMException("The operation timed out.", "TimeoutError"));
    expect(await resume).toBe(false);
    const { useToastStore } = await import("@/stores/toast");
    const i18n = (await import("@/i18n")).default;
    expect(useToastStore.getState().toasts[0].message).toBe(i18n.t("auth.secretLockBusy"));
  } finally {
    release();
    await payment;
  }
  expect(localStorage.getItem(marker)).toBe(raw);
  expect(localStorage.getItem("bitcaster-wallet") === before).toBe(true);
});

it("resumes the local Push cleanup without an engine request", async () => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  localStorage.setItem(marker, JSON.stringify({ walletId: null, publicKey: ACCOUNT }));
  requests = [];
  expect(await (await openSecretWriterTab()).identity.resumeAccountRemoval()).toBe(true);
  expect(requests).toEqual([]);
  expect(push.manager.current).toBeNull();
});

it.each(["changed", "unavailable"])("keeps Push when the extension is %s", async (loss) => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  const subscription = push.manager.current;
  storeBrowserAccount({ mode: "nip07" });
  vi.stubGlobal(
    "nostr",
    loss === "changed" ? { getPublicKey: async () => "22".repeat(32) } : undefined,
  );
  requests = [];
  const next = await openTab("stored");
  expect(next.settings.getState().signerConnectionStatus).toBe("disconnected");
  expect(next.push.pushNotificationsOn(ACCOUNT)).toBe(true);
  expect(push.manager.current).toBe(subscription);
  expect(requests).toEqual([]);
});

/** Run the check of the hook in `tab`, as at a start of the app. */
async function startCheck() {
  const { usePushRegistrationSync } = await import("@/hooks/usePushRegistrationSync");
  renderHook(() => usePushRegistrationSync());
}

it("a signer of another account sends nothing to the engine for this account's record", async () => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  // A check would register again: the engine key changed.
  vapidKey = pushKey(2).text;
  requests = [];
  // The signer changes before the settings of this tab show the other account.
  (await import("../nostr")).getNdk().signer = new NDKPrivateKeySigner("22".repeat(32));

  await startCheck();
  await removeAccount(tab);

  expect(requests.filter(({ method }) => method !== "GET")).toEqual([]);
});

it("preserves delivery if an order appears while the engine ends the registration", async () => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  const subscription = push.manager.current;
  const engine = fetch;
  vi.stubGlobal("fetch", (url: string, init: RequestInit) => {
    if (init.method === "DELETE")
      localStorage.setItem(
        "bitcaster-pending-trades",
        JSON.stringify({ state: { byOrderId: { new: {} } } }),
      );
    return engine(url, init);
  });
  register = () => registration(R2);
  expect(await confirmRemoval(tab)).toMatchObject({ pending: true });
  expect(localStorage.getItem(marker)).toBeNull();
  expect(push.manager.current).toBe(subscription);
  expect(tab.push.pushNotificationsOn(ACCOUNT)).toBe(true);
  expect(requests.at(-1)?.method).toBe("POST");
});

it.each([true, false])("rechecks orders after a push check (new order=%s)", async (order) => {
  const tab = await openTab("login");
  await tab.push.enablePushNotifications(tab.account());
  vapidKey = pushKey(2).text;
  let posted!: () => void;
  let answer!: (response: Response) => void;
  const registering = new Promise<void>((resolve) => (posted = resolve));
  register = () => {
    posted();
    return new Promise((resolve) => (answer = resolve));
  };
  requests = [];

  await startCheck();
  await registering;
  const revoke = tab.push.revokePushRegistration;
  const revoking = new Promise<void>((resolve) => {
    vi.spyOn(tab.push, "revokePushRegistration").mockImplementationOnce((...args) => {
      resolve();
      return revoke(...args);
    });
  });
  const loggedOut = confirmRemoval(tab);
  await revoking;
  if (order)
    localStorage.setItem(
      "bitcaster-pending-trades",
      JSON.stringify({ state: { byOrderId: { new: {} } } }),
    );
  answer(registration(R2));
  if (order) {
    expect(await loggedOut).toMatchObject({ pending: true });
    expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
    expect(tab.push.pushNotificationsOn(ACCOUNT)).toBe(true);
    expect(push.manager.current).not.toBeNull();
    expect(tab.account().signer.pubkey).toBe(ACCOUNT);
    return;
  }

  expect(await loggedOut).toBeNull();
  expect(push.manager.current).toBeNull();
  expect(requests.filter(({ method }) => method === "DELETE")).toEqual([
    { method: "DELETE", path: `/api/v1/account/push-registrations/${R2}`, signer: ACCOUNT },
  ]);
});
