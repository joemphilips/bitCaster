import type { MarketTradeRecoveryDisplay } from "@/hooks/useMarketTradeRecovery";
import React, { useState, useRef, useEffect, useId } from "react";
import { useMediaQuery } from "@/hooks/useMediaQuery";
import { useOtherMintSelected } from "@/hooks/useOtherMintSelected";
import { MintSwitchNotice } from "@/components/shared/MintSwitchNotice";
import { useSettingsStore } from "@/stores/settings";
import {
  Globe,
  GlobeOff,
  X,
  ArrowUpDown,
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
import { FUTURES_SIDE_TERM, OUTCOME_TERM } from "@/lib/outcomeTerms";
import { TRADE_COMMENT_MAX_LENGTH } from "@bitcaster/client-sdk/tradeComment";
import { numericPriceLimit } from "@bitcaster/client-sdk/tradeTicket";
import { DepositStep } from "@/components/market-creation/DepositStep";
import { OutcomeLabel } from "@/components/shared/OutcomeLabel";
import { ParticipationScoreHelp } from "@/components/shared/ParticipationScoreHelp";
import { formatIndexValue, futuresSide, positionLeverage } from "@/lib/numericMarket";
import { resolveOutcomeSets } from "@/lib/outcomeSets";
import { play } from "@/lib/motion";
import { NumberPad } from "./NumberPad";
import { PartSlider } from "./PartSlider";
import { SlideToConfirm } from "./SlideToConfirm";
import { SpendSlider } from "./SpendSlider";
import { useOrderUnitStore } from "@/stores/orderUnit";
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
  quoteRefreshWait?: "quoting" | "waiting" | "stopping" | null;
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
  /** The form of a phone's sheet: one large amount with its own keys. */
  sheet?: boolean;
  /** The mark of the market in the sheet. */
  sheetIcon?: React.ReactNode;
  /** More choices below the amount of the sheet. It receives the stated sats. */
  sheetExtra?: (spendSats: number) => React.ReactNode;
  /** The sats that the form of another market stated. */
  initialSpend?: number;
}

type TradingTab = TradeTab;

// Buy quick-presets are user-facing display shares. Boundary code maps each
// display share to a market-divisibility-sized conditional-token face lot
// before submit.
/** The whole number that a typed text states: digits only, no leading zero, nine digits at most. */
const wholeNumberText = (text: string) =>
  text
    .replace(/[^0-9]/g, "")
    .replace(/^0+/, "")
    .slice(0, 9);

const QUICK_SHARE_PRESETS = [100, 500, 1000, 5000];
/** One share of a numeric market is 1,000 sats. */
const NUMERIC_SHARE_PRESETS = [1, 10, 100];
/** A purchase in a numeric market states the sats to pay. */
const NUMERIC_SPEND_PRESETS = [1_000, 5_000, 10_000];
const QUICK_SELL_PERCENTAGES = [25, 50, 75, 100];

type SellOutcomeAvailability =
  // A seed restore runs, failed or had limited coverage, so a zero holding is not known.
  | { status: "loading" | "unavailable" | "restoring" }
  | { status: "zero"; reserved: boolean; ownedShares: number | null }
  | { status: "available"; shares: number; ownedShares: number | null };

export function sellOutcomeAvailability(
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
  const { t } = useTranslation();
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
          aria-label={t("common.scrollUp")}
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
          aria-label={t("common.scrollDown")}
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
  compact = false,
}: {
  market: NumericMarketDetail;
  tradeSelection: TradeSelection | null;
  tradeSide: TradeSide;
  sellHoldings?: SellHoldingsState;
  positionsRestoring: boolean;
  onTradeSelect?: (selection: TradeSelection) => void;
  disabled?: boolean;
  /** One line for each side: its name and its leverage. */
  compact?: boolean;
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
        const name = FUTURES_SIDE_TERM[side];
        const label = isSell ? t("trade.sellSide", { side: name }) : name;
        const price = market.quote[side];
        const leverage = price === null ? null : positionLeverage(market, price);
        return (
          <button
            key={side}
            type="button"
            data-testid={`trade-outcome-${side}`}
            disabled={disabled || (availability !== null && availability.status !== "available")}
            aria-pressed={tradeSelection?.side === side}
            onClick={() => onTradeSelect?.({ side })}
            className={`rounded-xl border-2 transition-all ${compact ? "px-3 py-2" : "p-4"} ${
              tradeSelection?.side === side
                ? selected
                : `border-slate-200 dark:border-slate-700 ${idle}`
            }`}
          >
            <span
              className={`flex items-center justify-center gap-1 font-medium ${
                compact ? "text-sm font-bold" : "mb-1 text-xs uppercase tracking-wider"
              } ${text}`}
            >
              {label}
              <Icon className="h-3.5 w-3.5" aria-hidden="true" />
              {compact && leverage !== null && (
                <span className="ml-1 font-mono">{leverage.toFixed(2)}x</span>
              )}
            </span>
            <span
              className={`text-2xl font-bold text-slate-900 dark:text-white ${compact ? "hidden" : "block"}`}
            >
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
            {!compact && leverage !== null && (
              <span className={`mt-1 block font-mono text-sm font-semibold ${text}`}>
                {leverage.toFixed(2)}x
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
      const outcome = futuresSide(asset.outcomeCollection) ?? asset.outcomeCollection;
      return `${formatConditionalShareAmount(BigInt(value), divisibility)} ${t("trade.conditionalShares")} (${outcome})`;
    }
    default:
      throw new Error("Unsupported fee asset");
  }
}

/** True when `longer` is `shorter` with one sign more: one key of a keyboard. */
function oneSignMore(shorter: string, longer: string): boolean {
  if (longer.length !== shorter.length + 1) return false;
  let same = 0;
  while (same < shorter.length && shorter[same] === longer[same]) same += 1;
  return shorter.slice(same) === longer.slice(same + 1);
}

/**
 * The digits of typed or pasted text that states a whole number, without zeros at its start.
 * Null for other text and for more digits than the field has: such text must not become
 * another number. A grouping sign stands before three digits, so "10.50" is no whole
 * number, also in a browser that groups digits with ".". One key in the shown text moves
 * its signs out of place, so that text needs only digits and signs.
 */
function wholeNumberDigits(text: string, maxDigits: number, shown: string): string | null {
  // A browser groups the digits of a number with its own sign. People type "," and blanks.
  const grouping = new Set([...(1_000_000).toLocaleString().replace(/[0-9]/g, ""), ","]);
  const groups = [""];
  for (const sign of text.trim()) {
    if (sign >= "0" && sign <= "9") groups[groups.length - 1] += sign;
    else if (grouping.has(sign) || sign.trim() === "") groups.push("");
    else return null;
  }
  const oneKey = oneSignMore(shown, text) || oneSignMore(text, shown);
  const signsInPlace = groups[0] !== "" && groups.slice(1).every((group) => group.length === 3);
  if (groups.length > 1 && !oneKey && !signsInPlace) return null;
  const digits = groups.join("");
  return digits.length > maxDigits ? null : digits.replace(/^0+/, "");
}

/**
 * The cash of a reviewed order with its fees: the most that a purchase pays,
 * or the least that a sale brings.
 */
function reviewedCashSubunits(
  isSell: boolean,
  quotePaymentSubunits: string | number,
  feeFacts: Parameters<typeof regularCtfRangeOrderFeeTotal>[0],
  firstTradeFee: bigint,
): bigint {
  const fees = regularCtfRangeOrderFeeTotal(feeFacts) + firstTradeFee;
  return BigInt(quotePaymentSubunits) + (isSell ? -fees : fees);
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
        <p>{t("trade.previewUnavailable")}</p>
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
        {!refusal && <p className="mt-2 text-xs">{t("trade.previewSnapshot")}</p>}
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
  const quotePayment = response.quotePaymentSubunits;
  const cash =
    quotePayment != null && feeFacts != null
      ? reviewedCashSubunits(isSell, quotePayment, feeFacts, firstTradeFee)
      : null;
  const buyTotal = isSell ? null : cash;
  const sellNetProceeds = isSell ? cash : null;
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
  sheet = false,
  sheetIcon,
  sheetExtra,
  initialSpend = 0,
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
  // The bound at which the selected side pays the complete share.
  const fullPayoutIndex =
    market.type === "numeric" && (tradeSelection?.side === "hi" || tradeSelection?.side === "lo")
      ? formatIndexValue(tradeSelection.side === "hi" ? market.hiBound : market.loBound, market)
      : null;
  const wholeShareLabel = divisibility > 0 ? formatShareFace(baseAsset, divisibility) : "";
  const [tradeAmountText, setTradeAmountText] = useState(
    tradeAmount > 0 ? String(tradeAmount) : "",
  );
  const [isTradeAmountFocused, setIsTradeAmountFocused] = useState(false);
  // A purchase states the sats to pay. The order itself has whole shares. A prediction
  // market also takes the shares themselves, when the person chooses that unit.
  const orderUnit = useOrderUnitStore((state) => state.unit);
  const setOrderUnit = useOrderUnitStore((state) => state.setUnit);
  const predictionSpend = market.type !== "numeric" && !isSell && orderUnit === "sats";
  const spendMode = !isSell && (market.type === "numeric" || predictionSpend);
  // The best price of one share in the book of a prediction market, in the subunits of a sat.
  const capacityFacts =
    tradeCapacityPreview?.status === "ready" ? tradeCapacityPreview.response : null;
  const bookPrice =
    capacityFacts?.referencePrice != null && divisibility > 0
      ? Math.ceil(
          (capacityFacts.referencePrice * divisibility) /
            (capacityFacts.priceDenominator ?? divisibility),
        )
      : null;
  const sidePrice =
    market.type === "numeric"
      ? tradeSelection?.side === "hi" || tradeSelection?.side === "lo"
        ? market.quote[tradeSelection.side]
        : null
      : predictionSpend && tradeSelection != null
        ? bookPrice
        : null;
  // A numeric market without its index, or without the price of the selected side.
  const priceMissing =
    market.type === "numeric" &&
    (market.index === null || (tradeSelection != null && sidePrice === null));
  const [spendText, setSpendText] = useState(initialSpend > 0 ? String(initialSpend) : "");
  const spendSats = Number(spendText);
  // A numeric order may pay the price limit of each share, so the stated sats cover the
  // limit. An order of a prediction market has no room above its reviewed price.
  const shareLimitPrice =
    sidePrice === null
      ? null
      : market.type === "numeric"
        ? numericPriceLimit("Buy", sidePrice)
        : sidePrice;
  // The review of an order of one share: its fees, and all that it pays at that price.
  // It holds for one market and one side, until the order is sent or cleared. The page knows
  // the Score purchase only while the order has shares, so the review must not depend on it.
  const [reviewOfOne, setReviewOfOne] = useState<{
    key: string;
    price: number;
    fees: number;
    cash: number;
  } | null>(null);
  // The chosen token. A market with several outcomes has a YES and a NO for each of them.
  const chosen = tradeSelection ? `${tradeSelection.side} ${tradeSelection.outcomeId ?? ""}` : "";
  const oneKey = JSON.stringify([market.id, chosen]);
  const one = reviewOfOne?.key === oneKey ? reviewOfOne : null;
  // The sats that buy one share. The review of one share at this price states them: the
  // order pays no more, and the form asks for no second review. At another price they are
  // the price limit with the fees of that review, and before a review the price limit.
  const smallestSpend =
    shareLimitPrice === null
      ? 0
      : Math.ceil(
          (one !== null && one.price === sidePrice
            ? one.cash
            : shareLimitPrice + (one?.fees ?? 0)) / 1_000,
        );
  // The most whole shares that the book of a prediction market gives one order.
  const bookShares =
    predictionSpend && capacityFacts?.maxFaceAmountSubunits != null && divisibility > 0
      ? Math.floor(capacityFacts.maxFaceAmountSubunits / divisibility)
      : null;
  const sharesFor = (sats: number) => {
    if (shareLimitPrice === null || sats < smallestSpend) return 0;
    // A review can state less than the price limit of the page for one share.
    const shares = Math.max(1, Math.floor((sats * 1_000) / shareLimitPrice));
    return bookShares === null ? shares : Math.min(shares, bookShares);
  };
  const spendCostSats = sidePrice === null ? null : Math.ceil((tradeAmount * sidePrice) / 1_000);
  // The shares that this form asked for. Zero from outside then means: sent, or cleared.
  const asked = useRef(0);
  const ask = (count: number) => {
    asked.current = count;
    if (count !== tradeAmount) onAmountChange?.(count);
  };
  // An order that another part of the app wrote, such as a repeated order, keeps its shares.
  // The amount follows it until the person types one.
  const [adopted, setAdopted] = useState(false);
  // The effects of one commit read the newest value here.
  const adoptedNow = useRef(false);
  const adopt = (value: boolean) => {
    adoptedNow.current = value;
    setAdopted(value);
  };
  // The shares of the last commit: a change that this form did not ask for is the owner's.
  const seenAmount = useRef(0);
  // The large amount answers each key of the pad: it pops, and it shakes when the key changes nothing.
  const amountMark = useRef<HTMLLabelElement>(null);
  const answerKey = (before: string, text: string) =>
    play(amountMark.current, wholeNumberText(text) === before ? "shake" : "pop");
  const typeSpend = (text: string) => {
    const next = wholeNumberDigits(text, 9, sheet ? spendShown : spendText);
    if (next === null) return;
    adopt(false);
    setSpendText(next);
    ask(sharesFor(Number(next)));
  };
  const spendSide = useRef(chosen);
  useEffect(() => {
    const amountChanged = seenAmount.current !== tradeAmount;
    seenAmount.current = tradeAmount;
    if (!spendMode) return;
    const sideChanged = spendSide.current !== chosen;
    // The book of a prediction market states the price of another side a moment later.
    // The change counts in the run that has this price.
    if (market.type === "numeric" || shareLimitPrice !== null) spendSide.current = chosen;
    // New shares that this form did not ask for come from another part of the app.
    const written = amountChanged && tradeAmount > 0 && tradeAmount !== asked.current;
    if (written) {
      asked.current = tradeAmount;
      adopt(true);
    }
    if (adoptedNow.current) {
      if (tradeAmount === 0) {
        // Sent, or cleared.
        asked.current = 0;
        adopt(false);
        setReviewOfOne(null);
        return setSpendText("");
      }
      if ((written || sideChanged || spendText === "") && shareLimitPrice !== null)
        setSpendText(String(Math.ceil((tradeAmount * shareLimitPrice) / 1_000)));
      return;
    }
    if (spendText === "") return;
    if (tradeAmount === 0 && asked.current > 0 && !sideChanged) {
      // Sent, or cleared. The fees of the next order can differ.
      asked.current = 0;
      setReviewOfOne(null);
      return setSpendText("");
    }
    // An order on its way keeps its shares. A new price counts again after it.
    if (isTradeSubmitting) return;
    // Without a price the order keeps its shares. The button says that the price is missing.
    if (shareLimitPrice === null) return;
    const affordable = sharesFor(spendSats);
    // A higher price must not raise the payment above the stated amount. A lower price adds
    // no share to an order: the person changes the amount for that. An amount that bought
    // no share becomes an order when it buys one.
    if (affordable < tradeAmount || asked.current === 0 || sideChanged) ask(affordable);
  }, [
    spendMode,
    shareLimitPrice,
    smallestSpend,
    bookShares,
    adopted,
    chosen,
    tradeAmount,
    isTradeSubmitting,
  ]);
  // A sale ends the typed purchase.
  useEffect(() => {
    if (spendMode) return;
    asked.current = 0;
    adopt(false);
    setReviewOfOne(null);
    setSpendText("");
  }, [spendMode]);
  const sideLeverage =
    market.type === "numeric" && sidePrice !== null ? positionLeverage(market, sidePrice) : null;
  // The position of the order: its shares at their price, with the leverage. One rounding, at the end.
  const positionSats =
    sideLeverage !== null && sidePrice !== null && tradeAmount > 0
      ? Math.round((tradeAmount * sidePrice * sideLeverage) / 1_000)
      : null;
  // The bound at which the selected side is worth nothing.
  const zeroIndex =
    market.type === "numeric" && (tradeSelection?.side === "hi" || tradeSelection?.side === "lo")
      ? formatIndexValue(tradeSelection.side === "hi" ? market.loBound : market.hiBound, market)
      : null;
  const spendShown = spendText === "" ? "" : spendSats.toLocaleString();
  // A digit has the width of "0". A separator is narrower.
  const spendDigits = Math.max(1, spendText.length);
  const spendWidth = `calc(${spendDigits}ch + ${(spendShown.length - spendText.length) * 0.3}em)`;
  const coarsePointer = useMediaQuery("(pointer: coarse)");
  const numericSheet = sheet && market.type === "numeric";
  const spendSheet = numericSheet && spendMode;
  // The purchase of a prediction market in the sheet of a phone, typed in sats.
  const predictionSpendSheet = sheet && predictionSpend;
  const switchOrderUnit = () => {
    if (orderUnit === "shares") {
      // The sats follow the shares of the order until the person types an amount.
      if (tradeAmount > 0) {
        asked.current = tradeAmount;
        adopt(true);
      }
      return setOrderUnit("sats");
    }
    setOrderUnit("shares");
  };
  // The sheet states why the market refuses the amount next to the amount, above the keypad.
  const sheetRefusal =
    spendSheet && tradeAmount > 0 && tradePreview?.status === "ready" ? tradeRefusal || null : null;
  // A Futures sale states a part of the position and its sats in a wide window too.
  const sellSheet = isSell && (sheet || market.type === "numeric");
  const shareSheet = sheet && !isSell && market.type !== "numeric" && !predictionSpend;
  // A market without liquidity says so in place of its outcomes and its form. A wide window
  // says it until a side is chosen. The action of a phone opens the sheet with a side, so
  // the sheet says it until an order starts.
  const emptyBookShown =
    isFullyEmptyBook &&
    (!tradeSelection || (sheet && tradeAmount === 0 && !isTradeSubmitting && !tradeSubmitStatus));
  const typeShares = (text: string) => {
    const next = wholeNumberDigits(text, 9, sharesShown);
    if (next === null) return;
    setTradeAmountText(next);
    onAmountChange?.(next === "" ? 0 : Number(next));
  };
  const sharesShown = tradeAmount > 0 ? tradeAmount.toLocaleString() : "";
  // An empty field shows its "0" and has no separator.
  const sharesWidth = `calc(${Math.max(1, String(tradeAmount).length)}ch + ${
    Math.max(0, sharesShown.length - String(tradeAmount).length) * 0.3
  }em)`;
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
  const reviewedQuotePayment = previewIsFillable ? previewResponse?.quotePaymentSubunits : null;
  // With its fees: the most that this purchase pays, or the least that this sale brings.
  const readCash =
    reviewedQuotePayment != null && tradeFeeFacts != null
      ? reviewedCashSubunits(
          isSell,
          reviewedQuotePayment,
          tradeFeeFacts,
          BigInt(participationScore?.purchaseScore ?? 0) * 1_000n,
        )
      : null;
  // The page reads no review while an order is on its way. The form keeps the sats of the
  // review that the person confirmed, while the order and its amount stay the same.
  const reviewOf = JSON.stringify([market.id, tradeSelection, isSell, tradeAmount]);
  const [confirmedReview, setConfirmedReview] = useState<{ of: string; cash: bigint | null }>({
    of: "",
    cash: null,
  });
  if (!isTradeSubmitting && (confirmedReview.of !== reviewOf || confirmedReview.cash !== readCash))
    setConfirmedReview({ of: reviewOf, cash: readCash });
  const reviewedCash =
    isTradeSubmitting && confirmedReview.of === reviewOf ? confirmedReview.cash : readCash;
  // A review may ask for more than the stated sats. Such an order cannot be confirmed.
  const aboveSpend =
    spendMode &&
    !adopted &&
    spendText !== "" &&
    reviewedCash !== null &&
    reviewedCash > BigInt(spendSats) * 1_000n;
  // What a reviewed sale brings, in whole sats. Fees above its price leave nothing.
  const saleSats = reviewedCash !== null && reviewedCash > 0n ? reviewedCash / 1_000n : 0n;
  const saleBringsNothing =
    isSell && market.type === "numeric" && reviewedCash !== null && reviewedCash <= 0n;
  // The price of the shares of a prediction market, without the fees of the wallet.
  const sharesPrice =
    market.type !== "numeric" &&
    tradePreview?.status === "ready" &&
    previewResponse?.fullFillAvailable === true &&
    previewResponse.quotePaymentSubunits != null
      ? BigInt(previewResponse.quotePaymentSubunits)
      : null;
  // A wallet states the fees of a review a moment after the engine, and the stated sats pay
  // them too. Until then no amount counts, so each order is counted once. The price of the
  // shares alone counts without a wallet, and when the wallet cannot pay the order.
  const fitCash =
    reviewedCash ??
    (predictionSpend && (!walletReady || tradeFeasibility?.canBack === false) ? sharesPrice : null);
  // The search for the most shares of a prediction market that the stated sats pay. It
  // holds for one amount at one price: the largest order that fitted and the smallest that
  // did not, each with the sats of its review, and the steps up so far.
  const fit = useRef<{
    of: string;
    under: [number, bigint] | null;
    over: [number, bigint] | null;
    raises: number;
  }>({ of: "", under: null, over: null, raises: 0 });
  // The fees count against the stated sats too. An order above them gives up shares until it fits.
  useEffect(() => {
    if (!spendMode || fitCash === null) return;
    if (market.type === "numeric" && reviewedQuotePayment == null) return;
    if (tradeAmount <= 0) return;
    // An order that came in shares keeps them: its review states the sats.
    if (predictionSpend && adoptedNow.current)
      return setSpendText(String((fitCash + 999n) / 1_000n));
    if (spendText === "") return;
    // Without a wallet the review of a prediction market has no fees.
    const feesOfOne =
      reviewedCash === null
        ? 0n
        : reviewedQuotePayment != null
          ? reviewedCash - BigInt(reviewedQuotePayment)
          : null;
    if (tradeAmount === 1 && sidePrice !== null && feesOfOne !== null) {
      const next = {
        key: oneKey,
        price: sidePrice,
        fees: Number(feesOfOne),
        cash: Number(fitCash),
      };
      setReviewOfOne((last) =>
        last !== null &&
        last.key === next.key &&
        last.price === next.price &&
        last.fees === next.fees &&
        last.cash === next.cash
          ? last
          : next,
      );
    }
    const stated = BigInt(spendSats) * 1_000n;
    const search = predictionSpend && !adoptedNow.current ? fit.current : null;
    if (search !== null) {
      const of = JSON.stringify([oneKey, spendText, sidePrice]);
      if (search.of !== of) Object.assign(search, { of, under: null, over: null, raises: 0 });
      // The two ends stay in order when the book changes at the same best price.
      if (fitCash <= stated) {
        search.under = [tradeAmount, fitCash];
        if (search.over !== null && search.over[0] <= tradeAmount) search.over = null;
      } else {
        search.over = [tradeAmount, fitCash];
        if (search.under !== null && search.under[0] >= tradeAmount) search.under = null;
      }
    }
    if (fitCash <= stated) {
      // A larger order takes worse prices of the book, so a share costs more with each share.
      // A straight line from this order to the one above the stated sats therefore ends at
      // an order that fits. A few such steps reach the largest one.
      const over = search?.over;
      if (!search || !over || over[0] - tradeAmount < 2 || search.raises >= 3) return;
      const more = Number(
        ((stated - fitCash) * BigInt(over[0] - tradeAmount)) / (over[1] - fitCash),
      );
      if (more < 1) return;
      search.raises += 1;
      return ask(Math.min(over[0] - 1, tradeAmount + more));
    }
    if (adoptedNow.current) return setSpendText(String((fitCash + 999n) / 1_000n));
    // Fewer shares until the order fits. The last share goes only after its own review.
    // The fees of a prediction market do not grow when the order gets smaller, so only the
    // price of its shares is scaled.
    const fixed =
      search !== null && reviewedCash !== null && reviewedQuotePayment != null
        ? reviewedCash - BigInt(reviewedQuotePayment)
        : 0n;
    const fitting =
      stated > fixed && fitCash > fixed
        ? Number((BigInt(tradeAmount) * (stated - fixed)) / (fitCash - fixed))
        : 0;
    const least = search?.under?.[0] ?? 1;
    ask(tradeAmount === 1 ? 0 : Math.max(least, Math.min(tradeAmount - 1, fitting)));
  }, [spendMode, fitCash, reviewedCash, reviewedQuotePayment, tradeAmount, spendText, adopted]);
  // The other unit of a purchase in a prediction market. A press types in that unit.
  const otherUnitAmount = predictionSpend
    ? t("trade.shareCount", { count: tradeAmount, formattedCount: tradeAmount.toLocaleString() })
    : `${(tradeAmount > 0 && (reviewedCash ?? sharesPrice) !== null
        ? ((reviewedCash ?? sharesPrice ?? 0n) + 999n) / 1_000n
        : BigInt(Math.ceil((tradeAmount * (bookPrice ?? 0)) / 1_000))
      ).toLocaleString()} sats`;
  const unitSwitch = market.type !== "numeric" && !isSell && (
    <button
      type="button"
      data-testid="trade-unit-switch"
      aria-label={`${otherUnitAmount}. ${t("trade.switchUnit")}`}
      disabled={tradingDisabled || isTradeSubmitting}
      onClick={switchOrderUnit}
      className="inline-flex h-8 items-center gap-1.5 rounded-full bg-slate-200/70 px-3 text-[13px] font-semibold text-slate-600 transition-colors hover:text-slate-900 disabled:opacity-50 dark:bg-white/10 dark:text-slate-300 dark:hover:text-white"
    >
      <ArrowUpDown aria-hidden="true" className="h-3.5 w-3.5" />
      <span className="font-mono">{otherUnitAmount}</span>
    </button>
  );
  // The book did not answer, so typed sats buy no share. The form offers the read again.
  const bookFailed =
    predictionSpend &&
    spendText !== "" &&
    tradeAmount <= 0 &&
    tradeCapacityPreview?.status === "error";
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
    // Sats of a purchase are no shares of a sale. The sheet starts each direction empty.
    // The Liquidity tab keeps the direction that was open before it.
    const from = activeTab === "Liquidity" ? tradeSide : activeTradeSide;
    if (side !== from && (sheet || market.type === "numeric" || orderUnit === "sats"))
      onAmountChange?.(0);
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
    const side = tradeSelection?.side;
    const action = {
      side: side === "hi" || side === "lo" ? FUTURES_SIDE_TERM[side] : (side?.toUpperCase() ?? ""),
      count: tradeAmount,
      formattedCount: tradeAmount.toLocaleString(),
    };
    if (isTradeSubmitting) return t("trade.submittingOrder");
    if (signerConnecting) return t("settings.nostrConnecting");
    if (!walletReady) return t("wallet.startTrading");
    // A typed amount buys no share without a price. The button says why.
    if (priceMissing && spendMode && spendText !== "" && tradeAmount <= 0)
      return t("trade.priceUnavailable");
    // The book of a prediction market states the price. The amount waits for its answer.
    if (predictionSpend && spendText !== "" && tradeAmount <= 0 && sidePrice === null)
      return t(
        capacityFacts === null && tradeCapacityPreview?.status !== "error"
          ? "trade.previewLoading"
          : "trade.priceUnavailable",
      );
    if (!tradeAmount || tradeAmount <= 0)
      return t(spendMode ? "trade.enterSpend" : "trade.enterAmount");
    // A Futures sale names sats: what its review brings, or before it the price of its shares.
    const sellLabel = () =>
      market.type === "numeric" && (reviewedCash !== null || sidePrice !== null)
        ? t("trade.confirmSellReceive", {
            side: action.side,
            amount: (reviewedCash !== null
              ? saleSats
              : BigInt(Math.floor((tradeAmount * (sidePrice ?? 0)) / 1_000))
            ).toLocaleString(),
          })
        : t("trade.confirmSell", action);
    if (isSell && selectedSellAvailability?.status === "restoring") {
      // An unavailable recovery does not run, so its holdings are unavailable.
      // A running recovery, or one with limited coverage, keeps the disabled
      // button with its action label.
      return recoveryDisplay.state === "unavailable"
        ? t("trade.sellHoldingsUnavailable")
        : sellLabel();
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
    if (priceMissing) return t("trade.priceUnavailable");
    if ((previewNeedsAttention && !buyNeedsTopUp && !previewRefused) || aboveSpend)
      return t("trade.previewLoading");

    // The reviewed order states what it pays at most. Before the review, the price of its shares.
    const spendAmount = reviewedCash !== null ? (reviewedCash + 999n) / 1_000n : spendCostSats;
    if (spendMode && spendAmount !== null)
      return t("trade.confirmSpend", { side: action.side, amount: spendAmount.toLocaleString() });
    return isSell ? sellLabel() : t("trade.confirmBuy", action);
  };

  if (otherMintSelected && !tradingDisabled) {
    return (
      <div
        data-trading-panel
        className="p-5 lg:rounded-2xl lg:border lg:border-slate-200 lg:bg-white lg:dark:border-slate-700 lg:dark:bg-slate-800"
      >
        <h3 className="text-lg font-semibold text-slate-900 dark:text-white mb-4">
          {t("trade.title")}
        </h3>
        <MintSwitchNotice />
      </div>
    );
  }

  const tabNames = ["Buy", "Sell", ...(market.type === "numeric" ? [] : ["Liquidity"])];
  const tabs = !tradingDisabled && (
    <div
      role="tablist"
      aria-label={t("trade.title")}
      className={
        numericSheet
          ? "relative grid shrink-0 grid-cols-2 rounded-full bg-slate-200/70 p-1 dark:bg-white/10"
          : `relative mb-4 grid ${market.type === "numeric" ? "grid-cols-2" : "grid-cols-3"}`
      }
    >
      {/* The mark of the open tab. It slides to the tab that the user opens. */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute transition-transform duration-200 ease-out motion-reduce:transition-none ${
          numericSheet
            ? "inset-y-1 left-1 w-[calc((100%-0.5rem)/2)] rounded-full bg-white shadow-sm dark:bg-slate-600"
            : "bottom-0 left-0 h-0.5 bg-slate-900 dark:bg-white"
        }`}
        style={{
          width: numericSheet ? undefined : `${100 / tabNames.length}%`,
          transform: `translateX(${Math.max(0, tabNames.indexOf(activeTab)) * 100}%)`,
        }}
      />
      {(["Buy", "Sell"] as const).map((side) => (
        <button
          key={side}
          type="button"
          role="tab"
          aria-selected={activeTab === side}
          data-testid={`trade-tab-${side.toLowerCase()}`}
          onClick={() => selectTradeTab(side)}
          className={
            numericSheet
              ? `relative rounded-full px-3.5 py-1.5 text-sm font-semibold transition-colors ${
                  activeTab === side
                    ? "text-slate-900 dark:text-white"
                    : "text-slate-500 dark:text-slate-400"
                }`
              : `border-b-2 border-transparent py-2.5 text-sm font-semibold transition-colors ${
                  activeTab === side
                    ? "text-slate-900 dark:text-white"
                    : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300"
                }`
          }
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
          // The Liquidity tab has no place for the progress of an order and its Stop. Buy and
          // Sell stay open: the person can write the next order while one is on its way.
          disabled={isTradeSubmitting}
          onClick={selectLiquidityTab}
          className={`border-b-2 border-transparent py-2.5 text-sm font-semibold transition-colors ${
            activeTab === "Liquidity"
              ? "text-slate-900 dark:text-white"
              : "text-slate-500 hover:text-slate-700 dark:text-slate-400 dark:hover:text-slate-300"
          }`}
        >
          {t("market.liquidity")}
        </button>
      )}
    </div>
  );

  return (
    <div
      data-trading-panel
      className="p-5 lg:rounded-2xl lg:border lg:border-slate-200 lg:bg-white lg:dark:border-slate-700 lg:dark:bg-slate-800"
    >
      {numericSheet ? (
        <div className="mb-4 flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-3">
            {sheetIcon}
            <div className="min-w-0">
              <h3 className="truncate text-lg font-semibold leading-tight text-slate-900 dark:text-white">
                {market.title}
              </h3>
              {market.index !== null && (
                <p className="text-sm text-slate-500 dark:text-slate-400">
                  {t("market.index")}{" "}
                  <span className="font-semibold text-slate-900 dark:text-white">
                    {formatIndexValue(market.index, market)}
                  </span>
                </p>
              )}
            </div>
          </div>
          {tabs}
        </div>
      ) : (
        <div className="mb-4 flex items-baseline justify-between gap-3">
          <h3 className="text-lg font-semibold text-slate-900 dark:text-white">
            {t("trade.title")}
          </h3>
          {market.type === "numeric" && market.index !== null && (
            <p className="text-sm text-slate-500 dark:text-slate-400">
              {t("market.index")}{" "}
              <span className="font-semibold text-slate-900 dark:text-white">
                {formatIndexValue(market.index, market)}
              </span>
            </p>
          )}
        </div>
      )}

      {!numericSheet && tabs}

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
      ) : emptyBookShown ? (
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
              compact={sheet}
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
      {!tradingDisabled && activeTab !== "Liquidity" && tradeSelection && !emptyBookShown && (
        <div
          className={sheet ? "mt-4" : "mt-5 border-t border-slate-200 pt-5 dark:border-slate-700"}
        >
          {spendSheet ? (
            <div className="mb-3">
              <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                {t("trade.spend")}
              </p>
              <label ref={amountMark} className="mt-1 flex items-baseline justify-center gap-2">
                <input
                  data-testid="trade-spend-input"
                  aria-label={t("trade.spend")}
                  type="text"
                  inputMode="none"
                  disabled={tradingDisabled}
                  value={spendShown}
                  onChange={(e) => typeSpend(e.target.value)}
                  onFocus={() => setIsTradeAmountFocused(true)}
                  onBlur={() => setIsTradeAmountFocused(false)}
                  placeholder="0"
                  style={{ width: spendWidth }}
                  className="min-w-0 bg-transparent p-0 text-center text-5xl font-bold tabular-nums [@media(max-height:780px)]:text-4xl tracking-tight text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-white dark:placeholder:text-slate-600"
                />
                <span className="text-xl font-medium text-slate-500 dark:text-slate-400">sats</span>
              </label>
              {sheetExtra && (
                <div className="mt-3 flex justify-center">{sheetExtra(spendSats)}</div>
              )}
              <dl
                data-testid="trade-position"
                className="mt-4 grid [@media(max-height:780px)]:mt-2 grid-cols-2 gap-x-4 text-sm"
              >
                <div>
                  <dt className="text-xs text-slate-500 dark:text-slate-400">
                    {t("trade.zeroAt")}
                  </dt>
                  <dd
                    data-testid="trade-zero-at"
                    className="font-mono font-semibold text-slate-900 dark:text-white"
                  >
                    {zeroIndex ?? "—"}
                  </dd>
                </div>
                <div className="text-right">
                  <dt className="text-xs text-slate-500 dark:text-slate-400">
                    {t("trade.position")}
                  </dt>
                  <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                    {positionSats !== null ? `${positionSats.toLocaleString()} sats` : "—"}
                    {sideLeverage !== null && (
                      <span className="ml-2 text-slate-500 dark:text-slate-400">
                        {sideLeverage.toFixed(2)}x
                      </span>
                    )}
                  </dd>
                </div>
              </dl>
              <div className="mt-3">
                <SpendSlider
                  baseAsset={baseAsset}
                  spendSats={Number.isFinite(spendSats) ? spendSats : 0}
                  tone={tradeSelection?.side === "lo" ? "rgb(239 68 68)" : "rgb(16 185 129)"}
                  disabled={tradingDisabled}
                  onPick={(sats) => typeSpend(String(sats))}
                >
                  {tradeAmount > 0 && (
                    <span className="font-mono">
                      {t("trade.shareCount", {
                        count: tradeAmount,
                        formattedCount: tradeAmount.toLocaleString(),
                      })}
                    </span>
                  )}
                </SpendSlider>
              </div>
              {sidePrice !== null && spendText !== "" && tradeAmount === 0 && (
                <p
                  data-testid="trade-spend-minimum"
                  className="mt-2 text-center text-sm text-slate-500"
                >
                  {t("trade.spendMinimum", {
                    amount: smallestSpend.toLocaleString(),
                  })}
                </p>
              )}
              {sheetRefusal !== null && (
                <div className="mt-2 text-center text-sm text-amber-700 dark:text-amber-300">
                  <span role="status" data-testid="trade-sheet-refusal">
                    {sheetRefusal}
                  </span>
                  {tradePreview?.refresh && (
                    <button
                      type="button"
                      data-testid="trade-sheet-refusal-retry"
                      className="ml-2 underline"
                      onClick={tradePreview.refresh}
                    >
                      {t("trade.refreshQuote")}
                    </button>
                  )}
                </div>
              )}
              <div className="mt-2">
                <NumberPad
                  value={spendText}
                  onChange={(text) => {
                    answerKey(spendText, text);
                    typeSpend(text);
                  }}
                  disabled={tradingDisabled}
                />
              </div>
            </div>
          ) : predictionSpendSheet ? (
            <div className="mb-3">
              <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                {t("trade.spend")}
              </p>
              <label ref={amountMark} className="mt-1 flex items-baseline justify-center gap-2">
                <input
                  data-testid="trade-spend-input"
                  aria-label={t("trade.spend")}
                  type="text"
                  inputMode="none"
                  disabled={tradingDisabled}
                  value={spendShown}
                  onChange={(e) => typeSpend(e.target.value)}
                  placeholder="0"
                  style={{ width: spendWidth }}
                  className="min-w-0 bg-transparent p-0 text-center text-5xl font-bold tabular-nums [@media(max-height:780px)]:text-4xl tracking-tight text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-white dark:placeholder:text-slate-600"
                />
                <span className="text-xl font-medium text-slate-500 dark:text-slate-400">sats</span>
              </label>
              <div className="mt-2 flex justify-center">{unitSwitch}</div>
              {sidePrice !== null && spendText !== "" && tradeAmount === 0 && (
                <p
                  data-testid="trade-spend-minimum"
                  className="mt-2 text-center text-sm text-slate-500"
                >
                  {t("trade.spendMinimum", {
                    amount: smallestSpend.toLocaleString(),
                  })}
                </p>
              )}
              <div className="mt-2">
                <NumberPad
                  value={spendText}
                  onChange={(text) => {
                    answerKey(spendText, text);
                    typeSpend(text);
                  }}
                  disabled={tradingDisabled}
                />
              </div>
            </div>
          ) : shareSheet ? (
            <div className="mb-3">
              <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                {t("trade.shares")}
              </p>
              <label ref={amountMark} className="mt-1 flex items-baseline justify-center gap-2">
                <input
                  data-testid="trade-amount-input"
                  aria-label={t("trade.shares")}
                  type="text"
                  inputMode="none"
                  disabled={tradingDisabled}
                  value={sharesShown}
                  onChange={(e) => typeShares(e.target.value)}
                  placeholder="0"
                  style={{ width: sharesWidth }}
                  className="min-w-0 bg-transparent p-0 text-center text-5xl font-bold tabular-nums [@media(max-height:780px)]:text-4xl tracking-tight text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-white dark:placeholder:text-slate-600"
                />
                <span className="text-xl font-medium text-slate-500 dark:text-slate-400">
                  {t("trade.shareUnit")}
                </span>
              </label>
              <div className="mt-2 flex justify-center">{unitSwitch}</div>
              <p className="mt-2 text-center text-xs text-slate-400 dark:text-slate-500">
                {t("trade.wholeShareValue", { amount: wholeShareLabel })}
              </p>
              <div className="mt-2">
                <NumberPad
                  value={tradeAmount > 0 ? String(tradeAmount) : ""}
                  onChange={(text) => {
                    answerKey(tradeAmount > 0 ? String(tradeAmount) : "", text);
                    typeShares(text);
                  }}
                  disabled={tradingDisabled}
                />
              </div>
            </div>
          ) : sellSheet ? (
            <div className="mb-4">
              <p className="text-center text-sm text-slate-500 dark:text-slate-400">
                {t(market.type === "numeric" ? "trade.receive" : "trade.shares")}
              </p>
              <p className="mt-1 text-center text-5xl font-bold tabular-nums [@media(max-height:780px)]:text-4xl tracking-tight text-slate-900 dark:text-white">
                {/* The reviewed sale states what it brings at least. Before, an estimate. */}
                <span
                  data-testid="trade-sell-value"
                  className={
                    market.type === "numeric" && tradeAmount > 0 && reviewedCash === null
                      ? "text-slate-400 dark:text-slate-500"
                      : ""
                  }
                >
                  {market.type !== "numeric"
                    ? tradeAmount.toLocaleString()
                    : reviewedCash !== null
                      ? saleSats.toLocaleString()
                      : sidePrice === null
                        ? "—"
                        : Math.floor((tradeAmount * sidePrice) / 1_000).toLocaleString()}
                </span>
                <span className="ml-2 text-xl font-medium tracking-normal text-slate-500 dark:text-slate-400">
                  {market.type === "numeric" ? "sats" : t("trade.shareUnit")}
                </span>
              </p>
              {sellShareLimit !== null && sellShareLimit > 0 && (
                <p
                  data-testid="trade-sell-part"
                  className="mt-2 text-center text-sm text-slate-500 dark:text-slate-400"
                >
                  {t("trade.positionPart", {
                    part: Math.min(100, Math.round((tradeAmount / sellShareLimit) * 100)),
                  })}
                  {" · "}
                  <span className="font-mono">
                    {tradeAmount.toLocaleString()} / {sellShareLimit.toLocaleString()}
                  </span>{" "}
                  {t("trade.shares")}
                </p>
              )}
              {selectedSellStatusMessage !== null && (
                <p
                  role="status"
                  data-testid="sell-holding-status"
                  className={`mt-2 text-center text-xs ${
                    selectedSellAmountUnavailable
                      ? "text-amber-700 dark:text-amber-300"
                      : "text-slate-500 dark:text-slate-400"
                  }`}
                >
                  {selectedSellStatusMessage}
                </p>
              )}
              <div className="mt-4">
                <PartSlider
                  part={
                    sellShareLimit !== null && sellShareLimit > 0
                      ? Math.min(100, (tradeAmount / sellShareLimit) * 100)
                      : 0
                  }
                  steps={Math.min(sellShareLimit || 100, 100)}
                  tone={
                    tradeSelection?.side === "lo" || tradeSelection?.side === "no"
                      ? "rgb(239 68 68)"
                      : "rgb(16 185 129)"
                  }
                  label={t("trade.sellPart")}
                  testId="trade-sell-slider"
                  disabled={tradingDisabled || sellShareLimit === null || sellShareLimit === 0}
                  onChange={(part) =>
                    onAmountChange?.(Math.round(((sellShareLimit ?? 0) * part) / 100))
                  }
                />
              </div>
            </div>
          ) : (
            <>
              <div className="flex items-center justify-between mb-1">
                <span className="text-sm font-medium text-slate-600 dark:text-slate-400">
                  {t(spendMode ? "trade.spend" : "trade.shares")}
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
              {!spendMode && (
                <p className="text-xs text-slate-400 dark:text-slate-500 mb-2">
                  {t(
                    fullPayoutIndex === null ? "trade.wholeShareValue" : "trade.numericShareValue",
                    {
                      amount: wholeShareLabel,
                    },
                  )}
                </p>
              )}

              {/* Shares Input — one displayed share maps to a market-divisibility
                  conditional-token face lot at the protocol boundary. No ₿ prefix:
                  this is a share count, not a sats amount. */}
              {spendMode ? (
                <div className="relative mb-3">
                  <input
                    data-testid="trade-spend-input"
                    aria-label={t("trade.spend")}
                    type="text"
                    inputMode="numeric"
                    disabled={tradingDisabled}
                    value={spendText}
                    onChange={(e) => typeSpend(e.target.value)}
                    onFocus={() => setIsTradeAmountFocused(true)}
                    onBlur={() => setIsTradeAmountFocused(false)}
                    placeholder="0"
                    className="w-full rounded-xl border border-slate-200 bg-slate-50 py-3 pl-4 pr-16 font-mono text-2xl font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-blue-500 dark:border-slate-700 dark:bg-slate-950 dark:text-white"
                  />
                  <span className="pointer-events-none absolute right-4 top-1/2 -translate-y-1/2 text-sm text-slate-500 dark:text-slate-400">
                    sats
                  </span>
                </div>
              ) : (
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
              )}

              {unitSwitch && <div className="mb-3">{unitSwitch}</div>}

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
                  : spendMode
                    ? NUMERIC_SPEND_PRESETS.map((sats) => (
                        <button
                          key={sats}
                          type="button"
                          disabled={tradingDisabled}
                          onClick={() =>
                            typeSpend(String((Number.isFinite(spendSats) ? spendSats : 0) + sats))
                          }
                          className="flex-1 py-2 rounded-lg text-xs font-medium transition-colors bg-slate-100 dark:bg-slate-700 text-slate-600 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-600"
                        >
                          +{sats.toLocaleString()}
                        </button>
                      ))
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

              {spendMode && sidePrice !== null && spendText !== "" && tradeAmount === 0 && (
                <p data-testid="trade-spend-minimum" className="mb-4 text-sm text-slate-500">
                  {t("trade.spendMinimum", {
                    amount: smallestSpend.toLocaleString(),
                  })}
                </p>
              )}
              {spendMode && sideLeverage !== null && positionSats !== null && (
                <dl data-testid="trade-position" className="mb-3 space-y-1.5 px-1 text-sm">
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-slate-500 dark:text-slate-400">{t("trade.position")}</dt>
                    <dd className="font-mono font-semibold text-slate-900 dark:text-white">
                      {positionSats.toLocaleString()} sats
                      <span className="ml-2 text-slate-500 dark:text-slate-400">
                        {sideLeverage.toFixed(2)}x
                      </span>
                    </dd>
                  </div>
                  <div className="flex items-baseline justify-between gap-3">
                    <dt className="text-slate-500 dark:text-slate-400">{t("trade.shares")}</dt>
                    <dd className="font-mono text-slate-700 dark:text-slate-300">
                      {t("trade.shareCount", {
                        count: tradeAmount,
                        formattedCount: tradeAmount.toLocaleString(),
                      })}
                    </dd>
                  </div>
                </dl>
              )}
            </>
          )}

          {/* The engine preview is authoritative for both market and limit FOK. */}
          {sheetRefusal === null &&
            (tradeAmount > 0 ||
              bookFailed ||
              (spendText !== "" && tradePreview?.status === "error")) && (
              <FokOrderPreviewSection
                key={JSON.stringify([
                  market.id,
                  activeTradeSide,
                  tradeSelection?.outcomeId,
                  tradeSelection?.side,
                ])}
                preview={
                  bookFailed && tradeCapacityPreview
                    ? { ...tradeCapacityPreview, response: null }
                    : tradePreview
                }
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
                fullPayoutIndex={fullPayoutIndex}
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
                  quoteRefreshWait === "stopping"
                    ? "trade.stoppingQuoteWait"
                    : "trade.waitingForQuotes",
                )}
              </p>
              {/* No order is on its way while the last price is read. */}
              {quoteRefreshWait !== "quoting" && (
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {t("trade.quoteWaitRecovery")}
                </p>
              )}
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
          <div
            className={`lg:sticky lg:bottom-0 lg:-mx-5 lg:-mb-5 lg:rounded-b-2xl lg:bg-white lg:px-5 lg:pb-5 lg:pt-3 lg:dark:bg-slate-800 ${
              sheet
                ? "max-lg:sticky max-lg:bottom-0 max-lg:-mx-5 max-lg:-mb-5 max-lg:bg-white max-lg:px-5 max-lg:pb-5 max-lg:pt-3 max-lg:dark:bg-slate-900"
                : ""
            }`}
          >
            {(() => {
              const confirm = () => {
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
                if (aboveSpend || saleBringsNothing) return;
                const comment = tradeComment.trim();
                onTradeConfirm?.(comment || undefined);
              };
              const blocked =
                isTradeSubmitting ||
                signerConnecting ||
                tradingDisabled ||
                commentTooLong ||
                selectedSellAmountUnavailable ||
                (buyNeedsTopUp ? !onTopUpRequired : backingBlocked) ||
                (walletReady && !buyNeedsTopUp && previewNeedsAttention) ||
                (walletReady && !buyNeedsTopUp && (priceMissing || aboveSpend)) ||
                saleBringsNothing ||
                (walletReady && (!tradeAmount || tradeAmount <= 0));
              // The handle is the last step of an order. Set-up and top-up are ordinary buttons.
              if (coarsePointer && walletReady && !buyNeedsTopUp)
                return (
                  <SlideToConfirm
                    testId="trade-confirm"
                    label={getConfirmText()}
                    tone={
                      tradeSelection?.side === "lo" || tradeSelection?.side === "no"
                        ? "bg-red-500"
                        : "bg-emerald-500"
                    }
                    disabled={blocked}
                    busy={isTradeSubmitting}
                    title={backingBlocked && !buyNeedsTopUp ? backingBlockMessage : undefined}
                    onConfirm={confirm}
                  />
                );
              return (
                <button
                  data-testid="trade-confirm"
                  onClick={confirm}
                  disabled={blocked}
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
              );
            })()}
          </div>
        </div>
      )}
    </div>
  );
}
