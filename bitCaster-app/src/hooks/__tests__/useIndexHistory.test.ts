import { act, renderHook, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import type { IndexPoint } from "@/lib/numericMarket";

const fetchIndexHistory = vi.hoisted(() => vi.fn());
vi.mock("@/lib/markets", () => ({ fetchIndexHistory }));

import { useIndexHistory } from "../useIndexHistory";

const MINUTE = 60_000;
beforeEach(() => void fetchIndexHistory.mockReset());

const show = (readingTime: number, index: number | null = 1_000) =>
  renderHook(({ tick }) => useIndexHistory("usd", "id", "7d", tick), {
    initialProps: { tick: { readingTime, index } },
  });

it("continues the stored line with one live value in five minutes", async () => {
  fetchIndexHistory.mockResolvedValue([{ time: MINUTE, value: 900 }]);
  const { result, rerender } = show(3 * MINUTE);
  await waitFor(() => expect(result.current.status).toBe("ready"));
  expect(result.current.points).toHaveLength(1);
  rerender({ tick: { readingTime: 6 * MINUTE, index: null } });
  expect(result.current.points).toHaveLength(1);
  rerender({ tick: { readingTime: 6 * MINUTE, index: 1_100 } });
  expect(result.current.points[1]).toEqual({ time: 6 * MINUTE, value: 1_100 });
  rerender({ tick: { readingTime: 7 * MINUTE, index: 1_200 } });
  expect(result.current.points).toHaveLength(2);
});

it("starts the line of a new asset at the first live value", async () => {
  let load!: (points: IndexPoint[]) => void;
  fetchIndexHistory.mockReturnValue(new Promise((resolve) => (load = resolve)));
  const { result } = show(1_800_000_000_000);
  expect(result.current).toEqual({ points: [], status: "loading" });
  await act(async () => load([]));
  expect(result.current).toEqual({
    points: [{ time: 1_800_000_000_000, value: 1_000 }],
    status: "ready",
  });
});
