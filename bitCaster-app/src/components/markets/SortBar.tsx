import { useTranslation } from "react-i18next";
import type { MarketSort } from "@/hooks/useMarketSort";
import { CHIP, CHIP_CHOSEN, CHIP_OFF } from "./chips";

interface SortBarProps {
  active: MarketSort;
  onSortChange: (next: MarketSort) => void;
}

const SORT_OPTIONS: ReadonlyArray<{ value: MarketSort; labelKey: string }> = [
  { value: "trending", labelKey: "sort.trending" },
  { value: "popular", labelKey: "sort.popular" },
  { value: "new", labelKey: "sort.new" },
];

/**
 * The three orders of the market list. Exactly one is chosen. The host
 * (`MarketDiscovery`) puts these chips at the start of the list head.
 */
export function SortBar({ active, onSortChange }: SortBarProps) {
  const { t } = useTranslation();
  return (
    <div
      role="tablist"
      aria-label={t("sort.label")}
      data-testid="market-sort-bar"
      className="flex shrink-0 items-center gap-1.5"
    >
      {SORT_OPTIONS.map(({ value, labelKey }) => (
        <button
          key={value}
          type="button"
          role="tab"
          aria-selected={active === value}
          data-testid={`market-sort-${value}`}
          onClick={() => onSortChange(value)}
          className={`${CHIP} ${active === value ? CHIP_CHOSEN : CHIP_OFF}`}
        >
          {t(labelKey)}
        </button>
      ))}
    </div>
  );
}
