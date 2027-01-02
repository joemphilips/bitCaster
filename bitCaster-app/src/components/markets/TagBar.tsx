import type { ReactNode } from "react";
import { SlidersHorizontal, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { HorizontalPager } from "@/components/common/HorizontalPager";
import type { CategoryTag } from "@/types/market";
import { CHIP, CHIP_FILTER_ON, CHIP_OFF } from "./chips";

interface TagBarProps {
  /** Chips that stand before the categories in the same scroll lane: the sort. */
  lead?: ReactNode;
  /** A control that stays in view between the lane and the filter switch. */
  tail?: ReactNode;
  categoryTags: CategoryTag[];
  /**
   * Currently selected category tag IDs (multi-select, OR semantics). The
   * engine's `/api/v1/markets/query?tag=…` accepts repeated values; the page
   * forwards the whole set per click. P7 §`/markets`: users want to combine
   * categories rather than cycle through them one at a time.
   */
  selectedTags: string[];
  filtersVisible: boolean;
  activeFilterCount: number;
  onTagSelect?: (tagId: string) => void;
  onClearTags?: () => void;
  onToggleFilters?: () => void;
}

/**
 * One line: the chips scroll, and the filter switch stays at the end of the
 * line. The host (`MarketDiscovery`) gives the background and the padding.
 */
export function TagBar({
  lead,
  tail,
  categoryTags,
  selectedTags,
  filtersVisible,
  activeFilterCount,
  onTagSelect,
  onClearTags,
  onToggleFilters,
}: TagBarProps) {
  const { t } = useTranslation();
  const selectedSet = new Set(selectedTags);
  return (
    <div data-testid="market-tag-bar" className="flex min-w-0 flex-1 items-center gap-2">
      <HorizontalPager className="items-center gap-1.5" scrollerTestId="market-tag-scroller">
        {lead}
        {lead && categoryTags.length > 0 && (
          <div
            aria-hidden="true"
            className="mx-1 h-5 w-px shrink-0 bg-slate-300 dark:bg-white/15"
          />
        )}
        {categoryTags.map((tag) => (
          <CategoryChip
            key={tag.id}
            tag={tag}
            isSelected={selectedSet.has(tag.id)}
            disabled={selectedSet.size >= 16 && !selectedSet.has(tag.id)}
            onSelect={() => onTagSelect?.(tag.id)}
          />
        ))}
        {selectedSet.size > 0 && (
          <ClearAllChip onClick={onClearTags} label={t("common.clearAll")} />
        )}
      </HorizontalPager>
      {tail}
      <FilterToggleButton
        active={filtersVisible}
        count={activeFilterCount}
        onClick={onToggleFilters}
      />
    </div>
  );
}

/** Ends every filter of the list. A phone shows the cross alone. */
export function ClearFiltersButton({ onClick }: { onClick?: () => void }) {
  const { t } = useTranslation();
  return (
    <button
      type="button"
      data-testid="market-discovery-clear-all"
      onClick={onClick}
      aria-label={t("common.clearAll")}
      className="flex h-8 min-w-8 shrink-0 items-center justify-center rounded-full px-2 text-[13px] font-semibold text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white"
    >
      <X aria-hidden="true" className="h-4 w-4 sm:hidden" />
      <span className="hidden sm:inline">{t("common.clearAll")}</span>
    </button>
  );
}

interface CategoryChipProps {
  tag: CategoryTag;
  isSelected: boolean;
  disabled: boolean;
  onSelect: () => void;
}

function CategoryChip({ tag, isSelected, disabled, onSelect }: CategoryChipProps) {
  return (
    <button
      type="button"
      onClick={onSelect}
      disabled={disabled}
      aria-pressed={isSelected}
      className={`${CHIP} ${isSelected ? CHIP_FILTER_ON : CHIP_OFF}`}
    >
      <span>{tag.label}</span>
      <span className="font-mono text-[11px] opacity-70">{tag.marketCount}</span>
    </button>
  );
}

function ClearAllChip({ onClick, label }: { onClick?: () => void; label: string }) {
  // Shows only while at least one category is chosen.
  return (
    <button
      type="button"
      onClick={onClick}
      data-testid="market-tag-clear"
      className={`${CHIP} bg-rose-100 text-rose-600 hover:bg-rose-200 dark:bg-rose-900/30 dark:text-rose-400 dark:hover:bg-rose-900/50`}
    >
      <X className="h-3.5 w-3.5" />
      <span>{label}</span>
    </button>
  );
}

interface FilterToggleButtonProps {
  active: boolean;
  count: number;
  onClick?: () => void;
}

function FilterToggleButton({ active, count, onClick }: FilterToggleButtonProps) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative flex h-8 w-8 shrink-0 items-center justify-center rounded-full transition-colors ${
        active ? CHIP_FILTER_ON : CHIP_OFF
      }`}
      title={active ? "Hide filters" : "Show filters"}
    >
      <SlidersHorizontal className="h-4 w-4" />
      {count > 0 && (
        <span className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-amber-500 text-[10px] font-bold text-white">
          {count}
        </span>
      )}
    </button>
  );
}
