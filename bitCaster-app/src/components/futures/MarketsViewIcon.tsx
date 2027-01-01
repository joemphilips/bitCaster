import { ChartCandlestick, createLucideIcon } from "lucide-react";

// The icon library has no crystal ball.
const CrystalBall = createLucideIcon("crystal-ball", [
  ["circle", { cx: "12", cy: "9.5", r: "7.5", key: "ball" }],
  ["path", { d: "M7.5 15.5 5 21h14l-2.5-5.5", key: "stand" }],
  ["path", { d: "M8.5 9.5A3.5 3.5 0 0 1 12 6", key: "light" }],
]);

/** The icon of each of the two market views, in the header and on a phone. */
export function MarketsViewIcon({ view }: { view: "predictions" | "futures" }) {
  const Icon = view === "futures" ? ChartCandlestick : CrystalBall;
  return <Icon aria-hidden="true" className="h-4 w-4" />;
}
