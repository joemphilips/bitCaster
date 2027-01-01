import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { AssetRow } from "@/components/futures/AssetRow";
import {
  ASSET_CATEGORIES,
  ASSET_CATEGORY,
  type AssetCategory,
} from "@/components/futures/assetCategories";
import { FuturesListState } from "@/components/futures/FuturesListState";
import { FUTURES_ASSETS, marketsOfAsset } from "@/lib/numericMarket";
import { useFuturesStore } from "@/stores/futures";

const CHIP = "h-8 shrink-0 rounded-full px-3.5 text-sm font-medium transition-colors";

/** The assets that have an open numeric market. */
export function FuturesPage() {
  const { t } = useTranslation();
  const { markets, load } = useFuturesStore();
  useEffect(() => void load(), [load]);
  const [selected, setSelected] = useState<AssetCategory | null>(null);

  const assets = FUTURES_ASSETS.map((asset) => ({
    asset,
    open: markets ? marketsOfAsset(markets, asset) : [],
  })).filter(({ open }) => open.length > 0);
  const categories = ASSET_CATEGORIES.filter((category) =>
    assets.some(({ asset }) => ASSET_CATEGORY[asset] === category),
  );
  // The last market of the selected group can end while the page is open.
  const category = selected !== null && categories.includes(selected) ? selected : null;
  return (
    <div className="mx-auto max-w-7xl px-4 pb-4 md:pt-4 lg:p-6">
      <h2 className="mb-2 hidden text-2xl font-bold text-slate-900 dark:text-slate-100 md:block">
        {t("nav.futures")}
      </h2>
      {assets.length > 0 ? (
        <>
          {categories.length > 1 && (
            <div
              role="group"
              aria-label={t("futures.categories.label")}
              className="flex gap-2 overflow-x-auto pb-2"
            >
              {([null, ...categories] as const).map((item) => (
                <button
                  key={item ?? "all"}
                  type="button"
                  aria-pressed={item === category}
                  onClick={() => setSelected(item)}
                  className={`${CHIP} ${
                    item === category
                      ? "bg-slate-900 text-white dark:bg-white dark:text-slate-900"
                      : "bg-slate-200/70 text-slate-700 dark:bg-white/10 dark:text-slate-200"
                  }`}
                >
                  {t(`futures.categories.${item ?? "all"}`)}
                </button>
              ))}
            </div>
          )}
          <div className="enter-list divide-y divide-slate-200 dark:divide-white/10">
            {assets.map(
              ({ asset, open }) =>
                (category === null || ASSET_CATEGORY[asset] === category) && (
                  <AssetRow key={asset} asset={asset} markets={open} />
                ),
            )}
          </div>
        </>
      ) : (
        <FuturesListState />
      )}
    </div>
  );
}
