import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { useChangeFlash } from "@/hooks/useChangeFlash";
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
import { AssetMark } from "./AssetMark";

function Sparkline({ points, stroke }: { points: readonly IndexPoint[]; stroke: string }) {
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
        stroke={stroke}
        strokeWidth="1.5"
        vectorEffect="non-scaling-stroke"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/** One asset with its index. Each leverage opens its own market, the rest of the row the first one. */
export function AssetRow({
  asset,
  markets,
  opens,
}: {
  asset: FuturesAsset;
  /** The current market of each range of the asset, at least one. */
  markets: readonly NumericMarketDetail[];
  /** The market that the name opens, when it is not the first one. */
  opens?: string;
}) {
  const { t } = useTranslation();
  const market = markets[0]!;
  const { points } = useIndexHistory(asset, market.id, "7d");
  const change = dayChange(points);
  const index = market.index === null ? "—" : formatIndexValue(market.index, market);
  const indexFlash = useChangeFlash<HTMLSpanElement>(market.index, index, market.id);
  const name = t(`futures.assets.${asset}`);
  const volume = markets.reduce(
    (sum, { volumeLifetimeSubunits }) => sum + volumeLifetimeSubunits,
    0,
  );
  return (
    <div data-testid={`futures-asset-${asset}`} className="relative flex items-center gap-3 py-3">
      <AssetMark asset={asset} />
      <span className="min-w-0 flex-1">
        <span className="flex items-baseline gap-2">
          <Link
            to={futuresPath(asset, opens)}
            className="truncate font-semibold text-slate-900 after:absolute after:inset-0 active:after:bg-slate-900/5 dark:text-white dark:active:after:bg-white/10"
          >
            {name}
          </Link>
          <span className="shrink-0 text-xs text-slate-500 dark:text-slate-400">
            {t(`futures.units.${asset}`)}
          </span>
        </span>
        <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1">
          <span className="flex gap-1">
            {markets.map(({ id, facts }) => (
              <Link
                key={id}
                to={futuresPath(asset, id)}
                aria-label={`${name} ${rangeLeverage(facts)}x`}
                className="relative z-10 flex h-7 items-center rounded-md bg-slate-200/70 px-2 text-xs font-semibold text-slate-700 transition-colors hover:bg-slate-300 dark:bg-white/10 dark:text-slate-200 dark:hover:bg-white/20"
              >
                {rangeLeverage(facts)}x
              </Link>
            ))}
          </span>
          {volume > 0 && (
            <span className="text-xs text-slate-500 dark:text-slate-400">
              {t("market.volume")}{" "}
              <InlineAmount amountSubunits={volume} baseAsset="sat" showTitle={false} />
            </span>
          )}
        </span>
      </span>
      <span className="h-9 w-14 shrink-0 sm:w-28 lg:w-40">
        {points.length > 1 && (
          <Sparkline
            points={points}
            stroke={change === null ? "#64748b" : change >= 0 ? "#10b981" : "#ef4444"}
          />
        )}
      </span>
      <span className="shrink-0 text-right tabular-nums">
        <span ref={indexFlash} className="block font-semibold text-slate-900 dark:text-white">
          {index}{" "}
          <span className="text-xs font-normal text-slate-500 dark:text-slate-400">sats</span>
        </span>
        {change !== null && (
          <span
            className={`block text-sm ${
              change >= 0
                ? "text-emerald-600 dark:text-emerald-400"
                : "text-red-600 dark:text-red-400"
            }`}
          >
            <span aria-hidden="true">{change >= 0 ? "▲" : "▼"}</span>
            {/* A reader hears the sign, and sees the direction. */}
            <span className="sr-only">{change >= 0 ? "+" : "-"}</span>
            {Math.abs(change).toFixed(2)}%
          </span>
        )}
      </span>
    </div>
  );
}
