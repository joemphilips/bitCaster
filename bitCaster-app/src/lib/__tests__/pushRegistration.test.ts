import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  PUSH_REVOKE_TIMEOUT_MS,
  enablePushNotifications,
  revokePushRegistration,
  syncPushRegistration,
} from "../pushRegistration";
import { installFakePushManager, pushKey } from "@/test/fakePushManager";

const ALICE = "a1".repeat(32);
const BOB = "b2".repeat(32);
const R1 = "00000000-0000-4000-8000-000000000001";
const R2 = "00000000-0000-4000-8000-000000000002";
const K1 = pushKey(1);
const K2 = pushKey(2);

function registration(registrationId: string) {
  return {
    registrationId,
    pushServiceHost: "fcm.googleapis.com",
    registeredAt: "2026-12-15T00:00:00Z",
  };
}

describe("push registration of this browser", () => {
  let push: ReturnType<typeof installFakePushManager>;
  let engine: {
    getVapidPublicKey: ReturnType<typeof vi.fn>;
    registerPush: ReturnType<typeof vi.fn>;
    endPushRegistration: ReturnType<typeof vi.fn>;
  };
  const as = (pubkey: string) => ({ signer: { pubkey }, engine: engine as never });
  const sync = (subject = ALICE) => syncPushRegistration(as(subject));

  beforeEach(() => {
    localStorage.clear();
    push = installFakePushManager();
    engine = {
      getVapidPublicKey: vi.fn().mockResolvedValue(K1.text),
      registerPush: vi.fn().mockResolvedValue(registration(R1)),
      endPushRegistration: vi.fn().mockResolvedValue(undefined),
    };
  });
  afterEach(() => {
    vi.useRealTimers();
    push.restore();
  });

  it("subscribes with the engine key and registers the endpoint and keys once", async () => {
    expect(await enablePushNotifications(as(ALICE))).toBe("registered");
    expect(push.manager.subscribe).toHaveBeenCalledWith({
      userVisibleOnly: true,
      applicationServerKey: K1.bytes,
    });
    expect(engine.registerPush).toHaveBeenCalledWith({
      endpoint: push.endpoint(1),
      p256dh: push.p256dh,
      auth: push.auth,
    });

    // A start and a return to the tab find the same subscription and register nothing.
    expect(await sync()).toBe("current");
    expect(engine.registerPush).toHaveBeenCalledOnce();
  });

  it("a VAPID key change gives one new registration that replaces the old one", async () => {
    await enablePushNotifications(as(ALICE));
    const old = push.manager.current!;
    engine.getVapidPublicKey.mockResolvedValue(K2.text);
    engine.registerPush.mockRejectedValueOnce(new TypeError("offline"));

    // The registration fails after the new subscription. The next start repeats it.
    await expect(sync()).rejects.toThrow("offline");
    engine.registerPush.mockResolvedValue(registration(R2));
    expect(await sync()).toBe("registered");
    expect(await sync()).toBe("current");

    expect(old.unsubscribe).toHaveBeenCalledOnce();
    expect(push.manager.subscribe).toHaveBeenLastCalledWith({
      userVisibleOnly: true,
      applicationServerKey: K2.bytes,
    });
    expect(engine.registerPush.mock.calls.slice(1)).toEqual([
      [
        {
          endpoint: push.endpoint(2),
          p256dh: push.p256dh,
          auth: push.auth,
          replacesRegistrationId: R1,
        },
      ],
      [
        {
          endpoint: push.endpoint(2),
          p256dh: push.p256dh,
          auth: push.auth,
          replacesRegistrationId: R1,
        },
      ],
    ]);
  });

  it("does nothing for an account that did not turn notices on in this browser", async () => {
    await enablePushNotifications(as(BOB));
    engine.registerPush.mockClear();
    push.manager.subscribe.mockClear();

    expect(await sync(ALICE)).toBe("off");
    push.permission("default");
    expect(await sync(BOB)).toBe("off");
    expect(await enablePushNotifications(as(ALICE))).toBe("off");

    expect(push.manager.subscribe).not.toHaveBeenCalled();
    expect(engine.registerPush).not.toHaveBeenCalled();
  });

  it("ends the registration within the bound, then unsubscribes and forgets it", async () => {
    await enablePushNotifications(as(ALICE));
    vi.useFakeTimers();
    // The engine does not answer.
    engine.endPushRegistration.mockReturnValue(new Promise(() => {}));
    let settled = false;
    const revoked = revokePushRegistration(as(ALICE)).then(() => (settled = true));

    await vi.advanceTimersByTimeAsync(PUSH_REVOKE_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await revoked;

    expect(PUSH_REVOKE_TIMEOUT_MS).toBe(5_000);
    const [registrationId, signal] = engine.endPushRegistration.mock.calls[0];
    expect(registrationId).toBe(R1);
    expect((signal as AbortSignal).aborted).toBe(true);
    expect(push.manager.current).toBeNull();
    vi.useRealTimers();
    expect(await sync()).toBe("off");
    expect(push.manager.subscribe).toHaveBeenCalledOnce();
  });
});
