import { outcomeDisplayName } from "@/lib/outcomeTerms";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { MarketDetailProps, TradeTab } from "@/types/market-detail";
import { useMarketState } from "@/hooks/useMarketState";
import { MarketHeader } from "./MarketHeader";
import { TradingPanel } from "./TradingPanel";
import { PriceChart } from "./PriceChart";
import { OrderBookSection } from "./OrderBookSection";
import { ResolutionInfo } from "./ResolutionInfo";
import { RelatedMarkets } from "./RelatedMarkets";
import { CommentSection } from "./CommentSection";
import { superChatOutcomes } from "./commentTradePresentation";
import { canonicalizeOutcomeSet } from "@/lib/outcomeSets";
import { marketDetailResolutionState } from "@/lib/marketResolution";
import { deriveExecutableOrderBook } from "./orderBookViewModel";
import { formatIndex, formatIndexValue, indexAtPosition } from "@/lib/numericMarket";
import { formatPricePercentage } from "@bitcaster/client-sdk/marketUnits";

function computeCurrentDisplay(
  market: MarketDetailProps["market"],
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const isResolved = marketDetailResolutionState(market) === "resolved";
  const priceAuthorityUnavailable = market.latestConfirmedTradesValid === false;

  if (market.type === "numeric") {
    if (market.result !== null)
      return t("marketStatus.resolvedOutcome", { outcome: formatIndex(market.result, market) });
    return market.index === null ? t("trade.priceUnavailable") : formatIndex(market.index, market);
  }

  if (isResolved && market.resolution.finalOutcome) {
    return t("marketStatus.resolvedOutcome", {
      outcome: outcomeDisplayName(market.resolution.finalOutcome),
    });
  }

  const historyPending =
    market.priceHistoryStatus === "loading" || market.priceHistoryStatus === "refreshing";
  const confirmedEmpty =
    market.latestConfirmedTradesValid === true && market.latestConfirmedTrades?.length === 0;
  const unpricedDisplay = priceAuthorityUnavailable
    ? t("trade.priceUnavailable")
    : confirmedEmpty && !historyPending
      ? t("trade.noTrades")
      : "";

  if (market.type === "yesno") {
    return market.currentOdds.yes == null
      ? unpricedDisplay
      : formatPricePercentage(market.currentOdds.yes, market.divisibility);
  }

  return market.outcomes.some((outcome) => outcome.odds != null) ? "" : unpricedDisplay;
}

function yesNoOutcomes(market: MarketDetailProps["market"]) {
  if (market.type !== "yesno") return [];
  return market.outcomes?.length
    ? market.outcomes
    : [
        { id: "Yes", label: "Yes", odds: market.currentOdds.yes },
        { id: "No", label: "No", odds: market.currentOdds.no },
      ];
}

export function MarketDetail({
  market,
  headerExtra,
  successorAction,
  tradeRefusal,
  chartTimeframe,
  tradeSelection,
  tradeAmount,
  tradeComment,
  onTradeCommentChange,
  tradePreview,
  tradeFeeFacts,
  attemptedTradeFeeFacts,
  participationScore,
  feeConsentCurrent,
  tradeSide,
  tradeCapacityPreview,
  isFullyEmptyBook,
  orderBookSnapshotAvailableByOutcome,
  tradeRecovery,
  suppressFundingHint,
  onTimeframeChange,
  onTradeSelect,
  onTradeClear,
  onAmountChange,
  onTradeConfirm,
  tradeSubmitStatus,
  onTradeSubmitStatusDismiss,
  tradeFeasibility,
  onTradeFeasibilityRetry,
  isTradeSubmitting,
  quoteRefreshWait,
  onCancelQuoteRefresh,
  onShare,
  topComments = [],
  topCommentsUnavailable = false,
  chatPanel,
  onRelatedMarketClick,
  onTradeSideChange,
  tradeTab: controlledTradeTab,
  onTradeTabChange,
  tradeTabRequest = null,
  onTradeTabRequestApplied,
  sellHoldings,
  walletReady = true,
  signerConnecting,
  onWalletRequired,
  onTopUpRequired,
  onFundingCredited,
  onTradeMarketRefresh,
}: MarketDetailProps) {
  const { t, i18n } = useTranslation();
  const [localTradeTab, setLocalTradeTab] = useState<TradeTab>(tradeSide);
  const activeTradeTab = controlledTradeTab ?? localTradeTab;
  const previousMarketIdRef = useRef(market.id);
  useEffect(() => {
    if (previousMarketIdRef.current === market.id) return;
    previousMarketIdRef.current = market.id;
    setLocalTradeTab(tradeSide);
    onTradeTabChange?.(tradeSide);
  }, [market.id, onTradeTabChange, tradeSide]);
  useEffect(() => {
    if (controlledTradeTab == null) {
      setLocalTradeTab((current) => (current === "Liquidity" ? current : tradeSide));
    }
  }, [controlledTradeTab, tradeSide]);
  // A side change keeps the Liquidity tab; an explicit request leaves it.
  useEffect(() => {
    if (tradeTabRequest === null) return;
    setLocalTradeTab(tradeTabRequest.side);
    onTradeTabChange?.(tradeTabRequest.side);
    onTradeTabRequestApplied?.(tradeTabRequest);
  }, [tradeTabRequest, onTradeTabChange, onTradeTabRequestApplied]);
  const outcomes =
    market.type === "categorical"
      ? market.outcomes
      : market.type === "yesno"
        ? yesNoOutcomes(market)
        : undefined;

  // Get outcome-specific data for categorical markets
  const outcomePriceHistories =
    market.type === "categorical" ? market.outcomePriceHistories : undefined;
  const outcomeBookKey = (label: string) => canonicalizeOutcomeSet([label]);

  // Compute current display for price chart
  const currentDisplay = computeCurrentDisplay(market, t);

  // Determine market state per ADR-009 (Amendment 2026-05-04 — detail-page
  // compliance). The detail page reads engine `state` for lifecycle
  // (Open / Closed). Only the engine final outcome resolves the market;
  // closure alone leaves it awaiting resolution. `isTradingDisabled` is the
  // single closed-state gate consulted across the trade and deposit
  // affordances. The engine state is authoritative for routine rendering; a
  // stale or backfilled deadline must not hide the trade pane while the engine
  // still says the market is open.
  const isResolved = marketDetailResolutionState(market) === "resolved";
  const marketState = useMarketState(market.state);
  const isEffectivelyClosed = marketState === "Closed";
  const isTradingDisabled = isEffectivelyClosed;
  const handleTradeTabChange = (tab: TradeTab) => {
    setLocalTradeTab(tab);
    onTradeTabChange?.(tab);
  };

  const tradingPanel = (
    <TradingPanel
      market={market}
      tradeSelection={tradeSelection}
      tradeAmount={tradeAmount}
      tradeComment={tradeComment}
      onTradeCommentChange={onTradeCommentChange}
      tradePreview={tradePreview}
      tradeRefusal={tradeRefusal}
      tradeFeeFacts={tradeFeeFacts}
      attemptedTradeFeeFacts={attemptedTradeFeeFacts}
      participationScore={participationScore}
      feeConsentCurrent={feeConsentCurrent}
      tradeSide={tradeSide}
      tradeCapacityPreview={tradeCapacityPreview}
      isFullyEmptyBook={isFullyEmptyBook}
      tradeRecovery={tradeRecovery}
      suppressFundingHint={suppressFundingHint}
      onTradeSelect={onTradeSelect}
      onTradeClear={onTradeClear}
      onAmountChange={onAmountChange}
      onTradeConfirm={onTradeConfirm}
      tradeSubmitStatus={tradeSubmitStatus}
      onTradeSubmitStatusDismiss={onTradeSubmitStatusDismiss}
      tradeFeasibility={tradeFeasibility}
      onTradeFeasibilityRetry={onTradeFeasibilityRetry}
      isTradeSubmitting={isTradeSubmitting}
      quoteRefreshWait={quoteRefreshWait}
      onCancelQuoteRefresh={onCancelQuoteRefresh}
      onTradeSideChange={onTradeSideChange}
      tradeTab={activeTradeTab}
      onTradeTabChange={handleTradeTabChange}
      sellHoldings={sellHoldings}
      walletReady={walletReady}
      signerConnecting={signerConnecting}
      onWalletRequired={onWalletRequired}
      onTopUpRequired={onTopUpRequired}
      onFundingCredited={onFundingCredited}
      onTradeMarketRefresh={onTradeMarketRefresh}
      disabled={isTradingDisabled}
    />
  );

  return (
    <div className="min-h-screen bg-slate-50 dark:bg-slate-900">
      {/* Desktop Layout: keep the panel out of the main content flow so its
          height does not stretch the gap between the header and chart. */}
      <div className="max-w-7xl mx-auto">
        <div className="relative p-4 lg:p-6">
          {/* Header stays before the panel on mobile and occupies the first
              column above the content on desktop. */}
          <div className="order-1 space-y-6 lg:mr-[404px]">
            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 overflow-hidden">
              <MarketHeader market={market} onShare={onShare} extra={headerExtra} />
            </div>

            {isResolved && (
              <ResolutionInfo
                resolution={market.resolution}
                outcomes={market.type === "categorical" ? market.outcomes : undefined}
                numeric={market.type === "numeric" ? market : undefined}
              />
            )}

            {isEffectivelyClosed && (
              <div
                role="status"
                data-testid="market-closed-banner"
                className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200"
              >
                {market.type === "numeric" ? (
                  <>
                    <p className="font-semibold">
                      {t(market.end?.early ? "market.earlyEndTitle" : "market.endTitle")}
                    </p>
                    {market.end && (
                      <p>
                        {t("market.endIndex", {
                          index: formatIndex(market.end.index, market),
                          time: new Date(market.end.indexTime).toLocaleString(i18n.language, {
                            dateStyle: "medium",
                            timeStyle: "short",
                          }),
                        })}
                      </p>
                    )}
                    {successorAction}
                  </>
                ) : (
                  <>
                    <p className="font-semibold">{t("market.closedBannerTitle")}</p>
                    <p>{t("market.closedBannerDescription")}</p>
                  </>
                )}
              </div>
            )}
          </div>

          <div
            className="order-2 mt-6 lg:absolute lg:top-6 lg:right-6 lg:bottom-6 lg:mt-0 lg:w-[380px]"
            data-testid="trading-panel-responsive"
          >
            {/* On desktop, Trade and the chat share one sticky column of the
                viewport height. Trade keeps its natural height and the chat
                fills the rest. A short viewport scrolls the column. */}
            <div
              data-testid="market-side-column"
              className="space-y-6 lg:sticky lg:top-[calc(var(--shell-header-height,4rem)+1.5rem)] lg:flex lg:h-[calc(100dvh-var(--shell-header-height,4rem)-3rem)] lg:flex-col lg:overflow-y-auto lg:overscroll-y-contain"
            >
              {/* The focusable region lets a keyboard scroll the desktop
                  column. The column clips an outer outline, so the outline is
                  inset. */}
              <div
                role="region"
                aria-label={t("trade.title")}
                tabIndex={0}
                className="lg:shrink-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-blue-500"
              >
                {tradingPanel}
              </div>
              {chatPanel}
            </div>
          </div>

          <div className="order-3 mt-6 space-y-6 lg:mr-[404px]">
            <PriceChart
              priceHistory={market.type === "numeric" ? market.indexHistory : market.priceHistory}
              chartTimeframe={chartTimeframe}
              onTimeframeChange={onTimeframeChange}
              outcomePriceHistories={outcomePriceHistories}
              outcomes={market.type === "categorical" ? outcomes : undefined}
              currentDisplay={currentDisplay}
              emptyDisplay={
                market.type !== "numeric" &&
                market.latestConfirmedTradesValid === true &&
                market.latestConfirmedTrades?.length === 0
                  ? t("trade.noTrades")
                  : undefined
              }
              divisibility={market.divisibility}
              historyStatus={market.priceHistoryStatus}
              priceRefreshUnavailable={market.priceRefreshUnavailable}
              priceAuthorityUnavailable={market.latestConfirmedTradesValid === false}
              hasConfirmedTrades={
                market.type !== "numeric" && market.latestConfirmedTradesValid === true
                  ? (market.latestConfirmedTrades?.length ?? 0) > 0
                  : undefined
              }
              comments={market.comments}
              valueLabel={market.type === "numeric" ? t("market.index") : undefined}
              formatValue={
                market.type === "numeric"
                  ? (position) =>
                      formatIndexValue(indexAtPosition(position, market.chartRange), market)
                  : undefined
              }
            />

            {market.type !== "numeric" && (
              <CommentSection
                conditionId={market.id}
                comments={topComments}
                unavailable={topCommentsUnavailable}
                outcomes={superChatOutcomes(market)}
              />
            )}

            {/* Order Book. Live state is display-only; the engine preview owns
                FOK execution authority. Closed markets render the last book. */}
            {market.type === "yesno" && (
              <div className="relative" data-testid="order-book-section">
                {isEffectivelyClosed && (
                  <span
                    data-testid="market-closed-badge"
                    className="absolute right-3 top-3 z-10 rounded-full bg-rose-500/15 px-2 py-0.5 text-xs font-semibold uppercase text-rose-600 dark:text-rose-400"
                  >
                    {t("market.closed")}
                  </span>
                )}
                {(() => {
                  const primaryOutcomeId = outcomeBookKey(yesNoOutcomes(market)[0]?.label ?? "Yes");
                  const directBook =
                    market.outcomeOrderBooks?.[primaryOutcomeId] ?? market.orderBook;
                  const complementBook = Object.entries(market.outcomeOrderBooks ?? {}).find(
                    ([id]) => id !== primaryOutcomeId,
                  )?.[1];
                  return (
                    <OrderBookSection
                      outcomeId={primaryOutcomeId}
                      snapshotAvailable={orderBookSnapshotAvailableByOutcome?.[primaryOutcomeId]}
                      orderBook={deriveExecutableOrderBook({
                        book: directBook,
                        complementBook,
                        divisibility: market.divisibility,
                        completeness: "executable",
                      })}
                      baseAsset={market.baseAsset}
                      divisibility={market.divisibility}
                    />
                  );
                })()}
              </div>
            )}

            {market.type === "categorical" && (
              <div className="space-y-4" data-testid="categorical-order-books">
                {market.outcomes.slice(0, 8).map((outcome) => (
                  <OrderBookSection
                    key={outcome.id}
                    title={outcome.label}
                    outcome={outcome}
                    outcomeId={outcomeBookKey(outcome.label)}
                    snapshotAvailable={
                      orderBookSnapshotAvailableByOutcome?.[outcomeBookKey(outcome.label)]
                    }
                    orderBook={deriveExecutableOrderBook({
                      book: market.outcomeOrderBooks?.[outcomeBookKey(outcome.label)] ?? {
                        bids: [],
                        asks: [],
                        spread: 0,
                      },
                      complementBook: Object.entries(market.outcomeOrderBooks ?? {}).find(
                        ([id]) => id !== outcomeBookKey(outcome.label),
                      )?.[1],
                      divisibility: market.divisibility,
                      completeness: "executable",
                    })}
                    baseAsset={market.baseAsset}
                    divisibility={market.divisibility}
                  />
                ))}
              </div>
            )}

            {!isResolved && (
              <ResolutionInfo
                resolution={market.resolution}
                outcomes={market.type === "categorical" ? market.outcomes : undefined}
                numeric={market.type === "numeric" ? market : undefined}
              />
            )}
            <RelatedMarkets markets={market.relatedMarkets} onMarketClick={onRelatedMarketClick} />
          </div>
        </div>
      </div>
    </div>
  );
}
