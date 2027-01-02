import { ctfNumericPayout } from "@bitcaster/client-sdk/ctfNumericPayout";
import type { components } from "@/generated/api";
import { FUTURES_SIDE_TERM } from "@/lib/outcomeTerms";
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
  return /^m?sats\//.test(unit) ? assetOfFeed(feed) : null;
}

function assetOfFeed(feed: string): FuturesAsset | null {
  const name = feed.replace(/\d+$/, "");
  return FUTURES_ASSETS.find((asset) => asset === name) ?? null;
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

/** The next market of a range opens before the end of this one. A position can move to it. */
export function hasNextMarket(
  id: string,
  now: { end: unknown; result: number | null; currentConditionId: string | null },
): boolean {
  return (
    now.end === null &&
    now.result === null &&
    now.currentConditionId !== null &&
    now.currentConditionId !== id
  );
}

/** For example "US dollar 10x". Null for a feed that this client does not know. */
export function futuresTitle(
  facts: Pick<NumericFacts, "feed" | "unit" | "slot">,
  t: (key: string) => string,
): string | null {
  return futuresAsset(facts) && futuresFeedTitle(facts, t);
}

/** The same name for a notice, which has no unit. */
export function futuresFeedTitle(
  facts: Pick<NumericFacts, "feed" | "slot">,
  t: (key: string) => string,
): string | null {
  const asset = assetOfFeed(facts.feed);
  return asset && `${t(`futures.assets.${asset}`)} ${rangeLeverage(facts)}x`;
}

/** "Long" or "Short" for the two outcomes of a price market. Null for each other outcome. */
export function futuresSide(outcome: string): string | null {
  if (outcome === "HI") return FUTURES_SIDE_TERM.hi;
  return outcome === "LO" ? FUTURES_SIDE_TERM.lo : null;
}

/** The current market of each range of one asset, the highest leverage first. */
export function marketsOfAsset(markets: readonly NumericMarketDetail[], asset: FuturesAsset) {
  return markets
    .filter(
      ({ id, facts, currentConditionId }) =>
        futuresAsset(facts) === asset && currentConditionId === id,
    )
    .sort(({ facts: a }, { facts: b }) => rangeLeverage(b) - rangeLeverage(a));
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

/** What an amount of one side would pay if the market ended at the present index, by the rule of the mint. */
export function payoutNow(
  { index, loBound, hiBound }: Pick<NumericMarketDetail, "index" | "loBound" | "hiBound">,
  side: "hi" | "lo",
  amount: number,
): number | null {
  if (index === null) return null;
  const result = { attestedValue: Math.round(index), loBound, hiBound };
  return Number(ctfNumericPayout(side === "hi" ? "HI" : "LO", BigInt(amount), result));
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

const DAY_MS = 86_400_000;
/** The engine stores one value of the index in five minutes. */
export const SAMPLE_MS = 300_000;

/** The change of the last 24 hours in percent. Null when the points do not cover them. */
export function dayChange(points: readonly IndexPoint[]): number | null {
  const last = points[points.length - 1];
  if (!last) return null;
  const distance = ({ time }: IndexPoint) => Math.abs(last.time - DAY_MS - time);
  const before = points.reduce((best, point) => (distance(point) < distance(best) ? point : best));
  // A chart of seven days has one point in 25 minutes.
  return distance(before) <= 3 * SAMPLE_MS && before.value > 0
    ? (last.value / before.value - 1) * 100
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
  ended = false,
): PriceHistory {
  return {
    timeframe,
    asOf: new Date(points[points.length - 1]?.time ?? Date.now()).toISOString(),
    // The time of the chart runs on from here. After the end of the market it stands still.
    receivedAt: ended ? Infinity : performance.now(),
    data: points.map(({ time, value }) => {
      const timestamp = new Date(time).toISOString();
      const price = Math.min(100, Math.max(0, ((value - low) / (high - low)) * 100));
      // The chart cuts a value outside its edges. The change of the range needs the value.
      return { eventOrder: timestamp, timestamp, price, value };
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
      // After an outage, the last price is older than the end.
      indexTime: end.reason === "outage" ? end.print.time : Date.parse(end.endedAt),
    },
    result: resultValue,
    currentConditionId,
  };
}

/** The terms of the market. The mint confirms them before an order. */
export function termsFields(facts: NumericFacts) {
  return {
    facts,
    loBound: facts.lower,
    hiBound: facts.upper,
    stepsPerSat: indexStepsPerSat(facts),
  };
}

/** A numeric market from its entry in the list, before a live price or a history arrives. */
export function numericMarketDetail(
  base: Omit<
    NumericMarketDetail,
    | keyof StatusFields
    | keyof ReturnType<typeof termsFields>
    | "type"
    | "indexHistory"
    | "chartRange"
    | "quote"
  >,
  { numeric: facts, numericStatus }: { numeric: NumericFacts; numericStatus: NumericStatus },
): NumericMarketDetail {
  return {
    ...base,
    type: "numeric",
    ...termsFields(facts),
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
    /** A tick of null: no valid price arrives now. */
    live?: { numericStatus?: NumericStatus; tick?: Wire["NumericMarketTick"] | null };
    points: readonly IndexPoint[];
    timeframe: ChartTimeframe;
    side: "Buy" | "Sell";
  },
): NumericMarketDetail {
  const { numericStatus, tick } = view.live ?? {};
  const now = { ...market, ...(numericStatus && statusFields(numericStatus)) };
  const end = now.end ?? market.end;
  const result = now.result ?? market.result;
  const open = end === null && result === null;
  // The page can have a later reading than the end. The value of the end is the last one.
  const points = view.points.filter((point) => !end || point.time < end.indexTime);
  const latest = points[points.length - 1]?.time ?? 0;
  const index = end ? end.index : tick === undefined ? now.index : (tick?.index ?? null);
  const time = end ? end.indexTime : tick?.readingTime;
  if (index !== null && time !== undefined && time > latest) points.push({ time, value: index });
  const chartRange = indexChartRange(market.facts, points);
  return {
    ...now,
    end,
    result,
    resolution: end
      ? { ...market.resolution, resolutionDate: new Date(end.time).toISOString() }
      : market.resolution,
    state: open ? "open" : "closed",
    index,
    quote:
      open && tick
        ? view.side === "Buy"
          ? { hi: tick.hiBuy, lo: tick.loBuy }
          : { hi: tick.hiSell, lo: tick.loSell }
        : { hi: null, lo: null },
    chartRange,
    indexHistory: indexChartHistory(points, chartRange, view.timeframe, !open),
    priceHistory: { data: [], timeframe: view.timeframe },
  };
}
