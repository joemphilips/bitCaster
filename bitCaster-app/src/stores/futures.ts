import { create } from "zustand";
import { fetchFuturesMarkets } from "@/lib/markets";
import type { NumericMarketDetail } from "@/types/market-detail";

interface FuturesState {
  /** The open numeric markets. Null until the first answer. */
  markets: NumericMarketDetail[] | null;
  /** The last read failed. The markets of the read before stay. */
  failed: boolean;
  load: () => Promise<void>;
}

let reading: Promise<void> | null = null;

/** The navigation and the view "Futures" share one list. */
export const useFuturesStore = create<FuturesState>()((set) => ({
  markets: null,
  failed: false,
  load: () =>
    (reading ??= fetchFuturesMarkets()
      .then(
        (markets) => set({ markets, failed: false }),
        () => set({ failed: true }),
      )
      .finally(() => {
        reading = null;
      })),
}));
