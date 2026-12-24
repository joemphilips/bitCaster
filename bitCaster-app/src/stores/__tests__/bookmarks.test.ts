import { accountKey, storeBrowserAccount } from "@/test/secretWriterTabs";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { getNdk } from "@/lib/nostr";
import { useBookmarkStore } from "../bookmarks";
import { useLoginDialogStore } from "../loginDialog";
import { useSettingsStore } from "../settings";
import { useBookmarkSync } from "../useBookmarkSync";
import { useToastStore } from "../toast";

// ADR-059 decision 1: the bookmarks of an account are an engine resource. The engine fake below answers like the
// REST contract; the real SDK client signs each request with the installed signer.

const SUBJECT = accountKey;
const A = "b".repeat(64);
const B = "c".repeat(64);

interface EngineRequest {
  method: string;
  path: string;
  signed: boolean;
}

function engine(
  initial: string[],
  options: { full?: boolean; holdRead?: Promise<void>; failPuts?: number } = {},
) {
  const bookmarks = [...initial];
  let failPuts = options.failPuts ?? 0;
  const requests: EngineRequest[] = [];
  const problem = (status: number, code: string) =>
    new Response(JSON.stringify({ type: `/errors/${code}`, status, code }), {
      status,
      headers: { "content-type": "application/problem+json" },
    });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const url = new URL(String(input));
      const method = init.method ?? "GET";
      const signed = new Headers(init.headers).get("authorization")?.startsWith("Nostr ") ?? false;
      requests.push({ method, path: url.pathname, signed });
      if (url.pathname === "/api/v1/account/bookmarks" && method === "GET") {
        const snapshot = [...bookmarks];
        await options.holdRead;
        return Response.json({ conditionIds: snapshot });
      }
      const id = url.pathname.match(/^\/api\/v1\/account\/bookmarks\/([0-9a-f]+)$/)?.[1];
      if (id === undefined) return problem(404, "not-found");
      const index = bookmarks.indexOf(id);
      if (method === "PUT" && failPuts > 0) {
        failPuts -= 1;
        return problem(503, "unavailable");
      }
      if (method === "PUT" && index < 0) {
        if (options.full) return problem(409, "account-list-full");
        bookmarks.unshift(id);
      }
      if (method === "DELETE" && index >= 0) bookmarks.splice(index, 1);
      return new Response(null, { status: 204 });
    }),
  );
  return { bookmarks, requests };
}

beforeEach(async () => {
  useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: SUBJECT });
  storeBrowserAccount({});
  getNdk().signer = new NDKPrivateKeySigner("11".repeat(32));
  await useBookmarkStore.getState().load(null);
  useLoginDialogStore.setState({ isOpen: false });
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
});

describe("useBookmarkStore", () => {
  it("reads the engine list of the account, newest first, and clears it at logout", async () => {
    const fake = engine([B, A]);

    await useBookmarkStore.getState().load(SUBJECT);
    expect(useBookmarkStore.getState().markets).toEqual([B, A]);
    expect(fake.requests).toEqual([
      { method: "GET", path: "/api/v1/account/bookmarks", signed: true },
    ]);

    await useBookmarkStore.getState().load(null);
    expect(useBookmarkStore.getState().markets).toEqual([]);
    expect(fake.requests).toHaveLength(1);
  });

  it("sends a signed add and a signed remove for each click", async () => {
    const fake = engine([B]);
    await useBookmarkStore.getState().load(SUBJECT);

    const add = useBookmarkStore.getState().toggle(A);
    expect(useBookmarkStore.getState().markets).toEqual([A, B]);
    await add;
    expect(fake.bookmarks).toEqual([A, B]);

    await useBookmarkStore.getState().toggle(A);
    expect(useBookmarkStore.getState().markets).toEqual([B]);
    expect(fake.bookmarks).toEqual([B]);
    expect(fake.requests.slice(1)).toEqual([
      { method: "PUT", path: `/api/v1/account/bookmarks/${A}`, signed: true },
      { method: "DELETE", path: `/api/v1/account/bookmarks/${A}`, signed: true },
    ]);
  });

  it("takes back a refused add and names a full list", async () => {
    engine([B], { full: true });
    await useBookmarkStore.getState().load(SUBJECT);

    await useBookmarkStore.getState().toggle(A);

    expect(useBookmarkStore.getState().markets).toEqual([B]);
    expect(useToastStore.getState().toasts.map(({ type, message }) => ({ type, message }))).toEqual(
      [{ type: "error", message: "You have 1,000 bookmarks. Remove one first." }],
    );
  });

  it("keeps a later click when an earlier change fails, then reads the engine list again", async () => {
    const fake = engine([B], { failPuts: 1 });
    await useBookmarkStore.getState().load(SUBJECT);

    await Promise.all([A, A, A].map((id) => useBookmarkStore.getState().toggle(id)));

    expect(useBookmarkStore.getState().markets).toEqual([A, B]);
    expect(fake.bookmarks).toEqual([A, B]);
    expect(fake.requests.map(({ method }) => method)).toEqual([
      "GET",
      "PUT",
      "DELETE",
      "PUT",
      "GET",
    ]);
    expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([
      "Could not save the bookmark.",
    ]);
  });

  it("never lets an earlier read replace a later click", async () => {
    let releaseRead!: () => void;
    const fake = engine([B], { holdRead: new Promise((resolve) => (releaseRead = resolve)) });
    const read = useBookmarkStore.getState().load(SUBJECT);

    const add = useBookmarkStore.getState().toggle(A);
    releaseRead();
    await Promise.all([read, add]);

    expect(useBookmarkStore.getState().markets).toEqual([A, B]);
    expect(fake.bookmarks).toEqual([A, B]);
    expect(fake.requests.map(({ method }) => method)).toEqual(["GET", "PUT"]);
  });

  it("opens the login dialog and sends nothing without login", async () => {
    const fake = engine([]);

    await useBookmarkStore.getState().toggle(A);

    expect(useLoginDialogStore.getState().isOpen).toBe(true);
    expect(useBookmarkStore.getState().markets).toEqual([]);
    expect(fake.requests).toEqual([]);
  });
});

describe("useBookmarkSync", () => {
  it("reads the list at login and when the tab becomes visible, and clears it at logout", () => {
    const load = vi.fn(async (_subject: string | null) => {});
    const original = useBookmarkStore.getState().load;
    useBookmarkStore.setState({ load });
    useSettingsStore.setState({ signerConnectionStatus: "connected", signerPublicKey: SUBJECT });
    try {
      renderHook(() => useBookmarkSync());
      act(() => document.dispatchEvent(new Event("visibilitychange")));
      act(() => useSettingsStore.setState({ signerConnectionStatus: "disconnected" }));
      act(() => document.dispatchEvent(new Event("visibilitychange")));

      expect(load.mock.calls).toEqual([[SUBJECT], [SUBJECT], [null]]);
    } finally {
      useBookmarkStore.setState({ load: original });
    }
  });
});
