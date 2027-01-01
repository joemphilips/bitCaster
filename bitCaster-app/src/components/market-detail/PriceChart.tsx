import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { confirmedPriceAtOrBefore, TIMEFRAME_WINDOW_MS } from "@/lib/priceHistory";
import type { Outcome } from "@/types/market";
import { normalizeOutcomeColor, OutcomeLabel } from "@/components/shared/OutcomeLabel";
import type { PriceHistory, ChartTimeframe, Comment } from "@/types/market-detail";
import { useChangeFlash } from "@/hooks/useChangeFlash";
import { PriceChartAnnotations } from "./PriceChartAnnotations";
import { PriceChartCanvas, type PriceChartRender } from "./PriceChartCanvas";
import {
  preparePriceSeries,
  windowPriceSeries,
  chartDomain,
  createChartAxisTimeFormatter,
  formatPercent,
  groupComments,
} from "./priceChartModel";

interface PriceChartProps {
  priceHistory: PriceHistory;
  chartTimeframe: ChartTimeframe;
  onTimeframeChange?: (timeframe: ChartTimeframe) => void;
  outcomePriceHistories?: Record<string, PriceHistory>;
  outcomes?: Outcome[];
  currentDisplay?: string;
  /** The number that `currentDisplay` shows. The display flashes when its text changes. */
  currentValue?: number | null;
  /** The market of `currentValue`. The first value of another market does not flash. */
  currentValueOf?: string;
  emptyDisplay?: string;
  comments?: Comment[];
  divisibility?: number;
  historyStatus?: "loading" | "refreshing" | "ready" | "unavailable";
  priceRefreshUnavailable?: boolean;
  priceAuthorityUnavailable?: boolean;
  hasConfirmedTrades?: boolean;
  /** The text of a value from 0 to 100. A numeric market shows its index. */
  formatValue?: (value: number) => string;
  /** The name of the value above the chart. */
  valueLabel?: string;
  /**
   * The text of the change from the first to the last value of the shown range.
   * Without it the change shows in points of a percentage.
   */
  formatChange?: (first: number, last: number) => string | null;
}

/** The line of one price follows its direction in the shown range. */
const RISING = "rgb(16, 185, 129)";
const FALLING = "rgb(239, 68, 68)";

const TIMEFRAMES: ChartTimeframe[] = ["1h", "24h", "7d", "30d", "all"];
const TIMEFRAME_LABELS: Record<ChartTimeframe, string> = {
  "1h": "chartRange.1h",
  "24h": "chartRange.24h",
  "7d": "chartRange.7d",
  "30d": "chartRange.30d",
  all: "chartRange.all",
};

const EMPTY_COMMENTS: Comment[] = [];

export function PriceChart({
  priceHistory,
  chartTimeframe,
  onTimeframeChange,
  outcomePriceHistories,
  outcomes,
  currentDisplay,
  currentValue,
  currentValueOf,
  emptyDisplay,
  comments = EMPTY_COMMENTS,
  formatValue = formatPercent,
  valueLabel,
  formatChange,
  divisibility,
  historyStatus,
  priceRefreshUnavailable = false,
  priceAuthorityUnavailable = false,
  hasConfirmedTrades,
}: PriceChartProps) {
  const { t, i18n } = useTranslation();
  const locale = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const [overlay, setOverlay] = useState<HTMLDivElement | null>(null);
  const [cursorTime, setCursorTime] = useState<number | null>(null);
  const [chartRender, setChartRender] = useState<PriceChartRender | null>(null);
  const [annotationHeight, setAnnotationHeight] = useState(0);
  const clock = useMemo(
    () => ({
      asOfMs: priceHistory.asOf ? Date.parse(priceHistory.asOf) : null,
      receivedAt: priceHistory.receivedAt ?? performance.now(),
    }),
    [priceHistory],
  );
  const [expiryTick, setExpiryTick] = useState(0);
  const evaluationMs = useMemo(
    () =>
      clock.asOfMs === null
        ? null
        : clock.asOfMs + Math.floor(Math.max(0, performance.now() - clock.receivedAt)),
    [clock, expiryTick],
  );
  const preparedSeries = useMemo(
    () => preparePriceSeries({ priceHistory, outcomePriceHistories, outcomes }),
    [priceHistory, outcomePriceHistories, outcomes],
  );
  const expiryTimes = useMemo(() => {
    const windowMs = TIMEFRAME_WINDOW_MS[chartTimeframe];
    if (windowMs === null) return [];
    // Sort only this auxiliary schedule. The rendered fill order stays intact.
    return preparedSeries
      .flatMap((item) => item.data.map((point) => point.timestampMs + windowMs + 1))
      .filter(Number.isFinite)
      .sort((left, right) => left - right);
  }, [preparedSeries, chartTimeframe]);
  useEffect(() => {
    // An infinite `receivedAt` stops the clock of a chart: no point expires.
    if (clock.asOfMs === null || clock.receivedAt === Infinity || expiryTimes.length === 0) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let frame: number | undefined;
    const schedule = () => {
      const now = clock.asOfMs! + Math.floor(Math.max(0, performance.now() - clock.receivedAt));
      let first = 0;
      let last = expiryTimes.length;
      while (first < last) {
        const middle = Math.floor((first + last) / 2);
        if (expiryTimes[middle] <= now) first = middle + 1;
        else last = middle;
      }
      const nextExpiry = expiryTimes[first];
      if (nextExpiry === undefined || !Number.isFinite(nextExpiry)) return;
      timer = setTimeout(
        () => {
          // Expiries can cluster between paints. Read the real clock once the
          // pending frame invalidates the chart, retaining every due cutoff.
          if (frame === undefined) {
            frame = requestAnimationFrame(() => {
              frame = undefined;
              setExpiryTick((tick) => tick + 1);
            });
          }
          schedule();
        },
        Math.min(2_147_483_647, Math.max(1, nextExpiry - now)),
      );
    };
    schedule();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
      if (frame !== undefined) cancelAnimationFrame(frame);
    };
  }, [clock, expiryTimes]);

  const windowed = useMemo(
    () => windowPriceSeries(preparedSeries, chartTimeframe, evaluationMs),
    [preparedSeries, chartTimeframe, evaluationMs],
  );
  const isCategorical = Boolean(outcomes && outcomes.length > 0);
  // The first and the last value of the range. A chart of several outcomes has no single change.
  const ends = isCategorical ? undefined : windowed[0]?.data;
  const first = ends && ends.length > 1 ? (ends[0].value ?? ends[0].price) : null;
  const last =
    ends && ends.length > 1 ? (ends[ends.length - 1].value ?? ends[ends.length - 1].price) : null;
  const direction = first === null || last === null ? 0 : Math.sign(last - first);
  const series = useMemo(
    () =>
      direction === 0
        ? windowed
        : windowed.map((item) => ({ ...item, color: direction > 0 ? RISING : FALLING })),
    [windowed, direction],
  );
  const changeText =
    first === null || last === null
      ? null
      : formatChange
        ? formatChange(first, last)
        : t("market.changePoints", { value: Math.abs(last - first).toFixed(1) });

  const domain = useMemo(
    () => chartDomain(series, chartTimeframe, evaluationMs),
    [series, chartTimeframe, evaluationMs],
  );
  const commentGroupResult = useMemo(
    () => groupComments(comments, domain, series, isCategorical),
    [comments, domain, series, isCategorical],
  );
  const chartHeight = 224;
  const hasChartData = domain !== null;
  const formatTimeTick = useMemo(
    () => createChartAxisTimeFormatter(locale, chartTimeframe, domain),
    [locale, chartTimeframe, domain],
  );
  const displayedSeries = isCategorical
    ? (outcomes ?? []).slice(0, 8).map((outcome) => ({
        id: outcome.id,
        label: outcome.label,
        color: normalizeOutcomeColor(outcome.color),
        data: series.find((item) => item.id === outcome.id)?.data ?? [],
      }))
    : series;
  const latestValues = displayedSeries.map((item) => {
    const odds = outcomes?.find((outcome) => outcome.id === item.id)?.odds;
    const currentValue =
      odds != null && divisibility != null && divisibility > 1 && odds > 0 && odds < divisibility
        ? (odds * 100) / divisibility
        : null;
    const value =
      cursorTime !== null
        ? confirmedPriceAtOrBefore(item.data, cursorTime / 1000)
        : isCategorical
          ? currentValue
          : (item.data[item.data.length - 1]?.price ?? null);
    return {
      id: item.id,
      label: item.label,
      color: item.color,
      // The whole history has no confirmed trade at or before the cursor. A shorter
      // range can hide earlier trades, so it keeps "Price unavailable".
      noTradesYet:
        !priceAuthorityUnavailable &&
        ((isCategorical && odds === null) ||
          (cursorTime !== null && value === null && chartTimeframe === "all")),
      value,
    };
  });
  const freshnessMessage =
    historyStatus === "unavailable" || priceRefreshUnavailable
      ? t("market.priceRefreshUnavailable")
      : historyStatus === "refreshing"
        ? t("market.priceHistoryUpdating")
        : null;
  const emptyMessage =
    historyStatus === "loading" || historyStatus === "refreshing"
      ? t("market.priceHistoryLoading")
      : historyStatus === "unavailable"
        ? t("trade.priceUnavailable")
        : (emptyDisplay ??
          (hasConfirmedTrades === false
            ? t("trade.noTrades")
            : chartTimeframe !== "all" && hasConfirmedTrades === true
              ? t("market.noTradesInPeriod")
              : t("market.noDataAvailable")));
  useEffect(() => {
    setCursorTime(null);
  }, [chartTimeframe, hasChartData]);
  const valueFlash = useChangeFlash<HTMLDivElement>(
    currentValue,
    currentDisplay ?? "",
    currentValueOf,
  );
  const timeframeIndex = TIMEFRAMES.indexOf(chartTimeframe);
  return (
    <div>
      <div className="px-4 lg:px-0">
        {currentDisplay ? (
          <div
            ref={valueFlash}
            className="text-4xl font-bold tracking-tight text-slate-900 dark:text-white"
          >
            {currentDisplay}
          </div>
        ) : (
          <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
            {t("market.priceChart")}
          </h3>
        )}
        <p className="mt-1 flex min-h-5 items-center gap-1.5 text-sm text-slate-500 dark:text-slate-400">
          {changeText !== null && (
            <span
              data-testid="price-chart-change"
              className={`font-semibold ${
                direction > 0
                  ? "text-emerald-600 dark:text-emerald-400"
                  : direction < 0
                    ? "text-red-600 dark:text-red-400"
                    : ""
              }`}
            >
              {direction > 0 ? "▲ " : direction < 0 ? "▼ " : ""}
              {changeText}
            </span>
          )}
          {changeText !== null && <span>{t(TIMEFRAME_LABELS[chartTimeframe])}</span>}
          {valueLabel && (
            <span>
              {changeText !== null && "· "}
              {valueLabel}
            </span>
          )}
        </p>
      </div>

      <div
        data-testid="price-chart-region"
        className="relative mt-2 overflow-hidden"
        style={{ height: chartHeight + (hasChartData ? annotationHeight : 0) }}
      >
        {!hasChartData ? (
          <div
            data-testid="price-chart-empty-state"
            className="absolute inset-0 flex items-center justify-center text-slate-400 dark:text-slate-500 text-sm"
          >
            {emptyMessage}
          </div>
        ) : (
          <div data-testid="price-chart-chartjs" className="w-full" style={{ height: chartHeight }}>
            <PriceChartCanvas
              series={series}
              domain={domain!}
              formatTime={formatTimeTick}
              formatValue={formatValue}
              onRender={setChartRender}
              height={chartHeight}
            />
            <PriceChartAnnotations
              renderState={chartRender}
              onOverflowHeight={setAnnotationHeight}
              layoutReady={
                chartRender !== null &&
                chartRender.isActive() &&
                chartRender.series === series &&
                chartRender.domain === domain
              }
              overlay={overlay}
              commentGroupResult={commentGroupResult}
              series={series}
              outcomeLabels={outcomes ?? []}
              chartTimeframe={chartTimeframe}
              isCategorical={isCategorical}
              formatValue={formatValue}
              cursorTime={cursorTime}
              onCursorTime={setCursorTime}
            />
          </div>
        )}
        <div
          ref={setOverlay}
          data-testid="price-chart-overlay"
          className="pointer-events-none absolute inset-0"
        />
      </div>

      <div className="grid px-4 text-xs text-slate-500 dark:text-slate-400 lg:px-0">
        {/* Reserve the translated messages' height so refreshes do not move controls. */}
        <span aria-hidden="true" className="invisible col-start-1 row-start-1">
          {t("market.priceHistoryUpdating")}
        </span>
        <span aria-hidden="true" className="invisible col-start-1 row-start-1">
          {t("market.priceRefreshUnavailable")}
        </span>
        {freshnessMessage && (
          <p role="status" className="col-start-1 row-start-1">
            {freshnessMessage}
          </p>
        )}
      </div>

      {latestValues.length > 0 && !valueLabel && (
        <div className="mb-3 flex flex-wrap gap-2 px-4 lg:px-0" data-testid="latest-price-pills">
          {latestValues.map((latest) => (
            <span
              key={latest.id}
              data-testid="latest-price-pill"
              className="inline-flex items-center gap-1.5 rounded-md bg-slate-200/70 px-2 py-1 text-xs font-medium text-slate-700 dark:bg-white/10 dark:text-slate-200"
            >
              <OutcomeLabel
                outcome={{ label: latest.label, color: latest.color }}
                className="font-medium"
                labelClassName="text-slate-700 dark:text-slate-200"
              />
              <span>
                {latest.value === null
                  ? t(latest.noTradesYet ? "trade.noTrades" : "trade.priceUnavailable")
                  : formatValue(latest.value)}
              </span>
            </span>
          ))}
        </div>
      )}

      {outcomes && outcomes.length > 0 && (
        <div className="mb-3 flex flex-wrap gap-3 px-4 lg:px-0">
          {outcomes.slice(0, 8).map((outcome) => (
            <div key={outcome.id}>
              <OutcomeLabel
                outcome={outcome}
                className="text-xs"
                labelClassName="text-slate-600 dark:text-slate-400"
              />
            </div>
          ))}
        </div>
      )}

      <div className="px-4 lg:px-0">
        <div className="relative flex gap-1">
          {/* The mark of the shown range. It slides to the range that the user picks. */}
          {timeframeIndex >= 0 && (
            <span
              aria-hidden="true"
              className="pointer-events-none absolute inset-y-0 left-0 rounded-full bg-slate-200 transition-transform duration-200 ease-out motion-reduce:transition-none dark:bg-white/15"
              style={{
                width: `calc((100% - ${TIMEFRAMES.length - 1} * 0.25rem) / ${TIMEFRAMES.length})`,
                transform: `translateX(calc(${timeframeIndex} * (100% + 0.25rem)))`,
              }}
            />
          )}
          {TIMEFRAMES.map((tf) => (
            <button
              key={tf}
              onClick={() => onTimeframeChange?.(tf)}
              aria-pressed={chartTimeframe === tf}
              className={`relative flex-1 rounded-full py-1.5 text-xs font-semibold transition-colors motion-reduce:transition-none ${
                chartTimeframe === tf
                  ? "text-slate-900 dark:text-white"
                  : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300"
              }`}
            >
              {t(TIMEFRAME_LABELS[tf])}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}
