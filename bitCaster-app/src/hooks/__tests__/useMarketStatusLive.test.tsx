import { renderHook, act } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { MarketStatusChanged } from "@/lib/marketHub";
import { useNotificationsStore } from "@/stores/notifications";

const CONDITION_ID = "a".repeat(64);

const { capturedHandlers } = vi.hoisted(() => {
  // A release 9 browser stored the last seen state of each liked market. ADR-059 decision 5: the app no longer
  // adds a market_closed notice, also for a market that this record shows open.
  localStorage.setItem(
    "bitcaster-liked-market-states",
    JSON.stringify({ state: { states: { ["a".repeat(64)]: "open" } }, version: 0 }),
  );
  return { capturedHandlers: [] as Array<(status: MarketStatusChanged) => void> };
});

vi.mock("@/lib/marketHub", () => ({
  onMarketStatusChanged: (_conditionId: string, handler: (status: MarketStatusChanged) => void) => {
    capturedHandlers.push(handler);
    return () => {};
  },
}));

import { useMarketStatusLive } from "../useMarketStatusLive";

beforeEach(() => {
  capturedHandlers.length = 0;
  useNotificationsStore.setState({ items: [] });
});

describe("useMarketStatusLive", () => {
  it("registers a status handler only for a known condition", () => {
    renderHook(() => useMarketStatusLive(null, vi.fn()));
    renderHook(() => useMarketStatusLive(undefined, vi.fn()));
    expect(capturedHandlers).toHaveLength(0);
    renderHook(() => useMarketStatusLive(CONDITION_ID, vi.fn()));
    expect(capturedHandlers).toHaveLength(1);
  });

  it("passes each status push to the page and adds no bell notice", () => {
    const onStatus = vi.fn();
    renderHook(() => useMarketStatusLive(CONDITION_ID, onStatus));

    act(() => capturedHandlers[0]!({ conditionId: CONDITION_ID, state: "open" }));
    act(() => capturedHandlers[0]!({ conditionId: CONDITION_ID, state: "closed" }));

    expect(onStatus.mock.calls.map(([status]) => status.state)).toEqual(["open", "closed"]);
    expect(useNotificationsStore.getState().items).toEqual([]);
  });
});
