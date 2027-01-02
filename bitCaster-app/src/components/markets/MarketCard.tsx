import React, { useState, useRef, useEffect } from "react";
import { Droplet, TrendingUp, ChevronUp, ChevronDown, Heart, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { getMarketThumbnail } from "@/lib/markets";
import { useBookmarkStore } from "@/stores/bookmarks";
import { useChangeFlash } from "@/hooks/useChangeFlash";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { play } from "@/lib/motion";
import { assertNever } from "@/lib/enumDiscipline";
import { OUTCOME_TERM, outcomeDisplayName } from "@/lib/outcomeTerms";
import { marketResolutionState } from "@/lib/marketResolution";
import { formatPricePercentage } from "@bitcaster/client-sdk/marketUnits";
import { InlineAmount } from "@/components/shared/InlineAmount";
import { MetricExplanation } from "@/components/shared/MetricExplanation";
import { OutcomeLabel } from "@/components/shared/OutcomeLabel";
import type {
  Market,
  YesNoMarket,
  CategoricalMarket,
  Outcome,
  ProductMarketDivisibility,
  ViewMarket,
} from "@/types/market";

interface SecondaryMarketInfo {
  id: string;
  title: string;
}

interface MarketCardProps {
  market: Market;
  secondaryMarketInfos?: SecondaryMarketInfo[];
  onViewMarket?: ViewMarket;
  onViewSecondaryMarket?: (baseMarketId: string, secondaryMarketId: string) => void;
  walletReady?: boolean;
}

/**
 * Renders the market's thumbnail. Falls back to a placeholder when the
 * matching engine has no stored thumbnail rather than emitting an empty
 * `url()` background-image — the empty-string variant fired a broken-asset
 * GET against `<base>/` and showed the slate gradient regardless (P6 P4.3).
 */
function MarketThumbnail({ market }: { market: { id: string; title: string; imageUrl: string } }) {
  const src = getMarketThumbnail(market);
  return (
    <div
      className="relative h-10 w-10 sm:h-12 sm:w-12 flex-shrink-0 rounded-lg overflow-hidden bg-gradient-to-br from-slate-200 to-slate-300 dark:from-slate-800 dark:to-slate-700"
      data-testid="market-thumbnail"
    >
      {src ? (
        <img
          src={src}
          alt={market.title}
          className="absolute inset-0 w-full h-full object-cover transition-transform duration-700 group-hover:scale-110"
          loading="lazy"
        />
      ) : (
        <div
          aria-hidden="true"
          data-testid="market-thumbnail-placeholder"
          className="absolute inset-0 flex items-center justify-center text-slate-500 dark:text-slate-400 text-sm font-bold uppercase"
        >
          {market.title.slice(0, 1)}
        </div>
      )}
    </div>
  );
}

const PHONE_YES =
  "bg-emerald-500/15 text-emerald-700 active:bg-emerald-500/25 dark:text-emerald-400";
const PHONE_NO = "bg-rose-500/15 text-rose-700 active:bg-rose-500/25 dark:text-rose-400";

function OutcomePrice({
  outcome,
  divisibility,
  priceAuthorityUnavailable,
}: {
  outcome: Outcome;
  divisibility: ProductMarketDivisibility;
  priceAuthorityUnavailable: boolean;
}) {
  const { t } = useTranslation();
  return (
    <span
      aria-label={
        outcome.odds == null
          ? t(priceAuthorityUnavailable ? "trade.priceUnavailable" : "trade.noTrades")
          : undefined
      }
    >
      {formatNullablePrice(outcome.odds, divisibility)}
    </span>
  );
}

/**
 * The phone card of a market with several outcomes: the three most likely
 * ones, each in one line. The market page lists all of them.
 */
function CategoricalSummary({
  outcomes,
  divisibility,
  priceAuthorityUnavailable,
  onSideClick,
}: {
  outcomes: Outcome[];
  divisibility: ProductMarketDivisibility;
  priceAuthorityUnavailable: boolean;
  onSideClick: (side: "yes" | "no", outcomeId: string) => void;
}) {
  const top = [...outcomes].sort((a, b) => (b.odds ?? -1) - (a.odds ?? -1)).slice(0, 3);
  const rest = outcomes.length - top.length;
  const side = (value: "yes" | "no", outcomeId: string) => (
    <button
      onClick={(e) => {
        e.stopPropagation();
        onSideClick(value, outcomeId);
      }}
      className={`h-7 shrink-0 rounded-md px-2.5 text-xs font-bold transition-colors ${value === "yes" ? PHONE_YES : PHONE_NO}`}
    >
      {OUTCOME_TERM[value]}
    </button>
  );
  return (
    <div className="flex flex-col gap-1.5" data-testid="market-card-outcomes">
      {top.map((outcome) => (
        <div key={outcome.id} className="flex items-center gap-1.5">
          <OutcomeLabel
            outcome={outcome}
            className="min-w-0 flex-1 text-[13px] font-medium"
            labelClassName="truncate text-slate-700 dark:text-slate-300"
          />
          <span className="mr-1 text-sm font-bold text-slate-900 dark:text-slate-100">
            <OutcomePrice
              outcome={outcome}
              divisibility={divisibility}
              priceAuthorityUnavailable={priceAuthorityUnavailable}
            />
          </span>
          {side("yes", outcome.id)}
          {side("no", outcome.id)}
        </div>
      ))}
      {rest > 0 && <p className="text-xs text-slate-500 dark:text-slate-400">+{rest}</p>}
    </div>
  );
}

function CategoricalOutcomes({
  outcomes,
  divisibility,
  priceAuthorityUnavailable,
  onSideClick,
}: {
  outcomes: Outcome[];
  divisibility: ProductMarketDivisibility;
  priceAuthorityUnavailable: boolean;
  onSideClick: (side: "yes" | "no", outcomeId: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const [canScrollUp, setCanScrollUp] = useState(false);
  const [canScrollDown, setCanScrollDown] = useState(false);

  const checkScroll = () => {
    if (scrollRef.current) {
      const { scrollTop, scrollHeight, clientHeight } = scrollRef.current;
      setCanScrollUp(scrollTop > 2);
      setCanScrollDown(scrollTop < scrollHeight - clientHeight - 2);
    }
  };

  useEffect(() => {
    checkScroll();
    const resizeObserver = new ResizeObserver(checkScroll);
    if (scrollRef.current) {
      resizeObserver.observe(scrollRef.current);
    }
    return () => resizeObserver.disconnect();
  }, [outcomes]);

  const scroll = (direction: "up" | "down", e: React.MouseEvent) => {
    e.stopPropagation();
    if (scrollRef.current) {
      const scrollAmount = 100;
      scrollRef.current.scrollBy({
        top: direction === "up" ? -scrollAmount : scrollAmount,
        behavior: "smooth",
      });
    }
  };

  return (
    <div className="relative group/outcomes flex-1 flex flex-col min-h-0">
      {canScrollUp && (
        <button
          onClick={(e) => scroll("up", e)}
          className="absolute left-1/2 -translate-x-1/2 -top-2 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/outcomes:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
        >
          <ChevronUp className="w-4 h-4" />
        </button>
      )}

      <div
        ref={scrollRef}
        onScroll={checkScroll}
        className="flex flex-col gap-2 overflow-y-auto flex-1 scrollbar-hide -mx-1 px-1 py-1"
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
      >
        {outcomes.map((outcome) => (
          <div
            key={outcome.id}
            className="flex-shrink-0 bg-slate-50 dark:bg-slate-800/60 rounded-lg p-2.5 border border-slate-200 dark:border-slate-700"
          >
            <div className="flex items-center justify-between mb-2">
              <OutcomeLabel
                outcome={outcome}
                className="min-w-0 text-xs font-medium"
                labelClassName="truncate text-slate-600 dark:text-slate-400"
              />
              <div className="text-sm font-bold text-slate-900 dark:text-slate-100 ml-2">
                <OutcomePrice
                  outcome={outcome}
                  divisibility={divisibility}
                  priceAuthorityUnavailable={priceAuthorityUnavailable}
                />
              </div>
            </div>
            <div className="flex gap-1.5">
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onSideClick("yes", outcome.id);
                }}
                className="flex-1 py-1.5 bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 rounded text-emerald-600 dark:text-emerald-400 font-bold text-xs transition-all hover:scale-[1.02] active:scale-[0.98]"
              >
                {OUTCOME_TERM.yes}
              </button>
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  onSideClick("no", outcome.id);
                }}
                className="flex-1 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 rounded text-rose-600 dark:text-rose-400 font-bold text-xs transition-all hover:scale-[1.02] active:scale-[0.98]"
              >
                {OUTCOME_TERM.no}
              </button>
            </div>
          </div>
        ))}
      </div>

      {canScrollDown && (
        <button
          onClick={(e) => scroll("down", e)}
          className="absolute left-1/2 -translate-x-1/2 -bottom-2 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/outcomes:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

function SecondaryMarketsExpander({
  secondaryMarketInfos,
  isExpanded,
  onToggle,
  onViewSecondary,
}: {
  secondaryMarketInfos: SecondaryMarketInfo[];
  isExpanded: boolean;
  onToggle: (e: React.MouseEvent) => void;
  onViewSecondary: (secondaryId: string, e: React.MouseEvent) => void;
}) {
  if (!secondaryMarketInfos || secondaryMarketInfos.length === 0) return null;

  return (
    <div className="mt-1">
      <button
        onClick={onToggle}
        className="text-xs text-blue-600 dark:text-blue-400 hover:text-blue-700 dark:hover:text-blue-300 font-medium flex items-center gap-1 transition-colors"
      >
        <span>and...</span>
        <ChevronDown className={`w-3 h-3 transition-transform ${isExpanded ? "rotate-180" : ""}`} />
      </button>

      {isExpanded && (
        <div className="mt-2 animate-enter-drop space-y-1">
          {secondaryMarketInfos.map((info) => (
            <button
              key={info.id}
              onClick={(e) => onViewSecondary(info.id, e)}
              className="w-full text-left px-3 py-2 bg-blue-50 dark:bg-blue-950/30 hover:bg-blue-100 dark:hover:bg-blue-900/40 rounded-lg border border-blue-200 dark:border-blue-800 transition-colors group/item"
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs text-slate-700 dark:text-slate-300 line-clamp-1 flex-1">
                  {info.title}
                </span>
                <ChevronRight className="w-3 h-3 text-blue-500 opacity-0 group-hover/item:opacity-100 transition-opacity flex-shrink-0" />
              </div>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

function formatNullablePrice(price: number | null, divisibility: number): string {
  return price == null ? "—" : formatPricePercentage(price, divisibility);
}

export function MarketCard({
  market,
  secondaryMarketInfos,
  onViewMarket,
  onViewSecondaryMarket,
}: MarketCardProps) {
  const { t } = useTranslation();
  const [isSecondaryExpanded, setIsSecondaryExpanded] = useState(false);
  // One column of cards. Each card is as tall as its content.
  const phone = useMediaQuery("(max-width: 639px)");
  const isBookmarked = useBookmarkStore((s) => s.markets.includes(market.id));
  const toggleBookmark = useBookmarkStore((s) => s.toggle);
  const resolutionState = marketResolutionState(market.state, market.finalOutcome);
  const yesNo = market.type === "yesno" ? (market as YesNoMarket) : null;
  const chanceFlash = useChangeFlash<HTMLSpanElement>(
    yesNo?.currentOdds.yes,
    yesNo ? formatNullablePrice(yesNo.currentOdds.yes, yesNo.divisibility) : "",
  );

  const handleCardClick = (e: React.MouseEvent) => {
    if ((e.target as HTMLElement).closest("a")) return;
    if ((e.target as HTMLElement).closest("button")) return;
    if ((e.target as HTMLElement).closest("input")) return;
    onViewMarket?.(market.id);
  };

  const handleTitleLinkClick = (e: React.MouseEvent<HTMLAnchorElement>) => {
    if (!onViewMarket) return;
    e.preventDefault();
    onViewMarket(market.id);
  };

  const handleSideClick = (side: "yes" | "no") => (e: React.MouseEvent) => {
    e.stopPropagation();
    // No local wallet gate here: the detail-page trade flow lazily creates
    // origin-local wallet material and prompts for backup before funding.
    onViewMarket?.(market.id, { side });
  };

  const handleToggleSecondary = (e: React.MouseEvent) => {
    e.stopPropagation();
    setIsSecondaryExpanded(!isSecondaryExpanded);
  };

  const handleViewSecondary = (secondaryId: string, e: React.MouseEvent) => {
    e.stopPropagation();
    onViewSecondaryMarket?.(market.id, secondaryId);
  };

  const handleBookmark = (e: React.MouseEvent) => {
    e.stopPropagation();
    play(e.currentTarget.firstElementChild, "beat");
    void toggleBookmark(market.id);
  };

  const renderAwaitingResolutionView = () => (
    <div className="flex-1 flex items-center justify-center py-3 sm:py-6 text-center">
      <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500 dark:text-slate-400">
        {t("marketStatus.awaitingResolution")}
      </div>
    </div>
  );

  const renderResolvedView = () => {
    const resolvedOutcome = outcomeDisplayName(market.finalOutcome?.trim() ?? "");
    const matchedCategoricalOutcome =
      market.type === "categorical"
        ? market.outcomes.find((outcome) => outcome.label === market.finalOutcome?.trim())
        : undefined;
    const isYes = market.type === "yesno" && resolvedOutcome === "YES";
    const isNo = market.type === "yesno" && resolvedOutcome === "NO";
    const outcomeColor = isYes
      ? "text-emerald-600 dark:text-emerald-400"
      : isNo
        ? "text-rose-600 dark:text-rose-400"
        : "text-slate-900 dark:text-slate-100";

    return (
      <div className="flex-1 flex flex-col items-center justify-center py-2 sm:py-6 text-center">
        <div className="text-xs font-semibold uppercase tracking-[0.18em] text-slate-500 dark:text-slate-400 mb-2">
          {t("marketStatus.resolved")}
        </div>
        {market.type === "categorical" ? (
          <OutcomeLabel
            outcome={{
              label: market.finalOutcome?.trim() || resolvedOutcome,
              color: matchedCategoricalOutcome?.color,
            }}
            className="text-2xl sm:text-4xl font-black tracking-tight"
            labelClassName="text-slate-900 dark:text-slate-100"
            swatchClassName="h-3.5 w-3.5"
          />
        ) : (
          <div className={`text-2xl sm:text-4xl font-black tracking-tight ${outcomeColor}`}>
            {resolvedOutcome}
          </div>
        )}
      </div>
    );
  };

  const chance = yesNo && (
    <span
      aria-label={
        yesNo.currentOdds.yes == null
          ? t(
              yesNo.latestConfirmedTradesValid === false
                ? "trade.priceUnavailable"
                : "trade.noTrades",
            )
          : undefined
      }
    >
      {formatNullablePrice(yesNo.currentOdds.yes, yesNo.divisibility)}
    </span>
  );

  const renderNormalView = () => {
    switch (resolutionState) {
      case "resolved":
        return renderResolvedView();
      case "awaitingResolution":
        return renderAwaitingResolutionView();
      case "open":
        break;
      default:
        return assertNever(resolutionState);
    }

    if (market.type === "yesno") {
      if (phone) {
        // The chance stands beside the title.
        return (
          <div className="grid grid-cols-2 gap-2">
            <button
              onClick={handleSideClick("yes")}
              className={`h-9 rounded-lg text-[13px] font-semibold transition-colors ${PHONE_YES}`}
            >
              {t("trade.buySide", { side: OUTCOME_TERM.yes })}
            </button>
            <button
              onClick={handleSideClick("no")}
              className={`h-9 rounded-lg text-[13px] font-semibold transition-colors ${PHONE_NO}`}
            >
              {t("trade.buySide", { side: OUTCOME_TERM.no })}
            </button>
          </div>
        );
      }
      return (
        <div className="flex-1 flex flex-col justify-end">
          <div className="flex items-center justify-center gap-2 py-2 flex-1">
            <span className="text-sm font-medium text-slate-500 dark:text-slate-400">
              {t("market.chance")}
            </span>
            <span ref={chanceFlash} className="text-2xl font-bold text-blue-600 dark:text-blue-400">
              {chance}
            </span>
          </div>

          <div className="grid grid-cols-2 gap-2 flex-shrink-0">
            <button
              onClick={handleSideClick("yes")}
              className="py-2.5 bg-emerald-600 hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600 text-white rounded-lg font-semibold text-sm transition-all transform hover:scale-[1.02] active:scale-[0.98] shadow-md"
            >
              {t("trade.buySide", { side: OUTCOME_TERM.yes })}
            </button>
            <button
              onClick={handleSideClick("no")}
              className="py-2.5 bg-rose-600 hover:bg-rose-700 dark:bg-rose-500 dark:hover:bg-rose-600 text-white rounded-lg font-semibold text-sm transition-all transform hover:scale-[1.02] active:scale-[0.98] shadow-md"
            >
              {t("trade.buySide", { side: OUTCOME_TERM.no })}
            </button>
          </div>
        </div>
      );
    } else if (market.type === "categorical") {
      const categoricalMarket = market as CategoricalMarket;
      const Outcomes = phone ? CategoricalSummary : CategoricalOutcomes;
      return (
        <Outcomes
          outcomes={categoricalMarket.outcomes}
          divisibility={categoricalMarket.divisibility}
          priceAuthorityUnavailable={categoricalMarket.latestConfirmedTradesValid === false}
          onSideClick={(side, outcomeId) => onViewMarket?.(market.id, { side, outcomeId })}
        />
      );
    }
  };

  const secondaryCount = secondaryMarketInfos?.length || 0;
  const expandedHeight = isSecondaryExpanded ? 280 + secondaryCount * 44 : 280;

  return (
    <div
      onClick={handleCardClick}
      data-testid={`market-card-${market.id}`}
      style={phone ? undefined : { height: `${expandedHeight}px` }}
      className="group relative bg-white dark:bg-slate-900 rounded-xl overflow-hidden border border-slate-200 dark:border-slate-800 transition-all duration-300 flex flex-col shadow-sm sm:shadow-md hover:shadow-xl hover:scale-[1.01] cursor-pointer"
    >
      <div className="flex items-start gap-3 p-3 pb-0 sm:p-4 sm:pb-2 flex-shrink-0">
        <MarketThumbnail market={market} />
        <div className="flex-1 min-w-0">
          <h3 className="text-[15px] font-semibold leading-snug sm:text-base sm:font-bold sm:leading-6 text-slate-900 dark:text-slate-100 line-clamp-2">
            <a
              href={`/markets/${market.id}`}
              onClick={handleTitleLinkClick}
              className="hover:text-blue-600 dark:hover:text-blue-400"
            >
              {market.title}
            </a>
          </h3>
          {secondaryMarketInfos && secondaryMarketInfos.length > 0 && (
            <SecondaryMarketsExpander
              secondaryMarketInfos={secondaryMarketInfos}
              isExpanded={isSecondaryExpanded}
              onToggle={handleToggleSecondary}
              onViewSecondary={handleViewSecondary}
            />
          )}
        </div>
        {phone && chance && resolutionState === "open" && (
          <div className="shrink-0 text-right">
            <span
              ref={chanceFlash}
              className="block text-xl font-bold leading-6 text-blue-600 dark:text-blue-400"
            >
              {chance}
            </span>
            <span className="block text-[11px] leading-4 text-slate-500 dark:text-slate-400">
              {t("market.chance")}
            </span>
          </div>
        )}
      </div>

      <div className="px-3 pb-3 sm:px-4 sm:pb-4 flex-1 flex flex-col min-h-0">
        <div className="flex-1 flex flex-col justify-between mt-2.5 sm:mt-3 min-h-0">
          {renderNormalView()}
        </div>

        <div className="flex items-center justify-between gap-2 text-[11px] text-slate-600 dark:text-slate-400 pt-2 mt-2.5 sm:mt-auto border-t border-slate-200 dark:border-slate-700 flex-shrink-0">
          <MetricExplanation
            className="flex min-w-0 items-center gap-1 font-mono font-semibold text-amber-600 dark:text-amber-400"
            label={t("market.volume")}
            description={t("market.volumeDescription")}
          >
            <TrendingUp aria-hidden="true" className="w-3.5 h-3.5 flex-shrink-0" />
            <span className="truncate">
              <InlineAmount
                amountSubunits={market.volumeLifetimeSubunits}
                baseAsset={market.baseAsset}
                showTitle={false}
              />
            </span>
          </MetricExplanation>
          <MetricExplanation
            className="flex items-center gap-1"
            label={t("market.botBudgetLabel")}
            description={t("market.botFundingDescription")}
            align="right"
            testId="market-bot-budget"
          >
            <Droplet aria-hidden="true" className="w-3.5 h-3.5" />
            <span className="font-mono font-medium">
              <InlineAmount
                amountSubunits={market.ammBotBudgetSubunits}
                baseAsset={market.baseAsset}
                showTitle={false}
              />
            </span>
          </MetricExplanation>
          <button
            onClick={handleBookmark}
            className={`flex items-center cursor-pointer transition-colors ${
              isBookmarked ? "text-rose-500" : "hover:text-rose-500"
            }`}
            title={isBookmarked ? t("market.removeBookmark") : t("market.bookmark")}
            aria-pressed={isBookmarked}
          >
            <Heart className="w-3.5 h-3.5" fill={isBookmarked ? "currentColor" : "none"} />
          </button>
        </div>
      </div>
    </div>
  );
}
