import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { useIndexHistory } from "@/hooks/useIndexHistory";
import {
  dayChange,
  formatIndexValue,
  futuresPath,
  rangeLeverage,
  type FuturesAsset,
  type IndexPoint,
} from "@/lib/numericMarket";
import type { NumericMarketDetail } from "@/types/market-detail";

const MARKS: Record<FuturesAsset, { mark: string; tone: string }> = {
  usd: { mark: "$", tone: "bg-emerald-600" },
  eth: { mark: "Ξ", tone: "bg-indigo-600" },
  gold: { mark: "Au", tone: "bg-amber-600" },
};

function Sparkline({ points }: { points: readonly IndexPoint[] }) {
  const start = points[0]!.time;
  const span = points[points.length - 1]!.time - start;
  const values = points.map(({ value }) => value);
  const low = Math.min(...values);
  const height = Math.max(...values) - low || 1;
  const line = points
    .map(({ time, value }) => {
      const x = ((time - start) / span) * 240;
      return `${x.toFixed(1)},${(46 - ((value - low) / height) * 42).toFixed(1)}`;
    })
    .join(" ");
  return (
    <svg
      viewBox="0 0 240 50"
      preserveAspectRatio="none"
      className="h-full w-full"
      aria-hidden="true"
    >
      <polyline
        points={line}
        fill="none"
        stroke="#3b82f6"
        strokeWidth="2"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** One asset with its index. Each leverage opens its own market, the rest of the card the first one. */
export function AssetCard({
  asset,
  markets,
}: {
  asset: FuturesAsset;
  /** The current market of each range of the asset, at least one. */
  markets: readonly NumericMarketDetail[];
}) {
  const { t } = useTranslation();
  const market = markets[0]!;
  const { points } = useIndexHistory(asset, market.id, "7d");
  const change = dayChange(points);
  const { mark, tone } = MARKS[asset];
  return (
    <div
      data-testid={`futures-asset-${asset}`}
      className="relative rounded-2xl border border-slate-200 bg-white p-5 transition-colors hover:border-slate-300 dark:border-slate-700 dark:bg-slate-800 dark:hover:border-slate-600"
    >
      <span className="flex items-center gap-3">
        <span
          aria-hidden="true"
          className={`flex h-11 w-11 shrink-0 items-center justify-center rounded-full text-lg font-bold text-white ${tone}`}
        >
          {mark}
        </span>
        <span className="min-w-0 flex-1">
          <Link
            to={futuresPath(asset)}
            className="block font-semibold text-slate-900 after:absolute after:inset-0 dark:text-white"
          >
            {t(`futures.assets.${asset}`)}
          </Link>
          <span className="block text-xs text-slate-500 dark:text-slate-400">
            {t(`futures.units.${asset}`)}
          </span>
        </span>
        <span className="text-right">
          <span className="block font-mono text-lg font-bold text-slate-900 dark:text-white">
            {market.index === null ? "—" : formatIndexValue(market.index, market)}{" "}
            <span className="text-xs font-normal text-slate-500 dark:text-slate-400">sats</span>
          </span>
          {change !== null && (
            <span
              className={`block font-mono text-sm font-semibold ${
                change >= 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : "text-rose-600 dark:text-rose-400"
              }`}
            >
              {change >= 0 ? "+" : ""}
              {change.toFixed(2)}%
            </span>
          )}
        </span>
      </span>
      <span className="my-4 block h-16">{points.length > 1 && <Sparkline points={points} />}</span>
      <span className="flex gap-2">
        {markets.map(({ id, facts }) => (
          <Link
            key={id}
            to={futuresPath(asset, id)}
            aria-label={`${t(`futures.assets.${asset}`)} ${rangeLeverage(facts)}x`}
            className="relative z-10 rounded-full bg-slate-100 px-3 py-1 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-200 dark:bg-slate-700 dark:text-slate-300 dark:hover:bg-slate-600"
          >
            {rangeLeverage(facts)}x
          </Link>
        ))}
      </span>
    </div>
  );
}
