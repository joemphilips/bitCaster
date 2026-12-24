import { useSettingsStore } from "../settings";
import { storeBrowserAccount } from "@/test/secretWriterTabs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { getNdk } from "@/lib/nostr";
import { useFollowStore } from "../follows";
import { useToastStore } from "../toast";

import { PUSH_TEST_SIGNER, stubContactRelay } from "@/test/pushTestBrowser";

const SUBJECT = PUSH_TEST_SIGNER.pubkey;
const A = "b".repeat(64);

function engine(initial: string[], failPuts: number) {
  const follows = [...initial];
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_input: RequestInfo | URL, init: RequestInit = {}) => {
      const method = init.method ?? "GET";
      methods.push(method);
      if (method === "PUT" && failPuts-- > 0) throw new TypeError("offline");
      if (method === "PUT") {
        const keys = JSON.parse(String(init.body)).contactList.tags.map((t: string[]) => t[1]);
        follows.splice(0, follows.length, ...keys);
      }
      return Response.json({ pubkeys: follows, createdAt: null, eventId: null });
    }),
  );
  return { follows, methods };
}

beforeEach(async () => {
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: SUBJECT });
  storeBrowserAccount({});
  getNdk().signer = new NDKPrivateKeySigner("11".repeat(32));
  await useFollowStore.getState().load(null);
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
});

describe("useFollowStore", () => {
  it("waits for another tab and cancels a waiting edit on logout", async () => {
    const locks = stubContactRelay();
    const fake = engine([], 0);
    const name = `bitcaster:contacts:${SUBJECT}`;
    await useFollowStore.getState().load(SUBJECT);
    await locks.request(name, async () => {
      const waiting = locks.nextRequest(name);
      const change = useFollowStore.getState().toggle(A);
      await waiting;
      expect(locks.waiting(name)).toBe(1);
      await useFollowStore.getState().load(null);
      await change;
    });
    expect(fake.methods).toEqual(["GET"]);
  });
  it("releases a held lock silently on logout during the contact signature prompt", async () => {
    const locks = stubContactRelay();
    const name = `bitcaster:contacts:${SUBJECT}`;
    const fake = engine([], 0);
    const signer = getNdk().signer!;
    const sign = signer.sign.bind(signer);
    let prompt!: () => void;
    const prompted = new Promise<void>((resolve) => (prompt = resolve));
    vi.spyOn(signer, "sign").mockImplementation((event) => {
      if (event.kind !== 3) return sign(event);
      prompt();
      return new Promise<string>(() => {});
    });
    await useFollowStore.getState().load(SUBJECT);
    const change = useFollowStore.getState().toggle(A);
    await prompted;
    expect(locks.held(name)).toBe(true);
    await useFollowStore.getState().load(null);
    await change;
    expect(locks.held(name)).toBe(false);
    expect(fake.methods).toEqual(["GET", "GET"]);
    expect(useToastStore.getState().toasts).toEqual([]);
  });
  it("explains why an edit needs Web Locks", async () => {
    const fake = engine([], 0);
    await useFollowStore.getState().load(SUBJECT);
    vi.stubGlobal("navigator", {});
    await useFollowStore.getState().toggle(A);
    expect(fake.methods).toEqual(["GET"]);
    expect(useToastStore.getState().toasts[0]?.message).toBe(
      "This browser can’t edit profiles safely. Update your browser.",
    );
  });
  it("retries a published list at login after a failed import", async () => {
    stubContactRelay();
    const fake = engine([], 1);
    await useFollowStore.getState().load(SUBJECT);
    await useFollowStore.getState().toggle(A);
    expect(fake.follows).toEqual([]);
    await useFollowStore.getState().load(null);
    await useFollowStore.getState().load(SUBJECT, true);
    expect(fake.follows).toEqual([A]);
  });
  it("keeps a later click when an earlier change fails, then reads the engine list again", async () => {
    stubContactRelay();
    const fake = engine([], 1);
    await useFollowStore.getState().load(SUBJECT);

    await Promise.all([A, A, A].map((pubkey) => useFollowStore.getState().toggle(pubkey)));

    expect(useFollowStore.getState().pubkeys).toEqual([A]);
    expect(useToastStore.getState().toasts[0]?.type).toBe("warning");
    expect(fake.follows).toEqual([A]);
    expect(fake.methods).toEqual(["GET", ...Array(3).fill(["GET", "GET", "PUT"]).flat()]);
    expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([
      "Published on Nostr. Notice sync retries at login.",
    ]);
  });
});
