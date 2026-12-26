import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useToastStore } from "@/stores/toast";

const mocks = vi.hoisted(() => ({
  mint: vi.fn(async (_quoteRecordId: string) => ({
    kind: "outcome",
    outcome: { mintedMsat: "0" },
  })),
  check: vi.fn(async (_runtime: unknown) => ({ mintedMsat: "0" })),
  capture: vi.fn(() => ({ runtime: true })),
}));

vi.mock("@/lib/browserOnchainDeposit", () => ({
  captureBrowserOnchainDepositRuntime: mocks.capture,
  checkBrowserOnchainDeposits: mocks.check,
  browserOnchainDepositController: { mint: mocks.mint },
}));
vi.mock("@/lib/browserWalletProfile", () => ({
  browserWalletScopeIdFromMnemonic: (mnemonic: string) => (mnemonic ? `scope:${mnemonic}` : null),
}));

import { markDepositWait } from "@/lib/onchainDepositMarks";
import { useOnchainDepositStartCheck } from "../useOnchainDepositStartCheck";

const START_MS = 1_800_000_000_000;
const GAP_MS = 30_000;
let visibility: DocumentVisibilityState = "visible";

/** Move the mocked clock past the gap between event checks. */
function passGap() {
  vi.setSystemTime(Date.now() + GAP_MS);
}

function setVisibility(value: DocumentVisibilityState) {
  visibility = value;
  document.dispatchEvent(new Event("visibilitychange"));
}

/** Let the started check and its result settle. */
async function settle() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(START_MS);
  mocks.check.mockReset();
  mocks.check.mockResolvedValue({ mintedMsat: "0" });
  mocks.mint.mockClear();
  localStorage.clear();
  useToastStore.setState({ toasts: [] });
  visibility = "visible";
  Object.defineProperty(document, "visibilityState", {
    configurable: true,
    get: () => visibility,
  });
});

afterEach(() => {
  vi.useRealTimers();
  Reflect.deleteProperty(document, "visibilityState");
});

describe("useOnchainDepositStartCheck", () => {
  it("checks at start, when connectivity returns, and when the tab becomes visible", async () => {
    renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(1);

    passGap();
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);

    passGap();
    setVisibility("hidden");
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);
    setVisibility("visible");
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(3);
  });

  it("starts no second check while one runs", async () => {
    let finish!: (summary: { mintedMsat: string }) => void;
    mocks.check.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    renderHook(() => useOnchainDepositStartCheck("wallet words", true));

    passGap();
    setVisibility("visible");
    window.dispatchEvent(new Event("online"));
    expect(mocks.check).toHaveBeenCalledTimes(1);

    await act(async () => finish({ mintedMsat: "0" }));
    setVisibility("visible");
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("shows the deposit toast only when the check minted", async () => {
    mocks.check.mockResolvedValueOnce({ mintedMsat: "3000" });
    renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    expect(useToastStore.getState().toasts).toMatchObject([
      { type: "success", message: "Payment received!" },
    ]);

    passGap();
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);
    expect(useToastStore.getState().toasts).toHaveLength(1);
  });

  it("starts an event check only 30 s or more after the last check started", async () => {
    renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START_MS + GAP_MS - 1);
    window.dispatchEvent(new Event("online"));
    setVisibility("visible");
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(1);

    vi.setSystemTime(START_MS + GAP_MS);
    setVisibility("visible");
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);

    vi.setSystemTime(START_MS + 2 * GAP_MS - 1);
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("does nothing without a wallet or a ready signer, and stops on unmount", async () => {
    renderHook(() => useOnchainDepositStartCheck("", true));
    renderHook(() => useOnchainDepositStartCheck("wallet words", false));
    await settle();
    expect(mocks.check).not.toHaveBeenCalled();

    const { unmount } = renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    mocks.check.mockClear();
    unmount();
    window.dispatchEvent(new Event("online"));
    setVisibility("visible");
    await settle();
    expect(mocks.check).not.toHaveBeenCalled();
  });

  it("keeps a failed check quiet, and checks again on the next event", async () => {
    mocks.check.mockRejectedValueOnce(new Error("the mint is unavailable"));
    renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    expect(useToastStore.getState().toasts).toEqual([]);

    passGap();
    window.dispatchEvent(new Event("online"));
    await settle();
    expect(mocks.check).toHaveBeenCalledTimes(2);
  });

  it("reads a quote that waited before the reload, also after a failed check, until the wallet closes", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START_MS });
    markDepositWait("record-1", START_MS - 60_000);
    mocks.check.mockRejectedValueOnce(new Error("the mint is unavailable"));
    const { unmount } = renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    await settle();
    await act(() => vi.advanceTimersByTimeAsync(GAP_MS));
    expect(mocks.mint.mock.calls).toEqual([["record-1"]]);

    mocks.mint.mockResolvedValueOnce({ kind: "outcome", outcome: { mintedMsat: "5000" } });
    await act(() => vi.advanceTimersByTimeAsync(GAP_MS));
    expect(useToastStore.getState().toasts).toMatchObject([{ message: "Payment received!" }]);

    unmount();
    await act(() => vi.advanceTimersByTimeAsync(4 * GAP_MS));
    expect(mocks.mint).toHaveBeenCalledTimes(2);
  });

  it("starts no reads when the wallet closes during the check", async () => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"], now: START_MS });
    markDepositWait("record-1", START_MS);
    let finish!: (summary: { mintedMsat: string }) => void;
    mocks.check.mockReturnValueOnce(new Promise((resolve) => (finish = resolve)));
    const { unmount } = renderHook(() => useOnchainDepositStartCheck("wallet words", true));
    unmount();
    await act(async () => finish({ mintedMsat: "0" }));
    await act(() => vi.advanceTimersByTimeAsync(4 * GAP_MS));
    expect(mocks.mint).not.toHaveBeenCalled();
  });
});
