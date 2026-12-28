import { useEffect, useState } from "react";
import type { ChartTimeframe } from "@/types/market-detail";
import { fetchIndexHistory } from "@/lib/markets";
import type { IndexPoint } from "@/lib/numericMarket";

/** The engine stores one value of the index in five minutes. */
const SAMPLE_MS = 300_000;

/**
 * The stored values of the index in the time before now, or before the end of the market.
 * All markets of an asset have the same index, so `seriesId` names the asset. A change of the
 * range keeps the chart.
 */
export function useIndexHistory(
  seriesId: string,
  conditionId: string | null,
  timeframe: ChartTimeframe,
  tick?: { readonly readingTime: number; readonly index: number | null },
) {
  const [history, setHistory] = useState<{
    key: string;
    points: IndexPoint[];
    status: "ready" | "unavailable";
  } | null>(null);
  const key = `${seriesId} ${timeframe}`;
  useEffect(() => {
    if (conditionId === null) return;
    const controller = new AbortController();
    void fetchIndexHistory(conditionId, timeframe, controller.signal).then(
      (points) => {
        if (!controller.signal.aborted) setHistory({ key, points, status: "ready" });
      },
      () => {
        if (!controller.signal.aborted)
          setHistory((previous) =>
            previous?.key === key ? previous : { key, points: [], status: "unavailable" },
          );
      },
    );
    return () => controller.abort();
  }, [conditionId, key, timeframe]);

  // A page that stays open continues the line itself.
  const index = tick?.index ?? null;
  const time = tick?.readingTime ?? 0;
  const last = history?.points[history.points.length - 1];
  if (history && last && index !== null && time - last.time >= SAMPLE_MS)
    setHistory({ ...history, points: [...history.points, { time, value: index }] });

  const current = history?.key === key ? history : null;
  return { points: current?.points ?? NO_POINTS, status: current?.status ?? "loading" } as const;
}

const NO_POINTS: IndexPoint[] = [];
