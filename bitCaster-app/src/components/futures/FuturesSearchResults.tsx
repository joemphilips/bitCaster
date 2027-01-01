import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { LANGUAGES } from "@/i18n";
import {
  FUTURES_ASSETS,
  marketsOfAsset,
  rangeLeverage,
  type FuturesAsset,
} from "@/lib/numericMarket";
import { useFuturesStore } from "@/stores/futures";
import type { NumericMarketDetail } from "@/types/market-detail";
import { ASSET_CATEGORY } from "./assetCategories";
import { AssetRow } from "./AssetRow";

const plain = (text: string) => text.normalize("NFKC").toLowerCase();

/**
 * The assets that a search names: by the name of the asset, of its unit or of its group
 * in each language of the app, by a leverage such as "10x", or by the name of the view.
 * Each word of the search must name the asset. A search that names a leverage opens its market.
 */
export function searchFuturesAssets(
  query: string,
  markets: readonly NumericMarketDetail[],
  translate: (language: string, key: string) => string,
): { asset: FuturesAsset; open: NumericMarketDetail[]; opens?: string }[] {
  const words = plain(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  return FUTURES_ASSETS.map((asset) => ({ asset, open: marketsOfAsset(markets, asset) })).flatMap(
    ({ asset, open }) => {
      if (open.length === 0) return [];
      const leverages = open.map(({ facts }) => `${rangeLeverage(facts)}x`);
      const names = [
        asset,
        ...LANGUAGES.flatMap(({ code }) =>
          [
            `futures.assets.${asset}`,
            `futures.units.${asset}`,
            `futures.categories.${ASSET_CATEGORY[asset]}`,
            "nav.futures",
          ].map((key) => translate(code, key)),
        ),
      ].map(plain);
      const namedWith = (own: readonly string[]) =>
        words.every((word) => [...names, ...own].some((name) => name.includes(word)));
      if (!namedWith(leverages)) return [];
      // The first market that the whole search names. Without one, the row opens the first market.
      const at = leverages.findIndex((leverage) => namedWith([leverage]));
      return [{ asset, open, opens: at > 0 ? open[at]!.id : undefined }];
    },
  );
}

type Found = ReturnType<typeof searchFuturesAssets>;

/** The open Futures that a search names. */
export function useFuturesSearch(query: string): Found {
  const { i18n } = useTranslation();
  const markets = useFuturesStore((s) => s.markets);
  const load = useFuturesStore((s) => s.load);
  const searching = query !== "";
  // A search reads the list again, so it names the markets that are open now.
  useEffect(() => {
    if (searching) void load();
  }, [searching, load]);
  return useMemo(
    () =>
      markets && query
        ? searchFuturesAssets(query, markets, (language, key) => i18n.getFixedT(language)(key))
        : [],
    [i18n, markets, query],
  );
}

/**
 * The Futures that a search names, above the Predictions of the same search.
 * Without a Prediction in the results, the heading of the Predictions is not shown.
 */
export function FuturesSearchResults({
  found,
  predictions,
}: {
  found: Found;
  predictions: boolean;
}) {
  const { t } = useTranslation();
  if (found.length === 0) return null;
  const heading = "mb-1 text-sm font-semibold text-slate-500 dark:text-slate-400";
  return (
    <>
      <section data-testid="futures-search-results" aria-labelledby="futures-search-heading">
        <h2 id="futures-search-heading" className={heading}>
          {t("nav.futures")}
        </h2>
        <div className="divide-y divide-slate-200 dark:divide-white/10">
          {found.map(({ asset, open, opens }) => (
            <AssetRow key={asset} asset={asset} markets={open} opens={opens} />
          ))}
        </div>
      </section>
      {predictions && <h2 className={`${heading} mb-3 mt-8`}>{t("nav.predictions")}</h2>}
    </>
  );
}
