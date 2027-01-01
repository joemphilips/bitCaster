import { useTranslation } from "react-i18next";
import type { MarketDetail } from "@/types/market-detail";
import { normalizeMarketBaseAsset } from "@bitcaster/client-sdk/marketUnits";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { MetricExplanation } from "@/components/shared/MetricExplanation";
import { MarketOracle } from "./MarketOracle";

const ROW = "flex items-center justify-between gap-4 py-3 text-sm";
const NAME = "text-slate-500 dark:text-slate-400";
const VALUE = "font-mono font-medium text-slate-900 dark:text-white";

/** The numbers of the market and the signer of its result. */
export function MarketFacts({ market }: { market: MarketDetail }) {
  const { t } = useTranslation();
  const baseAsset = normalizeMarketBaseAsset(market.baseAsset);
  return (
    <div className="divide-y divide-slate-200 border-y border-slate-200 dark:divide-white/10 dark:border-white/10">
      <div className={ROW}>
        <span className={NAME}>{t("market.volume")}</span>
        <MetricExplanation
          className={VALUE}
          label={t("market.volume")}
          description={t("market.volumeDescription")}
          align="right"
        >
          <InlineAmount
            amountSubunits={market.volumeLifetimeSubunits}
            baseAsset={baseAsset}
            showTitle={false}
          />
        </MetricExplanation>
      </div>
      {market.type !== "numeric" && (
        <div className={ROW}>
          <span className={NAME}>{t("market.botBudgetLabel")}</span>
          <MetricExplanation
            className={VALUE}
            label={t("market.botBudgetLabel")}
            description={t("market.botFundingDescription")}
            align="right"
            testId="market-bot-budget"
          >
            <InlineAmount
              amountSubunits={market.ammBotBudgetSubunits}
              baseAsset={baseAsset}
              showTitle={false}
            />
          </MetricExplanation>
        </div>
      )}
      {market.categoryTags.length > 0 && (
        <div className="flex flex-wrap gap-2 py-3">
          {market.categoryTags.map((tag) => (
            <span
              key={tag.id}
              className="rounded-full bg-slate-200/70 px-3 py-1 text-xs font-medium text-slate-600 dark:bg-white/10 dark:text-slate-300"
            >
              {tag.label}
            </span>
          ))}
        </div>
      )}
      <MarketOracle market={market} />
    </div>
  );
}
