// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  hasNextMarket,
  formatIndex,
  formatIndexShort,
  futuresAsset,
  futuresPath,
  indexAtPosition,
  dayChange,
  indexChartHistory,
  indexChartRange,
  indexStepsPerSat,
  marketsOfAsset,
  numericMarketNow,
  positionLeverage,
  rangeLeverage,
} from "../numericMarket";
import type { NumericMarketDetail } from "@/types/market-detail";

const facts = {
  feed: "usd1",
  slot: "n10",
  generation: 1,
  lower: 900_000,
  upper: 1_100_000,
  precision: 0,
  unit: "msats/USD",
  endsAt: "2027-01-01T15:00:00Z",
  oraclePubkey: "aa".repeat(32),
  oracleEventId: "usd1-n10-000001",
};
const status = { end: null, resultValue: null, currentConditionId: null, index: null };
const market = {
  id: "11".repeat(32),
  type: "numeric",
  facts,
  loBound: 900_000,
  hiBound: 1_100_000,
  stepsPerSat: 1_000,
  index: 1_000_000,
  end: null,
  result: null,
  currentConditionId: null,
  quote: { hi: null, lo: null },
} as unknown as NumericMarketDetail;
const tick = {
  conditionId: market.id,
  readingNumber: 5,
  readingTime: 2_000_000,
  index: 1_010_000,
  hiBuy: 556_000,
  hiSell: 544_000,
  loBuy: 456_000,
  loSell: 444_000,
};
const now = (live: object | undefined, points: { time: number; value: number }[] = []) =>
  numericMarketNow(market, {
    live: live as never,
    points,
    timeframe: "7d",
    side: "Buy",
  });

describe("the names of a numeric market", () => {
  it("finds the asset in the feed and refuses an unknown one", () => {
    expect(futuresAsset({ feed: "usd12", unit: "msats/USD" })).toBe("usd");
    expect(futuresAsset({ feed: "eth1", unit: "sats/ETH" })).toBe("eth");
    expect(futuresAsset({ feed: "gold1", unit: "sats/XAU" })).toBe("gold");
    expect(futuresAsset({ feed: "oil1", unit: "sats/OIL" })).toBeNull();
    expect(futuresAsset({ feed: "usd1", unit: "USD/BTC" })).toBeNull();
    expect(futuresPath("usd")).toBe("/futures/usd");
    expect(futuresPath("usd", "ab")).toBe("/futures/usd?market=ab");
  });

  it("names a range by its leverage at the start and sorts the ranges of one asset", () => {
    const of = (feed: string, slot: string, endsAt: string) =>
      ({ facts: { ...facts, feed, slot, endsAt } }) as NumericMarketDetail;
    const wideLate = of("usd1", "w202706251500", "2027-06-25T15:00:00Z");
    const wide = of("usd1", "w202703261500", "2027-03-26T15:00:00Z");
    const five = of("usd1", "n20", "2027-01-01T15:00:00Z");
    const ten = of("usd1", "n10", "2027-01-01T15:00:00Z");
    const other = of("eth1", "n10", "2027-01-01T15:00:00Z");
    expect([ten, five, wide].map(({ facts }) => rangeLeverage(facts))).toEqual([10, 5, 1]);
    expect(marketsOfAsset([wideLate, five, other, wide, ten], "usd")).toEqual([
      ten,
      five,
      wide,
      wideLate,
    ]);
  });
});

describe("the next market of a series", () => {
  const next = { end: null, result: null, currentConditionId: "22".repeat(32) };
  it.each([
    ["w202703261500", {}, true],
    ["w202703261500", { currentConditionId: market.id }, false],
    ["w202703261500", { currentConditionId: null }, false],
    ["w202703261500", { end: {} }, false],
    ["w202703261500", { result: 0 }, false],
    ["n10", {}, false],
  ])("%s %o: %s", (slot, change, expected) => {
    expect(hasNextMarket(market.id, { slot }, { ...next, ...change })).toBe(expected);
  });
});

describe("the values of the index", () => {
  it("shows two decimals for a price that the oracle counts in msats", () => {
    expect(indexStepsPerSat({ unit: "msats/USD", precision: 0 })).toBe(1_000);
    expect(indexStepsPerSat({ unit: "sats/ETH", precision: 0 })).toBe(1);
    expect(formatIndex(1_012_400, { stepsPerSat: 1_000 })).toBe("1,012.40 sats");
    expect(formatIndex(3_037_200, { stepsPerSat: 1 })).toBe("3,037,200 sats");
    expect(formatIndexShort(903_600, { stepsPerSat: 1_000 })).toBe("904");
    expect(formatIndexShort(2_733_480, { stepsPerSat: 1 })).toBe("2.73M");
  });

  it("calculates the leverage of one position from its price", () => {
    // 1% of the index is 5% of the range: 50 sats for one share of 1,000 sats.
    expect(positionLeverage(market, 500_000)).toBe(10);
    expect(positionLeverage(market, 250_000)).toBe(20);
    expect(positionLeverage({ ...market, index: null }, 500_000)).toBeNull();
    expect(positionLeverage(market, 0)).toBeNull();
  });

  it("calculates the change of a day only from points that cover the day", () => {
    const day = 86_400_000;
    const last = { time: 10 * day, value: 1_100 };
    const old = { time: 7 * day, value: 500 };
    const recent = { time: 9.5 * day, value: 2_000 };
    expect(dayChange([old, { time: 9 * day + 300_000, value: 1_000 }, recent, last])).toBeCloseTo(
      10,
    );
    expect(dayChange([old, recent, last])).toBeNull();
    // A chart of seven days has steps of 25 minutes. The nearest point counts.
    const minutes = (count: number, value: number) => ({ time: 9 * day + count * 60_000, value });
    expect(dayChange([minutes(-13, 2_000), minutes(12, 1_000), last])).toBeCloseTo(10);
    expect(dayChange([minutes(-12, 1_000), minutes(13, 2_000), last])).toBeCloseTo(10);
    expect(dayChange([minutes(-16, 1_000), last])).toBeNull();
    expect(dayChange([])).toBeNull();
  });

  it("keeps the bounds of a narrow range as the edges and gives each point its place", () => {
    const points = [
      { time: 1_000, value: 900_000 },
      { time: 2_000, value: 1_050_000 },
      { time: 3_000, value: 1_200_000 },
    ];
    const range = indexChartRange(facts, points);
    expect(range).toEqual({ low: 900_000, high: 1_100_000 });
    const { data } = indexChartHistory(points, range, "7d");
    expect(data.map(({ price }) => price)).toEqual([0, 75, 100]);
    expect(indexAtPosition(75, range)).toBe(1_050_000);
  });

  it("fits the edges of a wide range to its points", () => {
    const wide = { ...facts, slot: "w202703261500", lower: 0, upper: 2_000_000 };
    expect(indexChartRange(wide, [])).toEqual({ low: 0, high: 2_000_000 });
    const { low, high } = indexChartRange(wide, [
      { time: 1, value: 1_000_000 },
      { time: 2, value: 1_010_000 },
    ]);
    expect(low).toBeLessThan(1_000_000);
    expect(low).toBeGreaterThan(990_000);
    expect(high).toBeGreaterThan(1_010_000);
    expect(high).toBeLessThan(1_020_000);
  });
});

describe("the state of a numeric market now", () => {
  it("shows the prices of the selected side and ends the chart at the live value", () => {
    const buy = now({ tick }, [{ time: 1_000_000, value: 990_000 }]);
    expect(buy).toMatchObject({
      state: "open",
      index: 1_010_000,
      quote: { hi: 556_000, lo: 456_000 },
    });
    expect(buy.indexHistory.data).toHaveLength(2);
    expect(buy.indexHistory.receivedAt).toBeLessThanOrEqual(performance.now());
    expect(buy.indexHistory.data[1]!.timestamp).toBe(new Date(2_000_000).toISOString());
    const sell = numericMarketNow(market, {
      live: { tick },
      points: [],
      timeframe: "7d",
      side: "Sell",
    });
    expect(sell.quote).toEqual({ hi: 544_000, lo: 444_000 });
  });

  it("has no price before the first live value or without an index", () => {
    expect(now(undefined)).toMatchObject({ index: 1_000_000, quote: { hi: null, lo: null } });
    const silent = { ...tick, index: null, hiBuy: null, hiSell: null, loBuy: null, loSell: null };
    expect(now({ tick: silent })).toMatchObject({ index: null, quote: { hi: null, lo: null } });
  });

  it("keeps the value of the end and takes no price after it", () => {
    const print = { number: 9, time: 1_999_000, index: 1_100_500 };
    const end = { reason: "knock-out", endedAt: new Date(1_999_000).toISOString(), print };
    const ended = now({ numericStatus: { ...status, end, currentConditionId: "next" }, tick }, [
      { time: 1_500_000, value: 1_050_000 },
      { time: 2_000_000, value: 1_010_000 },
    ]);
    expect(ended.indexHistory.data.map(({ timestamp }) => Date.parse(timestamp))).toEqual([
      1_500_000, 1_999_000,
    ]);
    // The time of the chart does not run on.
    expect(ended.indexHistory.receivedAt).toBe(Infinity);
    expect(ended).toMatchObject({
      state: "closed",
      index: 1_100_500,
      end: { early: true, index: 1_100_500, time: 1_999_000, indexTime: 1_999_000 },
      result: null,
      currentConditionId: "next",
      quote: { hi: null, lo: null },
    });
    const late = { ...end, reason: "end-date" };
    expect(now({ numericStatus: { ...status, end: late, resultValue: 0 } })).toMatchObject({
      end: { early: false },
      result: 0,
    });
    // After an outage, the last price is older than the end.
    const outage = { reason: "outage", endedAt: new Date(2_500_000).toISOString(), print };
    expect(now({ numericStatus: { ...status, end: outage } })).toMatchObject({
      end: { early: false, time: 2_500_000, indexTime: 1_999_000 },
      indexHistory: { asOf: new Date(1_999_000).toISOString() },
    });
  });
});
