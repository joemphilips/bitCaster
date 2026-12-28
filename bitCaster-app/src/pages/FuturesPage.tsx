import { useEffect } from "react";
import { useTranslation } from "react-i18next";
import { AssetCard } from "@/components/futures/AssetCard";
import { FuturesListState } from "@/components/futures/FuturesListState";
import { MarketsViewSwitch } from "@/components/futures/MarketsViewSwitch";
import { FUTURES_ASSETS, marketsOfAsset } from "@/lib/numericMarket";
import { useFuturesStore } from "@/stores/futures";

/** The assets that have an open numeric market. */
export function FuturesPage() {
  const { t } = useTranslation();
  const { markets, load } = useFuturesStore();
  useEffect(() => void load(), [load]);
  return (
    <div className="mx-auto max-w-7xl p-4 lg:p-6">
      <MarketsViewSwitch active="futures" className="mb-4" />
      <h2 className="mb-4 text-2xl font-bold text-slate-900 dark:text-slate-100">
        {t("nav.futures")}
      </h2>
      {markets?.length ? (
        <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FUTURES_ASSETS.map((asset) => {
            const open = marketsOfAsset(markets, asset);
            return open.length > 0 && <AssetCard key={asset} asset={asset} markets={open} />;
          })}
        </div>
      ) : (
        <FuturesListState />
      )}
    </div>
  );
}
