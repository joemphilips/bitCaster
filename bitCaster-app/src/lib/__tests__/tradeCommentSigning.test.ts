import { afterEach, expect, it, vi } from "vitest";
import { useSettingsStore } from "@/stores/settings";
import { storeState } from "@/test/secretWriterTabs";
import { getNdk } from "../nostr";
import { signTradeComment } from "../markets";

vi.mock("@/lib/nostr", async () => {
  const { NDKPrivateKeySigner } = await import("@nostr-dev-kit/ndk");
  const signer = NDKPrivateKeySigner.generate();
  return { getNdk: () => ({ signer }) };
});

const market = { id: "abc123", registeredTitle: "Title", registeredPrimitiveOutcomeIds: ["YES"] };
const request = {
  side: "Buy",
  tokenSide: "Outcome",
  outcomeId: "YES",
  timeInForce: "FOK",
  price: 500,
  amountSubunits: 5000,
  maxQuotePaymentSubunits: 2200,
  minQuotePaymentSubunits: null,
} as const;
const policy = { enabled: true, relays: ["ws://localhost:1234"] };

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.removeItem("bitcaster-settings");
});

it("checks the persisted opt-out after the policy read, before the storage event arrives", async () => {
  useSettingsStore.getState().confirmNostrIdentity((await getNdk().signer!.user()).pubkey);
  vi.stubGlobal("fetch", async () => {
    storeState("bitcaster-settings", { tradeNotesEnabled: false });
    return Response.json(policy);
  });
  const fields = await signTradeComment(market, "Reason", request);
  expect(useSettingsStore.getState().tradeNotesEnabled).toBe(true);
  expect(fields).toEqual({ comment: expect.objectContaining({ content: "Reason" }) });
});

it("keeps only the market tag when a URL and 16 hashtags force a plain comment", async () => {
  vi.stubGlobal("fetch", async () => Response.json(policy));
  const content = "www.example.org " + Array.from({ length: 16 }, (_, i) => `#tag${i}`).join(" ");
  const { comment } = await signTradeComment(market, content, request);
  expect(comment?.content).toBe(content);
  expect(comment?.tags).toEqual([["r", `${window.location.origin}/markets/abc123`]]);
});
