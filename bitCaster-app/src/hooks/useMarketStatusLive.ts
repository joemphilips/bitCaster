import { useEffect } from "react";
import { onMarketStatusChanged, type MarketStatusChanged } from "@/lib/marketHub";

/**
 * Best-effort live `MarketStatusChanged` push while the market detail page is
 * mounted. `MarketDetailPage` joins `conditionId` to the MarketHub; this hook
 * passes each push to `onStatus`, which applies the state at once and then
 * refreshes from the catalogue for correctness. The app adds no
 * `market_closed` notice (ADR-059 decision 5).
 *
 * @param conditionId  Bare condition ID (no outcome suffix).  Pass `null` /
 *   `undefined` while loading — the effect is a no-op until it resolves.
 */
export function useMarketStatusLive(
  conditionId: string | null | undefined,
  onStatus: (status: MarketStatusChanged) => void,
): void {
  useEffect(() => {
    if (!conditionId) return;
    return onMarketStatusChanged(conditionId, onStatus);
  }, [conditionId, onStatus]);
}
