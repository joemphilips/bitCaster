// =============================================================================
// Market Detail Types
// =============================================================================

// Import shared types from market discovery
import type {
  CurrentOdds,
  Outcome,
  CategoryTag,
  ProductMarketDivisibility,
  LatestConfirmedTrade,
} from "./market";
import type { MarketTradeRecoveryDisplay } from "@/hooks/useMarketTradeRecovery";
import type { MarketState } from "@/hooks/useMarketState";
import type { UseFokOrderPreviewResult } from "@/hooks/useFokOrderPreview";
import type { UseFokOrderCapacityPreviewResult } from "@/hooks/useFokOrderCapacityPreview";
import type { CtfRangeOrderFeeFacts } from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import type { components } from "@/generated/api";
import type { ReactNode } from "react";

// =============================================================================
// Resolution Types
// =============================================================================

export type ResolutionSource = "oracle" | "manual" | "community" | "smart_contract";

/**
 * Resolution facts. The displayed resolution state is derived from the engine
 * `state` and `finalOutcome` with `marketResolutionState`, so a live status
 * update cannot leave a stored state behind.
 */
export interface ResolutionDetails {
  conditionId?: string;
  /** Creator Markdown. Render it only with `MarketMarkdown`. */
  criteria: string;
  source: ResolutionSource;
  sourceDescription?: string;
  resolutionDate: string | null;
  /** The engine-verified winning outcome. Absent until the oracle answer is verified. */
  finalOutcome?: string;
}

// =============================================================================
// Creator Types
// =============================================================================

export interface MarketCreator {
  id: string;
  name: string;
  reputationScore?: number;
  totalMarketsCreated: number;
  feePercent: number;
}

export interface MarketMintInfo {
  collateral: string;
  keysetCount: number;
}

// =============================================================================
// Order Book Types
// =============================================================================

export interface Order {
  price: number; // 0-100 representing percentage
  amount: number; // in sats
  total: number; // cumulative amount at this price level
}

export interface OrderBook {
  bids: Order[]; // Buy orders, sorted by price descending
  asks: Order[]; // Sell orders, sorted by price ascending
  spread: number; // Difference between best bid and best ask
  depthLimit?: number; // Server-advertised max visible price levels per side
}

// =============================================================================
// Price History Types
// =============================================================================

export interface PricePoint {
  eventOrder: string;
  timestamp: string;
  price: number; // 0-100
  volume?: number;
  source?: "fill";
}

export interface PriceHistory {
  data: PricePoint[];
  timeframe: ChartTimeframe;
  asOf?: string;
  snapshotEventOrder?: string | null;
  /** Monotonic receipt time for the server evaluation time. */
  receivedAt?: number;
}

export type ChartTimeframe = "1h" | "24h" | "7d" | "30d" | "all";

// =============================================================================
// Activity Types
// =============================================================================

export interface Trade {
  id: string;
  userId: string;
  userDisplayName: string; // Anonymized or partial name
  side: "yes" | "no";
  outcomeId?: string; // For categorical markets
  amount: number; // in sats
  price: number; // 0-100
  timestamp: string;
}

export interface Comment {
  id: string;
  userId: string;
  userDisplayName: string;
  userAvatarUrl?: string;
  content: string;
  timestamp: string;
  trade: components["schemas"]["MarketComment"]["trade"];
  /** Trade value of the order in collateral subunits (msat). Null or absent when unknown. */
  tradeValueSubunits?: number | null;
  likeCount: number;
  isLiked: boolean;
}

// =============================================================================
// Related Market Types
// =============================================================================

export interface RelatedMarket {
  id: string;
  title: string;
  imageUrl?: string;
  currentOdds?: CurrentOdds;
  divisibility?: ProductMarketDivisibility;
  /** Exact bounded confirmed-trade snapshot used for compact prices. */
  latestConfirmedTrades?: LatestConfirmedTrade[];
  /** False or missing means compact prices are unavailable. */
  latestConfirmedTradesValid?: boolean;
  volume: number;
  baseAsset: "sat";
  closingDate: string;
}

// =============================================================================
// Market Detail Data Types (extends discovery types)
// =============================================================================

interface BaseMarketDetail {
  id: string;
  title: string;
  imageUrl?: string;
  categoryTags: CategoryTag[];
  volume: number;
  liquidity: number;
  liquiditySubunits: number;
  ammBotBudgetSubunits: number;
  /** Revision paired with the confirmed funding total; absent only on local placeholders. */
  fundingRevision?: string | null;
  volumeLifetimeSubunits: number;
  closingDate: string | null;
  createdDate: string;
  activeSince: string;
  baseAsset: "sat";
  divisibility: ProductMarketDivisibility;
  baseUnit: string; // e.g. "sats", "USD"
  /** Unmodified catalogue title, before the display fallback. */
  registeredTitle?: string | null;
  /** Exact primitive outcome IDs from the REST registration snapshot. */
  registeredPrimitiveOutcomeIds?: string[];
  /** Exact bounded REST/live confirmed-trade records used for price authority. */
  latestConfirmedTrades?: LatestConfirmedTrade[];
  /** False means the source price authority was malformed and is unavailable. */
  latestConfirmedTradesValid?: boolean;
  /** The displayed validated price survived an unavailable same-market refresh. */
  priceRefreshUnavailable?: boolean;
  priceHistoryStatus?: "loading" | "refreshing" | "ready" | "unavailable";
  /** The last comment read failed. Shown only when no comment is loaded. */
  commentsUnavailable?: boolean;
  mint?: MarketMintInfo;
  creator: MarketCreator;
  /**
   * The announcement signer can differ from the creator. Without this key,
   * the catalogue does not identify the signer of an outcome.
   */
  oraclePubkey?: string;
  outcomes?: Outcome[];
  /**
   * Engine-side lifecycle state per ADR-009 Amendment 2026-05-04. The detail
   * page reads this — NOT mintd's `attestation.status` — to decide Open /
   * Closed. `null` / `undefined` is the pre-fetch state (the catalogue
   * request is still in flight); the renderer treats it as Open so the
   * trade pane does not flash hidden during initial load.
   */
  state?: MarketState | null;
  resolution: ResolutionDetails;
  priceHistory: PriceHistory;
  orderBook: OrderBook;
  outcomeOrderBooks?: Record<string, OrderBook>;
  recentTrades: Trade[];
  comments: Comment[];
  relatedMarkets: RelatedMarket[];
}

export interface YesNoMarketDetail extends BaseMarketDetail {
  type: "yesno";
  currentOdds: CurrentOdds;
  outcomeOrderBooks?: Record<string, OrderBook>;
}

export interface CategoricalMarketDetail extends BaseMarketDetail {
  type: "categorical";
  outcomes: Outcome[];
  // Price history and order book per outcome
  outcomePriceHistories: Record<string, PriceHistory>;
  outcomeOrderBooks: Record<string, OrderBook>;
}

// Numeric market detail (NUT-CTF-numeric: HI/LO token pair with proportional payout)
export interface NumericMarketDetail extends BaseMarketDetail {
  type: "numeric";
  facts: components["schemas"]["NumericMarketFacts"];
  /** The bounds, the index and the result count the same steps. */
  loBound: number;
  hiBound: number;
  stepsPerSat: number;
  /** Null while no valid reading arrives. */
  index: number | null;
  /** The index as positions from 0 to 100 between the edges of the chart. */
  indexHistory: PriceHistory;
  chartRange: { low: number; high: number };
  /** The price of one share of each side in msat, or null without a price. */
  quote: { hi: number | null; lo: number | null };
  /** The end of the range. The result can come later. */
  end: { early: boolean; index: number; time: number; indexTime: number } | null;
  /** The number that the oracle signed. */
  result: number | null;
  /** The market that is open now in the series of this market. */
  currentConditionId: string | null;
}

export type MarketDetail = YesNoMarketDetail | CategoricalMarketDetail | NumericMarketDetail;

// =============================================================================
// Trade Side & Order Type
// =============================================================================

export type TradeSide = "Buy" | "Sell";
export type TradeTab = TradeSide | "Liquidity";
export type OrderType = "market" | "limit";

/**
 * Why the wallet cannot back the selected trade. `preparation-fee-cash` means
 * the offered holding is enough, but ordinary sats for the preparation fee
 * are missing. `mint-limits` means the wallet has the funds, but the order
 * needs more proofs than one mint request accepts.
 */
export type TradeFeasibilityReason =
  | "funds"
  | "outcome-tokens"
  | "preparation-fee-cash"
  | "mint-limits"
  | "unavailable";

/** Read-only server preview state. The response remains generated SDK data. */
export type FokOrderPreviewState = UseFokOrderPreviewResult;

/** Legacy local quote shape kept for the isolated arithmetic helper tests. */
export interface LimitOrderPreview {
  limitPrice: number;
  amount: number;
  sharesIfFilled?: number;
  quoteSubunits: number;
  creatorFee: number;
  mintFee: number;
  potentialPayout: number;
  totalCost: number;
}

/** Legacy local quote shape. New UI props use FokOrderPreviewState. */
export interface TradePreview {
  amount: number;
  predictedOdds: number;
  priceImpact: number;
  averageExecutionPrice?: number;
  executableShares?: number;
  hasExecutableLiquidity?: boolean;
  quoteSubunits: number;
  mintFee: number;
  potentialPayout: number;
  creatorFee: number;
  totalCost: number;
}

/**
 * Display-only Participation Score facts for one order. `chargeScore` is the
 * order's tariff, paid from the Score balance. `purchaseScore` is the Score
 * that confirming the order buys from ordinary sats, or null when the balance
 * covers the charge. One Score is one sat.
 */
export interface ParticipationScoreOrderCost {
  chargeScore: number;
  purchaseScore: number | null;
}

/** Exact wallet preparation and settlement facts shown beside the quote. */
export type TradeFeeFacts = CtfRangeOrderFeeFacts;

// =============================================================================
// Trade State Types
// =============================================================================

export interface TradeSelection {
  side: "yes" | "no" | "hi" | "lo";
  outcomeId?: string; // For categorical
  tradeSide?: TradeSide;
  orderType?: OrderType;
  limitPrice?: number;
}

export interface SellOutcomeHolding {
  selectableSubunits: number;
  reservedSubunits: number;
}

export type SellHoldingsState =
  | { status: "loading" }
  | { status: "unavailable" }
  | {
      status: "ready";
      byOutcomeSetId: ReadonlyMap<string, SellOutcomeHolding>;
    };

// =============================================================================
// Component Props
// =============================================================================

export interface MarketDetailProps {
  /** The choice of the range on the page of an asset. */
  headerExtra?: ReactNode;
  /** The way to the market that took the place of an ended numeric market. */
  successorAction?: ReactNode;
  /** The reason why a numeric market refuses this order now. */
  tradeRefusal?: string | null;
  /** The market data to display */
  market: MarketDetail;

  /** Current chart timeframe selection */
  chartTimeframe: ChartTimeframe;

  /** Currently selected trade (null if none) */
  tradeSelection: TradeSelection | null;

  /** Trade amount entered by user, in display shares (1 share = market divisibility face units) */
  tradeAmount: number;

  /** Draft comment included with the next confirmed order. */
  tradeComment?: string;
  onTradeCommentChange?: (comment: string) => void;

  /** Preview of trade outcome (null if no valid selection) */
  tradePreview: FokOrderPreviewState | null;

  /** Exact wallet preparation and settlement facts for the current ticket. */
  tradeFeeFacts?: TradeFeeFacts | null;

  /** Display-only reviewed fees for the last cancelled or failed attempt. These do not supply current consent. */
  attemptedTradeFeeFacts?: TradeFeeFacts | null;

  /** The order's Participation Score charge and purchase. Null shows no Score lines. */
  participationScore?: ParticipationScoreOrderCost | null;

  /** True when the displayed fee facts match the current trade ticket; the Confirm action supplies consent. */
  feeConsentCurrent?: boolean;

  /** Called when user changes chart timeframe */
  onTimeframeChange?: (timeframe: ChartTimeframe) => void;

  /** Called when user selects an outcome to trade */
  onTradeSelect?: (selection: TradeSelection) => void;

  /** Called when user clears trade selection */
  onTradeClear?: () => void;

  /** Called when user changes trade amount */
  onAmountChange?: (amount: number) => void;

  /** Called when user confirms trade */
  onTradeConfirm?: (comment?: string) => void;

  /** Status text from the latest order-submit attempt. */
  tradeSubmitStatus?: {
    kind: "info" | "success" | "error";
    message: string;
    /** The message names Participation Score, so the term's help goes next to it. */
    participationScoreHelp?: boolean;
  } | null;

  /** Explicitly dismiss the latest order-submit status. */
  onTradeSubmitStatusDismiss?: () => void;

  /** UX-only wallet feasibility gate for local wallet backing checks. */
  tradeFeasibility?: {
    canBack: boolean;
    reason?: TradeFeasibilityReason;
    message?: string;
  } | null;

  onTradeFeasibilityRetry?: () => void;

  /** True while an order submit is in flight. Disables duplicate confirms. */
  isTradeSubmitting?: boolean;
  quoteRefreshWait?: "waiting" | "stopping" | null;
  onCancelQuoteRefresh?: () => void;

  /** Called when user shares the market */
  onShare?: () => void;

  /** Called when user scrolls to load more trades */
  onLoadMoreTrades?: () => void;

  /** Top comments: the super chats with the largest amounts. */
  topComments?: Comment[];
  /** The last Top comments read failed. */
  topCommentsUnavailable?: boolean;

  /** The market chat panel. The page owns its data and its Score purchase. */
  chatPanel?: ReactNode;

  /** Called when user clicks on a related market */
  onRelatedMarketClick?: (marketId: string) => void;

  /** Current buy/sell trade side */
  tradeSide: TradeSide;

  /** Called when user toggles between buy and sell */
  onTradeSideChange?: (side: TradeSide) => void;

  /** Current trade pane tab. */
  tradeTab?: TradeTab;

  /** Called when the trade pane tab changes. */
  onTradeTabChange?: (tab: TradeTab) => void;

  /**
   * Show this trade side's tab, also from the Liquidity tab. A new object
   * asks again, for example for each Retry of a failed trade.
   */
  tradeTabRequest?: { readonly side: TradeSide } | null;

  /**
   * Called once the tab shows the request. The owner clears the request, so
   * a later mount cannot show a side that the trade no longer has.
   */
  onTradeTabRequestApplied?: (request: { readonly side: TradeSide }) => void;

  /** Read-only capacity across the full legal discovery range. */
  tradeCapacityPreview?: UseFokOrderCapacityPreviewResult | null;
  isFullyEmptyBook?: boolean;
  /** Routes with a received REST or live depth snapshot, including valid zero depth. */
  orderBookSnapshotAvailableByOutcome?: Readonly<Record<string, boolean>>;
  tradeRecovery?: MarketTradeRecoveryDisplay;
  suppressFundingHint?: boolean;

  /** Canonical selectable and reserved conditional holdings for each outcome set. */
  sellHoldings?: SellHoldingsState;

  /** Whether the user has a wallet configured (gates trade confirmation) */
  walletReady?: boolean;
  signerConnecting?: boolean;

  /** Called when the trade UI needs wallet/Nostr setup before continuing. */
  onWalletRequired?: (comment?: string) => void;

  /** Called when the trade UI should open the wallet top-up flow. */
  onTopUpRequired?: () => void;

  /** Refresh live market snapshots after a funding credit completes in this session. */
  onFundingCredited?: () => void;

  /** Explicitly refresh the existing market snapshot owner. */
  onTradeMarketRefresh?: () => void;
}
