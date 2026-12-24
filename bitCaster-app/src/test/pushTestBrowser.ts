import { act } from "@testing-library/react";
import { installTestLockManager } from "./webLocks";
import * as profile from "@/lib/browserNostrProfile";
import { onTestFinished, vi } from "vitest";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { getNdk } from "@/lib/nostr";
import { listenForInstallPrompt } from "@/lib/pushPermission";
import { useSettingsStore } from "@/stores/settings";
import { installFakePushManager, pushKey } from "./fakePushManager";

export function stubContactRelay(offline = false) {
  const locks = installTestLockManager();
  let list: import("nostr-tools/pure").Event | undefined;
  const stub = vi.spyOn(profile, "contactTransport").mockImplementation((signal) => ({
    signal,
    async query(_url, _filters, receive) {
      if (offline) throw new Error();
      if (list) receive(list);
    },
    async publish(_url, event) {
      list = event;
      return "accepted";
    },
  }));
  onTestFinished(() => {
    locks.restore();
    stub.mockRestore();
  });
  return locks.manager;
}

export const PUSH_TEST_SIGNER = new NDKPrivateKeySigner("11".repeat(32));
export const PUSH_TEST_REGISTRATION_ID = "00000000-0000-4000-8000-000000000001";

/** The platform parts of browser user agents (ADR-059 decision 5). */
export const USER_AGENTS = {
  ios: "Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Mobile/15E148 Safari/604.1",
  android: "Mozilla/5.0 (Linux; Android 15; Pixel 9) Chrome/131.0.0.0 Mobile Safari/537.36",
  desktop: "Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0.0.0 Safari/537.36",
} as const;

/**
 * The account resources of the REST contract that the push views use, with the real SDK client.
 * `refuse` refuses each change except a push registration. It records each request.
 */
export function stubAccountEngine({ refuse = false, failRegistration = false } = {}) {
  const settings: Record<string, boolean> = {
    autoBookmark: true,
    resolutionNotices: false,
    creationNotices: true,
  };
  const requests: string[] = [];
  let held: Promise<void> | null = null;
  let release = () => {};
  const reads: Record<string, unknown> = {
    "/api/v1/account/settings": settings,
    "/api/v1/web-push/vapid-public-key": { publicKey: pushKey(1).text },
    "/api/v1/account/bookmarks": { conditionIds: [] },
    "/api/v1/account/follows": { pubkeys: [], createdAt: null, eventId: null },
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const { pathname } = new URL(String(input));
      const method = init.method ?? "GET";
      requests.push(`${method} ${pathname}`);
      if (method === "GET" && pathname in reads) return Response.json(reads[pathname]);
      if (method === "POST" && pathname === "/api/v1/account/push-registrations") {
        await held;
        if (failRegistration) return new Response(null, { status: 503 });
        const registration = {
          registrationId: PUSH_TEST_REGISTRATION_ID,
          pushServiceHost: "fcm.googleapis.com",
          registeredAt: "2026-12-15T00:00:00Z",
        };
        return Response.json(registration, { status: 201 });
      }
      if (refuse) return new Response(null, { status: 503 });
      if (pathname === "/api/v1/account/follows") return Response.json(reads[pathname]);
      const setting = pathname.match(/^\/api\/v1\/account\/settings\/(\w+)$/)?.[1];
      if (setting)
        settings[setting] = (JSON.parse(String(init.body)) as { enabled: boolean }).enabled;
      return new Response(null, { status: 204 });
    }),
  );
  return {
    settings,
    requests,
    /** The registration waits until the returned call. */
    holdRegistration() {
      held = new Promise((resolve) => (release = resolve));
      return () => release();
    },
  };
}

/**
 * The browser of one test: the logged-in test account in a desktop browser without push. Call
 * `start` before and `end` after each test.
 */
export function pushTestBrowser() {
  let push: ReturnType<typeof installFakePushManager> | null = null;
  let restorePlatform = () => {};
  return {
    start() {
      listenForInstallPrompt();
      localStorage.clear();
      getNdk().signer = PUSH_TEST_SIGNER;
      useSettingsStore.setState({
        signerConnectionStatus: "connected",
        signerPublicKey: PUSH_TEST_SIGNER.pubkey,
      });
      this.platform(USER_AGENTS.desktop);
    },
    push(options?: Parameters<typeof installFakePushManager>[0]) {
      push = installFakePushManager(options);
      return push;
    },
    /** Show the app as a browser of `userAgent`, in a tab or as an installed app. */
    platform(userAgent: string, { standalone = false } = {}) {
      restorePlatform();
      const matchMedia = globalThis.matchMedia;
      Object.defineProperty(navigator, "userAgent", { configurable: true, value: userAgent });
      globalThis.matchMedia = ((query: string) => ({
        ...matchMedia(query),
        matches: standalone && query === "(display-mode: standalone)",
      })) as typeof globalThis.matchMedia;
      restorePlatform = () => {
        Reflect.deleteProperty(navigator, "userAgent");
        globalThis.matchMedia = matchMedia;
      };
    },
    /** The browser offers the install, as Chromium does. */
    offerInstall(prompt = vi.fn(async () => undefined)) {
      const event = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
        prompt,
      });
      act(() => {
        window.dispatchEvent(event);
      });
      return event;
    },
    end() {
      // A captured install prompt ends at the install.
      window.dispatchEvent(new Event("appinstalled"));
      push?.restore();
      push = null;
      restorePlatform();
      restorePlatform = () => {};
      getNdk().signer = undefined;
      useSettingsStore.setState({ signerConnectionStatus: "disconnected", signerPublicKey: null });
      vi.unstubAllGlobals();
    },
  };
}
