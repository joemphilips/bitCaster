import { ChartCandlestick, TrendingUp } from "lucide-react";

/** The icon of each of the two market views, in the header and on a phone. */
export function MarketsViewIcon({ view }: { view: "predictions" | "futures" }) {
  const Icon = view === "futures" ? ChartCandlestick : TrendingUp;
  return <Icon aria-hidden="true" className="h-4 w-4" />;
}
