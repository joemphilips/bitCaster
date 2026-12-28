import { Clock } from "lucide-react";
import { useTranslation } from "react-i18next";
import { formatIndexShort, rangeLeverage } from "@/lib/numericMarket";
import type { NumericMarketDetail } from "@/types/market-detail";

/** The open markets of one asset. The leverage at the start names each range. */
export function RangePicker({
  markets,
  selectedId,
  onSelect,
}: {
  markets: readonly NumericMarketDetail[];
  selectedId: string;
  onSelect: (conditionId: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const day = (iso: string) =>
    new Date(iso).toLocaleDateString(i18n.language, { month: "short", day: "numeric" });
  return (
    <div
      role="radiogroup"
      aria-label={t("futures.leverage")}
      className="mb-4 grid auto-cols-fr grid-flow-col gap-2"
    >
      {markets.map((market) => {
        const { id, facts } = market;
        const selected = id === selectedId;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            data-testid={`futures-range-${facts.slot}`}
            onClick={() => onSelect(id)}
            className={`min-w-0 rounded-xl border-2 px-1 py-2.5 text-center transition-colors ${
              selected
                ? "border-blue-500 bg-blue-500/10"
                : "border-slate-200 hover:border-slate-300 dark:border-slate-600 dark:hover:border-slate-500"
            }`}
          >
            <span
              className={`block text-base font-bold ${
                selected ? "text-blue-600 dark:text-blue-300" : "text-slate-900 dark:text-white"
              }`}
            >
              {rangeLeverage(facts)}x
            </span>
            <span className="mt-0.5 block font-mono text-[11px] text-slate-500 dark:text-slate-400">
              {formatIndexShort(facts.lower, market)}–{formatIndexShort(facts.upper, market)}
            </span>
            <span className="mt-0.5 flex items-center justify-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
              <Clock className="h-3 w-3" aria-hidden="true" />
              {day(facts.endsAt)}
            </span>
          </button>
        );
      })}
    </div>
  );
}
