import { renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

// ADR-059 decision 9: with a login, the app checks the push registration at start and each time
// the tab shows again.

const SUBJECT = "a".repeat(64);

const mocks = vi.hoisted(() => ({
  subject: null as string | null,
  signer: { pubkey: "a".repeat(64) },
  engine: { name: "engine of the signer" },
  sync: vi.fn(),
}));

vi.mock("@/hooks/useConnectedSignerPubkey", () => ({
  useConnectedSignerPubkey: () => mocks.subject,
}));
vi.mock("@/lib/nostr", () => ({ getNdk: () => ({ signer: mocks.signer }) }));
vi.mock("@/lib/markets", () => ({ createAuthenticatedBrowserEngineClient: () => mocks.engine }));
vi.mock("@/lib/pushRegistration", () => ({ syncPushRegistration: mocks.sync }));

const { usePushRegistrationSync } = await import("../usePushRegistrationSync");

let visibility: DocumentVisibilityState;
function show(state: DocumentVisibilityState) {
  visibility = state;
  document.dispatchEvent(new Event("visibilitychange"));
}

beforeEach(() => {
  mocks.subject = SUBJECT;
  mocks.sync.mockReset();
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => visibility });
});
afterEach(() => {
  Reflect.deleteProperty(document, "visibilityState");
});

it("checks the registration at start and each time the tab shows again, one check at a time", async () => {
  let finish!: () => void;
  const first = new Promise<void>((resolve) => (finish = resolve));
  mocks.sync.mockReturnValueOnce(first).mockRejectedValue(new Error("offline"));
  const { unmount } = renderHook(() => usePushRegistrationSync());
  expect(mocks.sync).toHaveBeenCalledWith({ signer: mocks.signer, engine: mocks.engine });

  show("visible");
  expect(mocks.sync).toHaveBeenCalledOnce();
  finish();
  // The hook observed the first check before this test does.
  await first;
  show("visible");
  expect(mocks.sync).toHaveBeenCalledTimes(2);
  show("hidden");
  expect(mocks.sync).toHaveBeenCalledTimes(2);

  unmount();
  show("visible");
  expect(mocks.sync).toHaveBeenCalledTimes(2);
});

it("checks nothing without a login", () => {
  mocks.subject = null;
  renderHook(() => usePushRegistrationSync());
  show("visible");
  expect(mocks.sync).not.toHaveBeenCalled();
});
