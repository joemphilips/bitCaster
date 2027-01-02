import { FUTURES_SIDE_TERM, OUTCOME_TERM, outcomeDisplayName } from "@/lib/outcomeTerms";
import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type {
  MarketDetailProps,
  SellHoldingsState,
  TradeSelection,
  TradeTab,
} from "@/types/market-detail";
import { useMarketState } from "@/hooks/useMarketState";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { MarketFacts } from "./MarketFacts";
import { MarketHeader } from "./MarketHeader";
import { sellOutcomeAvailability, TradingPanel } from "./TradingPanel";
import { PriceChart } from "./PriceChart";
import { OrderBookSection } from "./OrderBookSection";
import { ResolutionInfo } from "./ResolutionInfo";
import { RelatedMarkets } from "./RelatedMarkets";
import { CommentSection } from "./CommentSection";
import { superChatOutcomes } from "./commentTradePresentation";
import { ChatShown } from "./chatShown";
import { canonicalizeOutcomeSet } from "@/lib/outcomeSets";
import { marketDetailResolutionState } from "@/lib/marketResolution";
import { deriveExecutableOrderBook } from "./orderBookViewModel";
import {
  formatIndex,
  formatIndexValue,
  indexAtPosition,
  payoutNow,
  positionLeverage,
} from "@/lib/numericMarket";
import { formatPricePercentage, parseMarketDivisibility } from "@bitcaster/client-sdk/marketUnits";

/** The number that the display above the chart states while the market is open. */
function currentValue(market: MarketDetailProps["market"]): number | null {
  if (marketDetailResolutionState(market) === "resolved") return null;
  if (market.type === "numeric") return market.result === null ? market.index : null;
  return market.type === "yesno" ? market.currentOdds.yes : null;
}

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

type PageTab = "overview" | "chat" | "comments" | "book";

/** The actions of a phone, fixed at the bottom. Each opens the order form. */
function MarketActions({
  market,
  sellHoldings,
  onPick,
  onSell,
}: {
  market: MarketDetailProps["market"];
  sellHoldings?: SellHoldingsState;
  onPick: (selection: TradeSelection | null) => void;
  onSell: (selection: TradeSelection) => void;
}) {
  const { t } = useTranslation();
  // The line of a trade in progress stands above this bar. The bar states its height
  // to the page, less the see-through edge at its top. The height has the inset of
  // the phone once.
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const element = bar.current;
    if (element === null || typeof ResizeObserver === "undefined") return;
    const page = document.documentElement.style;
    const observer = new ResizeObserver(() => {
      // A wide window hides the bar, and a hidden bar has no height.
      if (element.offsetHeight > 0)
        page.setProperty("--page-actions-space", `${element.offsetHeight - 16}px`);
      else page.removeProperty("--page-actions-space");
    });
    observer.observe(element);
    return () => {
      observer.disconnect();
      page.removeProperty("--page-actions-space");
    };
  }, []);
  const face = parseMarketDivisibility(market.divisibility);
  /** The shares of one side that the wallet can sell, as the value of the position. */
  const held = (side: "hi" | "lo" | "yes" | "no") => {
    const availability = sellOutcomeAvailability(market, sellHoldings, { side }, false);
    if (availability.status !== "available") return null;
    const payout =
      market.type === "numeric" && (side === "hi" || side === "lo") && face !== null
        ? payoutNow(market, side, availability.shares * face)
        : null;
    // Without an index the position has no value in sats. Its shares name it.
    if (payout === null)
      return t("trade.shareCount", {
        count: availability.shares,
        formattedCount: availability.shares.toLocaleString(),
      });
    return `${Math.floor(payout / 1_000).toLocaleString()} sats`;
  };
  const percent = (price: number | null) =>
    market.latestConfirmedTradesValid === true && price != null
      ? formatPricePercentage(price, market.divisibility)
      : null;
  // A Futures side shows its leverage: the person buys a position, not a count of shares.
  const leverage = (price: number | null) => {
    const value =
      market.type === "numeric" && price !== null ? positionLeverage(market, price) : null;
    return value === null ? null : `${value.toFixed(1)}x`;
  };
  const sides =
    market.type === "numeric"
      ? ([
          { side: "hi", name: FUTURES_SIDE_TERM.hi, price: leverage(market.quote.hi) },
          { side: "lo", name: FUTURES_SIDE_TERM.lo, price: leverage(market.quote.lo) },
        ] as const)
      : market.type === "yesno"
        ? ([
            { side: "yes", name: OUTCOME_TERM.yes, price: percent(market.currentOdds.yes) },
            { side: "no", name: OUTCOME_TERM.no, price: percent(market.currentOdds.no) },
          ] as const)
        : null;
  return (
    <div
      ref={bar}
      data-testid="market-actions"
      className="fixed inset-x-0 bottom-0 z-30 animate-enter-rise bg-gradient-to-t from-slate-50 via-slate-50 to-transparent px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom))] pt-6 dark:from-slate-950 dark:via-slate-950 lg:hidden"
    >
      {sides?.some(({ side }) => held(side) !== null) && (
        <div className="mx-auto mb-2 flex max-w-md flex-wrap items-center gap-2 text-xs">
          <span className="text-slate-500 dark:text-slate-400">{t("trade.position")}</span>
          {sides.map(({ side, name }, index) => {
            const value = held(side);
            return (
              value !== null && (
                <button
                  key={side}
                  type="button"
                  data-testid={`market-position-${side}`}
                  onClick={() => onSell({ side })}
                  className="press flex h-8 items-center gap-1.5 rounded-full border border-slate-300 bg-white px-3 font-semibold text-slate-900 dark:border-slate-600 dark:bg-slate-900 dark:text-white"
                >
                  <span className={index === 0 ? "text-emerald-500" : "text-red-500"}>{name}</span>
                  <span className="font-mono">{value}</span>
                  <span className="text-slate-500 dark:text-slate-400">{t("trade.sell")}</span>
                </button>
              )
            );
          })}
        </div>
      )}
      <div className="mx-auto flex max-w-md gap-3">
        {sides === null ? (
          <button
            type="button"
            data-testid="market-action-trade"
            onClick={() => onPick(null)}
            className="press h-12 flex-1 rounded-2xl bg-blue-600 text-base font-bold text-white active:bg-blue-700"
          >
            {t("trade.title")}
          </button>
        ) : (
          sides.map(({ side, name, price }, index) => (
            <button
              key={side}
              type="button"
              data-testid={`market-action-${side}`}
              onClick={() => onPick({ side })}
              className={`press flex h-12 flex-1 items-center justify-center gap-2 rounded-2xl text-base font-bold text-white ${
                index === 0
                  ? "bg-emerald-500 active:bg-emerald-600"
                  : "bg-red-500 active:bg-red-600"
              }`}
            >
              {name}
              {price !== null && <span className="text-sm font-medium opacity-90">{price}</span>}
            </button>
          ))
        )}
      </div>
    </div>
  );
}

export function MarketDetail({
  market,
  headerIcon,
  headerExtra,
  successorAction,
  orderExtra,
  orderStart = null,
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
  acceptedOrderId,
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
  const [sheetOpen, setSheetOpen] = useState(orderStart !== null);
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
    setSheetOpen(true);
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

  // A wide window shows the order form and the chat in a column at the right.
  // A phone shows the form in a sheet and the chat as one part of the page.
  const desktop = useMediaQuery("(min-width: 1024px)");
  const pageTabs: PageTab[] = [
    "overview",
    ...(chatPanel && !desktop ? (["chat"] as const) : []),
    ...(market.type !== "numeric" ? (["comments", "book"] as const) : []),
  ];
  const [pageTab, setPageTab] = useState<PageTab>("overview");
  const activePageTab = pageTabs.includes(pageTab) ? pageTab : "overview";
  const pageTabNames: Record<PageTab, string> = {
    overview: t("market.tabs.overview"),
    chat: t("market.tabs.chat"),
    comments: t("market.tabs.comments"),
    book: t("orderBook.title"),
  };
  // A wide window shows each part. A phone shows the part of the selected tab.
  // On a phone only the open tab shows its part, and the part fades in when it opens.
  const part = (name: PageTab) =>
    activePageTab === name ? "max-lg:animate-enter-fade" : "max-lg:hidden";
  // A market that ended has no order form. Its page shows the end and the next market.
  const sheetShown = sheetOpen && !desktop && !isTradingDisabled;
  const direction = (side: "Buy" | "Sell") => {
    // The shares of a purchase are not the shares of a sale.
    if (activeTradeTab !== side) onAmountChange?.(0);
    handleTradeTabChange(side);
    if (tradeSide !== side) onTradeSideChange?.(side);
  };
  const openSheet = (selection: TradeSelection | null, side: "Buy" | "Sell" = "Buy") => {
    direction(side);
    if (selection) onTradeSelect?.(selection);
    setSheetOpen(true);
  };
  const hideSheet = () => {
    setSheetOpen(false);
    // The buttons of the page show the prices of a purchase.
    if (activeTradeTab === "Sell") direction("Buy");
  };
  const closeSheet = () => {
    // An order on its way shows its progress and its stop in the form.
    if (isTradeSubmitting) return;
    hideSheet();
  };
  // The sheet gives way to the page when the engine accepts the order. The line over the
  // page shows the progress of the order and its end. A wide window keeps its form.
  const hideShownSheet = useRef(hideSheet);
  hideShownSheet.current = sheetShown ? hideSheet : () => {};
  const sheetHiddenFor = useRef(acceptedOrderId ?? null);
  useEffect(() => {
    if (acceptedOrderId == null || sheetHiddenFor.current === acceptedOrderId) return;
    sheetHiddenFor.current = acceptedOrderId;
    hideShownSheet.current();
  }, [acceptedOrderId]);
  const closeSheetNow = useRef(closeSheet);
  closeSheetNow.current = closeSheet;
  useEffect(() => {
    if (!sheetShown) return;
    const close = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeSheetNow.current();
    };
    document.addEventListener("keydown", close);
    // A toast at the bottom would cover the end of the order form. It goes to the top.
    document.documentElement.dataset.orderSheet = "";
    return () => {
      document.removeEventListener("keydown", close);
      delete document.documentElement.dataset.orderSheet;
    };
  }, [sheetShown]);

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
      sheet={!desktop}
      sheetIcon={headerIcon}
      sheetExtra={orderExtra}
      initialSpend={orderStart?.sats}
    />
  );

  return (
    // The end of the page stays clear of the fixed actions. On a phone the shell keeps the
    // room of its navigation, and the page adds what its bar is higher. Between the phone
    // and the wide window the shell keeps no room.
    <div
      className={`mx-auto max-w-7xl ${isTradingDisabled ? "" : "max-md:pb-[calc(var(--page-actions-space,var(--shell-nav-space))_-_var(--shell-nav-space))] md:max-lg:pb-[calc(var(--page-actions-space,6rem)_+_1rem)]"}`}
    >
      <div className="relative lg:p-6">
        <div className="lg:mr-[404px]">
          <MarketHeader market={market} onShare={onShare} icon={headerIcon} extra={headerExtra} />

          {isResolved && (
            <div className="mt-5 px-4 lg:px-0">
              <ResolutionInfo
                resolution={market.resolution}
                outcomes={market.type === "categorical" ? market.outcomes : undefined}
                numeric={market.type === "numeric" ? market : undefined}
              />
            </div>
          )}

          {isEffectivelyClosed && (
            <div
              role="status"
              data-testid="market-closed-banner"
              className="mx-4 mt-4 rounded-xl bg-rose-500/10 px-4 py-3 text-sm text-rose-800 dark:text-rose-200 lg:mx-0"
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

          <div className="mt-5">
            <PriceChart
              priceHistory={market.type === "numeric" ? market.indexHistory : market.priceHistory}
              chartTimeframe={chartTimeframe}
              onTimeframeChange={onTimeframeChange}
              outcomePriceHistories={outcomePriceHistories}
              outcomes={market.type === "categorical" ? outcomes : undefined}
              currentDisplay={currentDisplay}
              currentValue={currentValue(market)}
              currentValueOf={market.id}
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
              formatChange={
                market.type === "numeric"
                  ? (start, end) =>
                      start > 0 ? `${Math.abs((end / start - 1) * 100).toFixed(2)}%` : null
                  : undefined
              }
            />
          </div>

          {pageTabs.length > 1 && (
            <div
              role="tablist"
              aria-label={t("market.tabs.label")}
              className="relative mt-2 flex border-b border-slate-200 px-2 dark:border-white/10 lg:hidden"
            >
              {pageTabs.map((name) => (
                <button
                  key={name}
                  type="button"
                  role="tab"
                  aria-selected={activePageTab === name}
                  data-testid={`market-tab-${name}`}
                  onClick={() => setPageTab(name)}
                  className={`-mb-px flex-1 border-b-2 border-transparent px-1 py-3 text-sm font-semibold transition-colors ${
                    activePageTab === name
                      ? "text-slate-900 dark:text-white"
                      : "text-slate-500 dark:text-slate-400"
                  }`}
                >
                  {pageTabNames[name]}
                </button>
              ))}
              {/* The line below the open tab. It slides to the tab that the user opens. */}
              <span
                aria-hidden="true"
                className="pointer-events-none absolute -bottom-px left-2 h-0.5 bg-slate-900 transition-transform duration-200 ease-out motion-reduce:transition-none dark:bg-white"
                style={{
                  width: `calc((100% - 1rem) / ${pageTabs.length})`,
                  transform: `translateX(${Math.max(0, pageTabs.indexOf(activePageTab)) * 100}%)`,
                }}
              />
            </div>
          )}

          <div className="mt-5 space-y-8 px-4 lg:px-0">
            {/* A phone keeps the chat while another part shows: its text, its top-up and a
                message on its way stay. The hidden attribute also keeps it out of the
                spacing of the parts. */}
            {!desktop && chatPanel && (
              <ChatShown.Provider value={activePageTab === "chat"}>
                <div hidden={activePageTab !== "chat"}>{chatPanel}</div>
              </ChatShown.Provider>
            )}

            {market.type !== "numeric" && (
              <div className={part("comments")}>
                <CommentSection
                  conditionId={market.id}
                  comments={topComments}
                  unavailable={topCommentsUnavailable}
                  outcomes={superChatOutcomes(market)}
                />
              </div>
            )}

            {/* Order Book. Live state is display-only; the engine preview owns
                FOK execution authority. Closed markets render the last book. */}
            {market.type === "yesno" && (
              <div className={`relative ${part("book")}`} data-testid="order-book-section">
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
              <div className={`space-y-4 ${part("book")}`} data-testid="categorical-order-books">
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

            <div className={`space-y-8 ${part("overview")}`}>
              {!isResolved && (
                <ResolutionInfo
                  resolution={market.resolution}
                  outcomes={market.type === "categorical" ? market.outcomes : undefined}
                  numeric={market.type === "numeric" ? market : undefined}
                />
              )}
              <MarketFacts market={market} />
              <RelatedMarkets
                markets={market.relatedMarkets}
                onMarketClick={onRelatedMarketClick}
              />
            </div>
          </div>
        </div>

        {sheetShown && (
          <div
            aria-hidden="true"
            data-testid="trade-sheet-backdrop"
            className="fixed inset-0 z-[44] animate-enter-fade bg-black/60"
            onClick={closeSheet}
          />
        )}
        {/* A wide window: a column at the right, out of the flow, so that its height
            does not move the chart. A phone: a sheet that comes up from the bottom. */}
        <div
          className={`max-lg:fixed max-lg:inset-x-0 max-lg:bottom-0 max-lg:z-[45] max-lg:max-h-[94dvh] max-lg:overflow-y-auto max-lg:overscroll-contain max-lg:rounded-t-3xl max-lg:bg-white max-lg:pb-[env(safe-area-inset-bottom)] max-lg:shadow-2xl max-lg:transition-[transform,visibility] max-lg:duration-200 max-lg:motion-reduce:transition-none max-lg:dark:bg-slate-900 lg:absolute lg:bottom-6 lg:right-6 lg:top-6 lg:w-[380px] ${
            sheetShown ? "" : "max-lg:invisible max-lg:translate-y-full"
          }`}
          data-testid="trading-panel-responsive"
        >
          <button
            type="button"
            aria-label={t("common.close")}
            onClick={closeSheet}
            className="sticky top-0 z-10 flex h-7 w-full items-center justify-center bg-inherit lg:hidden"
          >
            <span className="h-1 w-10 rounded-full bg-slate-300 dark:bg-white/20" />
          </button>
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
            {desktop && chatPanel}
          </div>
        </div>

        {!isTradingDisabled && !sheetShown && (
          <MarketActions
            market={market}
            sellHoldings={sellHoldings}
            onPick={openSheet}
            onSell={(selection) => openSheet(selection, "Sell")}
          />
        )}
      </div>
    </div>
  );
}
