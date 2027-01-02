import { useTranslation } from "react-i18next";
import { formatIndexShort, rangeLeverage } from "@/lib/numericMarket";
import type { NumericMarketDetail } from "@/types/market-detail";

/** The open markets of one asset. The leverage at the start names each range. */
export function RangePicker({
  markets,
  selectedId,
  onSelect,
  idPrefix = "futures-range",
  disabled = false,
}: {
  markets: readonly NumericMarketDetail[];
  selectedId: string;
  onSelect: (conditionId: string) => void;
  /** A page can show the choice twice. Each needs its own test IDs. */
  idPrefix?: string;
  /** An order on its way keeps its market. */
  disabled?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const selected = markets.find(({ id }) => id === selectedId);
  return (
    <div className="flex flex-wrap items-center justify-center gap-x-3 gap-y-2">
      <div role="group" aria-label={t("futures.leverage")} className="flex gap-1.5">
        {markets.map(({ id, facts }) => (
          <button
            key={id}
            type="button"
            aria-pressed={id === selectedId}
            data-testid={`${idPrefix}-${facts.slot}`}
            disabled={disabled}
            onClick={() => onSelect(id)}
            className={`h-8 min-w-12 rounded-full px-3 text-sm font-bold transition-colors disabled:opacity-50 ${
              id === selectedId
                ? "bg-slate-900 text-white dark:bg-white dark:text-slate-900"
                : "bg-slate-200/70 text-slate-600 hover:text-slate-900 dark:bg-white/10 dark:text-slate-300 dark:hover:text-white"
            }`}
          >
            {rangeLeverage(facts)}x
          </button>
        ))}
      </div>
      {selected && (
        <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
          {formatIndexShort(selected.facts.lower, selected)}–
          {formatIndexShort(selected.facts.upper, selected)}
          {" · "}
          {new Date(selected.facts.endsAt).toLocaleDateString(i18n.language, {
            month: "short",
            day: "numeric",
          })}
        </span>
      )}
    </div>
  );
}
