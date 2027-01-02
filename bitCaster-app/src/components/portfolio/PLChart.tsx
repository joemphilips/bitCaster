import type { ReactNode } from "react";
import type { PLChartData, PLTimeSelector } from "@/types/portfolio";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { useTranslation } from "react-i18next";
import { LoaderCircle } from "lucide-react";

const TIME_RANGES: PLTimeSelector[] = ["1D", "1W", "1M", "ALL"];
const TIME_RANGE_LABELS: Record<PLTimeSelector, string> = {
  "1D": "chartRange.1d",
  "1W": "chartRange.1w",
  "1M": "chartRange.1m",
  ALL: "chartRange.all",
};

interface PLChartProps {
  chartData: PLChartData;
  selectedTimeRange: PLTimeSelector;
  totalValueMsat?: number;
  totalValueKnown?: boolean;
  totalValueLoading?: boolean;
  /** The selected range's history is loading. */
  loading?: boolean;
  /** The actions on the balance. They show between the value and its chart. */
  actions?: ReactNode;
  onTimeRangeChange?: (range: PLTimeSelector) => void;
}

export function PLChart({
  chartData,
  selectedTimeRange,
  totalValueMsat,
  totalValueKnown,
  totalValueLoading,
  loading = false,
  actions,
  onTimeRangeChange,
}: PLChartProps) {
  const { t } = useTranslation();
  const valuationKnown = totalValueKnown !== false;
  const data = valuationKnown ? chartData[selectedTimeRange] : [];
  const currentPL = data.length > 0 ? data[data.length - 1].cumulativePL : 0;
  const startPL = data.length > 0 ? data[0].cumulativePL : 0;
  const periodChange = currentPL - startPL;
  const periodPositive = periodChange >= 0;

  // SVG chart generation
  const values = data.map((d) => d.cumulativePL);
  const minVal = Math.min(...values, 0);
  const maxVal = Math.max(...values, 1);
  const range = maxVal - minVal || 1;

  const width = 100;
  const height = 100;
  const padding = 4;

  const points = data.map((d, i) => {
    const x = padding + ((width - 2 * padding) * i) / (data.length - 1 || 1);
    const y = height - padding - ((d.cumulativePL - minVal) / range) * (height - 2 * padding);
    return { x, y };
  });

  const linePath = points.map((p, i) => `${i === 0 ? "M" : "L"} ${p.x} ${p.y}`).join(" ");
  const areaPath = `${linePath} L ${points[points.length - 1]?.x ?? width - padding} ${height} L ${points[0]?.x ?? padding} ${height} Z`;

  const lineColor = periodPositive ? "rgb(16, 185, 129)" : "rgb(239, 68, 68)";

  return (
    <div>
      {/* Current portfolio value and selected-range change */}
      <div className="mb-3">
        {totalValueLoading && (
          <LoaderCircle
            role="status"
            aria-label={`${t("portfolio.totalValue")}: ${t("common.loading")}`}
            className="size-4 animate-spin motion-reduce:animate-none"
          />
        )}
        {totalValueKnown === false ? (
          <div className="text-2xl font-bold text-amber-600 dark:text-amber-300">—</div>
        ) : totalValueMsat != null ? (
          <div className="text-2xl font-bold font-mono text-slate-900 dark:text-white">
            <InlineAmount amountSubunits={totalValueMsat} baseAsset="sat" />
          </div>
        ) : (
          <div className="text-2xl font-bold font-mono text-slate-900 dark:text-white">
            <InlineAmount amountSubunits={currentPL} baseAsset="sat" />
          </div>
        )}
        {/* The change row keeps its height, so a range change does not move the page. */}
        <div className="h-5 text-sm">
          {valuationKnown && data.length > 0 && (
            <div className={`font-mono ${periodPositive ? "text-emerald-500" : "text-rose-500"}`}>
              {periodPositive ? "+" : ""}
              <InlineAmount amountSubunits={periodChange} baseAsset="sat" />
            </div>
          )}
        </div>
      </div>

      {actions}

      {/* SVG Chart */}
      <div
        aria-busy={loading}
        className="relative h-32 bg-slate-50 dark:bg-slate-900/50 rounded-xl overflow-hidden mb-3"
      >
        {!valuationKnown ? (
          <div className="absolute inset-0 flex items-center justify-center text-amber-600 dark:text-amber-300 text-sm">
            —
          </div>
        ) : loading ? (
          <div
            role="status"
            aria-label={t("common.loading")}
            className="absolute inset-0 animate-pulse bg-slate-100 motion-reduce:animate-none dark:bg-slate-800/60"
          />
        ) : data.length === 0 ? (
          <div className="absolute inset-0 flex items-center justify-center text-slate-400 dark:text-slate-500 text-sm">
            {t("portfolio.chartNoData")}
          </div>
        ) : (
          <svg
            viewBox={`0 0 ${width} ${height}`}
            preserveAspectRatio="none"
            className="w-full h-full"
          >
            <defs>
              <linearGradient id="plAreaGradient" x1="0" y1="0" x2="0" y2="1">
                <stop offset="0%" stopColor={lineColor} stopOpacity="0.2" />
                <stop offset="100%" stopColor={lineColor} stopOpacity="0" />
              </linearGradient>
            </defs>
            <path d={areaPath} fill="url(#plAreaGradient)" />
            <path
              d={linePath}
              fill="none"
              stroke={lineColor}
              strokeWidth="2"
              vectorEffect="non-scaling-stroke"
            />
          </svg>
        )}
      </div>

      {/* Time Range Selector */}
      <div className="flex rounded-lg bg-slate-100 dark:bg-slate-700 p-1">
        {TIME_RANGES.map((range) => (
          <button
            key={range}
            onClick={() => onTimeRangeChange?.(range)}
            aria-pressed={selectedTimeRange === range}
            className={`flex-1 py-1.5 text-xs font-medium rounded-md transition-colors ${
              selectedTimeRange === range
                ? "bg-white dark:bg-slate-600 text-slate-900 dark:text-white shadow-sm"
                : "text-slate-500 dark:text-slate-400 hover:text-slate-700 dark:hover:text-slate-300"
            }`}
          >
            {t(TIME_RANGE_LABELS[range])}
          </button>
        ))}
      </div>
    </div>
  );
}
