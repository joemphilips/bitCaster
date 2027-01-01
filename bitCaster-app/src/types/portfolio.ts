import type { WalletRecoveryHoldingsRead } from "@bitcaster/client-sdk/walletRecoveryStatus";
import type { NumericFacts } from "@/lib/numericMarket";
import type { NostrProfileFetchStatus } from "./settings";

// =============================================================================
// Wallet & Currency Types
// =============================================================================

export type WalletState = "none" | "ready";
export type BaseCurrency = "BTC" | "USD" | "JPY";

// =============================================================================
// P/L Chart Types
// =============================================================================

export type PLTimeSelector = "1D" | "1W" | "1M" | "ALL";

export interface PLChartDataPoint {
  timestamp: string;
  cumulativePL: number;
}

export interface PLChartData {
  "1D": PLChartDataPoint[];
  "1W": PLChartDataPoint[];
  "1M": PLChartDataPoint[];
  ALL: PLChartDataPoint[];
}

// =============================================================================
// User Profile Types
// =============================================================================

export interface UserProfile {
  displayName: string;
  avatarUrl: string | null;
  bio?: string;
}

// =============================================================================
// Portfolio Stats Types
// =============================================================================

export interface PortfolioStats {
  positionsValueMsat: number;
  totalValueMsat: number;
  positionsValueKnown?: boolean;
  totalValueKnown?: boolean;
  positionsValueLoading?: boolean;
  totalValueLoading?: boolean;
  positionsValueByUnit?: Array<{ unit: "sat"; amount: number }>;
  totalValueByUnit?: Array<{ unit: "sat"; amount: number }>;
  predictionsCount: number;
}

export interface PortfolioMonitoringState {
  /** The shown estimate is retained in memory, not current custody or spending authority. */
  retainingDisplay?: boolean;
  stale: boolean;
  incomplete: boolean;
  building: boolean;
  unvaluedAssetCount: number;
  hasPendingOutgoing: boolean;
  pendingOutgoingValueMsat: number | null;
  error: "unavailable" | null;
  assetPageError: "unavailable" | null;
  hasMoreAssets: boolean;
  loadingMoreAssets: boolean;
  liveUpdateCoverageLimited: boolean;
}

/**
 * The local wallet reads behind the Funds and Positions lists (issue #161).
 * An empty list is final only for a read that the wallet recovery status
 * permits. The shown rows can also hold the display-only projection.
 */
export interface PortfolioHoldingsReads {
  funds: WalletRecoveryHoldingsRead<Fund>;
  positions: WalletRecoveryHoldingsRead<Position>;
}

// =============================================================================
// Position Types
// =============================================================================

export type PositionStatus = "active" | "closed";
export type PositionSide = "yes" | "no" | "Outcome";

export interface Position {
  id: string;
  marketId: string;
  marketTitle: string;
  /**
   * True until the market catalogue read for this row completes. The row then
   * shows placeholders instead of the fallback title and the missing price.
   */
  marketLoading?: boolean;
  marketImageUrl: string;
  side: PositionSide;
  outcomeId?: string;
  outcomeLabel?: string;
  /** Persisted accent for one primitive categorical outcome. */
  outcomeColor?: string;
  /** Set for a token of a numeric market. It gives the title, the direction, the badge, and the end date. */
  futures?: {
    facts: Pick<NumericFacts, "feed" | "unit" | "slot" | "endsAt">;
    ended: "early" | "on-time" | null;
    /** The next market of the series is open. */
    next: boolean;
  };
  canClaimPayout?: boolean;
  /** Retained conditional face amount; excluded from action and value amounts. */
  retainedUnverifiedAmountSubunits?: number;
  claimRecoveryPending?: boolean;
  removalPending?: boolean;
  canDiscard?: boolean;
  /** False for server monitoring rows. Local proofs authorize all wallet actions. */
  canSell?: boolean;
  /** Complete canonical monitor identity when local custody can prove it. */
  monitoringAssetIdentity?: string;
  baseAsset: "sat";
  /** Registered market denominator, when the catalogue or monitor supplied it. */
  divisibility?: import("./market").ProductMarketDivisibility;
  /** Exact share count when the client knows the market divisibility. */
  shares?: number;
  currentValueMsat: number;
  /** False when the display-only monitor cannot value this asset. */
  valueKnown?: boolean;
  status: PositionStatus;
  /**
   * Single source-of-truth winner flag for a closed position (P22 Link F),
   * derived once in usePortfolioState with the SDK `classifyHeldPosition`. A
   * position is a winner iff it holds >= 1 proof on a winning keyset (the
   * attested outcome is a member of the keyset's collection). The "Won" badge, Claim button,
   * and the destructive "Remove" guard all read this same field so
   * they can never disagree. Always false while active.
   */
  isWinner: boolean;
  /**
   * Closed, attested, and not a winner. Always false while active or pending.
   * Gates "Remove" — only an attested loser may have its proofs destroyed.
   */
  isLoser: boolean;
  /**
   * Closed but NOT YET ATTESTED (no final outcome — closed by deadline, or
   * before the oracle attests). Win/loss is UNDECIDED (P22 Link F): the row
   * shows an "awaiting resolution" indicator and offers NEITHER Claim NOR
   * Remove, so not-yet-decided proofs can never be destroyed. Its value remains
   * unvalued until authoritative attestation. Always false while active.
   */
  isPending: boolean;
  /**
   * The market's attested final outcome (P22 Link F). Carried so the
   * destructive "Remove" handler can apply a defense-in-depth filter: it must
   * never delete a proof on a winning keyset, even if classification were off.
   */
  finalOutcome?: string | null;
  closedDate?: string;
  acquiredDate: string;
  mintUrl: string;
}

/**
 * A part of the bot fees of a market that the account funded. The Positions tab
 * shows it, but no token backs it, so it is not a `Position` and is in no total.
 */
export interface FunderShare {
  id: string;
  conditionId: string;
  marketTitle: string;
  /** True until the market catalogue read for this row completes. */
  marketLoading: boolean;
  marketImageUrl: string;
  amountMsat: number;
  /** `active`: the share can still grow. `closed`: the user can cash it out. */
  status: PositionStatus;
  /** This wallet started a cash-out and has no result yet. */
  cashOutPending: boolean;
}

/** A market payment that the engine refused. The amount is what comes back after the mint fee. */
export type RefusedFunding = Omit<FunderShare, "status" | "cashOutPending"> & {
  transferId: string;
  mintFeeMsat: number;
};

// =============================================================================
// Fund Types (base ecash assets)
// =============================================================================

export interface Fund {
  id: string;
  unit: "sats";
  amount: number;
  mintUrl: string;
  /** Complete canonical monitor identity for display-row stability. */
  monitoringAssetIdentity?: string;
}

// =============================================================================
// Activity Types (replaces OrderHistoryItem)
// =============================================================================

export type {
  ActivityType,
  ActivityStatus,
  TradeActivityDetails,
  ActivityItem,
} from "@bitcaster/client-sdk/activityLog";
import type { ActivityItem as RecordedActivityItem } from "@bitcaster/client-sdk/activityLog";

/** Catalogue display metadata. Never persist this projection as activity facts. */
export interface ActivityDisplayItem extends RecordedActivityItem {
  onchain?: boolean;
  activityMarket?: {
    title: string | null;
    outcomes: readonly string[];
    numeric?: Pick<NumericFacts, "feed" | "unit" | "slot">;
  };
}

// =============================================================================
// Created Market Types
// =============================================================================

export type CreatedMarketStatus =
  | "active"
  | "awaitingResolution"
  | "resolved"
  | "refunded"
  | "unknown";
export type CreatorEngineDataStatus = "current" | "stale" | "unavailable";

interface CreatedMarketDisplay {
  id: string;
  title: string;
  imageUrl: string;
  status: CreatedMarketStatus;
  /** Display freshness only. It does not authorize oracle or lifecycle changes. */
  engineDataStatus?: CreatorEngineDataStatus;
  baseAsset: "sat";
  divisibility: import("./market").ProductMarketDivisibility;
  resolvedDate?: string;
  refundedDate?: string;
  oracle?: import("@/stores/creatorMarkets").StoredCreatorOracleMetadata;
}

/** Imported oracle authority does not establish paid creation or economic facts. */
export type CreatedMarket = CreatedMarketDisplay &
  (
    | {
        oracleOwnerKind?: "created";
        createdDate: string;
        volume: number;
      }
    | {
        oracleOwnerKind: "imported";
        createdDate: null;
        volume: null;
      }
  );

// =============================================================================
// Component Props
// =============================================================================

/** Completed claim feedback. This snapshot is not custody or an actionable holding. */
export interface ClaimCelebration {
  id: string;
  position: Pick<Position, "id" | "marketTitle" | "baseAsset" | "futures">;
  /** The user's own ecash came back. Nothing was earned. */
  isOwnFunding?: boolean;
  creditedAmountSubunits: number;
  expiresAtMs: number;
}

export interface PortfolioProps {
  /** Wallet state — determines whether to show portfolio or onboarding CTA */
  walletState: WalletState;

  /** User's preferred base currency for display */
  baseCurrency: BaseCurrency;

  /** Currently selected P/L time range */
  selectedTimeRange: PLTimeSelector;

  /** User profile information */
  profile: UserProfile;
  profileFetchStatus?: NostrProfileFetchStatus;

  /** Estimated portfolio-value history for each time range */
  plChartData: PLChartData;

  /** The selected range's history is loading. Only the chart shows it. */
  plChartLoading?: boolean;

  /** Portfolio statistics */
  stats: PortfolioStats;

  /**
   * The sats of all mints that the wallet can spend now, in msat. Null: the wallet
   * recovery has not settled it.
   */
  spendableMsat?: number | null;

  /** User's positions in markets */
  positions: Position[];

  /** The shares of bot fees that the user earns as a funder */
  funderShares?: readonly FunderShare[];

  /** The refused market payments that the user can take back */
  refusedFundings?: readonly RefusedFunding[];

  /** Activity feed (deposits, withdrawals, trades, payouts, fees) */
  activity: ActivityDisplayItem[];

  /**
   * Base ecash fund balances. While the local read is not `ok`, these rows
   * are the display-only projection.
   */
  funds: Fund[];

  /** The local reads behind `funds` and `positions`. */
  holdings: PortfolioHoldingsReads;

  /** Markets created by the user */
  createdMarkets: CreatedMarket[];

  /** Currently selected positions sub-tab */
  positionsTab: "active" | "closed";

  /**
   * A navigation that asks for the Positions tab and one position. A new `key`
   * repeats the request when the same link opens again.
   */
  positionsRequest?: { key: string; positionMarketId: string | null };

  /** Called when user clicks "Get Started" (no-wallet state). */
  onGetStarted?: () => void;

  /** Called when user selects a P/L time range */
  onTimeRangeChange?: (range: PLTimeSelector) => void;

  /** Called when user clicks Deposit */
  onDeposit?: () => void;

  /** Called when user clicks Withdraw */
  onWithdraw?: () => void;

  /** Called when user clicks Sell on a position */
  onSellPosition?: (positionId: string) => void;

  /** Moves a position of a numeric market to the next market of its series. */
  onMovePosition?: (positionId: string) => void;

  /** Called when user clicks to view position details */
  onViewPosition?: (positionId: string) => void;

  /** Called when user clicks to view a market they created */
  onViewMarket?: (marketId: string) => void;

  /** Called when user switches positions sub-tab */
  onPositionsTabChange?: (tab: "active" | "closed") => void;

  /** Called when user claims payout from a winning position */
  onClaimPayout?: (positionId: string) => void;

  /** Called when user cashes out a funder share */
  onCashOutFunderShare?: (shareId: string) => void;

  /** Called when user takes the ecash of a refused market payment back */
  onTakeBackFunding?: (fundingId: string) => void;

  /** Called when user removes a losing closed CTF position from local wallet state */
  onDiscardLostPosition?: (positionId: string) => void;

  positionAction?: { positionId: string; kind: "claim" | "remove" };
  claimCelebrations?: readonly ClaimCelebration[];
  removalConfirmationPositionId?: string;
  onConfirmDiscardLostPosition?: (positionId: string) => void;
  onCancelDiscardLostPosition?: () => void;

  /** Display-only status from the authenticated portfolio monitor. */
  monitoring?: PortfolioMonitoringState;

  /** Called when the user dismisses a monitoring error. */
  onDismissMonitoringError?: () => void;

  /** Called when the user requests the next asset-monitoring page. */
  onLoadMoreAssets?: () => void;

  /** Called when the user retries a failed asset-monitoring page. */
  onRetryLoadMoreAssets?: () => void;

  /** Called when the user dismisses an asset-monitoring page error. */
  onDismissAssetPageError?: () => void;

  /**
   * No Nostr signer is connected. The page shows the login action and the
   * reason that values are missing.
   */
  showConnectNostrCta?: boolean;
  nostrConnectionPending?: boolean;

  /** Opens the login dialog. */
  onConnectNostr?: () => void;
}
