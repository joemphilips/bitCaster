import type { components } from "@/generated/api";
import type { ChartTimeframe, NumericMarketDetail, PriceHistory } from "@/types/market-detail";

type Wire = components["schemas"];
export type NumericFacts = Wire["NumericMarketFacts"];
type NumericStatus = Wire["NumericMarketStatus"];
type NumericScale = Pick<NumericMarketDetail, "stepsPerSat">;

/** The assets of the view "Futures". Each feed is the name of an asset with a version number. */
export const FUTURES_ASSETS = ["usd", "eth", "gold"] as const;
export type FuturesAsset = (typeof FUTURES_ASSETS)[number];

/** Null for a feed that this client does not know. */
export function futuresAsset({
  feed,
  unit,
}: Pick<NumericFacts, "feed" | "unit">): FuturesAsset | null {
  const name = feed.replace(/\d+$/, "");
  return /^m?sats\//.test(unit) ? (FUTURES_ASSETS.find((asset) => asset === name) ?? null) : null;
}

/** The path of a market: the page of its asset. Without a market, the page shows the first range. */
export function futuresPath(asset: FuturesAsset, conditionId?: string): string {
  return `/futures/${asset}${conditionId ? `?market=${conditionId}` : ""}`;
}

/** The wire counts units of 10^precision msats or sats. */
export function indexStepsPerSat({ unit, precision }: Pick<NumericFacts, "unit" | "precision">) {
  return (unit.startsWith("msats/") ? 1_000 : 1) / 10 ** precision;
}

/** The leverage at the start of the market, which is also the name of its range. */
export function rangeLeverage({ slot }: Pick<NumericFacts, "slot">): number {
  return slot === "n10" ? 10 : slot === "n20" ? 5 : 1;
}

/** The markets of one asset, the highest leverage first and then the earliest end. */
export function marketsOfAsset(markets: readonly NumericMarketDetail[], asset: FuturesAsset) {
  return markets
    .filter(({ facts }) => futuresAsset(facts) === asset)
    .sort(
      ({ facts: a }, { facts: b }) =>
        rangeLeverage(b) - rangeLeverage(a) || Date.parse(a.endsAt) - Date.parse(b.endsAt),
    );
}

/**
 * The change of a position in percent for a change of the index of one percent.
 * The price is in msat for one share of 1,000 sats.
 */
export function positionLeverage(
  { index, loBound, hiBound }: Pick<NumericMarketDetail, "index" | "loBound" | "hiBound">,
  priceMsat: number,
): number | null {
  if (index === null || priceMsat <= 0) return null;
  return (index / (hiBound - loBound)) * (1_000_000 / priceMsat);
}

/** A value of the index in sats. A price below some thousand sats has two decimals. */
export function formatIndexValue(value: number, { stepsPerSat }: NumericScale): string {
  const decimals = stepsPerSat >= 100 ? 2 : 0;
  return (value / stepsPerSat).toLocaleString(undefined, {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/** A bound for a small space, for example 911 or 2.73M. */
export function formatIndexShort(value: number, { stepsPerSat }: NumericScale): string {
  const sats = value / stepsPerSat;
  return sats.toLocaleString(
    undefined,
    sats < 100_000
      ? { maximumFractionDigits: 0 }
      : { notation: "compact", maximumSignificantDigits: 3 },
  );
}

export function formatIndex(value: number, scale: NumericScale): string {
  return `${formatIndexValue(value, scale)} sats`;
}

export interface IndexPoint {
  /** Milliseconds of Unix time. */
  readonly time: number;
  readonly value: number;
}

/** The change from the first to the last value in percent. */
export function indexChange(points: readonly IndexPoint[]): number | null {
  const first = points[0];
  const last = points[points.length - 1];
  return first && last && first.value > 0 && last.time > first.time
    ? (last.value / first.value - 1) * 100
    : null;
}

/**
 * The lower and the upper edge of the chart. A narrow market shows its complete range,
 * because it ends at a bound. A wide range would make each move a flat line.
 */
export function indexChartRange(
  facts: Pick<NumericFacts, "slot" | "lower" | "upper">,
  points: readonly IndexPoint[],
): { low: number; high: number } {
  if (rangeLeverage(facts) > 1 || points.length === 0)
    return { low: facts.lower, high: facts.upper };
  const values = points.map(({ value }) => value);
  const low = Math.min(...values);
  const high = Math.max(...values);
  const margin = Math.max((high - low) * 0.1, high * 0.001);
  return { low: Math.max(0, low - margin), high: high + margin };
}

/** The index at a position from 0 to 100 between the edges of the chart. */
export function indexAtPosition(position: number, { low, high }: { low: number; high: number }) {
  return low + (position / 100) * (high - low);
}

/** The points as positions from 0 to 100 between the edges of the chart. */
export function indexChartHistory(
  points: readonly IndexPoint[],
  { low, high }: { low: number; high: number },
  timeframe: PriceHistory["timeframe"],
): PriceHistory {
  return {
    timeframe,
    asOf: new Date(points[points.length - 1]?.time ?? Date.now()).toISOString(),
    receivedAt: performance.now(),
    data: points.map(({ time, value }) => {
      const timestamp = new Date(time).toISOString();
      const price = Math.min(100, Math.max(0, ((value - low) / (high - low)) * 100));
      return { eventOrder: timestamp, timestamp, price };
    }),
  };
}

type StatusFields = Pick<NumericMarketDetail, "index" | "end" | "result" | "currentConditionId">;

function statusFields({
  index,
  end,
  resultValue,
  currentConditionId,
}: NumericStatus): StatusFields {
  return {
    index: index?.value ?? null,
    end: end && {
      early: end.reason === "knock-out",
      index: end.print.index,
      time: Date.parse(end.endedAt),
    },
    result: resultValue,
    currentConditionId,
  };
}

/** A numeric market from its entry in the list, before a live price or a history arrives. */
export function numericMarketDetail(
  base: Omit<
    NumericMarketDetail,
    | keyof StatusFields
    | "type"
    | "facts"
    | "loBound"
    | "hiBound"
    | "stepsPerSat"
    | "indexHistory"
    | "chartRange"
    | "quote"
  >,
  { numeric: facts, numericStatus }: { numeric: NumericFacts; numericStatus: NumericStatus },
): NumericMarketDetail {
  return {
    ...base,
    type: "numeric",
    facts,
    loBound: facts.lower,
    hiBound: facts.upper,
    stepsPerSat: indexStepsPerSat(facts),
    indexHistory: { data: [], timeframe: "7d" },
    chartRange: { low: facts.lower, high: facts.upper },
    quote: { hi: null, lo: null },
    ...statusFields(numericStatus),
  };
}

/** The market with its live state, the prices of the selected side, and its chart. */
export function numericMarketNow(
  market: NumericMarketDetail,
  view: {
    live?: { numericStatus?: NumericStatus; tick?: Wire["NumericMarketTick"] };
    points: readonly IndexPoint[];
    timeframe: ChartTimeframe;
    side: "Buy" | "Sell";
  },
): NumericMarketDetail {
  const { numericStatus, tick } = view.live ?? {};
  const now = { ...market, ...(numericStatus && statusFields(numericStatus)) };
  const end = now.end ?? market.end;
  const open = end === null && now.result === null;
  const points = [...view.points];
  const latest = points[points.length - 1]?.time ?? 0;
  const index = end ? end.index : tick ? tick.index : now.index;
  const time = end ? end.time : (tick?.readingTime ?? Date.now());
  if (index !== null && time > latest) points.push({ time, value: index });
  const chartRange = indexChartRange(market.facts, points);
  return {
    ...now,
    end,
    state: open ? "open" : "closed",
    index,
    quote:
      open && tick
        ? view.side === "Buy"
          ? { hi: tick.hiBuy, lo: tick.loBuy }
          : { hi: tick.hiSell, lo: tick.loSell }
        : { hi: null, lo: null },
    chartRange,
    indexHistory: indexChartHistory(points, chartRange, view.timeframe),
    priceHistory: { data: [], timeframe: view.timeframe },
  };
}
