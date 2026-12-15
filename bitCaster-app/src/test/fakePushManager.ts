import { vi } from "vitest";

/** A VAPID public key in the uncompressed P-256 form (65 bytes). The fake does not check the point. */
export function pushKey(fill: number) {
  const bytes = new Uint8Array(65).fill(fill);
  bytes[0] = 4;
  return { bytes, text: Buffer.from(bytes).toString("base64url") };
}

const P256DH = pushKey(7).bytes;
const AUTH = new Uint8Array(16).fill(9);
const endpoint = (n: number) => `https://fcm.googleapis.com/fcm/send/fake-${n}`;

class FakeSubscription {
  readonly options: {
    readonly userVisibleOnly: boolean;
    readonly applicationServerKey: ArrayBuffer;
  };
  readonly unsubscribe = vi.fn(async () => {
    if (this.manager.current !== this) return false;
    this.manager.current = null;
    return true;
  });

  constructor(
    readonly endpoint: string,
    key: Uint8Array,
    private readonly manager: FakePushManager,
  ) {
    this.options = { userVisibleOnly: true, applicationServerKey: key.slice().buffer };
  }

  getKey(name: "p256dh" | "auth"): ArrayBuffer {
    return (name === "p256dh" ? P256DH : AUTH).slice().buffer;
  }
}

/** The push manager of the service worker registration. It is shared by every tab of the browser. */
class FakePushManager {
  current: FakeSubscription | null = null;
  private subscriptions = 0;

  readonly getSubscription = vi.fn(async () => this.current);
  readonly subscribe = vi.fn(
    async (options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
      const key = new Uint8Array(options.applicationServerKey);
      if (this.current) {
        // As in the Push API: the same key gives the same subscription; another key is refused.
        const currentKey = new Uint8Array(this.current.options.applicationServerKey);
        if (currentKey.every((byte, i) => byte === key[i])) return this.current;
        throw new DOMException("Another applicationServerKey is in use.", "InvalidStateError");
      }
      this.current = new FakeSubscription(endpoint(++this.subscriptions), key, this);
      return this.current;
    },
  );
}

/**
 * Install a service worker registration with push and a notice permission. The browser ask
 * (`Notification.requestPermission`) gives `answer`, as the user would.
 */
export function installFakePushManager({
  permission = "granted" as NotificationPermission,
  answer = "granted" as NotificationPermission,
} = {}) {
  const manager = new FakePushManager();
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: { getRegistration: async () => ({ pushManager: manager }) },
  });
  const notification = {
    permission,
    requestPermission: vi.fn(async () => {
      if (notification.permission === "default") notification.permission = answer;
      return notification.permission;
    }),
  };
  Object.defineProperty(globalThis, "Notification", { configurable: true, value: notification });
  Object.defineProperty(globalThis, "PushManager", { configurable: true, value: FakePushManager });
  return {
    manager,
    notification,
    endpoint,
    p256dh: Buffer.from(P256DH).toString("base64url"),
    auth: Buffer.from(AUTH).toString("base64url"),
    permission(value: NotificationPermission) {
      notification.permission = value;
    },
    restore() {
      Reflect.deleteProperty(navigator, "serviceWorker");
      Reflect.deleteProperty(globalThis, "Notification");
      Reflect.deleteProperty(globalThis, "PushManager");
    },
  };
}
