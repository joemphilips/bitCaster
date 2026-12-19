import "fake-indexeddb/auto";
import { afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import { nip19 } from "nostr-tools";
import { hexToBytes } from "@noble/hashes/utils.js";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { renderHook } from "@testing-library/react";
import { installTestLockManager } from "@/test/webLocks";
import { openSecretWriterTab, publicKeyOf, storedState, until } from "@/test/secretWriterTabs";
import { installFakePushManager, pushKey } from "@/test/fakePushManager";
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

async function removeAccount(tab: Awaited<ReturnType<typeof openTab>>) {
  const remove = tab.identity.prepareAccountRemoval();
  expect(await remove((await remove())!)).toBeNull();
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
  let cleared = false;
  const clear = tab.notices.getState().clearAccountNotices;
  vi.spyOn(tab.notices.getState(), "clearAccountNotices").mockImplementation(() => {
    expect(requests.at(-1)?.method).toBe("DELETE");
    expect(push.manager.current).toBeNull();
    expect(tab.account().signer === signer).toBe(true);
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
  expect(suspended.notices.getState().items).toEqual([notice("old")]);

  await removeAccount(removing);
  // Another account and wallet are installed before the suspended tab reads a storage event.
  expect(await removing.identity.createGeneratedNostrIdentity()).toEqual({ ok: true });

  // The tab wakes. It runs its queued message, then it reads the storage events.
  suspended.channel?.wake();
  for (const key of ["bitcaster-wallet", "bitcaster-settings"])
    window.dispatchEvent(new StorageEvent("storage", { key, storageArea: localStorage }));
  const seed = storedState("bitcaster-wallet").mnemonic;
  await until(suspended.wallet, (state) => state.mnemonic === seed);
  // The tab also installs the signer of the new account. Its writes end before the next test.
  await until(suspended.settings, (state) => state.signerConnectionStatus === "connected");
  suspended.notices.getState().add(notice("new"));

  const stored = JSON.parse(localStorage.getItem("bitcaster-notifications") ?? "{}");
  expect(stored.state.items).toEqual([notice("new")]);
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
  await expect(removeAccount(tab)).rejects.toThrow(
    (await import("@/i18n")).default.t("auth.unfinished"),
  );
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
  const loggedOut = removeAccount(tab);
  await revoking;
  if (order)
    localStorage.setItem(
      "bitcaster-pending-trades",
      JSON.stringify({ state: { byOrderId: { new: {} } } }),
    );
  answer(registration(R2));
  if (order) {
    await expect(loggedOut).rejects.toThrow((await import("@/i18n")).default.t("auth.unfinished"));
    expect(requests.some(({ method }) => method === "DELETE")).toBe(false);
    expect(tab.push.pushNotificationsOn(ACCOUNT)).toBe(true);
    expect(push.manager.current).not.toBeNull();
    expect(tab.account().signer.pubkey).toBe(ACCOUNT);
    return;
  }

  await loggedOut;
  expect(push.manager.current).toBeNull();
  expect(requests.filter(({ method }) => method === "DELETE")).toEqual([
    { method: "DELETE", path: `/api/v1/account/push-registrations/${R2}`, signer: ACCOUNT },
  ]);
});
