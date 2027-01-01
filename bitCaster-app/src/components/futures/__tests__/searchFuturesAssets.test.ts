import { renderHook } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import type { NumericMarketDetail } from "@/types/market-detail";
import { useFuturesStore } from "@/stores/futures";
import { searchFuturesAssets, useFuturesSearch } from "../FuturesSearchResults";

/** The search reads only the feed, the range and the place of a market in its series. */
function market(feed: string, slot: string, current = true): NumericMarketDetail {
  const id = `${feed}-${slot}`;
  return {
    id,
    currentConditionId: current ? id : "next",
    facts: { feed, slot, unit: "msats/USD" },
  } as unknown as NumericMarketDetail;
}

const markets = [
  market("usd1", "n10"),
  market("usd1", "w202703261500"),
  market("eth1", "n20"),
  // The market of gold has a successor, so it is not the open one of its range.
  market("gold1", "n10", false),
];

const found = (query: string) =>
  searchFuturesAssets(query, markets, (language, key) => i18n.getFixedT(language)(key)).map(
    ({ asset }) => asset,
  );

describe("searchFuturesAssets", () => {
  it("finds an asset by its name in each language of the app", () => {
    expect(found("dollar")).toEqual(["usd"]);
    expect(found("ドル")).toEqual(["usd"]);
    expect(found("ETHER")).toEqual(["eth"]);
    expect(found("イーサ")).toEqual(["eth"]);
  });

  it("finds an asset by its code, its unit and its group", () => {
    expect(found("usd")).toEqual(["usd"]);
    expect(found("1 eth")).toEqual(["eth"]);
    expect(found("crypto")).toEqual(["eth"]);
    expect(found("為替")).toEqual(["usd"]);
  });

  it("finds the assets that have an open market of a leverage", () => {
    expect(found("10x")).toEqual(["usd"]);
    expect(found("５ｘ")).toEqual(["eth"]);
    expect(found("1x")).toEqual(["usd"]);
    expect(found("20x")).toEqual([]);
  });

  it("finds every open asset by the name of the view", () => {
    expect(found("futures")).toEqual(["usd", "eth"]);
    expect(found("先物")).toEqual(["usd", "eth"]);
  });

  it("needs every word of the search", () => {
    expect(found("dollar 10x")).toEqual(["usd"]);
    expect(found("ether 10x")).toEqual([]);
    expect(found("dollar election")).toEqual([]);
  });

  it("finds nothing for an empty search and for an asset without an open market", () => {
    expect(found("   ")).toEqual([]);
    expect(found("gold")).toEqual([]);
  });

  it("returns the open markets of the asset, the highest leverage first", () => {
    const [usd] = searchFuturesAssets("usd", markets, (language, key) =>
      i18n.getFixedT(language)(key),
    );
    expect(usd!.open.map(({ id }) => id)).toEqual(["usd1-n10", "usd1-w202703261500"]);
  });

  it("names the market of a leverage that the search names, when it is not the first one", () => {
    const opens = (query: string) =>
      searchFuturesAssets(query, markets, (language, key) => i18n.getFixedT(language)(key)).map(
        ({ asset, opens }) => [asset, opens],
      );
    expect(opens("usd 1x")).toEqual([["usd", "usd1-w202703261500"]]);
    expect(opens("１ｘ")).toEqual([["usd", "usd1-w202703261500"]]);
    // The first market, and a search that names no leverage or more than one, keep the address of the asset.
    expect(opens("usd 10x")).toEqual([["usd", undefined]]);
    expect(opens("usd")).toEqual([["usd", undefined]]);
    expect(opens("10x 1x")).toEqual([["usd", undefined]]);
    expect(opens("futures")).toEqual([
      ["usd", undefined],
      ["eth", undefined],
    ]);
  });
});

describe("useFuturesSearch", () => {
  it("reads the list of the Futures again when a search starts, and not without one", () => {
    const load = vi.fn(() => Promise.resolve());
    useFuturesStore.setState({ markets, failed: false, load });

    const { result, rerender } = renderHook(({ query }) => useFuturesSearch(query), {
      initialProps: { query: "" },
    });
    expect(load).not.toHaveBeenCalled();
    expect(result.current).toEqual([]);

    rerender({ query: "usd" });
    expect(load).toHaveBeenCalledTimes(1);
    expect(result.current.map(({ asset }) => asset)).toEqual(["usd"]);

    // Each further letter searches the same list.
    rerender({ query: "usd 10x" });
    expect(load).toHaveBeenCalledTimes(1);
  });
});
