import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NDKPrivateKeySigner } from "@nostr-dev-kit/ndk";
import { getNdk } from "@/lib/nostr";
import { useFollowStore } from "../follows";
import { useToastStore } from "../toast";

// ADR-059 decision 2: the follows of an account are an engine resource. The fake answers like the REST contract.

const SUBJECT = "a".repeat(64);
const A = "b".repeat(64);
const B = "c".repeat(64);

function engine(initial: string[], failPuts: number) {
  const follows = [...initial];
  const methods: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const { pathname } = new URL(String(input));
      const method = init.method ?? "GET";
      methods.push(method);
      if (pathname === "/api/v1/account/follows") return Response.json({ pubkeys: [...follows] });
      const pubkey = pathname.slice("/api/v1/account/follows/".length);
      if (method === "PUT" && failPuts-- > 0)
        return Response.json({ code: "unavailable" }, { status: 503 });
      const index = follows.indexOf(pubkey);
      if (index >= 0) follows.splice(index, 1);
      if (method === "PUT") follows.unshift(pubkey);
      return new Response(null, { status: 204 });
    }),
  );
  return { follows, methods };
}

beforeEach(async () => {
  getNdk().signer = new NDKPrivateKeySigner("11".repeat(32));
  await useFollowStore.getState().load(null);
  useToastStore.setState({ toasts: [] });
});

afterEach(() => {
  getNdk().signer = undefined;
  vi.unstubAllGlobals();
});

describe("useFollowStore", () => {
  it("keeps a later click when an earlier change fails, then reads the engine list again", async () => {
    const fake = engine([B], 1);
    await useFollowStore.getState().load(SUBJECT);

    await Promise.all([A, A, A].map((pubkey) => useFollowStore.getState().toggle(pubkey)));

    expect(useFollowStore.getState().pubkeys).toEqual([A, B]);
    expect(fake.follows).toEqual([A, B]);
    expect(fake.methods).toEqual(["GET", "PUT", "DELETE", "PUT", "GET"]);
    expect(useToastStore.getState().toasts.map(({ message }) => message)).toEqual([
      "Could not change the follow.",
    ]);
  });
});
