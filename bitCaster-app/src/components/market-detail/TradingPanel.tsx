import type { MarketTradeRecoveryDisplay } from "@/hooks/useMarketTradeRecovery";
import React, { useState, useRef, useEffect, useId } from "react";
import { useOtherMintSelected } from "@/hooks/useOtherMintSelected";
import { MintSwitchNotice } from "@/components/shared/MintSwitchNotice";
import { useSettingsStore } from "@/stores/settings";
import {
  Globe,
  GlobeOff,
  X,
  ChevronUp,
  ChevronDown,
  Loader2,
  TrendingDown,
  TrendingUp,
} from "lucide-react";
import type {
  MarketDetail,
  TradeSelection,
  FokOrderPreviewState,
  TradeFeeFacts,
  TradeSide,
  TradeTab,
  YesNoMarketDetail,
  CategoricalMarketDetail,
  NumericMarketDetail,
  SellHoldingsState,
  TradeFeasibilityReason,
  ParticipationScoreOrderCost,
} from "@/types/market-detail";
import type { UseFokOrderCapacityPreviewResult } from "@/hooks/useFokOrderCapacityPreview";
import { discoveryLimitPrice, fokMinimumHintShares } from "@bitcaster/client-sdk/fokOrderPreview";
import { useTranslation } from "react-i18next";
import {
  conditionalShareWinningPayoutSubunits,
  formatConditionalShareAmount,
  formatPricePercentage,
  formatShareFace,
  marketUnitLabel,
  type MarketBaseAsset,
  normalizeMarketBaseAsset,
  parseMarketDivisibility,
} from "@bitcaster/client-sdk/marketUnits";
import {
  summarizeCtfRangeOrderFees,
  regularCtfRangeOrderFeeTotal,
} from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import { OUTCOME_TERM } from "@/lib/outcomeTerms";
import { TRADE_COMMENT_MAX_LENGTH } from "@bitcaster/client-sdk/tradeComment";
import { DepositStep } from "@/components/market-creation/DepositStep";
import { OutcomeLabel } from "@/components/shared/OutcomeLabel";
import { ParticipationScoreHelp } from "@/components/shared/ParticipationScoreHelp";
import { formatIndexValue, futuresSide, positionLeverage } from "@/lib/numericMarket";
import { resolveOutcomeSets } from "@/lib/outcomeSets";
import { tradeFeasibilityMessageKey } from "./tradeFeasibilityMessage";
import { WalletRecoveryStatusRow } from "@/components/shared/WalletRecoveryStatusRow";
import { useWalletProfileExpected, useWalletRecoveryStatus } from "@/hooks/useWalletRecoveryStatus";
import { walletRecoveryDisplay, walletRecoveryZeroUnknown } from "@/lib/walletRecoveryDisplay";

function formatNullablePrice(
  price: number | null,
  divisibility: number,
  authority: Pick<MarketDetail, "latestConfirmedTrades" | "latestConfirmedTradesValid">,
  noTrades: string,
  priceUnavailable: string,
): React.ReactNode {
  if (authority.latestConfirmedTradesValid !== true) {
    return <span aria-label={priceUnavailable}>—</span>;
  }
  if (price == null) return <span aria-label={noTrades}>—</span>;
  return formatPricePercentage(price, divisibility);
}

interface TradingPanelProps {
  market: MarketDetail;
  tradeSelection: TradeSelection | null;
  tradeAmount: number;
  tradeComment?: string;
  onTradeCommentChange?: (comment: string) => void;
  tradePreview: FokOrderPreviewState | null;
  /** The reason of a numeric market that refuses this order now. It replaces the general one. */
  tradeRefusal?: string | null;
  tradeFeeFacts?: TradeFeeFacts | null;
  attemptedTradeFeeFacts?: TradeFeeFacts | null;
  /**
   * The order's Participation Score charge, and the Score that confirming the
   * order buys from ordinary sats. Null shows no Score lines.
   */
  participationScore?: ParticipationScoreOrderCost | null;
  feeConsentCurrent?: boolean;
  tradeSide: TradeSide;
  tradeCapacityPreview?: UseFokOrderCapacityPreviewResult | null;
  isFullyEmptyBook?: boolean;
  tradeRecovery?: MarketTradeRecoveryDisplay;
  suppressFundingHint?: boolean;
  sellHoldings?: SellHoldingsState;
  tradeSubmitStatus?: {
    kind: "info" | "success" | "error";
    message: string;
    /** The message names Participation Score, so the term's help goes next to it. */
    participationScoreHelp?: boolean;
    /** A halted earlier operation blocks this order. The user can retry it here. */
    onRetry?: () => void;
  } | null;
  onTradeSubmitStatusDismiss?: () => void;
  tradeFeasibility?: {
    canBack: boolean;
    reason?: TradeFeasibilityReason;
    message?: string;
  } | null;
  onTradeFeasibilityRetry?: () => void;
  isTradeSubmitting?: boolean;
  quoteRefreshWait?: "waiting" | "stopping" | null;
  onCancelQuoteRefresh?: () => void;
  onTradeSelect?: (selection: TradeSelection) => void;
  onTradeClear?: () => void;
  onAmountChange?: (amount: number) => void;
  onTradeConfirm?: (comment?: string) => void;
  onTradeSideChange?: (side: TradeSide) => void;
  tradeTab?: TradeTab;
  onTradeTabChange?: (tab: TradeTab) => void;
  walletReady?: boolean;
  signerConnecting?: boolean;
  onWalletRequired?: (comment?: string) => void;
  onTopUpRequired?: (comment?: string) => void;
  onFundingCredited?: () => void;
  onTradeMarketRefresh?: () => void;
  disabled?: boolean;
}

type TradingTab = TradeTab;

// Buy quick-presets are user-facing display shares. Boundary code maps each
// display share to a market-divisibility-sized conditional-token face lot
// before submit.
const QUICK_SHARE_PRESETS = [100, 500, 1000, 5000];
/** One share of a numeric market is 1,000 sats. */
const NUMERIC_SHARE_PRESETS = [1, 10, 100];
const QUICK_SELL_PERCENTAGES = [25, 50, 75, 100];

type SellOutcomeAvailability =
  // A seed restore runs, failed or had limited coverage, so a zero holding is not known.
  | { status: "loading" | "unavailable" | "restoring" }
  | { status: "zero"; reserved: boolean; ownedShares: number | null }
  | { status: "available"; shares: number; ownedShares: number | null };

function sellOutcomeAvailability(
  market: MarketDetail,
  sellHoldings: SellHoldingsState | undefined,
  selection: TradeSelection,
  positionsRestoring: boolean,
): SellOutcomeAvailability {
  if (sellHoldings?.status === "loading" || sellHoldings === undefined) {
    return { status: "loading" };
  }
  if (sellHoldings.status === "unavailable") return { status: "unavailable" };
  const outcomeSetId = resolveOutcomeSets(market, selection)?.selectedOutcomeSetId;
  if (outcomeSetId === undefined) return { status: "unavailable" };
  const holding = sellHoldings.byOutcomeSetId.get(outcomeSetId) ?? {
    selectableSubunits: 0,
    reservedSubunits: 0,
  };
  const divisibility = parseMarketDivisibility(market.divisibility);
  if (divisibility === null) return { status: "unavailable" };
  const sharesAvailableToSell = Math.floor(holding.selectableSubunits / divisibility);
  const wholeOwnedShares =
    (BigInt(holding.selectableSubunits) + BigInt(holding.reservedSubunits)) / BigInt(divisibility);
  const ownedShares =
    wholeOwnedShares <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(wholeOwnedShares) : null;
  if (sharesAvailableToSell > 0) {
    return { status: "available", shares: sharesAvailableToSell, ownedShares };
  }
  // Reserved shares are a known fact, so they show even when a zero
  // selectable amount is not final.
  const reserved = holding.reservedSubunits > 0;
  if (positionsRestoring && !reserved) return { status: "restoring" };
  return { status: "zero", reserved, ownedShares };
}

function sellAvailabilityMessage(availability: SellOutcomeAvailability): {
  key: string;
  options?: Record<string, string>;
} | null {
  switch (availability.status) {
    case "restoring":
      return null;
    case "loading":
      return { key: "trade.sellHoldingsLoading" };
    case "unavailable":
      return { key: "trade.sellHoldingsUnavailable" };
    case "zero":
      return {
        key: availability.reserved ? "trade.sellHoldingsReserved" : "trade.sellHoldingsZero",
      };
    case "available":
      if (availability.ownedShares === availability.shares) {
        return {
          key: "trade.sellHoldingsAllAvailable",
          options: { formattedCount: availability.shares.toLocaleString() },
        };
      }
      if (availability.ownedShares === null) {
        return {
          key: "trade.sellHoldingsSelectableOnly",
          options: { formattedCount: availability.shares.toLocaleString() },
        };
      }
      return {
        key: "trade.sellHoldingsAvailable",
        options: {
          ownedCount: availability.ownedShares.toLocaleString(),
          selectableCount: availability.shares.toLocaleString(),
        },
      };
  }
}

// Custom scrollable container with chevron buttons
function ScrollableContainer({
  children,
  className,
  groupName = "scroll",
}: {
  children: React.ReactNode;
  className?: string;
  groupName?: string;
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
  }, [children]);

  const scroll = (direction: "up" | "down", e: React.MouseEvent) => {
    e.stopPropagation();
    if (scrollRef.current) {
      scrollRef.current.scrollBy({
        top: direction === "up" ? -100 : 100,
        behavior: "smooth",
      });
    }
  };

  return (
    <div className={`relative group/${groupName}`}>
      {canScrollUp && (
        <button
          onClick={(e) => scroll("up", e)}
          className="absolute left-1/2 -translate-x-1/2 -top-2 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/scroll:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
        >
          <ChevronUp className="w-4 h-4" />
        </button>
      )}

      <div
        ref={scrollRef}
        onScroll={checkScroll}
        className={className}
        style={{ scrollbarWidth: "none", msOverflowStyle: "none" }}
      >
        {children}
      </div>

      {canScrollDown && (
        <button
          onClick={(e) => scroll("down", e)}
          className="absolute left-1/2 -translate-x-1/2 -bottom-2 z-10 w-7 h-7 bg-white dark:bg-slate-800 shadow-lg rounded-full flex items-center justify-center text-slate-600 dark:text-slate-300 opacity-0 group-hover/scroll:opacity-100 transition-opacity border border-slate-200 dark:border-slate-700"
        >
          <ChevronDown className="w-4 h-4" />
        </button>
      )}
    </div>
  );
}

function YesNoOutcomes({
  market,
  tradeSelection,
  tradeSide,
  sellHoldings,
  positionsRestoring,
  onTradeSelect,
  disabled = false,
}: {
  market: YesNoMarketDetail;
  tradeSelection: TradeSelection | null;
  tradeSide: TradeSide;
  sellHoldings?: SellHoldingsState;
  /** A seed restore runs, failed or had limited coverage, so a zero holding is not known. */
  positionsRestoring: boolean;
  onTradeSelect?: (selection: TradeSelection) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const isSell = tradeSide === "Sell";
  const yesAvailability = sellOutcomeAvailability(
    market,
    sellHoldings,
    { side: "yes" },
    positionsRestoring,
  );
  const noAvailability = sellOutcomeAvailability(
    market,
    sellHoldings,
    { side: "no" },
    positionsRestoring,
  );
  const availabilityText = (availability: SellOutcomeAvailability) => {
    const message = sellAvailabilityMessage(availability);
    return message === null ? null : t(message.key, message.options);
  };
  return (
    <div className="grid grid-cols-2 gap-3">
      <button
        data-testid="trade-outcome-yes"
        aria-label={isSell ? t("trade.sellSide", { side: OUTCOME_TERM.yes }) : OUTCOME_TERM.yes}
        aria-describedby={isSell ? "trade-outcome-yes-availability" : undefined}
        disabled={disabled || (isSell && yesAvailability.status !== "available")}
        onClick={() => onTradeSelect?.({ side: "yes" })}
        className={`relative p-4 rounded-xl border-2 transition-all ${
          tradeSelection?.side === "yes"
            ? "border-emerald-500 bg-emerald-500/10"
            : "border-slate-200 dark:border-slate-700 hover:border-emerald-500/50 hover:bg-emerald-500/5"
        }`}
      >
        <div className="text-xs font-medium text-emerald-600 dark:text-emerald-400 uppercase tracking-wider mb-1">
          {isSell ? t("trade.sellSide", { side: OUTCOME_TERM.yes }) : OUTCOME_TERM.yes}
        </div>
        <div className="text-2xl font-bold text-slate-900 dark:text-white">
          {formatNullablePrice(
            market.currentOdds.yes,
            market.divisibility,
            market,
            t("trade.noTrades"),
            t("trade.priceUnavailable"),
          )}
        </div>
        {isSell && (
          <span
            id="trade-outcome-yes-availability"
            data-testid="trade-outcome-yes-availability"
            className="mt-1 block text-xs font-medium text-slate-500 dark:text-slate-400"
          >
            {availabilityText(yesAvailability)}
          </span>
        )}
      </button>

      <button
        data-testid="trade-outcome-no"
        aria-label={isSell ? t("trade.sellSide", { side: OUTCOME_TERM.no }) : OUTCOME_TERM.no}
        aria-describedby={isSell ? "trade-outcome-no-availability" : undefined}
        disabled={disabled || (isSell && noAvailability.status !== "available")}
        onClick={() => onTradeSelect?.({ side: "no" })}
        className={`relative p-4 rounded-xl border-2 transition-all ${
          tradeSelection?.side === "no"
            ? "border-red-500 bg-red-500/10"
            : "border-slate-200 dark:border-slate-700 hover:border-red-500/50 hover:bg-red-500/5"
        }`}
      >
        <div className="text-xs font-medium text-red-600 dark:text-red-400 uppercase tracking-wider mb-1">
          {isSell ? t("trade.sellSide", { side: OUTCOME_TERM.no }) : OUTCOME_TERM.no}
        </div>
        <div className="text-2xl font-bold text-slate-900 dark:text-white">
          {formatNullablePrice(
            market.currentOdds.no,
            market.divisibility,
            market,
            t("trade.noTrades"),
            t("trade.priceUnavailable"),
          )}
        </div>
        {isSell && (
          <span
            id="trade-outcome-no-availability"
            data-testid="trade-outcome-no-availability"
            className="mt-1 block text-xs font-medium text-slate-500 dark:text-slate-400"
          >
            {availabilityText(noAvailability)}
          </span>
        )}
      </button>
    </div>
  );
}

const NUMERIC_SIDES = [
  {
    side: "hi",
    Icon: TrendingUp,
    selected: "border-emerald-500 bg-emerald-500/10",
    idle: "hover:border-emerald-500/50 hover:bg-emerald-500/5",
    text: "text-emerald-600 dark:text-emerald-400",
  },
  {
    side: "lo",
    Icon: TrendingDown,
    selected: "border-red-500 bg-red-500/10",
    idle: "hover:border-red-500/50 hover:bg-red-500/5",
    text: "text-red-600 dark:text-red-400",
  },
] as const;

function NumericOutcomes({
  market,
  tradeSelection,
  tradeSide,
  sellHoldings,
  positionsRestoring,
  onTradeSelect,
  disabled = false,
}: {
  market: NumericMarketDetail;
  tradeSelection: TradeSelection | null;
  tradeSide: TradeSide;
  sellHoldings?: SellHoldingsState;
  positionsRestoring: boolean;
  onTradeSelect?: (selection: TradeSelection) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const isSell = tradeSide === "Sell";
  return (
    <div className="grid grid-cols-2 gap-3">
      {NUMERIC_SIDES.map(({ side, Icon, selected, idle, text }) => {
        const availability = isSell
          ? sellOutcomeAvailability(market, sellHoldings, { side }, positionsRestoring)
          : null;
        const message = availability && sellAvailabilityMessage(availability);
        const name = t(side === "hi" ? "trade.long" : "trade.short");
        const label = isSell ? t("trade.sellSide", { side: name }) : name;
        const price = market.quote[side];
        const leverage = isSell || price === null ? null : positionLeverage(market, price);
        return (
          <button
            key={side}
            type="button"
            data-testid={`trade-outcome-${side}`}
            disabled={disabled || (availability !== null && availability.status !== "available")}
            aria-pressed={tradeSelection?.side === side}
            onClick={() => onTradeSelect?.({ side })}
            className={`rounded-xl border-2 p-4 transition-all ${
              tradeSelection?.side === side
                ? selected
                : `border-slate-200 dark:border-slate-700 ${idle}`
            }`}
          >
            <span
              className={`mb-1 flex items-center justify-center gap-1 text-xs font-medium uppercase tracking-wider ${text}`}
            >
              {label}
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
            </span>
            <span className="block text-2xl font-bold text-slate-900 dark:text-white">
              {price === null ? (
                <span aria-label={t("trade.priceUnavailable")}>—</span>
              ) : (
                <>
                  {Math.round(price / 1_000).toLocaleString()}
                  <span className="ml-1 text-sm font-medium text-slate-500 dark:text-slate-400">
                    sats
                  </span>
                </>
              )}
            </span>
            {leverage !== null && (
              <span className={`mt-1 block font-mono text-sm font-semibold ${text}`}>
                {leverage.toFixed(1)}x
              </span>
            )}
            {message && (
              <span className="mt-1 block text-xs font-medium text-slate-500 dark:text-slate-400">
                {t(message.key, message.options)}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

function CategoricalOutcomes({
  market,
  tradeSelection,
  tradeSide,
  sellHoldings,
  positionsRestoring,
  onTradeSelect,
  disabled = false,
}: {
  market: CategoricalMarketDetail;
  tradeSelection: TradeSelection | null;
  tradeSide: TradeSide;
  sellHoldings?: SellHoldingsState;
  /** A seed restore runs, failed or had limited coverage, so a zero holding is not known. */
  positionsRestoring: boolean;
  onTradeSelect?: (selection: TradeSelection) => void;
  disabled?: boolean;
}) {
  const { t } = useTranslation();
  const isSell = tradeSide === "Sell";
  const availabilityText = (availability: SellOutcomeAvailability) => {
    const message = sellAvailabilityMessage(availability);
    return message === null ? null : t(message.key, message.options);
  };
  return (
    <ScrollableContainer className="space-y-2 max-h-64 overflow-y-auto pr-1 scrollbar-hide">
      {market.outcomes.map((outcome, outcomeIndex) => {
        const isSelected = tradeSelection?.outcomeId === outcome.id;
        const yesSelection = { side: "yes" as const, outcomeId: outcome.id };
        const noSelection = { side: "no" as const, outcomeId: outcome.id };
        const yesAvailability = sellOutcomeAvailability(
          market,
          sellHoldings,
          yesSelection,
          positionsRestoring,
        );
        const noAvailability = sellOutcomeAvailability(
          market,
          sellHoldings,
          noSelection,
          positionsRestoring,
        );
        return (
          <div
            key={outcome.id}
            className={`p-3 rounded-xl border transition-all ${
              isSelected
                ? "border-blue-500 bg-blue-500/10"
                : "border-slate-200 dark:border-slate-700"
            }`}
          >
            <div className="flex items-center justify-between mb-2">
              <OutcomeLabel
                outcome={outcome}
                className="mr-2 min-w-0 text-sm font-medium"
                labelClassName="truncate text-slate-900 dark:text-white"
              />
              <span className="text-sm font-bold text-slate-600 dark:text-slate-400">
                {formatNullablePrice(
                  outcome.odds,
                  market.divisibility,
                  market,
                  t("trade.noTrades"),
                  t("trade.priceUnavailable"),
                )}
              </span>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <button
                data-testid={`buy-yes-${outcome.label}`}
                aria-label={
                  isSell ? t("trade.sellSide", { side: OUTCOME_TERM.yes }) : OUTCOME_TERM.yes
                }
                aria-describedby={isSell ? `sell-holding-yes-${outcomeIndex}` : undefined}
                disabled={disabled || (isSell && yesAvailability.status !== "available")}
                onClick={() => onTradeSelect?.(yesSelection)}
                className={`py-1.5 px-3 rounded-lg text-xs font-medium transition-colors ${
                  isSelected && tradeSelection?.side === "yes"
                    ? "bg-emerald-500 text-white"
                    : "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 hover:bg-emerald-500/20"
                }`}
              >
                <span>
                  {isSell ? t("trade.sellSide", { side: OUTCOME_TERM.yes }) : OUTCOME_TERM.yes}
                </span>
                {isSell && (
                  <span
                    id={`sell-holding-yes-${outcomeIndex}`}
                    data-testid={`sell-holding-yes-${outcome.id}`}
                    className="ml-1 block text-[10px] font-normal"
                  >
                    {availabilityText(yesAvailability)}
                  </span>
                )}
              </button>
              <button
                data-testid={`buy-no-${outcome.label}`}
                aria-label={
                  isSell ? t("trade.sellSide", { side: OUTCOME_TERM.no }) : OUTCOME_TERM.no
                }
                aria-describedby={isSell ? `sell-holding-no-${outcomeIndex}` : undefined}
                disabled={disabled || (isSell && noAvailability.status !== "available")}
                onClick={() => onTradeSelect?.(noSelection)}
                className={`py-1.5 px-3 rounded-lg text-xs font-medium transition-colors ${
                  isSelected && tradeSelection?.side === "no"
                    ? "bg-red-500 text-white"
                    : "bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-500/20"
                }`}
              >
                <span>
                  {isSell ? t("trade.sellSide", { side: OUTCOME_TERM.no }) : OUTCOME_TERM.no}
                </span>
                {isSell && (
                  <span
                    id={`sell-holding-no-${outcomeIndex}`}
                    data-testid={`sell-holding-no-${outcome.id}`}
                    className="ml-1 block text-[10px] font-normal"
                  >
                    {availabilityText(noAvailability)}
                  </span>
                )}
              </button>
            </div>
          </div>
        );
      })}
    </ScrollableContainer>
  );
}

function formatMsatSubunits(value: string | number | bigint): string {
  try {
    const amount = BigInt(value);
    const sign = amount < 0n ? "-" : "";
    const absolute = amount < 0n ? -amount : amount;
    const whole = absolute / 1_000n;
    const remainder = (absolute % 1_000n).toString().padStart(3, "0");
    return `${sign}${whole.toLocaleString()}.${remainder} sats`;
  } catch {
    return "—";
  }
}

function formatFeeAmount(
  value: string | number | bigint,
  asset: TradeFeeFacts["settlementAsset"],
  divisibility: number,
  t: (key: string) => string,
): string {
  switch (asset.kind) {
    case "regular":
      return formatMsatSubunits(value);
    case "conditional": {
      const outcome = futuresSide(asset.outcomeCollection, t) ?? asset.outcomeCollection;
      return `${formatConditionalShareAmount(BigInt(value), divisibility)} ${t("trade.conditionalShares")} (${outcome})`;
    }
    default:
      throw new Error("Unsupported fee asset");
  }
}

function previewReasonKey(reason: string, isSell: boolean): string {
  if (reason === "insufficient_liquidity") {
    return isSell
      ? "trade.previewReason.sellInsufficientLiquidity"
      : "trade.previewReason.buyInsufficientLiquidity";
  }
  if (reason === "price_limit") {
    return isSell ? "trade.previewReason.sellPriceLimit" : "trade.previewReason.buyPriceLimit";
  }
  return `trade.previewReason.${reason}`;
}

function displayedSelectedTokenPrice(
  price: number | null,
  priceDenominator: number,
  isComplement: boolean,
): number | null {
  if (price === null || !isComplement) return price;
  return priceDenominator - price;
}

function TradeFeeBreakdown({
  feeFacts,
  divisibility,
  firstTradeFee = 0n,
  testIdPrefix = "trade",
  open,
  onOpenChange,
}: {
  feeFacts: TradeFeeFacts;
  divisibility: number;
  firstTradeFee?: bigint;
  testIdPrefix?: string;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const feeTotals = summarizeCtfRangeOrderFees(feeFacts).filter(
    ({ asset, amountSubunits }) => asset.kind === "regular" || amountSubunits > 0n,
  );
  const summary = feeTotals.map(({ asset, amountSubunits }) => ({
    asset,
    amountSubunits: asset.kind === "regular" ? amountSubunits + firstTradeFee : amountSubunits,
  }));
  if (firstTradeFee > 0n && !summary.some(({ asset }) => asset.kind === "regular")) {
    summary.push({ asset: { kind: "regular", unit: "msat" }, amountSubunits: firstTradeFee });
  }
  return (
    <details
      data-testid={`${testIdPrefix}-fee-breakdown`}
      className="mt-2 text-sm"
      open={open}
      onToggle={onOpenChange ? (event) => onOpenChange(event.currentTarget.open) : undefined}
    >
      <summary data-testid={`${testIdPrefix}-fee-summary`} className="cursor-pointer break-words">
        {t("trade.fees")}:{" "}
        {summary.map((fee, index) => (
          <React.Fragment key={index}>
            {index > 0 && "; "}
            <span
              title={
                fee.asset.kind === "conditional"
                  ? `${fee.asset.conditionId}: ${fee.asset.outcomeCollection}`
                  : undefined
              }
            >
              {formatFeeAmount(fee.amountSubunits, fee.asset, divisibility, t)}
            </span>
          </React.Fragment>
        ))}
      </summary>
      {feeTotals.map(({ asset, amountSubunits }, index) => (
        <div key={index} className="mt-2 flex justify-between gap-2 text-sm">
          <span className="text-slate-500 dark:text-slate-400">{t("trade.mintFee")}</span>
          <span
            data-testid={`${testIdPrefix}-mint-fee${asset.kind === "regular" ? "" : `-${asset.outcomeCollection}`}`}
            className="min-w-0 break-words text-right text-slate-600 dark:text-slate-300"
          >
            {formatFeeAmount(amountSubunits, asset, divisibility, t)}
          </span>
        </div>
      ))}
      {firstTradeFee > 0n && (
        <div className="mt-2 flex items-center justify-between gap-2">
          <span className="flex items-center gap-1.5 text-slate-500 dark:text-slate-400">
            {t("participationScore.name")}
            <ParticipationScoreHelp testId="trade-first-trade-fee-help" />
          </span>
          <span data-testid="trade-first-trade-fee">{formatMsatSubunits(firstTradeFee)}</span>
        </div>
      )}
    </details>
  );
}

function discoveryMessage(
  capacity: UseFokOrderCapacityPreviewResult | null,
  isSell: boolean,
): string | null {
  switch (capacity?.status) {
    case undefined:
    case "idle":
      return null;
    case "loading":
      return "trade.previewLoading";
    case "error":
      return "trade.previewUnavailable";
    case "ready":
      switch (capacity.response?.status) {
        case undefined:
          return null;
        case "market_unavailable":
        case "temporarily_unavailable":
          return "trade.previewUnavailable";
        case "ready":
          return capacity.response.maxFaceAmountSubunits === 0 &&
            capacity.response.referencePrice === null
            ? isSell
              ? "trade.noEligibleBuyPrice"
              : "trade.noEligibleSellPrice"
            : null;
      }
  }
}

function FokOrderPreviewSection({
  preview,
  capacityPreview,
  divisibility,
  baseAsset,
  feeFacts,
  participationScore,
  feeConsentCurrent,
  feeCheckFailed,
  deliveredFaceAmountSubunits,
  suppressFundingHint,
  isSell,
  isComplement,
  fullPayoutIndex = null,
  refusal = null,
}: {
  refusal?: string | null;
  preview: FokOrderPreviewState | null;
  capacityPreview: UseFokOrderCapacityPreviewResult | null;
  divisibility: number;
  baseAsset: MarketBaseAsset;
  feeFacts: TradeFeeFacts | null | undefined;
  participationScore: ParticipationScoreOrderCost | null;
  feeConsentCurrent: boolean;
  feeCheckFailed: boolean;
  deliveredFaceAmountSubunits: number;
  suppressFundingHint: boolean;
  isSell: boolean;
  isComplement: boolean;
  /** Numeric market: the index at which the selected side pays the complete share. */
  fullPayoutIndex?: string | null;
}) {
  const { t } = useTranslation();
  const [feesOpen, setFeesOpen] = useState(false);
  const firstTradeFee = BigInt(participationScore?.purchaseScore ?? 0) * 1_000n;
  if (preview == null || preview.status === "idle") {
    const message = discoveryMessage(capacityPreview, isSell);
    return message === null ? null : (
      <div
        data-testid="fok-preview-capacity-status"
        className="mb-4 text-sm text-slate-500 dark:text-slate-400"
      >
        {t(message)}
      </div>
    );
  }
  if (preview.status === "loading") {
    return (
      <div
        data-testid="fok-preview-loading"
        className="rounded-xl bg-slate-50 p-4 text-sm text-slate-500 dark:bg-slate-900 dark:text-slate-400"
      >
        {t("trade.previewLoading")}
      </div>
    );
  }
  if (preview.status === "error") {
    return (
      <div
        data-testid="fok-preview-error"
        className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
      >
        <p>{preview.error ?? t("trade.previewUnavailable")}</p>
        {preview.retryAfterSeconds != null && (
          <p className="mt-1">
            {t("trade.previewRetryAfter", { count: preview.retryAfterSeconds })}
          </p>
        )}
        <button
          type="button"
          data-testid="fok-preview-retry"
          className="mt-3 rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 focus:outline-none focus:ring-2 focus:ring-rose-500 dark:border-rose-700 dark:text-rose-300 dark:hover:bg-rose-900/40"
          onClick={preview.refresh}
        >
          {t("trade.previewRetry")}
        </button>
      </div>
    );
  }

  const response = preview.response;
  if (response == null) return null;
  const capacityResponse = capacityPreview?.status === "ready" ? capacityPreview.response : null;
  const priceLimitFacts =
    response.reason === "price_limit" &&
    response.previewRevision !== null &&
    capacityResponse?.status === "ready" &&
    capacityResponse.previewRevision === response.previewRevision &&
    capacityResponse.referencePrice !== null &&
    capacityResponse.effectiveLimitPrice !== null
      ? {
          referencePrice: capacityResponse.referencePrice,
          effectiveLimitPrice: capacityResponse.effectiveLimitPrice,
          priceDenominator:
            capacityResponse.priceDenominator ?? response.priceDenominator ?? divisibility,
        }
      : null;
  if (!response.fullFillAvailable) {
    const hintShares = fokMinimumHintShares(
      {
        faceAmountSubunits: deliveredFaceAmountSubunits,
        price: discoveryLimitPrice(isSell ? "Sell" : "Buy", divisibility),
      },
      response,
      response.priceDenominator === divisibility ? capacityResponse : null,
    );
    return (
      <div
        data-testid="fok-preview-nonfillable"
        className="mb-4 rounded-xl border border-amber-200 bg-amber-50 p-4 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
      >
        <p>
          {refusal ??
            (hintShares !== null
              ? t("trade.previewReason.belowMinimum")
              : t(previewReasonKey(response.reason, isSell), {
                  defaultValue: t("trade.previewNotFillable"),
                }))}
        </p>
        <p className="mt-2 text-xs">{t("trade.previewSnapshot")}</p>
        {priceLimitFacts !== null && (
          <div data-testid="fok-preview-price-limit-details" className="mt-2 space-y-1">
            <p data-testid="fok-preview-current-executable-price">
              {t("trade.previewCurrentExecutablePrice", {
                price: formatPricePercentage(
                  priceLimitFacts.referencePrice,
                  priceLimitFacts.priceDenominator,
                ),
              })}
            </p>
            <p data-testid="fok-preview-selected-price-limit">
              {t(isSell ? "trade.minimumSellPrice" : "trade.maximumBuyPrice")}:{" "}
              {formatPricePercentage(
                priceLimitFacts.effectiveLimitPrice,
                priceLimitFacts.priceDenominator,
              )}
            </p>
          </div>
        )}
        {!suppressFundingHint &&
          hintShares === null &&
          response.reason === "insufficient_liquidity" &&
          response.subsidyMayHelp === true && (
            <p data-testid="fok-preview-subsidy" className="mt-2">
              {t("trade.previewSubsidyMayHelp")}
            </p>
          )}
        <button
          type="button"
          data-testid="fok-preview-response-retry"
          className="mt-3 underline"
          onClick={preview.refresh}
        >
          {t("trade.refreshQuote")}
        </button>
      </div>
    );
  }

  const previewDenominator = response.priceDenominator ?? divisibility;
  const projectedSelectedTokenPrice = displayedSelectedTokenPrice(
    response.projectedFinalPrice,
    previewDenominator,
    isComplement,
  );
  const cashFees = feeFacts == null ? null : regularCtfRangeOrderFeeTotal(feeFacts) + firstTradeFee;
  const quotePayment = response.quotePaymentSubunits;
  const buyTotal =
    !isSell && quotePayment != null && cashFees != null ? BigInt(quotePayment) + cashFees : null;
  const sellNetProceeds =
    isSell && quotePayment != null && cashFees != null ? BigInt(quotePayment) - cashFees : null;
  const winningPayout =
    !isSell &&
    Number.isSafeInteger(deliveredFaceAmountSubunits) &&
    deliveredFaceAmountSubunits > 0 &&
    deliveredFaceAmountSubunits % divisibility === 0
      ? conditionalShareWinningPayoutSubunits({
          deliveredFaceAmountSubunits,
          baseAsset,
          divisibility,
        })
      : null;

  return (
    <div
      data-testid="fok-preview-ready"
      data-worst-price-numerator={response.worstPrice ?? undefined}
      className="rounded-xl bg-slate-50 p-4 space-y-2 mb-4 dark:bg-slate-900"
    >
      {fullPayoutIndex !== null && response.worstPrice !== null && (
        <div className="flex justify-between text-sm">
          <span className="text-slate-500 dark:text-slate-400">{t("trade.pricePerShare")}</span>
          <span data-testid="trade-share-price">{formatMsatSubunits(response.worstPrice)}</span>
        </div>
      )}
      {fullPayoutIndex === null && (
        <div className="flex justify-between text-sm">
          <span className="text-slate-500 dark:text-slate-400">{t("trade.newProbability")}</span>
          <span
            data-testid="trade-projected-final-price"
            className="font-medium text-slate-600 dark:text-slate-300"
          >
            {projectedSelectedTokenPrice == null
              ? "—"
              : formatPricePercentage(projectedSelectedTokenPrice, previewDenominator)}
          </span>
        </div>
      )}
      {winningPayout != null && (
        <div className="flex justify-between gap-2 text-sm">
          <span>
            {fullPayoutIndex === null
              ? t("trade.payoutIfYouWin")
              : t("trade.payoutAtIndex", { index: fullPayoutIndex })}
          </span>
          <span data-testid="trade-winning-payout">{formatMsatSubunits(winningPayout)}</span>
        </div>
      )}
      <div className="border-t border-slate-200 pt-2 dark:border-slate-700">
        <div className="flex justify-between gap-2 font-medium">
          <span className="text-slate-700 dark:text-slate-300">
            {isSell ? t("trade.minimumQuoteProceeds") : t("trade.maximumQuotePayment")}
          </span>
          <span
            data-testid="trade-quote-payment"
            data-quote-payment-subunits={response.quotePaymentSubunits ?? undefined}
            className={`shrink-0 whitespace-nowrap ${buyTotal != null ? "text-slate-900 dark:text-white" : "font-bold text-blue-600 dark:text-blue-400"}`}
          >
            {response.quotePaymentSubunits == null
              ? "—"
              : formatMsatSubunits(String(response.quotePaymentSubunits))}
          </span>
        </div>
        <button
          type="button"
          data-testid="fok-preview-refresh"
          onClick={preview.refresh}
          className="mt-2 text-sm text-blue-600 underline dark:text-blue-400"
        >
          {t("trade.refreshQuote")}
        </button>
        {feeFacts != null ? (
          <>
            <TradeFeeBreakdown
              feeFacts={feeFacts}
              divisibility={divisibility}
              firstTradeFee={firstTradeFee}
              open={feesOpen}
              onOpenChange={setFeesOpen}
            />
            {buyTotal != null && (
              <div className="mt-2 flex justify-between gap-2 font-medium">
                <span className="text-slate-700 dark:text-slate-300">
                  {t("trade.totalWithFee")}
                </span>
                <span
                  data-testid="trade-grand-total"
                  className="shrink-0 whitespace-nowrap font-bold text-blue-600 dark:text-blue-400"
                >
                  {formatMsatSubunits(buyTotal)}
                </span>
              </div>
            )}
            {sellNetProceeds != null && (
              <div className="mt-2 flex justify-between gap-2 font-medium">
                <span className="text-slate-700 dark:text-slate-300">{t("trade.netProceeds")}</span>
                <span
                  data-testid="trade-net-proceeds"
                  className="shrink-0 whitespace-nowrap font-bold text-blue-600 dark:text-blue-400"
                >
                  {formatMsatSubunits(sellNetProceeds)}
                </span>
              </div>
            )}
            {!feeConsentCurrent && (
              <p
                data-testid="trade-fee-consent-required"
                className="pt-2 text-xs text-amber-700 dark:text-amber-300"
              >
                {t("trade.feeConsentRequired")}
              </p>
            )}
          </>
        ) : !feeCheckFailed ? (
          <p
            data-testid="trade-fees-loading"
            className="pt-2 text-xs text-slate-500 dark:text-slate-400"
          >
            {t("trade.feesLoading")}
          </p>
        ) : null}
      </div>
    </div>
  );
}

export function TradingPanel({
  market,
  tradeSelection,
  tradeAmount,
  tradeComment: controlledTradeComment,
  onTradeCommentChange,
  tradePreview,
  tradeRefusal = null,
  tradeFeeFacts,
  attemptedTradeFeeFacts,
  participationScore = null,
  feeConsentCurrent = false,
  tradeSide,
  tradeCapacityPreview = null,
  isFullyEmptyBook = false,
  tradeRecovery,
  suppressFundingHint = false,
  onTradeSelect,
  onTradeClear,
  onAmountChange,
  onTradeConfirm,
  sellHoldings,
  tradeSubmitStatus,
  onTradeSubmitStatusDismiss,
  tradeFeasibility,
  onTradeFeasibilityRetry,
  isTradeSubmitting = false,
  quoteRefreshWait = null,
  onCancelQuoteRefresh,
  onTradeSideChange,
  tradeTab: controlledTradeTab,
  onTradeTabChange,
  walletReady = true,
  signerConnecting,
  onWalletRequired,
  onTopUpRequired,
  onFundingCredited,
  onTradeMarketRefresh,
  disabled = false,
}: TradingPanelProps) {
  const { t } = useTranslation();
  const otherMintSelected = useOtherMintSelected();
  const [localTradeComment, setLocalTradeComment] = useState("");
  const tradeComment = controlledTradeComment ?? localTradeComment;
  const commentFieldId = useId();
  const commentErrorId = useId();
  const noteStatusId = useId();
  const [showNoteStatus, setShowNoteStatus] = useState(false);
  const tradeNotesEnabled = useSettingsStore((s) => s.tradeNotesEnabled);
  const noteStatus = t(tradeNotesEnabled ? "trade.publicNotesOn" : "trade.publicNotesOff");
  // The order carries the trimmed comment, so the limit applies to the trimmed text.
  const submittedCommentLength = tradeComment.trim().length;
  const commentTooLong = submittedCommentLength > TRADE_COMMENT_MAX_LENGTH;
  const [localActiveTab, setLocalActiveTab] = useState<TradingTab>(tradeSide);
  const activeTab = controlledTradeTab ?? localActiveTab;
  const activeTradeSide: TradeSide = activeTab === "Sell" ? "Sell" : "Buy";
  const isSell = activeTradeSide === "Sell";
  const baseAsset = normalizeMarketBaseAsset(market.baseAsset);
  const unitLabel = marketUnitLabel(baseAsset);
  const validDivisibility = parseMarketDivisibility(market.divisibility);
  const divisibility = validDivisibility ?? 0;
  // The bound at which the selected side pays the complete share, then the other bound.
  const numericBounds =
    market.type === "numeric" && (tradeSelection?.side === "hi" || tradeSelection?.side === "lo")
      ? (tradeSelection.side === "hi"
          ? [market.hiBound, market.loBound]
          : [market.loBound, market.hiBound]
        ).map((bound) => formatIndexValue(bound, market))
      : null;
  const wholeShareLabel = divisibility > 0 ? formatShareFace(baseAsset, divisibility) : "";
  const shareCountLabel = (shares: number) =>
    t("trade.shareCount", {
      count: shares,
      formattedCount: shares.toLocaleString(),
    });
  const [tradeAmountText, setTradeAmountText] = useState(
    tradeAmount > 0 ? String(tradeAmount) : "",
  );
  const [isTradeAmountFocused, setIsTradeAmountFocused] = useState(false);
  // One status read keeps the status row and the Sell availability consistent.
  const recoveryStatus = useWalletRecoveryStatus();
  const recoveryDisplay = walletRecoveryDisplay({
    status: recoveryStatus,
    profileExpected: useWalletProfileExpected(),
  });
  // After limited coverage, zero held shares are not final either (ADR-039).
  const positionsRestoring = walletRecoveryZeroUnknown(recoveryStatus, recoveryDisplay);
  const selectedSellAvailability =
    isSell && tradeSelection !== null
      ? sellOutcomeAvailability(market, sellHoldings, tradeSelection, positionsRestoring)
      : null;
  const userHoldingShares =
    selectedSellAvailability?.status === "available" || selectedSellAvailability?.status === "zero"
      ? selectedSellAvailability.ownedShares
      : null;
  const sellShareLimit =
    selectedSellAvailability?.status === "available" ? selectedSellAvailability.shares : null;
  const selectedSellAmountUnavailable =
    isSell &&
    tradeSelection !== null &&
    (selectedSellAvailability?.status !== "available" ||
      sellShareLimit === null ||
      (tradeAmount > 0 && tradeAmount > sellShareLimit));
  const selectedSellStatusMessage = (() => {
    if (!isSell || selectedSellAvailability === null) return null;
    if (
      selectedSellAvailability.status === "available" &&
      tradeAmount > 0 &&
      sellShareLimit !== null &&
      tradeAmount > sellShareLimit
    ) {
      return t("trade.sellHoldingsInsufficient");
    }
    if (selectedSellAvailability.status === "available") return null;
    const message = sellAvailabilityMessage(selectedSellAvailability);
    return message === null ? null : t(message.key, message.options);
  })();
  const tradingDisabled = disabled;
  const previewResponse = tradePreview?.response ?? null;
  const selectedTokenIsComplement =
    tradeSelection !== null &&
    resolveOutcomeSets(market, tradeSelection)?.tokenSide === "Complement";
  const previewIsFillable =
    tradePreview?.status === "ready" &&
    previewResponse?.fullFillAvailable === true &&
    feeConsentCurrent;
  const previewNeedsAttention = !!tradeSelection && tradeAmount > 0 && !previewIsFillable;
  const backingBlocked = walletReady && tradeFeasibility?.canBack === false;
  const backingBlockReason = tradeFeasibility?.reason ?? (isSell ? "outcome-tokens" : "funds");
  const backingBlockMessage = t(tradeFeasibilityMessageKey(backingBlockReason));
  const buyNeedsTopUp = backingBlocked && backingBlockReason === "funds";

  useEffect(() => {
    if (controlledTradeTab == null) {
      setLocalActiveTab((current) => (current === "Liquidity" ? current : tradeSide));
    }
  }, [controlledTradeTab, tradeSide]);

  const selectTradeTab = (side: TradeSide) => {
    setLocalActiveTab(side);
    onTradeTabChange?.(side);
    onTradeSideChange?.(side);
  };

  const selectLiquidityTab = () => {
    setLocalActiveTab("Liquidity");
    onTradeTabChange?.("Liquidity");
  };

  const outcomeCount =
    market.type === "categorical"
      ? market.outcomes.length
      : market.type === "yesno"
        ? (market.outcomes?.length ?? market.registeredPrimitiveOutcomeIds?.length ?? 2)
        : (market.registeredPrimitiveOutcomeIds?.length ?? 2);

  useEffect(() => {
    if (!isTradeAmountFocused) {
      setTradeAmountText(tradeAmount > 0 ? String(tradeAmount) : "");
    }
  }, [tradeAmount, isTradeAmountFocused]);

  const handleShareAmountBlur = () => {
    const trimmed = tradeAmountText.trim();
    if (trimmed === "") {
      onAmountChange?.(0);
      setTradeAmountText("");
      return;
    }

    const parsed = Number(trimmed);
    if (!Number.isFinite(parsed) || parsed <= 0) {
      onAmountChange?.(0);
      setTradeAmountText("");
      return;
    }

    const rounded = Math.max(1, Math.round(parsed));
    onAmountChange?.(rounded);
    setTradeAmountText(String(rounded));
  };

  // Build confirm button text
  const getConfirmText = () => {
    const sideLabel =
      tradeSelection?.side === "hi"
        ? t("trade.long")
        : tradeSelection?.side === "lo"
          ? t("trade.short")
          : (tradeSelection?.side.toUpperCase() ?? "");
    const amountLabel = shareCountLabel(tradeAmount);
    if (isTradeSubmitting) return t("trade.submittingOrder");
    if (signerConnecting) return t("settings.nostrConnecting");
    if (!walletReady) return t("wallet.startTrading");
    if (!tradeAmount || tradeAmount <= 0) return t("trade.enterAmount");
    if (isSell && selectedSellAvailability?.status === "restoring") {
      // An unavailable recovery does not run, so its holdings are unavailable.
      // A running recovery, or one with limited coverage, keeps the disabled
      // button with its action label.
      return recoveryDisplay.state === "unavailable"
        ? t("trade.sellHoldingsUnavailable")
        : t("trade.confirmSell", { side: sideLabel, amount: amountLabel });
    }
    if (isSell && selectedSellAmountUnavailable) {
      return selectedSellStatusMessage ?? t("trade.sellHoldingsUnavailable");
    }
    if (buyNeedsTopUp) return t("trade.topUpWalletUnit", { unit: unitLabel });
    if (backingBlocked) return backingBlockMessage;
    // The preview box states the refusal. The disabled button keeps its action label.
    const previewRefused = previewNeedsAttention && previewResponse?.fullFillAvailable === false;
    if (
      tradePreview?.status === "ready" &&
      previewResponse?.fullFillAvailable &&
      !feeConsentCurrent
    ) {
      return t("trade.feesLoading");
    }
    if (market.type === "numeric" && market.index === null) return t("trade.priceUnavailable");
    if (previewNeedsAttention && !buyNeedsTopUp && !previewRefused)
      return t("trade.previewLoading");

    if (isSell) return t("trade.confirmSell", { side: sideLabel, amount: amountLabel });
    return t("trade.confirmBuy", { side: sideLabel, amount: amountLabel });
  };

  if (otherMintSelected && !tradingDisabled) {
    return (
      <div
        data-trading-panel
        className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-5"
      >
        <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
          {t("trade.title")}
        </h3>
        <MintSwitchNotice />
      </div>
    );
  }

  return (
    <div
      data-trading-panel
      className="bg-white dark:bg-slate-800 rounded-2xl border border-slate-200 dark:border-slate-700 p-5"
    >
      <div className="mb-4 flex items-baseline justify-between gap-3">
        <h3 className="text-lg font-semibold text-slate-900 dark:text-white">{t("trade.title")}</h3>
        {market.type === "numeric" && market.index !== null && (
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t("market.index")}{" "}
            <span className="font-semibold text-slate-900 dark:text-white">
              {formatIndexValue(market.index, market)}
            </span>
          </p>
        )}
      </div>

      {!tradingDisabled && (
        <div
          role="tablist"
          aria-label={t("trade.title")}
          className={`mb-4 grid ${market.type === "numeric" ? "grid-cols-2" : "grid-cols-3"}`}
        >
          {(["Buy", "Sell"] as const).map((side) => (
            <button
              key={side}
              type="button"
              role="tab"
              aria-selected={activeTab === side}
              data-testid={`trade-tab-${side.toLowerCase()}`}
              onClick={() => selectTradeTab(side)}
              className={`py-2.5 text-sm font-semibold transition-colors border-b-2 ${
                activeTab === side
                  ? "text-slate-900 dark:text-white border-slate-900 dark:border-white"
                  : "text-slate-500 dark:text-slate-400 border-transparent hover:text-slate-700 dark:hover:text-slate-300"
              }`}
            >
              {t(`trade.${side.toLowerCase()}`)}
            </button>
          ))}
          {market.type !== "numeric" && (
            <button
              type="button"
              role="tab"
              aria-selected={activeTab === "Liquidity"}
              data-testid="trade-tab-liquidity"
              onClick={selectLiquidityTab}
              className={`py-2.5 text-sm font-semibold transition-colors border-b-2 ${
                activeTab === "Liquidity"
                  ? "text-slate-900 dark:text-white border-slate-900 dark:border-white"
                  : "text-slate-500 dark:text-slate-400 border-transparent hover:text-slate-700 dark:hover:text-slate-300"
              }`}
            >
              {t("market.liquidity")}
            </button>
          )}
        </div>
      )}

      {activeTab !== "Liquidity" && tradeRecovery && tradeRecovery.stages.length > 0 && (
        <div
          role="status"
          data-testid="trade-recovery-status"
          className="mb-4 text-sm text-slate-600 dark:text-slate-300"
        >
          {tradeRecovery.stages.map((stage) => (
            <p key={stage}>{t(`trade.recovery.${stage}`)}</p>
          ))}
        </div>
      )}

      {tradingDisabled ? (
        <div data-testid="closed-trade-liquidity" className="space-y-3 py-4">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t("market.closedBannerDescription")}
          </p>
        </div>
      ) : activeTab === "Liquidity" ? (
        validDivisibility != null ? (
          <DepositStep
            conditionId={market.id}
            defaultAmountSats={0}
            outcomeCount={outcomeCount}
            baseAsset={baseAsset}
            divisibility={validDivisibility}
            presentation="detail"
            onRequireWallet={walletReady ? undefined : () => onWalletRequired?.()}
            onCredited={onFundingCredited}
          />
        ) : (
          <div data-testid="empty-trade-liquidity" className="space-y-3 py-4">
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {t("trade.emptyBookDescription")}
            </p>
          </div>
        )
      ) : isFullyEmptyBook && !tradeSelection ? (
        <div data-testid="empty-trade-liquidity" className="space-y-3 py-4">
          <p className="text-sm text-slate-500 dark:text-slate-400">
            {t("trade.emptyBookSnapshot")}
          </p>
          <button
            type="button"
            data-testid="empty-book-refresh"
            onClick={onTradeMarketRefresh ?? tradePreview?.refresh ?? tradeCapacityPreview?.refresh}
            className="text-sm text-blue-600 underline dark:text-blue-400"
          >
            {t("trade.refreshMarket")}
          </button>
        </div>
      ) : (
        <>
          {activeTradeSide === "Sell" && (
            <WalletRecoveryStatusRow className="mb-3" display={recoveryDisplay} />
          )}
          {/* Outcomes based on market type */}
          {market.type === "yesno" && (
            <YesNoOutcomes
              market={market}
              tradeSelection={tradeSelection}
              tradeSide={activeTradeSide}
              sellHoldings={sellHoldings}
              positionsRestoring={positionsRestoring}
              onTradeSelect={onTradeSelect}
              disabled={tradingDisabled}
            />
          )}
          {market.type === "numeric" && (
            <NumericOutcomes
              market={market}
              tradeSelection={tradeSelection}
              tradeSide={activeTradeSide}
              sellHoldings={sellHoldings}
              positionsRestoring={positionsRestoring}
              onTradeSelect={onTradeSelect}
              disabled={tradingDisabled}
            />
          )}
          {market.type === "categorical" && (
            <CategoricalOutcomes
              market={market}
              tradeSelection={tradeSelection}
              tradeSide={activeTradeSide}
              sellHoldings={sellHoldings}
              positionsRestoring={positionsRestoring}
              onTradeSelect={onTradeSelect}
              disabled={tradingDisabled}
            />
          )}
        </>
      )}

      {/* Trade Form (shown when outcome selected) */}
      {!tradingDisabled && activeTab !== "Liquidity" && tradeSelection && (
        <div className="mt-5 pt-5 border-t border-slate-200 dark:border-slate-700">
          <div className="flex items-center justify-between mb-1">
            <span className="text-sm font-medium text-slate-600 dark:text-slate-400">
              {t("trade.shares")}
            </span>
            <button
              onClick={onTradeClear}
              aria-label={t("common.cancel")}
              disabled={tradingDisabled}
              className="p-1 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-400 hover:text-slate-600 dark:hover:text-slate-300"
            >
              <X className="w-4 h-4" />
            </button>
          </div>

          {/* Sell-side balance shows outcome shares held. Buy-side wallet
              balance is intentionally omitted from this panel. */}
          {isSell && userHoldingShares != null && userHoldingShares !== sellShareLimit && (
            <p className="text-xs text-slate-400 dark:text-slate-500 mb-2">
              {t("trade.balanceShares", { count: userHoldingShares.toLocaleString() })}
            </p>
          )}
          {isSell && selectedSellStatusMessage !== null && (
            <p
              role="status"
              data-testid="sell-holding-status"
              className={`mb-2 text-xs ${
                selectedSellAmountUnavailable
                  ? "text-amber-700 dark:text-amber-300"
                  : "text-slate-500 dark:text-slate-400"
              }`}
            >
              {selectedSellStatusMessage}
            </p>
          )}
          <p className="text-xs text-slate-400 dark:text-slate-500 mb-2">
            {numericBounds === null
              ? t("trade.wholeShareValue", { amount: wholeShareLabel })
              : t("trade.numericShareValue", {
                  amount: wholeShareLabel,
                  full: numericBounds[0],
                  zero: numericBounds[1],
                })}
          </p>

          {/* Shares Input — one displayed share maps to a market-divisibility
              conditional-token face lot at the protocol boundary. No ₿ prefix:
              this is a share count, not a sats amount. */}
          <div className="relative mb-3">
            <input
              data-testid="trade-amount-input"
              aria-label={t("trade.shares")}
              type="number"
              disabled={tradingDisabled}
              value={tradeAmountText}
              onChange={(e) => {
                const next = e.target.value;
                setTradeAmountText(next);
                const parsed = Number(next);
                if (Number.isFinite(parsed) && parsed > 0) {
                  onAmountChange?.(Math.max(1, Math.round(parsed)));
                } else if (next.trim() === "") {
                  onAmountChange?.(0);
                }
              }}
              onFocus={() => setIsTradeAmountFocused(true)}
              onBlur={() => {
                setIsTradeAmountFocused(false);
                handleShareAmountBlur();
              }}
              step={1}
              min={1}
              placeholder="1"
              className="w-full pl-4 pr-4 py-3 rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-900 text-slate-900 dark:text-white font-mono text-lg focus:outline-none focus:ring-2 focus:ring-blue-500"
            />
          </div>

          {/* Quick Amount / Percentage Buttons */}
          <div className="flex gap-2 mb-4">
            {isSell
              ? QUICK_SELL_PERCENTAGES.map((pct) => {
                  const calculatedAmount =
                    sellShareLimit === null ? 0 : Math.floor((sellShareLimit * pct) / 100);
                  return (
                    <button
                      key={pct}
                      data-testid={`trade-sell-percentage-${pct}`}
                      disabled={
                        tradingDisabled || sellShareLimit === null || calculatedAmount === 0
                      }
                      onClick={() => onAmountChange?.(calculatedAmount)}
                      className={`flex-1 py-2 rounded-lg text-xs font-medium transition-colors ${
                        tradeAmount === calculatedAmount && calculatedAmount > 0
                          ? "bg-blue-500 text-white"
                          : "bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600"
                      }`}
                    >
                      {pct}%
                    </button>
                  );
                })
              : (market.type === "numeric" ? NUMERIC_SHARE_PRESETS : QUICK_SHARE_PRESETS).map(
                  (shares) => (
                    <button
                      key={shares}
                      disabled={tradingDisabled}
                      onClick={() => onAmountChange?.(Math.round(tradeAmount || 0) + shares)}
                      className="flex-1 py-2 rounded-lg text-xs font-medium transition-colors bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600"
                    >
                      +{shares}
                    </button>
                  ),
                )}
          </div>

          {/* The engine preview is authoritative for both market and limit FOK. */}
          {tradeAmount > 0 && (
            <FokOrderPreviewSection
              key={JSON.stringify([
                market.id,
                activeTradeSide,
                tradeSelection?.outcomeId,
                tradeSelection?.side,
              ])}
              preview={tradePreview}
              capacityPreview={tradeCapacityPreview}
              divisibility={divisibility}
              baseAsset={baseAsset}
              deliveredFaceAmountSubunits={tradeAmount * divisibility}
              feeFacts={tradeFeeFacts}
              participationScore={participationScore}
              feeConsentCurrent={feeConsentCurrent}
              // The cost check needs the Nostr signer. Without it no check runs, and the
              // "Start trading" action sets up the identity first.
              feeCheckFailed={!walletReady || tradeFeasibility?.canBack === false}
              suppressFundingHint={suppressFundingHint || isTradeSubmitting}
              isSell={isSell}
              isComplement={selectedTokenIsComplement}
              fullPayoutIndex={numericBounds?.[0] ?? null}
              refusal={tradeRefusal}
            />
          )}

          {quoteRefreshWait && (
            <div
              role="status"
              data-testid="trade-quotes-refreshing"
              className="mb-4 rounded-lg border border-slate-200 px-3 py-2 text-sm dark:border-slate-700"
            >
              <p>
                {t(
                  quoteRefreshWait === "waiting"
                    ? "trade.waitingForQuotes"
                    : "trade.stoppingQuoteWait",
                )}
              </p>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {t("trade.quoteWaitRecovery")}
              </p>
              {onCancelQuoteRefresh && (
                <button
                  type="button"
                  className="mt-2 underline disabled:opacity-50"
                  disabled={quoteRefreshWait === "stopping"}
                  onClick={onCancelQuoteRefresh}
                >
                  {t("trade.stopWaiting")}
                </button>
              )}
            </div>
          )}

          {tradeSubmitStatus && (
            <div
              role="status"
              data-testid="trade-submit-status"
              className={`mb-4 rounded-lg border px-3 py-2 text-sm ${
                tradeSubmitStatus.kind === "success"
                  ? "border-emerald-200 bg-emerald-50 text-emerald-700 dark:border-emerald-800 dark:bg-emerald-950/30 dark:text-emerald-300"
                  : tradeSubmitStatus.kind === "error"
                    ? "border-rose-200 bg-rose-50 text-rose-700 dark:border-rose-800 dark:bg-rose-950/30 dark:text-rose-300"
                    : "border-amber-200 bg-amber-50 text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
              }`}
            >
              <div className="flex items-start gap-2">
                <span className="min-w-0 flex-1">{tradeSubmitStatus.message}</span>
                {tradeSubmitStatus.participationScoreHelp === true && <ParticipationScoreHelp />}
                {tradeSubmitStatus.onRetry && (
                  <button
                    type="button"
                    onClick={tradeSubmitStatus.onRetry}
                    className="shrink-0 text-sm underline"
                  >
                    {t("walletRecovery.retry")}
                  </button>
                )}
                {onTradeSubmitStatusDismiss && (
                  <button
                    type="button"
                    onClick={onTradeSubmitStatusDismiss}
                    aria-label={t("common.close")}
                    className="rounded p-0.5 hover:bg-black/5 dark:hover:bg-white/10"
                  >
                    <X className="h-4 w-4" aria-hidden="true" />
                  </button>
                )}
              </div>
              {attemptedTradeFeeFacts != null && (
                <div data-testid="trade-attempt-fees">
                  <p className="mt-2 text-xs">{t("trade.attemptFeeNotice")}</p>
                  <TradeFeeBreakdown
                    feeFacts={attemptedTradeFeeFacts}
                    divisibility={divisibility}
                    testIdPrefix="trade-attempt"
                  />
                </div>
              )}
            </div>
          )}

          {backingBlocked && (
            <div
              role="status"
              data-testid="trade-feasibility-status"
              className="mb-4 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-sm text-amber-800 dark:border-amber-800 dark:bg-amber-950/30 dark:text-amber-300"
            >
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                <span>{backingBlockMessage}</span>
                {backingBlockReason === "unavailable" && onTradeFeasibilityRetry && (
                  <button type="button" onClick={onTradeFeasibilityRetry}>
                    {t("common.retry")}
                  </button>
                )}
              </div>
            </div>
          )}

          {/* Optional Comment with Trade. An order on a numeric market carries none. */}
          {market.type !== "numeric" && (
            <div className="mb-4">
              <div className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-slate-500 dark:text-slate-400">
                <label htmlFor={commentFieldId}>{t("trade.comment")}</label>
                <button
                  type="button"
                  id={noteStatusId}
                  aria-label={noteStatus}
                  title={noteStatus}
                  aria-expanded={showNoteStatus}
                  onClick={() => setShowNoteStatus((shown) => !shown)}
                  onBlur={() => setShowNoteStatus(false)}
                  onKeyDown={(event) => {
                    if (event.key === "Escape") setShowNoteStatus(false);
                  }}
                  className="-my-1.5 inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full"
                >
                  {tradeNotesEnabled ? (
                    <Globe size={14} className="text-blue-600 dark:text-blue-400" />
                  ) : (
                    <GlobeOff size={14} />
                  )}
                </button>
                {showNoteStatus && <span>{noteStatus}</span>}
              </div>
              <textarea
                id={commentFieldId}
                value={tradeComment}
                disabled={tradingDisabled}
                onChange={(e) => {
                  const comment = e.target.value;
                  if (controlledTradeComment === undefined) setLocalTradeComment(comment);
                  onTradeCommentChange?.(comment);
                }}
                placeholder={t("trade.commentPlaceholder")}
                rows={2}
                aria-invalid={commentTooLong ? "true" : "false"}
                aria-describedby={commentTooLong ? commentErrorId : noteStatusId}
                className={`w-full bg-slate-50 dark:bg-slate-900 border rounded-lg px-3 py-2 text-sm text-slate-900 dark:text-white placeholder:text-slate-400 dark:placeholder:text-slate-500 focus:outline-none focus:ring-2 focus:ring-blue-500 resize-none ${
                  commentTooLong ? "border-red-400" : "border-slate-200 dark:border-slate-700"
                }`}
              />
              {commentTooLong && (
                <p
                  id={commentErrorId}
                  role="alert"
                  data-testid="trade-comment-error"
                  className="mt-1 text-xs text-red-500 dark:text-red-400"
                >
                  {t("trade.commentTooLong", {
                    limit: TRADE_COMMENT_MAX_LENGTH,
                    length: submittedCommentLength,
                  })}
                </p>
              )}
            </div>
          )}

          {/* The desktop column scrolls in a short window, so the button stays in view. */}
          <div className="lg:sticky lg:bottom-0 lg:-mx-5 lg:-mb-5 lg:rounded-b-2xl lg:bg-white lg:px-5 lg:pb-5 lg:pt-3 lg:dark:bg-slate-800">
            <button
              data-testid="trade-confirm"
              onClick={() => {
                if (tradingDisabled || commentTooLong) return;
                if (!walletReady) {
                  onWalletRequired?.(tradeComment.trim() || undefined);
                  return;
                }
                if (buyNeedsTopUp) {
                  const comment = tradeComment.trim();
                  onTopUpRequired?.(comment || undefined);
                  return;
                }
                const comment = tradeComment.trim();
                onTradeConfirm?.(comment || undefined);
              }}
              disabled={
                isTradeSubmitting ||
                signerConnecting ||
                tradingDisabled ||
                commentTooLong ||
                selectedSellAmountUnavailable ||
                (buyNeedsTopUp ? !onTopUpRequired : backingBlocked) ||
                (walletReady && !buyNeedsTopUp && previewNeedsAttention) ||
                (walletReady && (!tradeAmount || tradeAmount <= 0))
              }
              title={backingBlocked && !buyNeedsTopUp ? backingBlockMessage : undefined}
              className={`w-full py-3 rounded-xl font-semibold transition-colors disabled:cursor-not-allowed ${
                !walletReady
                  ? "bg-[#f7931a] hover:bg-[#e8850f] text-white"
                  : "bg-blue-600 hover:bg-blue-700 disabled:bg-slate-300 dark:disabled:bg-slate-700 text-white"
              }`}
            >
              <span className="inline-flex items-center justify-center gap-2">
                {isTradeSubmitting && <Loader2 className="h-4 w-4 animate-spin" />}
                {getConfirmText()}
              </span>
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
