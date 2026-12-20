import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type { MarketDetailProps, TradeTab } from "@/types/market-detail";
import { useMarketState } from "@/hooks/useMarketState";
import { MarketHeader } from "./MarketHeader";
import { TradingPanel } from "./TradingPanel";
import { tradeFeasibilityMessageKey } from "./tradeFeasibilityMessage";
import { PriceChart } from "./PriceChart";
import { OrderBookSection } from "./OrderBookSection";
import { ResolutionInfo } from "./ResolutionInfo";
import { RelatedMarkets } from "./RelatedMarkets";
import { CommentSection } from "./CommentSection";
import { superChatOutcomes } from "./commentTradePresentation";
import { canonicalizeOutcomeSet } from "@/lib/outcomeSets";
import { marketResolutionState } from "@/lib/marketResolution";
import { deriveExecutableOrderBook } from "./orderBookViewModel";
import { formatPricePercentage } from "@bitcaster/client-sdk/marketUnits";
import { TRADE_COMMENT_MAX_LENGTH } from "@bitcaster/client-sdk/tradeComment";

function formatNumericPrice(value: number, unit: string, precision: number): string {
  const safePrecision = Number.isFinite(precision)
    ? Math.min(Math.max(Math.trunc(precision), 0), 8)
    : 0;
  const formatted = value.toLocaleString(undefined, {
    minimumFractionDigits: safePrecision,
    maximumFractionDigits: safePrecision,
  });
  if (unit === "USD") return `$${formatted}`;
  return `${formatted} ${unit}`;
}

function computeCurrentDisplay(
  market: MarketDetailProps["market"],
  t: (key: string, options?: Record<string, unknown>) => string,
): string {
  const isResolved =
    marketResolutionState(market.state, market.resolution.finalOutcome) === "resolved";
  const priceAuthorityUnavailable = market.latestConfirmedTradesValid === false;

  if (market.type === "numeric") {
    if (isResolved && market.attestedValue != null) {
      return t("marketStatus.resolvedOutcome", {
        outcome: formatNumericPrice(market.attestedValue, market.unit, market.precision),
      });
    }
    // Numeric HI/LO probability ticks are not a native numeric trade
    // representation. Keep the public current value unavailable until the
    // contract carries one, regardless of any legacy currentPrice field.
    return t("trade.priceUnavailable");
  }

  if (isResolved && market.resolution.finalOutcome) {
    return t("marketStatus.resolvedOutcome", { outcome: market.resolution.finalOutcome });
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
  const { t } = useTranslation();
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
  const backingBlocked = walletReady && tradeFeasibility?.canBack === false;
  const walletAction = signerConnecting ? t("settings.nostrConnecting") : t("wallet.startTrading");
  const backingBlockReason =
    tradeFeasibility?.reason ?? (tradeSide === "Sell" ? "outcome-tokens" : "funds");
  const buyNeedsTopUp = backingBlocked && backingBlockReason === "funds";
  // Same rule as the trading panel: the order carries the trimmed comment, and
  // the panel shows the error next to the field.
  const tradeCommentTooLong = (tradeComment ?? "").trim().length > TRADE_COMMENT_MAX_LENGTH;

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
  const isResolved =
    marketResolutionState(market.state, market.resolution.finalOutcome) === "resolved";
  const marketState = useMarketState(market.state);
  const isEffectivelyClosed = marketState === "Closed";
  const isTradingDisabled = isEffectivelyClosed;
  const showMobileTradeBar =
    !isTradingDisabled &&
    (!isFullyEmptyBook || tradeSelection !== null) &&
    activeTradeTab !== "Liquidity";
  const previewNeedsAttention =
    !!tradeSelection &&
    tradeAmount > 0 &&
    !(
      tradePreview?.status === "ready" &&
      tradePreview.response?.fullFillAvailable === true &&
      feeConsentCurrent
    );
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
    <div className="min-h-screen bg-slate-50 pb-[calc(9rem+env(safe-area-inset-bottom))] dark:bg-slate-900 lg:pb-0">
      {/* Desktop Layout: keep the panel out of the main content flow so its
          height does not stretch the gap between the header and chart. */}
      <div className="max-w-7xl mx-auto">
        <div className="relative p-4 lg:p-6">
          {/* Header stays before the panel on mobile and occupies the first
              column above the content on desktop. */}
          <div className="order-1 space-y-6 lg:mr-[404px]">
            <div className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 overflow-hidden">
              <MarketHeader market={market} onShare={onShare} />
            </div>

            {isResolved && (
              <ResolutionInfo
                resolution={market.resolution}
                outcomes={market.type === "categorical" ? market.outcomes : undefined}
              />
            )}

            {isEffectivelyClosed && (
              <div
                role="status"
                data-testid="market-closed-banner"
                className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-800 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-200"
              >
                <p className="font-semibold">{t("market.closedBannerTitle")}</p>
                <p>{t("market.closedBannerDescription")}</p>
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
              className="app-scrollbar space-y-6 lg:sticky lg:top-[calc(var(--shell-header-height,4rem)+1.5rem)] lg:flex lg:h-[calc(100dvh-var(--shell-header-height,4rem)-3rem)] lg:flex-col lg:overflow-y-auto lg:overscroll-y-contain"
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
              priceHistory={market.priceHistory}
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
                market.latestConfirmedTradesValid === true
                  ? (market.latestConfirmedTrades?.length ?? 0) > 0
                  : undefined
              }
              comments={market.comments}
              unit={market.type === "numeric" ? market.unit : undefined}
              disabledNumeric={market.type === "numeric"}
            />

            <CommentSection
              conditionId={market.id}
              comments={topComments}
              unavailable={topCommentsUnavailable}
              outcomes={superChatOutcomes(market)}
            />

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
              />
            )}
            <RelatedMarkets markets={market.relatedMarkets} onMarketClick={onRelatedMarketClick} />
          </div>
        </div>
      </div>

      {/* Mobile: Sticky Bottom Trade Bar (only for open markets) */}
      {showMobileTradeBar && (
        <div
          data-testid="mobile-trade-bar"
          className="fixed left-0 right-0 bottom-[calc(4rem+env(safe-area-inset-bottom))] z-40 border-t border-slate-200 bg-white p-4 dark:border-slate-700 dark:bg-slate-800 lg:hidden"
        >
          {tradeSelection && quoteRefreshWait ? (
            <div className="flex items-center gap-3">
              <div className="min-w-0 flex-1">
                <p className="break-words text-xs text-slate-500 dark:text-slate-400">
                  {tradeSelection.side.toUpperCase()}
                  {tradeSelection.outcomeId && ` - ${tradeSelection.outcomeId}`}
                </p>
                <div
                  role="status"
                  className="mt-1 flex items-start gap-2 text-sm text-slate-900 dark:text-white"
                >
                  <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin" />
                  <p>
                    {t(
                      quoteRefreshWait === "waiting"
                        ? "trade.waitingForQuotes"
                        : "trade.stoppingQuoteWait",
                    )}
                  </p>
                </div>
              </div>
              <button
                type="button"
                onClick={onCancelQuoteRefresh}
                disabled={quoteRefreshWait === "stopping"}
                className="shrink-0 whitespace-nowrap px-3 py-2 text-sm font-medium text-slate-600 hover:text-slate-900 disabled:opacity-50 dark:text-slate-400 dark:hover:text-white"
              >
                {t("trade.stopWaiting")}
              </button>
            </div>
          ) : tradeSelection ? (
            <div className="flex items-center gap-3">
              <div className="flex-1">
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {tradeSelection.side.toUpperCase()}
                  {tradeSelection.outcomeId && ` - ${tradeSelection.outcomeId}`}
                </p>
                <p className="text-sm font-medium text-slate-900 dark:text-white">
                  {!buyNeedsTopUp &&
                  (tradePreview?.response?.fullFillAvailable === false ||
                    (tradeCapacityPreview?.status === "ready" &&
                      tradeCapacityPreview.response?.status === "ready" &&
                      tradeCapacityPreview.response.maxFaceAmountSubunits === 0))
                    ? t("trade.previewNotFillable")
                    : previewNeedsAttention && !buyNeedsTopUp
                      ? t("trade.previewLoading")
                      : tradeAmount > 0
                        ? t("trade.shareCount", {
                            count: tradeAmount,
                            formattedCount: tradeAmount.toLocaleString(),
                          })
                        : t("trade.enterAmount")}
                </p>
              </div>
              <button
                onClick={onTradeClear}
                disabled={isTradeSubmitting}
                className="px-4 py-2 text-sm font-medium text-slate-600 dark:text-slate-400 hover:text-slate-900 dark:hover:text-white"
              >
                {t("common.cancel")}
              </button>
              <button
                onClick={() => {
                  if (tradeCommentTooLong) return;
                  if (!walletReady) {
                    onWalletRequired?.();
                    return;
                  }
                  if (buyNeedsTopUp) {
                    onTopUpRequired?.();
                    return;
                  }
                  onTradeConfirm?.();
                }}
                disabled={
                  isTradeSubmitting ||
                  signerConnecting ||
                  tradeCommentTooLong ||
                  (buyNeedsTopUp ? !onTopUpRequired : backingBlocked) ||
                  (walletReady && !buyNeedsTopUp && previewNeedsAttention) ||
                  (walletReady && (!tradeAmount || tradeAmount <= 0))
                }
                title={
                  backingBlocked && !buyNeedsTopUp
                    ? (tradeFeasibility.message ??
                      t(tradeFeasibilityMessageKey(backingBlockReason)))
                    : undefined
                }
                className={`px-6 py-2 rounded-xl font-semibold transition-colors disabled:cursor-not-allowed ${
                  !walletReady
                    ? "bg-[#f7931a] hover:bg-[#e8850f] text-white"
                    : "bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white"
                }`}
              >
                <span className="inline-flex items-center justify-center gap-2">
                  {isTradeSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                  {isTradeSubmitting
                    ? t("trade.submittingOrder")
                    : walletReady
                      ? buyNeedsTopUp
                        ? t("trade.topUpWallet")
                        : t("market.confirm")
                      : walletAction}
                </span>
              </button>
            </div>
          ) : (
            <button
              disabled={signerConnecting}
              onClick={() => {
                if (!walletReady) {
                  onWalletRequired?.();
                  return;
                }
                const panel = document.querySelector("[data-trading-panel]");
                panel?.scrollIntoView({ behavior: "smooth" });
              }}
              className={`w-full py-3 rounded-xl font-semibold transition-colors ${
                !walletReady
                  ? "bg-[#f7931a] hover:bg-[#e8850f] text-white"
                  : "bg-blue-600 hover:bg-blue-700 text-white"
              }`}
            >
              {walletReady ? t("trade.title") : walletAction}
            </button>
          )}
        </div>
      )}
    </div>
  );
}
