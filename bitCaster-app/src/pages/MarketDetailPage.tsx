import {
  useCallback,
  useEffect,
  useMemo,
  useReducer,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useLiveQuery } from "dexie-react-hooks";
import { readBrowserAccountState } from "@/lib/browserAccountState";
import {
  activeBrowserWalletScopeId,
  browserWalletIdFromMnemonic,
  browserWalletScopeIdFromMnemonic,
} from "@/lib/browserWalletProfile";
import {
  canonicalSellHoldingsIdentityKey as buildCanonicalSellHoldingsIdentityKey,
  readCanonicalMarketSellHoldings,
  sellHoldingsForCurrentIdentity,
  type CanonicalSellHoldingsIdentity,
} from "@/lib/canonicalSellHoldings";
import { getNostrSignerRevision, subscribeToNostrSignerRevision } from "@/lib/nostr";
import { useParams, useNavigate, useLocation } from "react-router";
import { useTranslation } from "react-i18next";
import { normalizeUrl } from "@/lib/url";
import { MarketDetail } from "@/components/market-detail";
import { rememberMarketTitle } from "@/hooks/useMarketTitles";
import { InsufficientBalanceModal } from "@/components/shared/InsufficientBalanceModal";
import { accountReady, useLoginDialogStore } from "@/stores/loginDialog";
import { TopUpOverlay } from "@/components/market-detail/TopUpOverlay";
import { MarketChatPanel } from "@/components/market-detail/MarketChatPanel";
import { superChatOutcomes } from "@/components/market-detail/commentTradePresentation";
import { ParticipationScoreHelp } from "@/components/shared/ParticipationScoreHelp";
import { db } from "@/stores/proof-db";
import { useShareMarket } from "@/components/market-detail/useShareMarket";
import {
  applyMarketComments,
  applyMarketPriceHistory,
  fetchMarketDetail,
  MarketDetailUnavailableError,
  fetchOrderBook,
  createAuthenticatedBrowserEngineClient,
  getParticipationScore,
  mapSnapshotToOrderBook,
  deriveCategoricalOdds,
  deriveYesNoOdds,
  signTradeComment,
  validateLatestConfirmedTrades,
  latestConfirmedTradesAuthorityValid,
  type MarketPriceHistoryResponse,
  type MarketCommentsResponse,
} from "@/lib/markets";
import { NO_NOSTR_SIGNER_ERROR } from "@/lib/nostrSignerError";
import { buildTradeTicket } from "@/lib/tradeTicket";
import { hasExecutableLiquidity } from "@/components/market-detail/orderBookViewModel";
import { buildProtectedTradeTicket, type TradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import { displaySharesToFaceSubunits, faceSubunitsToDisplayShares } from "@/lib/tradeCostPreview";
import { tradeSelectionForCard, tradeSelectionForRetry } from "@/lib/tradeRetrySelection";
import type { MarketCardSelection } from "@/types/market";
import { assertNever } from "@/lib/enumDiscipline";
import { addOrderSubmitNotifications } from "@/lib/orderNotifications";
import {
  outcomeLabels,
  outcomeSetIdsForMarketBooks,
  outcomeSetMarketId,
  resolveOutcomeSets,
} from "@/lib/outcomeSets";
import { useMarketStatusLive } from "@/hooks/useMarketStatusLive";
import { useMarketTradeRecovery, type SubmittedTradeOrder } from "@/hooks/useMarketTradeRecovery";
import { useMarketDetailSnapshots, useMarketTopComments } from "@/hooks/useMarketDetailSnapshots";
import { mergeMarketFundingObservation } from "@/lib/marketFunding";
import {
  applyConfirmedTradeDelta,
  joinMarket,
  leaveMarket,
  onMarketFundingUpdated,
  onConfirmedTradeRecorded,
  onMarketHubReconnected,
  onMarketRejoined,
  onMarketResyncRequired,
  onOrderCancelled,
  onOrderBookUpdated,
  refreshMarketSnapshot,
  type LatestConfirmedTrade,
  type MarketStatusChanged,
  type MarketFundingUpdatedMessage,
} from "@/lib/marketHub";
import { createDisplayResyncRepair } from "@bitcaster/client-sdk/displayResync";
import { BitcasterEngineClient } from "@bitcaster/client-sdk/engineClient";
import {
  discoveryLimitPrice,
  type PreviewFokOrderCapacityRequest,
  type PreviewFokOrderRequest,
} from "@bitcaster/client-sdk/fokOrderPreview";
import { debounce } from "@/lib/debounce";
import { refreshOrderBook } from "@/lib/orderBookRefresh";
import { getExactUnitBalance, useWalletStore } from "@/stores/wallet";
import { useSettingsStore } from "@/stores/settings";
import { usePendingTradesStore } from "@/stores/pendingTrades";
import {
  useOrderSettlementObservations,
  type OrderSettlementObservation,
} from "@/stores/orderSettlementObservations";
import { useNotificationsStore } from "@/stores/notifications";
import { takeTradeRetryRequest, useTradeRetryRequest } from "@/stores/tradeRetryRequest";
import {
  cashuAmountToMarketSubunits,
  formatMarketSubunits,
  normalizeMarketBaseAsset,
  normalizeMarketDivisibility,
} from "@bitcaster/client-sdk/marketUnits";
import {
  BrowserCtfRangeScoreTopUpCancelledError,
  BrowserCtfRangeScoreTopUpRequiredError,
  previewBrowserCtfRangeOrderFees,
  estimateBrowserCtfRangeOrderFees,
  previewBrowserCtfRangeOrderScore,
  submitBrowserCtfRangeOrder,
  type BrowserCtfRangeOrderScorePreview,
} from "@/lib/browserCtfRangeOrderSubmission";
import {
  ParticipationScoreConsentChangedError,
  planParticipationScoreTopUp,
  type ParticipationScoreLike,
} from "@bitcaster/client-sdk/participationScore";
import { regularCtfRangeOrderFeeTotal } from "@bitcaster/client-sdk/ctfRangeOrderFeeComposition";
import { BrowserCtfRangeOrderError } from "@/lib/browserCtfRangeOrderCoordinator";
import { retryBrowserCtfRangeOrderRecovery } from "@/lib/browserCtfRangeRecoveryRetry";
import type { BrowserCtfRangeOrderFeePreview } from "@/lib/browserCtfRangeOrderSubmission";
import type {
  MarketDetail as MarketDetailType,
  ChartTimeframe,
  TradeSelection,
  TradeSide,
  OrderBook,
  PriceHistory,
  Comment,
  RelatedMarket,
  Trade,
  SellHoldingsState,
  TradeFeasibilityReason,
  ParticipationScoreOrderCost,
} from "@/types/market-detail";
import { useFokOrderPreview } from "@/hooks/useFokOrderPreview";
import { useFokOrderCapacityPreview } from "@/hooks/useFokOrderCapacityPreview";

type TopUpStage = "closed" | "modal" | "overlay";

/**
 * The order's Score charge and the Score that confirming it buys, from the
 * same SDK plan as the submission. Null when Score is off or the balance is
 * unknown.
 */
function participationScoreOrderCostFor(
  score: ParticipationScoreLike | null,
  preview: BrowserCtfRangeOrderScorePreview,
): ParticipationScoreOrderCost | null {
  if (score === null) return null;
  const plan = planParticipationScoreTopUp(score, preview.requiredScore);
  switch (plan.kind) {
    case "disabled":
      return null;
    case "sufficient":
      return { chargeScore: plan.requiredScore, purchaseScore: null };
    case "needs-top-up":
      return { chargeScore: plan.requiredScore, purchaseScore: plan.topUpScore };
    default:
      return assertNever(plan);
  }
}

function scoreTopUpRequiredMessageKey(
  status: BrowserCtfRangeScoreTopUpRequiredError["recoveryStatus"],
): string {
  switch (status) {
    case "insufficient":
      return "trade.scoreTopUpRequired";
    case "unavailable":
      return "trade.scoreRecoveryUnavailable";
    default:
      return assertNever(status);
  }
}

type TopUpReason =
  | { kind: "collateral"; required: number; baseAsset: string }
  | {
      kind: "score";
      required: number;
      recoveryStatus: "insufficient" | "unavailable";
    };

interface ActiveScoreTopUpContinuation {
  readonly intent: PendingTopUpOrderIntent;
  readonly resolve: () => void;
  readonly reject: (error: Error) => void;
}

export interface PendingTopUpOrderIntent {
  marketId: string;
  selectionKey: string;
  tradeAmount: number;
  tradeSide: TradeSide;
  comment?: string;
  baseAsset: "sat";
  required: number;
  protectedTicket: TradeTicket | null;
  previewIdentityKey: string | null;
  inputGeneration?: number;
  reviewedPurchaseScore?: number;
  /** The Buy fees that the user saw before the top-up. The order can cost at most this. */
  reviewedFeeMsat?: number;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown
  ? Omit<T, Extract<keyof T, K>>
  : never;
type DerivedMarketDetailFields =
  | "priceHistory"
  | "orderBook"
  | "outcomeOrderBooks"
  | "outcomePriceHistories"
  | "comments"
  | "recentTrades"
  | "relatedMarkets";
type MarketDetailCore = DistributiveOmit<MarketDetailType, DerivedMarketDetailFields>;
type CanonicalSliceSource = "snapshot" | "rest" | "live";
type MarketOrderBooksLoad = {
  orderBook: OrderBook;
  outcomeOrderBooks: Record<string, OrderBook>;
  fetchedOutcomeSetIds: string[];
};

const ORDER_BOOK_REFRESH_DEBOUNCE_MS = 500;
const MARKET_DETAIL_RECONCILIATION_INTERVAL_MS = 2_000;
const MARKET_DETAIL_RECOVERY_MAX_ATTEMPTS = 5;
const MARKET_DETAIL_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS = 45;
const MARKET_DETAIL_UNAVAILABLE_RECOVERY_WINDOW_MS = 90_000;
type MarketDetailLoadResult = "success" | "unavailable" | "other" | "stale";
type MarketDetailRequest = {
  routeId: string;
  generation: number;
  request: Promise<MarketDetailLoadResult>;
};

function isEngineMarketClosed(state: MarketDetailType["state"]): boolean {
  if (state == null) return false;

  switch (state) {
    case "open":
      return false;
    case "closed":
      return true;
    default:
      return assertNever(state);
  }
}

/**
 * Labels a fee-preview refusal from the typed source shortfall. Only the
 * offered asset differs by side: outcome tokens for Sell, sats for Buy.
 */
function rangeFeePreviewRefusalReason(
  error: unknown,
  tradeSide: TradeSide,
): TradeFeasibilityReason {
  if (!(error instanceof BrowserCtfRangeOrderError)) return "unavailable";
  if (error.code === "insufficient-funds") {
    switch (error.shortfall) {
      case "offered":
        switch (tradeSide) {
          case "Buy":
            return "funds";
          case "Sell":
            return "outcome-tokens";
          default:
            return assertNever(tradeSide);
        }
      case "collateral":
        return "preparation-fee-cash";
      case "mint-limits":
        return "mint-limits";
      case null:
        // An untyped shortfall cannot name the missing asset.
        return "unavailable";
      default:
        return assertNever(error.shortfall);
    }
  }
  return "unavailable";
}

function isClosedForTrading(market: MarketDetailType): boolean {
  return isEngineMarketClosed(market.state);
}

export function assertMarketAcceptsOrders(market: MarketDetailType): void {
  if (!isClosedForTrading(market)) return;
  throw new Error("This market is closed and no longer accepts orders.");
}

export function tradeSelectionIntentKey(selection: TradeSelection): string {
  return `${selection.side}:${selection.outcomeId ?? ""}`;
}

export function buildPendingTopUpOrderIntent(input: {
  market: MarketDetailType | null;
  tradeSelection: TradeSelection | null;
  tradeAmount: number;
  tradeSide: TradeSide;
  comment?: string;
  baseAsset: string | null | undefined;
  required: number;
  protectedTicket?: TradeTicket | null;
  previewIdentityKey?: string | null;
  inputGeneration?: number;
  reviewedPurchaseScore?: number;
  reviewedFeeMsat?: number;
}): PendingTopUpOrderIntent | null {
  if (!input.market || !input.tradeSelection || input.tradeAmount <= 0) return null;
  if (!Number.isFinite(input.required) || input.required < 0) return null;
  return {
    marketId: input.market.id,
    selectionKey: tradeSelectionIntentKey(input.tradeSelection),
    tradeAmount: input.tradeAmount,
    tradeSide: input.tradeSide,
    comment: input.comment?.trim() || undefined,
    baseAsset: normalizeMarketBaseAsset(input.baseAsset),
    required: Math.ceil(input.required),
    protectedTicket: input.protectedTicket ?? null,
    previewIdentityKey: input.previewIdentityKey ?? null,
    inputGeneration: input.inputGeneration,
    reviewedPurchaseScore: input.reviewedPurchaseScore,
    reviewedFeeMsat: input.reviewedFeeMsat,
  };
}

export function pendingTopUpOrderIntentMatches(
  intent: PendingTopUpOrderIntent,
  current: {
    market: MarketDetailType | null;
    tradeSelection: TradeSelection | null;
    tradeAmount: number;
    tradeSide: TradeSide;
    protectedTicket?: TradeTicket | null;
    previewIdentityKey?: string | null;
  },
): boolean {
  return (
    current.market?.id === intent.marketId &&
    current.tradeSelection != null &&
    tradeSelectionIntentKey(current.tradeSelection) === intent.selectionKey &&
    current.tradeAmount === intent.tradeAmount &&
    current.tradeSide === intent.tradeSide &&
    (intent.previewIdentityKey === null || current.previewIdentityKey === intent.previewIdentityKey)
  );
}

export function resolveTradeOrderBooks(
  market: MarketDetailType,
  tradeSelection: TradeSelection,
): {
  outcomeSets: NonNullable<ReturnType<typeof resolveOutcomeSets>>;
  selectedBook: MarketDetailType["orderBook"] | null;
  complementBook: MarketDetailType["orderBook"] | null;
} | null {
  const outcomeSets = resolveOutcomeSets(market, tradeSelection);
  if (!outcomeSets) return null;

  const bookFor = (outcomeSetId: string) =>
    market.outcomeOrderBooks?.[outcomeSetId] ??
    (outcomeSetId === outcomeSets.publicOutcomeSetId ? market.orderBook : null);

  return {
    outcomeSets,
    selectedBook: bookFor(outcomeSets.selectedOutcomeSetId),
    complementBook: bookFor(outcomeSets.complementOutcomeSetId),
  };
}

function acceptedQuotePaymentFits(ticket: TradeTicket, payment: number | null): boolean {
  if (payment === null) return false;
  switch (ticket.request.side) {
    case "Buy":
      return (
        ticket.request.maxQuotePaymentSubunits != null &&
        payment <= ticket.request.maxQuotePaymentSubunits
      );
    case "Sell":
      return (
        ticket.request.minQuotePaymentSubunits != null &&
        payment >= ticket.request.minQuotePaymentSubunits
      );
    default:
      return assertNever(ticket.request.side);
  }
}

function categoryTagIds(market: MarketDetailType): string[] {
  return market.categoryTags.map((tag) => tag.id).sort();
}

function sortedOutcomeLabels(market: MarketDetailType): string[] {
  return [...outcomeLabels(market)].sort();
}

function marketShapeMatches(current: MarketDetailType, latest: MarketDetailType): boolean {
  return (
    current.title === latest.title &&
    current.type === latest.type &&
    JSON.stringify(sortedOutcomeLabels(current)) === JSON.stringify(sortedOutcomeLabels(latest)) &&
    JSON.stringify(categoryTagIds(current)) === JSON.stringify(categoryTagIds(latest))
  );
}

export async function fetchMarketDetailWithBooks(conditionId: string): Promise<MarketDetailType> {
  let detail = await fetchMarketDetail(conditionId);
  const books = await fetchMarketOrderBooks(conditionId, detail);
  detail = {
    ...detail,
    orderBook: books.orderBook,
    outcomeOrderBooks: books.outcomeOrderBooks,
  };
  return detail;
}

async function fetchMarketOrderBooks(
  conditionId: string,
  detail: MarketDetailType,
  requireAll = false,
  signal?: AbortSignal,
  retryRefreshing = true,
  selection?: TradeSelection,
): Promise<MarketOrderBooksLoad> {
  const routes = outcomeSetIdsForMarketBooks(detail);
  // Composite complements share their primitive's public route.
  const pair = selection && resolveOutcomeSets(detail, selection);
  const outcomeSetIds = selection
    ? routes.filter(
        (id) => id === pair?.selectedOutcomeSetId || id === pair?.complementOutcomeSetId,
      )
    : routes;
  if (outcomeSetIds.length === 0) {
    return {
      orderBook: detail.orderBook,
      outcomeOrderBooks: detail.outcomeOrderBooks ?? {},
      fetchedOutcomeSetIds: [],
    };
  }

  const entries = (
    await Promise.allSettled(
      outcomeSetIds.map(async (outcomeSetId) => {
        try {
          const marketId = outcomeSetMarketId(conditionId, outcomeSetId);
          return [
            outcomeSetId,
            await (!retryRefreshing
              ? fetchOrderBook(marketId, signal, { retryRefreshing: false })
              : signal
                ? fetchOrderBook(marketId, signal)
                : fetchOrderBook(marketId)),
          ] as const;
        } catch (error) {
          if (requireAll) throw error;
          return null;
        }
      }),
    )
  )
    .map((result) => {
      if (result.status === "rejected") throw result.reason;
      return result.value;
    })
    .filter((entry): entry is readonly [string, OrderBook] => entry != null);

  if (entries.length > 0) {
    const fetchedOutcomeSetIds = entries.map(([outcomeSetId]) => outcomeSetId);
    const outcomeOrderBooks = {
      ...(detail.outcomeOrderBooks ?? {}),
      ...Object.fromEntries(entries),
    };
    const defaultOrderBook = outcomeOrderBooks[routes[0]] ?? detail.orderBook;
    return {
      orderBook: defaultOrderBook,
      outcomeOrderBooks,
      fetchedOutcomeSetIds,
    };
  }

  return {
    orderBook: detail.orderBook,
    outcomeOrderBooks: detail.outcomeOrderBooks ?? {},
    fetchedOutcomeSetIds: [],
  };
}

export type MarketDetailDataState = {
  /** Route condition currently allowed to write into this state. */
  activeRouteId: string | null;
  marketId: string | null;
  core: MarketDetailCore | null;
  historyStatuses: Partial<
    Record<ChartTimeframe, NonNullable<MarketDetailType["priceHistoryStatus"]>>
  >;
  commentsUnavailable: boolean;
  confirmedTradesByConditionId: Record<string, LatestConfirmedTrade[]>;
  registeredPrimitiveOutcomeIdsByConditionId: Record<string, string[]>;
  booksByMarketId: Record<string, Record<string, OrderBook>>;
  bookSourcesByMarketId: Record<string, Record<string, CanonicalSliceSource>>;
  historiesByMarketId: Record<
    string,
    Partial<Record<ChartTimeframe, Record<string, PriceHistory>>>
  >;
  enrichmentByMarketId: Record<
    string,
    {
      comments: Comment[];
      recentTrades: Trade[];
      relatedMarkets: RelatedMarket[];
    }
  >;
};

export type MarketDetailDataAction =
  | {
      type: "commentsUnavailableChanged";
      marketId: string;
      unavailable: boolean;
    }
  | {
      type: "historyStatusChanged";
      marketId: string;
      timeframe: ChartTimeframe;
      status: NonNullable<MarketDetailType["priceHistoryStatus"]>;
    }
  | {
      type: "marketFundingUpdated";
      observation: MarketFundingUpdatedMessage;
    }
  | {
      type: "routeChanged";
      routeId: string | null;
    }
  | {
      type: "marketSnapshotLoaded";
      detail: MarketDetailType;
      expectedRouteId?: string;
    }
  | {
      type: "marketSubmitRefreshLoaded";
      detail: MarketDetailType;
      booksByOutcomeSetId: Record<string, OrderBook>;
      replaceOutcomeSetIds: string[];
      expectedRouteId?: string;
    }
  | {
      type: "booksLoaded";
      marketId: string;
      booksByOutcomeSetId: Record<string, OrderBook>;
      replaceOutcomeSetIds: string[];
      expectedRouteId?: string;
    }
  | {
      type: "orderBookUpdated";
      marketId: string;
      outcomeSetId: string;
      orderBook: OrderBook;
      expectedRouteId?: string;
    }
  | {
      type: "historyLoaded";
      marketId: string;
      timeframe: ChartTimeframe;
      historiesByOutcomeSetId: Record<string, PriceHistory>;
      expectedRouteId?: string;
    }
  | {
      type: "historyInvalidated";
      marketId: string;
      timeframe: ChartTimeframe;
    }
  | {
      type: "marketStatusChanged";
      status: MarketStatusChanged;
      expectedRouteId?: string;
    }
  | {
      type: "confirmedTradeRecorded";
      conditionId: string;
      trade: LatestConfirmedTrade;
      expectedRouteId?: string;
    }
  | {
      type: "commentsLoaded";
      marketId: string;
      comments: Comment[];
      expectedRouteId?: string;
    };

const emptyMarketDetailDataState: MarketDetailDataState = {
  activeRouteId: null,
  marketId: null,
  core: null,
  historyStatuses: {},
  commentsUnavailable: false,
  confirmedTradesByConditionId: {},
  registeredPrimitiveOutcomeIdsByConditionId: {},
  booksByMarketId: {},
  bookSourcesByMarketId: {},
  historiesByMarketId: {},
  enrichmentByMarketId: {},
};

function emptyPriceHistory(timeframe: ChartTimeframe): PriceHistory {
  return { timeframe, data: [] };
}

function emptyOrderBook(): OrderBook {
  return { bids: [], asks: [], spread: 0 };
}

function currentTradePreviewIdentityKey(routeId: string): string {
  const settings = useSettingsStore.getState();
  return [
    routeId,
    settings.nostrSignerMode,
    settings.nostrProfile?.pubkey ?? "anonymous",
    getNostrSignerRevision(),
    activeBrowserWalletScopeId() ?? "no-wallet",
  ].join("\u0000");
}

function primaryOutcomeSetId(
  market: Parameters<typeof outcomeSetIdsForMarketBooks>[0],
): string | null {
  return outcomeSetIdsForMarketBooks(market)[0] ?? null;
}

function marketCoreFromDetail(detail: MarketDetailType): MarketDetailCore {
  const core = { ...detail } as Record<string, unknown>;
  delete core.priceHistory;
  delete core.orderBook;
  delete core.outcomeOrderBooks;
  delete core.outcomePriceHistories;
  delete core.comments;
  delete core.recentTrades;
  delete core.relatedMarkets;
  return core as MarketDetailCore;
}

export function booksByOutcomeSetFromDetail(
  detail: MarketDetailType,
  onlyOutcomeSetIds?: readonly string[],
): Record<string, OrderBook> {
  const result: Record<string, OrderBook> = {};
  const outcomeSetIds = onlyOutcomeSetIds ?? outcomeSetIdsForMarketBooks(detail);
  for (const [index, outcomeSetId] of outcomeSetIds.entries()) {
    const book =
      detail.outcomeOrderBooks?.[outcomeSetId] ??
      (!onlyOutcomeSetIds && index === 0 ? detail.orderBook : undefined);
    if (book) result[outcomeSetId] = book;
  }
  return result;
}

function historiesByOutcomeSetFromDetail(
  detail: MarketDetailType,
  timeframe: ChartTimeframe,
): Record<string, PriceHistory> {
  const result: Record<string, PriceHistory> = {};
  const outcomeSetIds = outcomeSetIdsForMarketBooks(detail);
  if (detail.type === "categorical") {
    for (const outcomeSetId of outcomeSetIds) {
      const history = detail.outcomePriceHistories[outcomeSetId];
      if (history?.timeframe === timeframe) result[outcomeSetId] = history;
    }
    return result;
  }

  const primary = primaryOutcomeSetId(detail);
  if (primary && detail.priceHistory.timeframe === timeframe) {
    result[primary] = result[primary] ?? detail.priceHistory;
  }
  return result;
}

function historiesByOutcomeSetFromResponse(
  market: MarketDetailType,
  response: MarketPriceHistoryResponse,
): {
  timeframe: ChartTimeframe;
  historiesByOutcomeSetId: Record<string, PriceHistory>;
} {
  const withHistory = applyMarketPriceHistory(market, response);
  const timeframe = response.timeframe as ChartTimeframe;
  return {
    timeframe,
    historiesByOutcomeSetId:
      market.type === "categorical"
        ? Object.fromEntries(
            outcomeSetIdsForMarketBooks(market).map((outcomeSetId) => [
              outcomeSetId,
              withHistory.type === "categorical"
                ? (withHistory.outcomePriceHistories[outcomeSetId] ?? {
                    ...withHistory.priceHistory,
                    data: [],
                  })
                : { ...withHistory.priceHistory, data: [] },
            ]),
          )
        : historiesByOutcomeSetFromDetail(withHistory, timeframe),
  };
}

function sourceMapFor<T>(
  slices: Record<string, T>,
  source: CanonicalSliceSource,
): Record<string, CanonicalSliceSource> {
  return Object.fromEntries(Object.keys(slices).map((key) => [key, source] as const));
}

function mergeBookUpdates(
  currentBooks: Record<string, OrderBook>,
  currentSources: Record<string, CanonicalSliceSource>,
  incomingBooks: Record<string, OrderBook>,
  replaceOutcomeSetIds: string[],
  source: CanonicalSliceSource,
): {
  books: Record<string, OrderBook>;
  sources: Record<string, CanonicalSliceSource>;
} {
  const books = { ...currentBooks };
  const sources = { ...currentSources };
  for (const outcomeSetId of replaceOutcomeSetIds) {
    const book = incomingBooks[outcomeSetId];
    if (!book) continue;
    if (source === "rest" && sources[outcomeSetId] === "live") continue;
    books[outcomeSetId] = book;
    sources[outcomeSetId] = source;
  }
  return { books, sources };
}

function commentsFromResponse(
  market: MarketDetailType,
  response: MarketCommentsResponse,
): Comment[] {
  return applyMarketComments(market, response).comments;
}

function compareConfirmedTradeOrder(
  left: LatestConfirmedTrade,
  right: LatestConfirmedTrade,
): number {
  if (left.eventOrder === right.eventOrder) return 0;
  return left.eventOrder < right.eventOrder ? -1 : 1;
}

function confirmedTradeFactsEqual(
  left: LatestConfirmedTrade,
  right: LatestConfirmedTrade,
): boolean {
  return (
    left.primitiveOutcomeId === right.primitiveOutcomeId &&
    left.fillId === right.fillId &&
    left.executedAt === right.executedAt &&
    left.eventOrder === right.eventOrder &&
    left.priceTick === right.priceTick &&
    left.divisibility === right.divisibility &&
    left.faceAmountSubunits === right.faceAmountSubunits
  );
}

/** Merge a REST snapshot with the session overlay without allowing stale REST
 * completion to move a newer committed live fill backward. */
function mergeConfirmedTradeRecords(
  current: readonly LatestConfirmedTrade[],
  incoming: readonly LatestConfirmedTrade[],
): LatestConfirmedTrade[] {
  const byOutcome = new Map<string, LatestConfirmedTrade>();
  const byFill = new Map<string, LatestConfirmedTrade>();
  const add = (trade: LatestConfirmedTrade) => {
    const duplicateFill = byFill.get(trade.fillId);
    if (duplicateFill) {
      // A fill ID is an immutable authority identity. Only a byte-for-byte
      // duplicate is idempotent; a changed payload is invalid regardless of
      // its event order and must never replace the accepted live fill.
      if (!confirmedTradeFactsEqual(duplicateFill, trade)) return;
      return;
    }
    const previous = byOutcome.get(trade.primitiveOutcomeId);
    if (previous && compareConfirmedTradeOrder(previous, trade) >= 0) return;
    if (previous) byFill.delete(previous.fillId);
    byOutcome.set(trade.primitiveOutcomeId, trade);
    byFill.set(trade.fillId, trade);
  };
  for (const trade of current) add(trade);
  for (const trade of incoming) add(trade);
  return [...byOutcome.values()].sort((left, right) => {
    if (left.primitiveOutcomeId === right.primitiveOutcomeId) {
      return compareConfirmedTradeOrder(left, right);
    }
    return left.primitiveOutcomeId < right.primitiveOutcomeId ? -1 : 1;
  });
}

function applyConfirmedTradePrices(
  market: MarketDetailCore,
  confirmedTrades: readonly LatestConfirmedTrade[],
): MarketDetailCore {
  // Keep the composed market's bounded trade representation in lockstep with
  // the reducer overlay. Trade-book consumers must see the same
  // monotonic state that the detail projections render.
  const withConfirmedTrades = {
    ...market,
    latestConfirmedTrades: [...confirmedTrades],
  } as MarketDetailCore;
  if (market.latestConfirmedTradesValid === false && confirmedTrades.length === 0) {
    if (market.type === "yesno") {
      return { ...withConfirmedTrades, currentOdds: { yes: null, no: null } } as MarketDetailCore;
    }
    if (market.type === "categorical") {
      return {
        ...withConfirmedTrades,
        outcomes: market.outcomes.map((outcome) => ({ ...outcome, odds: null })),
      } as MarketDetailCore;
    }
    return { ...withConfirmedTrades, currentPrice: null } as MarketDetailCore;
  }
  if (market.type === "yesno") {
    return {
      ...withConfirmedTrades,
      currentOdds: deriveYesNoOdds(confirmedTrades, market.registeredPrimitiveOutcomeIds ?? []),
    } as MarketDetailCore;
  }

  if (market.type === "categorical") {
    const odds = deriveCategoricalOdds(
      confirmedTrades,
      market.registeredPrimitiveOutcomeIds ?? market.outcomes.map((outcome) => outcome.id),
    );
    return {
      ...withConfirmedTrades,
      outcomes: market.outcomes.map((outcome) => ({
        ...outcome,
        odds: odds[outcome.id] ?? null,
      })),
    } as MarketDetailCore;
  }

  // Numeric markets have no public authoritative trade representation yet.
  // HI/LO probability ticks must not be interpolated into a native numeric
  // value, so keep the current value unavailable until that representation
  // exists in the contract.
  return { ...withConfirmedTrades, currentPrice: null } as MarketDetailCore;
}

export function createMarketDetailDataState(detail: MarketDetailType): MarketDetailDataState {
  const booksByOutcomeSetId = booksByOutcomeSetFromDetail(detail);
  const historiesByOutcomeSetId = historiesByOutcomeSetFromDetail(
    detail,
    detail.priceHistory.timeframe,
  );
  return {
    activeRouteId: detail.id,
    marketId: detail.id,
    core: marketCoreFromDetail(detail),
    historyStatuses: {},
    commentsUnavailable: false,
    confirmedTradesByConditionId: {
      [detail.id]: detail.latestConfirmedTrades ?? [],
    },
    registeredPrimitiveOutcomeIdsByConditionId: {
      [detail.id]: detail.registeredPrimitiveOutcomeIds ?? [],
    },
    booksByMarketId: {
      [detail.id]: booksByOutcomeSetId,
    },
    bookSourcesByMarketId: {
      [detail.id]: sourceMapFor(booksByOutcomeSetId, "snapshot"),
    },
    historiesByMarketId: {
      [detail.id]: {
        [detail.priceHistory.timeframe]: historiesByOutcomeSetId,
      },
    },
    enrichmentByMarketId: {
      [detail.id]: {
        comments: detail.comments,
        recentTrades: detail.recentTrades,
        relatedMarkets: detail.relatedMarkets,
      },
    },
  };
}

function emptyMarketDetailDataStateForRoute(routeId: string | null): MarketDetailDataState {
  return {
    ...emptyMarketDetailDataState,
    activeRouteId: routeId,
  };
}

function withSnapshotLoaded(
  state: MarketDetailDataState,
  detail: MarketDetailType,
): MarketDetailDataState {
  if (!state.core || state.marketId !== detail.id) {
    return createMarketDetailDataState(detail);
  }

  const currentConfirmedTrades = state.confirmedTradesByConditionId[detail.id] ?? [];
  const previousIds = state.core.registeredPrimitiveOutcomeIds ?? [];
  const incomingIds = detail.registeredPrimitiveOutcomeIds ?? [];
  const samePriceContext =
    state.core.type === detail.type &&
    state.core.divisibility === detail.divisibility &&
    previousIds.length === incomingIds.length &&
    previousIds.every((id) => incomingIds.includes(id));
  const incomingValid =
    detail.latestConfirmedTradesValid !== false &&
    latestConfirmedTradesAuthorityValid(
      detail.latestConfirmedTrades,
      incomingIds,
      detail.divisibility,
    );
  const retainedValid =
    (state.core.latestConfirmedTradesValid !== false || currentConfirmedTrades.length > 0) &&
    latestConfirmedTradesAuthorityValid(
      currentConfirmedTrades,
      previousIds,
      state.core.divisibility,
    );
  // Registration and denominator are immutable. Keep them with the observation
  // they validated; a broken refresh must not reinterpret a retained price.
  const retainPriceContext = retainedValid && (!incomingValid || !samePriceContext);
  const incomingCore = marketCoreFromDetail(detail);
  const core = retainPriceContext
    ? ({
        ...incomingCore,
        type: state.core.type,
        divisibility: state.core.divisibility,
        registeredPrimitiveOutcomeIds: previousIds,
        outcomes: state.core.outcomes,
        latestConfirmedTradesValid: state.core.latestConfirmedTradesValid,
        priceRefreshUnavailable: true,
      } as MarketDetailCore)
    : { ...incomingCore, priceRefreshUnavailable: false };
  const incomingConfirmedTrades = retainPriceContext
    ? []
    : validateLatestConfirmedTrades(
        detail.latestConfirmedTrades,
        detail.registeredPrimitiveOutcomeIds ?? [],
        detail.divisibility,
      );
  const confirmedTradesByConditionId = {
    ...state.confirmedTradesByConditionId,
    [detail.id]: mergeConfirmedTradeRecords(currentConfirmedTrades, incomingConfirmedTrades),
  };
  const registeredPrimitiveOutcomeIdsByConditionId = {
    ...state.registeredPrimitiveOutcomeIdsByConditionId,
    [detail.id]: core.registeredPrimitiveOutcomeIds ?? [],
  };

  return {
    ...state,
    core: {
      ...core,
      ...mergeMarketFundingObservation(state.core, {
        ammBotBudgetSubunits: detail.ammBotBudgetSubunits,
        fundingRevision: detail.fundingRevision ?? null,
      }),
    },
    confirmedTradesByConditionId,
    registeredPrimitiveOutcomeIdsByConditionId,
  };
}

export function marketDetailDataReducer(
  state: MarketDetailDataState,
  action: MarketDetailDataAction,
): MarketDetailDataState {
  switch (action.type) {
    case "marketFundingUpdated": {
      const { observation } = action;
      const core = state.core;
      if (
        !core ||
        state.activeRouteId !== observation.conditionId ||
        state.marketId !== observation.conditionId
      )
        return state;
      const funding = mergeMarketFundingObservation(core, observation);
      if (
        funding.ammBotBudgetSubunits === core.ammBotBudgetSubunits &&
        funding.fundingRevision === (core.fundingRevision ?? null)
      )
        return state;
      return { ...state, core: { ...core, ...funding } };
    }
    case "routeChanged":
      return emptyMarketDetailDataStateForRoute(action.routeId);
    case "marketSnapshotLoaded": {
      const expectedRouteId = action.expectedRouteId ?? action.detail.id;
      if (state.activeRouteId !== expectedRouteId || action.detail.id !== expectedRouteId) {
        return state;
      }
      return withSnapshotLoaded(state, action.detail);
    }
    case "marketSubmitRefreshLoaded": {
      const expectedRouteId = action.expectedRouteId ?? action.detail.id;
      if (state.activeRouteId !== expectedRouteId || action.detail.id !== expectedRouteId) {
        return state;
      }
      const next = withSnapshotLoaded(state, action.detail);
      if (next.marketId !== action.detail.id) return next;
      const currentBooks = next.booksByMarketId[action.detail.id] ?? {};
      const currentSources = next.bookSourcesByMarketId[action.detail.id] ?? {};
      const merged = mergeBookUpdates(
        currentBooks,
        currentSources,
        action.booksByOutcomeSetId,
        action.replaceOutcomeSetIds,
        "rest",
      );
      return {
        ...next,
        booksByMarketId: {
          ...next.booksByMarketId,
          [action.detail.id]: merged.books,
        },
        bookSourcesByMarketId: {
          ...next.bookSourcesByMarketId,
          [action.detail.id]: merged.sources,
        },
      };
    }
    case "booksLoaded": {
      const expectedRouteId = action.expectedRouteId ?? action.marketId;
      if (state.activeRouteId !== expectedRouteId) return state;
      if (state.marketId !== action.marketId) return state;
      const merged = mergeBookUpdates(
        state.booksByMarketId[action.marketId] ?? {},
        state.bookSourcesByMarketId[action.marketId] ?? {},
        action.booksByOutcomeSetId,
        action.replaceOutcomeSetIds,
        "rest",
      );
      return {
        ...state,
        booksByMarketId: {
          ...state.booksByMarketId,
          [action.marketId]: merged.books,
        },
        bookSourcesByMarketId: {
          ...state.bookSourcesByMarketId,
          [action.marketId]: merged.sources,
        },
      };
    }
    case "orderBookUpdated": {
      const expectedRouteId = action.expectedRouteId ?? action.marketId;
      if (state.activeRouteId !== expectedRouteId) return state;
      if (state.marketId !== action.marketId) return state;
      return {
        ...state,
        booksByMarketId: {
          ...state.booksByMarketId,
          [action.marketId]: {
            ...(state.booksByMarketId[action.marketId] ?? {}),
            [action.outcomeSetId]: action.orderBook,
          },
        },
        bookSourcesByMarketId: {
          ...state.bookSourcesByMarketId,
          [action.marketId]: {
            ...(state.bookSourcesByMarketId[action.marketId] ?? {}),
            [action.outcomeSetId]: "live",
          },
        },
      };
    }
    case "commentsUnavailableChanged": {
      if (state.activeRouteId !== action.marketId || state.marketId !== action.marketId)
        return state;
      if (state.commentsUnavailable === action.unavailable) return state;
      return { ...state, commentsUnavailable: action.unavailable };
    }
    case "historyStatusChanged": {
      if (state.activeRouteId !== action.marketId || state.marketId !== action.marketId)
        return state;
      if (state.historyStatuses[action.timeframe] === action.status) return state;
      return {
        ...state,
        historyStatuses: { ...state.historyStatuses, [action.timeframe]: action.status },
      };
    }
    case "historyLoaded": {
      const expectedRouteId = action.expectedRouteId ?? action.marketId;
      if (state.activeRouteId !== expectedRouteId) return state;
      if (state.marketId !== action.marketId) return state;
      const historiesForMarket = state.historiesByMarketId[action.marketId] ?? {};
      return {
        ...state,
        historyStatuses: { ...state.historyStatuses, [action.timeframe]: "ready" },
        historiesByMarketId: {
          ...state.historiesByMarketId,
          [action.marketId]: {
            ...historiesForMarket,
            [action.timeframe]: action.historiesByOutcomeSetId,
          },
        },
      };
    }
    case "historyInvalidated": {
      if (state.activeRouteId !== action.marketId) return state;
      // Every selected range is refreshed on subscription. Keep its last
      // snapshot available while that refresh is pending or unavailable.
      const cached = state.historiesByMarketId[action.marketId] ?? {};
      return {
        ...state,
        historyStatuses: Object.fromEntries(
          Object.keys(cached).map((range) => [range, "refreshing"]),
        ),
      };
    }
    case "marketStatusChanged": {
      const expectedRouteId = action.expectedRouteId ?? action.status.conditionId;
      if (state.activeRouteId !== expectedRouteId) return state;
      const core = state.core;
      if (!core || core.id !== action.status.conditionId) return state;
      return {
        ...state,
        core: {
          ...core,
          state: action.status.state,
          resolution: {
            ...core.resolution,
            ...(action.status.finalOutcome ? { finalOutcome: action.status.finalOutcome } : {}),
          },
        } as MarketDetailCore,
      };
    }
    case "confirmedTradeRecorded": {
      const expectedRouteId = action.expectedRouteId ?? action.conditionId;
      if (state.activeRouteId !== expectedRouteId) return state;
      if (state.marketId !== action.conditionId) return state;
      const current = state.confirmedTradesByConditionId[action.conditionId] ?? [];
      const allowedPrimitiveOutcomeIds =
        state.registeredPrimitiveOutcomeIdsByConditionId[action.conditionId] ?? [];
      // SignalR is a best-effort overlay, but it still crosses the same
      // authority boundary as REST. Reject malformed wire facts before the
      // merge can turn a validator failure into an empty no-trade snapshot.
      const incomingValidated = validateLatestConfirmedTrades(
        [action.trade],
        allowedPrimitiveOutcomeIds,
        state.core?.divisibility ?? 0,
      );
      if (incomingValidated.length !== 1 || incomingValidated[0] !== action.trade) return state;
      const acceptedDuplicate = current.find((trade) =>
        confirmedTradeFactsEqual(trade, action.trade),
      );
      if (acceptedDuplicate) return state;
      const next = applyConfirmedTradeDelta(
        action.conditionId,
        allowedPrimitiveOutcomeIds,
        current,
        {
          conditionId: action.conditionId,
          latestConfirmedTrade: action.trade,
        },
      );
      const canonicalNext = [...next].sort((left, right) => {
        if (left.primitiveOutcomeId === right.primitiveOutcomeId) {
          return compareConfirmedTradeOrder(left, right);
        }
        return left.primitiveOutcomeId < right.primitiveOutcomeId ? -1 : 1;
      });
      const validated = validateLatestConfirmedTrades(
        canonicalNext,
        allowedPrimitiveOutcomeIds,
        state.core?.divisibility ?? 0,
      );
      if (validated.length !== canonicalNext.length) return state;
      // Keep the headline overlay independent of chart snapshots.
      if (!validated.includes(action.trade)) return state;
      return {
        ...state,
        core: state.core
          ? {
              ...state.core,
              priceRefreshUnavailable:
                state.core.priceRefreshUnavailable ||
                state.core.latestConfirmedTradesValid === false,
            }
          : null,
        confirmedTradesByConditionId: {
          ...state.confirmedTradesByConditionId,
          [action.conditionId]: validated,
        },
      };
    }
    case "commentsLoaded": {
      const expectedRouteId = action.expectedRouteId ?? action.marketId;
      if (state.activeRouteId !== expectedRouteId) return state;
      if (state.marketId !== action.marketId) return state;
      {
        const current = state.enrichmentByMarketId[action.marketId] ?? {
          comments: [],
          recentTrades: [],
          relatedMarkets: [],
        };
        return {
          ...state,
          enrichmentByMarketId: {
            ...state.enrichmentByMarketId,
            [action.marketId]: {
              ...current,
              comments: action.comments,
            },
          },
        };
      }
    }
    default:
      return assertNever(action);
  }
}

export function composeMarketDetail(
  state: MarketDetailDataState,
  timeframe: ChartTimeframe,
): MarketDetailType | null {
  const core = state.core;
  if (!core || state.activeRouteId !== core.id) return null;

  const primary = primaryOutcomeSetId(core);
  const historiesForTimeframe = state.historiesByMarketId[core.id]?.[timeframe] ?? {};
  const fallbackHistory = emptyPriceHistory(timeframe);
  const priceHistory = (primary ? historiesForTimeframe[primary] : undefined) ?? fallbackHistory;
  const booksByOutcomeSetId = state.booksByMarketId[core.id] ?? {};
  const confirmedTrades = state.confirmedTradesByConditionId[core.id] ?? [];
  const oddsAlignedCore = applyConfirmedTradePrices(core, confirmedTrades);
  const enrichment = state.enrichmentByMarketId[core.id] ?? {
    comments: [],
    recentTrades: [],
    relatedMarkets: [],
  };
  const orderBook = (primary ? booksByOutcomeSetId[primary] : undefined) ?? emptyOrderBook();
  const base = {
    ...oddsAlignedCore,
    priceHistoryStatus:
      state.historyStatuses[timeframe] ?? (priceHistory.asOf ? "ready" : "loading"),
    priceHistory,
    orderBook,
    outcomeOrderBooks: booksByOutcomeSetId,
    comments: enrichment.comments,
    commentsUnavailable: state.commentsUnavailable,
    recentTrades: enrichment.recentTrades,
    relatedMarkets: enrichment.relatedMarkets,
  };

  if (core.type === "categorical") {
    const categoricalCore = oddsAlignedCore as Extract<MarketDetailType, { type: "categorical" }>;
    return {
      ...base,
      type: "categorical",
      outcomes: categoricalCore.outcomes,
      outcomePriceHistories: historiesForTimeframe,
      outcomeOrderBooks: base.outcomeOrderBooks,
    };
  }

  return base as MarketDetailType;
}

function tradeFeeConsentKey(input: {
  market: MarketDetailType;
  mintUrl: string;
  ticket: TradeTicket;
  previewIdentityKey: string;
  selectedSellHoldingVersion: string;
  recoveryInvalidationKey: string;
}): string {
  const { market, ...consent } = input;
  return JSON.stringify({
    ...consent,
    market: {
      id: market.id,
      type: market.type,
      baseAsset: market.baseAsset,
      divisibility: market.divisibility,
      // Preserve the shared parser's raw identity inputs, including its string
      // and name fallback forms. Price, color, and other display fields do not
      // change preparation. This key does not validate or normalize outcomes.
      outcomes: market.outcomes?.map((outcome) =>
        typeof outcome === "object" && outcome !== null
          ? { id: outcome.id, label: outcome.label, name: (outcome as { name?: unknown }).name }
          : outcome,
      ),
    },
  });
}

export function MarketDetailPage() {
  const { id } = useParams();
  const navigate = useNavigate();
  const location = useLocation();
  // Only the successful creation flow supplies this route-local acknowledgement.
  // It is a presentation hint, never registration or spending authority.
  const acknowledgement = location.state?.createdMarket as
    | { conditionId?: string; acknowledgedAt?: number }
    | undefined;
  // History keeps route state after a reload or Back navigation. Only a fresh
  // acknowledgement can own a preparation deadline. Capture this decision for
  // this navigation so ordinary rerenders cannot remove an active deadline.
  const acknowledgedAt = useMemo(() => {
    const timestamp = acknowledgement?.acknowledgedAt;
    if (acknowledgement?.conditionId !== id || typeof timestamp !== "number") return null;
    const age = Date.now() - timestamp;
    return Number.isFinite(timestamp) &&
      age >= 0 &&
      age < MARKET_DETAIL_UNAVAILABLE_RECOVERY_WINDOW_MS
      ? timestamp
      : null;
  }, [acknowledgement?.acknowledgedAt, acknowledgement?.conditionId, id, location.key]);
  const [preparationExpired, setPreparationExpired] = useState(false);
  const preparingCreation = acknowledgedAt !== null && !preparationExpired;
  const { t } = useTranslation();
  const currentRouteId = id ?? null;
  const activeRouteIdRef = useRef<string | null>(currentRouteId);
  const routeGenerationRef = useRef(0);
  const depthReadAbortRef = useRef<AbortController | null>(null);
  const marketLoadRequestTokenRef = useRef(0);
  const marketDetailRequestRef = useRef<MarketDetailRequest | null>(null);
  const [previewMarketRevision, setPreviewMarketRevision] = useState(0);
  // Update this during render so a promise that resolves between route render
  // and the route effect cannot write the previous condition into state.
  activeRouteIdRef.current = currentRouteId;
  const isCurrentRoute = useCallback(
    (routeId: string, generation: number) =>
      activeRouteIdRef.current === routeId && routeGenerationRef.current === generation,
    [],
  );
  const invalidatePreviewForMarket = useCallback(() => {
    setPreviewMarketRevision((revision) => revision + 1);
  }, []);
  const activeMintUrl = useWalletStore((s) => s.activeMintUrl);
  const walletMnemonic = useWalletStore((s) => s.mnemonic);
  const signerRevision = useSyncExternalStore(
    subscribeToNostrSignerRevision,
    getNostrSignerRevision,
    getNostrSignerRevision,
  );
  // The final order notice replaces the settling notice before the wallet
  // applies the result. Keep this identity for the recovery notice.
  const [submittedTradeOrder, setSubmittedTradeOrder] = useState<SubmittedTradeOrder | null>(null);
  const tradeRecovery = useMarketTradeRecovery({
    mnemonic: walletMnemonic,
    conditionId: currentRouteId,
    signerRevision,
    submittedOrder: submittedTradeOrder,
  });
  const recoveryInvalidationKeyRef = useRef(tradeRecovery.invalidationKey);
  recoveryInvalidationKeyRef.current = tradeRecovery.invalidationKey;
  const addPendingTrade = usePendingTradesStore((s) => s.add);
  const nostrSignerMode = useSettingsStore((s) => s.nostrSignerMode);
  const nostrProfilePubkey = useSettingsStore((s) => s.nostrProfile?.pubkey ?? null);
  // Data state
  const [marketData, dispatchMarketData] = useReducer(
    marketDetailDataReducer,
    emptyMarketDetailDataState,
  );
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<"unavailable" | "failed" | "preparation-delayed" | null>(null);
  const [detailUnavailable, setDetailUnavailable] = useState(false);

  // UI state
  const [chartTimeframe, setChartTimeframe] = useState<ChartTimeframe>("7d");
  const market = useMemo(
    () =>
      marketData.activeRouteId === currentRouteId
        ? composeMarketDetail(marketData, chartTimeframe)
        : null,
    [currentRouteId, marketData, chartTimeframe],
  );
  // The route effect runs after the first render. Derive this transition state
  // from the reducer-owned route key so a new route cannot briefly render the
  // previous request's error or a false "not found" state.
  const routeTransitioning = marketData.activeRouteId !== currentRouteId;
  const isFullyEmptyBook = (() => {
    if (market === null) return false;
    const routes = outcomeSetIdsForMarketBooks(market);
    const sources = marketData.bookSourcesByMarketId[market.id] ?? {};
    const books = marketData.booksByMarketId[market.id] ?? {};
    return (
      routes.length > 0 &&
      routes.every((route) => {
        const book = books[route];
        return (
          (sources[route] === "rest" || sources[route] === "live") &&
          book !== undefined &&
          !hasExecutableLiquidity({ book, divisibility: market.divisibility, side: "Buy" }) &&
          !hasExecutableLiquidity({ book, divisibility: market.divisibility, side: "Sell" })
        );
      })
    );
  })();
  // Error categories belong to the route. Translation belongs to this render;
  // changing language must not restart reads or reset an unsent trade draft.
  const visibleError =
    routeTransitioning || error === null
      ? null
      : error === "preparation-delayed"
        ? t("market.preparationDelayed")
        : error === "unavailable"
          ? t("market.detailsUnavailable")
          : "Failed to load market. Please check that the mint is running.";
  const marketBaseAsset = market ? normalizeMarketBaseAsset(market.baseAsset) : "sat";
  const [tradeSelection, setTradeSelection] = useState<TradeSelection | null>(null);
  const [tradeAmount, setTradeAmount] = useState(0);
  const [tradeComment, setTradeComment] = useState("");
  const tradeInputGenerationRef = useRef(0);
  const [tradeSide, setTradeSide] = useState<TradeSide>("Buy");
  const [tradeSubmitStatus, setTradeSubmitStatus] = useState<{
    kind: "info" | "success" | "error";
    message: string;
    /** The message names Participation Score, so the term's help goes next to it. */
    participationScoreHelp?: boolean;
    /** A halted earlier operation blocks this order. The user can retry it here. */
    onRetry?: () => void;
    reviewedFeeFacts?: BrowserCtfRangeOrderFeePreview | null;
    reviewedFeeIdentityKey?: string;
    /** A matched order that waits for its authoritative final status. */
    settlingOrder?: SubmittedTradeOrder;
  } | null>(null);
  const settlingOrder = tradeSubmitStatus?.settlingOrder ?? null;
  useEffect(() => {
    if (settlingOrder === null) return;
    // The order status reader publishes these observations after each
    // lifecycle or settlement notification. Replace the notice only with an
    // observation for the same order, wallet, and route.
    const settle = (observation: OrderSettlementObservation | undefined) => {
      if (
        observation?.walletId !== settlingOrder.walletId ||
        observation.marketId !== settlingOrder.marketId
      )
        return;
      const notice = settledOrderNotice(observation.status, t);
      if (notice === null) return;
      setTradeSubmitStatus((current) =>
        current?.settlingOrder === settlingOrder ? notice : current,
      );
    };
    settle(useOrderSettlementObservations.getState().byOrderId[settlingOrder.orderId]);
    return useOrderSettlementObservations.subscribe((state) =>
      settle(state.byOrderId[settlingOrder.orderId]),
    );
  }, [settlingOrder, t]);
  const clearCompletedTradeNotice = useCallback(() => {
    setTradeSubmitStatus((status) => {
      if (status === null) return null;
      switch (status.kind) {
        case "success":
          return null;
        case "info":
        case "error":
          return status;
        default:
          return assertNever(status.kind);
      }
    });
  }, []);
  const [tradeFeasibilityResult, setTradeFeasibility] = useState<{
    key: string;
    canBack: boolean;
    reason?: TradeFeasibilityReason;
    message?: string;
  } | null>(null);
  const [isTradeSubmitting, setIsTradeSubmitting] = useState(false);
  const [quoteRefreshWait, setQuoteRefreshWait] = useState<"waiting" | "stopping" | null>(null);
  const quoteRefreshAbortRef = useRef<AbortController | null>(null);
  const [rangeFeePreview, setRangeFeePreview] = useState<{
    key: string;
    feeFacts: BrowserCtfRangeOrderFeePreview;
    // Undefined while pending, null when the Score preview failed.
    scorePreview?: BrowserCtfRangeOrderScorePreview | null;
    /** The sats that a Buy can spend. Null when the wallet could not read them. */
    balanceMsat?: number | null;
  } | null>(null);
  const [feeFactsRefreshGeneration, setFeeFactsRefreshGeneration] = useState(0);
  const [participationScore, setParticipationScore] = useState<ParticipationScoreLike | null>();
  // Each order attempt can buy or consume Score, so it starts a new Score read.
  const [participationScoreGeneration, setParticipationScoreGeneration] = useState(0);
  const tradeSubmitInFlightRef = useRef(false);

  // Top-up flow state — surfaced only when the user tries to confirm a trade
  // they can't afford. `balanceAtCheck` is the snapshot taken when the gate
  // tripped, so the modal / overlay keep showing the user's real deficit even
  // if the wallet balance changes live while they decide.
  const [topUpStage, setTopUpStage] = useState<TopUpStage>("closed");
  const [topUpReason, setTopUpReason] = useState<TopUpReason | null>(null);
  const [balanceAtCheck, setBalanceAtCheck] = useState<number | null>(0);
  const { openLogin } = useLoginDialogStore.getState();
  const [pendingTopUpComment, setPendingTopUpComment] = useState<string | undefined>();
  const [pendingTopUpIntent, setPendingTopUpIntent] = useState<PendingTopUpOrderIntent | null>(
    null,
  );
  const connection = useSettingsStore((s) => s.signerConnectionStatus);
  const signerPublicKey = useSettingsStore((s) => s.signerPublicKey);
  const pairedPubkey = useWalletStore((s) => s.pairedPubkey);
  const { walletReady, signerConnecting } = useMemo(
    () => ({
      walletReady: accountReady(),
      signerConnecting:
        connection === "connecting" && readBrowserAccountState(localStorage).kind === "account",
    }),
    [connection, signerPublicKey, signerRevision, walletMnemonic, pairedPubkey],
  );

  // Read Score only while the user drafts a trade, as the signed fee preview
  // does. The displayed purchase limits what the submission can buy.
  const tradeDraftActive = tradeSelection !== null && tradeAmount > 0;
  useEffect(() => {
    setParticipationScore(undefined);
    if (!walletReady || !tradeDraftActive) return;
    let cancelled = false;
    void (async () => {
      try {
        const score = await getParticipationScore();
        if (!cancelled) setParticipationScore({ enabled: score.enabled, balance: score.balance });
      } catch {
        if (!cancelled) setParticipationScore(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [
    walletReady,
    tradeDraftActive,
    nostrSignerMode,
    nostrProfilePubkey,
    participationScoreGeneration,
  ]);

  const activeScopeId = activeBrowserWalletScopeId();
  const mnemonicScopeId = browserWalletScopeIdFromMnemonic(walletMnemonic);
  const canonicalSellHoldingsIdentity: CanonicalSellHoldingsIdentity | null =
    currentRouteId !== null &&
    market !== null &&
    activeMintUrl !== null &&
    mnemonicScopeId !== null &&
    mnemonicScopeId === activeScopeId
      ? {
          routeId: currentRouteId,
          conditionId: market.id,
          scopeId: mnemonicScopeId,
          mintUrl: activeMintUrl,
        }
      : null;
  const canonicalSellHoldingsIdentityKey = canonicalSellHoldingsIdentity
    ? buildCanonicalSellHoldingsIdentityKey(canonicalSellHoldingsIdentity)
    : null;
  const canonicalSellHoldingsResult = useLiveQuery(
    async () => {
      if (!canonicalSellHoldingsIdentity || canonicalSellHoldingsIdentityKey === null) return null;
      try {
        return await readCanonicalMarketSellHoldings(canonicalSellHoldingsIdentity);
      } catch {
        return {
          identityKey: canonicalSellHoldingsIdentityKey,
          status: "unavailable" as const,
        };
      }
    },
    [canonicalSellHoldingsIdentityKey, walletMnemonic, activeScopeId, activeMintUrl],
    null,
  );
  const sellHoldings: SellHoldingsState =
    canonicalSellHoldingsIdentityKey === null
      ? { status: "unavailable" }
      : sellHoldingsForCurrentIdentity(
          canonicalSellHoldingsResult,
          canonicalSellHoldingsIdentityKey,
        );
  const selectableInventoryWakeIdentity =
    activeScopeId !== null && mnemonicScopeId === activeScopeId && activeMintUrl !== null
      ? { scopeId: activeScopeId, normalizedMint: normalizeUrl(activeMintUrl) }
      : null;
  const selectableInventoryWakeIdentityKey = selectableInventoryWakeIdentity
    ? JSON.stringify([
        selectableInventoryWakeIdentity.scopeId,
        selectableInventoryWakeIdentity.normalizedMint,
      ])
    : null;
  const selectableInventoryWakeResult = useLiveQuery(
    async () => {
      if (selectableInventoryWakeIdentity === null || selectableInventoryWakeIdentityKey === null) {
        return null;
      }
      try {
        await db.custodyProofs
          .where("[scopeId+normalizedMint+unit+selectability]")
          .equals([
            selectableInventoryWakeIdentity.scopeId,
            selectableInventoryWakeIdentity.normalizedMint,
            "msat",
            "selectable",
          ])
          .count();
        return { identityKey: selectableInventoryWakeIdentityKey, wake: {} };
      } catch {
        return null;
      }
    },
    [selectableInventoryWakeIdentityKey],
    null,
  );
  const selectableInventoryWake =
    selectableInventoryWakeIdentityKey !== null &&
    selectableInventoryWakeResult?.identityKey === selectableInventoryWakeIdentityKey
      ? selectableInventoryWakeResult.wake
      : null;

  const invalidateProtectedTradeAttempt = useCallback(() => {
    invalidatePreviewForMarket();
    setRangeFeePreview(null);
    setTradeFeasibility(null);
    setFeeFactsRefreshGeneration((current) => current + 1);
  }, [invalidatePreviewForMarket]);

  const activeScoreTopUpRef = useRef<ActiveScoreTopUpContinuation | null>(null);
  const cancelActiveScoreTopUp = useCallback(() => {
    const active = activeScoreTopUpRef.current;
    if (active === null) return;
    activeScoreTopUpRef.current = null;
    active.reject(new BrowserCtfRangeScoreTopUpCancelledError());
  }, []);

  useEffect(() => cancelActiveScoreTopUp, [cancelActiveScoreTopUp]);

  // Load market data
  const loadMarket = useCallback(
    (
      options: {
        showLoading?: boolean;
        singleFlight?: boolean;
        requireAllBooks?: boolean;
        refreshBooks?: "all" | TradeSelection;
        signal?: AbortSignal;
      } = {},
    ): Promise<MarketDetailLoadResult> => {
      const routeId = id;
      if (!routeId) return Promise.resolve("stale");
      const generation = routeGenerationRef.current;
      const depthSignal = options.signal ?? depthReadAbortRef.current?.signal;
      if (options.singleFlight) {
        const inFlight = marketDetailRequestRef.current;
        if (inFlight?.routeId === routeId && inFlight.generation === generation)
          return inFlight.request;
      }
      const requestToken = ++marketLoadRequestTokenRef.current;
      const isCurrentLoad = () =>
        isCurrentRoute(routeId, generation) &&
        marketLoadRequestTokenRef.current === requestToken &&
        !options.signal?.aborted;
      const showLoading = options.showLoading ?? true;
      if (showLoading) setLoading(true);
      if (showLoading) {
        setError(null);
        setDetailUnavailable(false);
      }

      let succeeded = false;
      const request = (
        options.signal ? fetchMarketDetail(routeId, options.signal) : fetchMarketDetail(routeId)
      )
        .then(async (detail): Promise<MarketDetailLoadResult> => {
          if (!isCurrentLoad() || detail.id !== routeId) return "stale";
          succeeded = true;
          setError(null);
          setDetailUnavailable(false);
          dispatchMarketData({
            type: "marketSnapshotLoaded",
            detail,
            expectedRouteId: routeId,
          });
          const applyBooks = (books: MarketOrderBooksLoad) => {
            if (!isCurrentLoad()) return;
            const detailWithBooks = {
              ...detail,
              orderBook: books.orderBook,
              outcomeOrderBooks: books.outcomeOrderBooks,
            };
            invalidatePreviewForMarket();
            dispatchMarketData({
              type: "booksLoaded",
              marketId: routeId,
              expectedRouteId: routeId,
              booksByOutcomeSetId: booksByOutcomeSetFromDetail(
                detailWithBooks,
                books.fetchedOutcomeSetIds,
              ),
              replaceOutcomeSetIds: books.fetchedOutcomeSetIds,
            });
          };
          if (options.requireAllBooks) {
            applyBooks(await fetchMarketOrderBooks(routeId, detail, true, depthSignal));
            if (!isCurrentLoad()) return "stale";
          } else if (options.refreshBooks) {
            const selection = options.refreshBooks === "all" ? undefined : options.refreshBooks;
            void fetchMarketOrderBooks(routeId, detail, false, depthSignal, true, selection).then(
              applyBooks,
            );
          }
          return "success";
        })
        .catch((error: unknown): MarketDetailLoadResult => {
          if (!isCurrentLoad()) return "stale";
          const unavailable = error instanceof MarketDetailUnavailableError;
          // Optional reconciliation must never replace a valid page with a
          // fatal error. Its failure is intentionally best-effort.
          if (showLoading) {
            setError(unavailable ? "unavailable" : "failed");
            setDetailUnavailable(unavailable);
          }
          return unavailable ? "unavailable" : "other";
        })
        .finally(() => {
          if (isCurrentLoad() && (showLoading || succeeded)) setLoading(false);
          if (marketDetailRequestRef.current?.request === request)
            marketDetailRequestRef.current = null;
        });
      if (options.singleFlight) marketDetailRequestRef.current = { routeId, generation, request };
      return request;
    },
    [id, invalidatePreviewForMarket, isCurrentRoute],
  );

  useEffect(() => {
    const generation = ++routeGenerationRef.current;
    const depthReads = new AbortController();
    depthReadAbortRef.current = depthReads;
    dispatchMarketData({ type: "routeChanged", routeId: currentRouteId });

    cancelActiveScoreTopUp();
    invalidatePreviewForMarket();

    // Route-owned order and interstitial state must not survive navigation.
    // In particular, a top-up completion for A must never prepare a ticket
    // after the user has moved to B.
    setTradeSelection(null);
    setTradeAmount(0);
    setTradeComment("");
    tradeInputGenerationRef.current += 1;
    setTradeSubmitStatus(null);
    setTradeFeasibility(null);
    setIsTradeSubmitting(false);
    quoteRefreshAbortRef.current?.abort();
    quoteRefreshAbortRef.current = null;
    setQuoteRefreshWait(null);
    setRangeFeePreview(null);
    setTopUpStage("closed");
    setTopUpReason(null);
    setBalanceAtCheck(0);
    setPendingTopUpComment(undefined);
    setPendingTopUpIntent(null);
    tradeSubmitInFlightRef.current = false;

    if (!currentRouteId) {
      setLoading(false);
      setError(null);
      return;
    }

    setPreparationExpired(false);
    setLoading(true);
    setError(null);
    setDetailUnavailable(false);
    // loadMarket reads the generation set above. Keep this local read to make
    // the intended route token explicit and prevent future refactors from
    // accidentally loading a previous route.
    if (routeGenerationRef.current === generation) loadMarket();
    return () => {
      if (routeGenerationRef.current === generation) routeGenerationRef.current += 1;
      depthReads.abort();
      quoteRefreshAbortRef.current?.abort();
    };
  }, [cancelActiveScoreTopUp, currentRouteId, invalidatePreviewForMarket, loadMarket]);

  // The hub has no catalogue-index readiness event. This temporary bounded
  // reconciliation follows acknowledged creation only; it does not add a
  // subscription or a second blocking request before first paint.
  useEffect(() => {
    if (acknowledgedAt === null || market) return;
    const generation = routeGenerationRef.current;
    const expire = () => {
      if (!id || !isCurrentRoute(id, generation)) return;
      marketLoadRequestTokenRef.current += 1;
      marketDetailRequestRef.current = null;
      setPreparationExpired(true);
      setLoading(false);
      setError("preparation-delayed");
    };
    const timer = window.setTimeout(
      expire,
      Math.min(
        MARKET_DETAIL_UNAVAILABLE_RECOVERY_WINDOW_MS,
        Math.max(0, acknowledgedAt + MARKET_DETAIL_UNAVAILABLE_RECOVERY_WINDOW_MS - Date.now()),
      ),
    );
    return () => window.clearTimeout(timer);
  }, [acknowledgedAt, id, isCurrentRoute, market]);

  // Existing unavailable routes retain their bounded recovery. A known new
  // market keeps the preparing state while the same catalogue read reconciles.
  useEffect(() => {
    if (!id || !error || market || routeTransitioning || preparationExpired) return;
    const generation = routeGenerationRef.current;
    if (!isCurrentRoute(id, generation)) return;

    let cancelled = false;
    let attempts = 0;
    let timeoutId: number | null = null;
    const maxAttempts =
      detailUnavailable || preparingCreation
        ? MARKET_DETAIL_UNAVAILABLE_RECOVERY_MAX_ATTEMPTS
        : MARKET_DETAIL_RECOVERY_MAX_ATTEMPTS;
    const deadline = Date.now() + MARKET_DETAIL_UNAVAILABLE_RECOVERY_WINDOW_MS;

    const retry = async () => {
      if (cancelled || !isCurrentRoute(id, generation)) return;
      if (detailUnavailable && Date.now() >= deadline) return;
      attempts += 1;
      const result = await loadMarket({ showLoading: false, singleFlight: true });
      if (
        cancelled ||
        !isCurrentRoute(id, generation) ||
        result === "success" ||
        result === "stale"
      )
        return;
      if (detailUnavailable && !preparingCreation && result !== "unavailable") return;
      if (attempts >= maxAttempts) return;
      if (detailUnavailable && Date.now() + MARKET_DETAIL_RECONCILIATION_INTERVAL_MS > deadline)
        return;
      timeoutId = window.setTimeout(retry, MARKET_DETAIL_RECONCILIATION_INTERVAL_MS);
    };

    timeoutId = window.setTimeout(retry, MARKET_DETAIL_RECONCILIATION_INTERVAL_MS);
    return () => {
      cancelled = true;
      if (timeoutId != null) window.clearTimeout(timeoutId);
    };
  }, [
    detailUnavailable,
    error,
    id,
    isCurrentRoute,
    loadMarket,
    market,
    routeTransitioning,
    preparationExpired,
    preparingCreation,
  ]);

  // Live lifecycle state: subscribe to MarketStatusChanged pushes
  // while this detail page is mounted and joined to at least one per-outcome
  // market hub group. This is best-effort detail-page UX only: apply the pushed
  // state immediately, then reconcile via the catalogue as the correctness
  // fallback. Do not add list-page joins or polling for lifecycle changes.
  const handleLiveStatus = useCallback(
    (status: MarketStatusChanged) => {
      const routeId = market?.id;
      const generation = routeGenerationRef.current;
      if (!routeId || status.conditionId !== routeId || !isCurrentRoute(routeId, generation))
        return;
      dispatchMarketData({
        type: "marketStatusChanged",
        status,
        expectedRouteId: routeId,
      });
      // A closed market join also repeats the status after sending empty depth.
      const alreadyClosed =
        isEngineMarketClosed(market?.state) && isEngineMarketClosed(status.state);
      loadMarket({ showLoading: false, refreshBooks: alreadyClosed ? undefined : "all" });
    },
    [isCurrentRoute, loadMarket, market?.id, market?.state],
  );
  useMarketStatusLive(market?.id ?? null, handleLiveStatus);

  const handleFundingCredited = useCallback(() => {
    const conditionId = market?.id;
    const generation = routeGenerationRef.current;
    if (!conditionId || !isCurrentRoute(conditionId, generation) || !market) return;

    const outcomeSetIds = outcomeSetIdsForMarketBooks(market).slice(0, 8);
    void Promise.all(
      outcomeSetIds.map(async (outcomeSetId) => {
        try {
          await refreshMarketSnapshot(outcomeSetMarketId(conditionId, outcomeSetId));
        } catch (err) {
          console.warn("[MarketDetailPage] funding snapshot refresh failed:", err);
        }
      }),
    );
  }, [isCurrentRoute, market]);

  useEffect(() => {
    if (!id || !market) return;
    const generation = routeGenerationRef.current;
    if (!isCurrentRoute(id, generation)) return;
    const outcomeSetIds = outcomeSetIdsForMarketBooks(market).slice(0, 8);
    if (outcomeSetIds.length === 0) return;

    let cancelled = false;
    const depthSignal = depthReadAbortRef.current?.signal;
    const cleanups: Array<() => void> = [];

    cleanups.push(
      onMarketFundingUpdated(id, (message) => {
        if (cancelled || !isCurrentRoute(id, generation) || message.conditionId !== id) return;
        dispatchMarketData({ type: "marketFundingUpdated", observation: message });
      }),
    );

    // Reconcile metadata once per page. Each rejoin supplies its own depth.
    const refreshAuthoritativeMarket = debounce((refreshBooks?: "all") => {
      loadMarket({ showLoading: false, refreshBooks });
    }, 200);
    cleanups.push(refreshAuthoritativeMarket.cancel);

    cleanups.push(
      onConfirmedTradeRecorded(id, (message) => {
        if (cancelled || !isCurrentRoute(id, generation) || message.conditionId !== id) return;
        dispatchMarketData({
          type: "confirmedTradeRecorded",
          conditionId: id,
          trade: message.latestConfirmedTrade,
          expectedRouteId: id,
        });
        refreshAuthoritativeMarket("all");
      }),
    );

    for (const outcomeSetId of outcomeSetIds) {
      const liveMarketId = outcomeSetMarketId(id, outcomeSetId);
      let receivedSnapshot = false;
      cleanups.push(
        onMarketHubReconnected(() => {
          receivedSnapshot = false;
        }),
      );
      const refreshLiveOrderBook = debounce(() => {
        void refreshOrderBook(liveMarketId, depthSignal)
          .then((orderBook) => {
            if (cancelled || !isCurrentRoute(id, generation)) return;
            invalidatePreviewForMarket();
            dispatchMarketData({
              type: "orderBookUpdated",
              marketId: id,
              outcomeSetId,
              orderBook,
              expectedRouteId: id,
            });
          })
          .catch((err) => {
            console.warn("[MarketDetailPage] order-book refresh failed:", err);
          });
      }, ORDER_BOOK_REFRESH_DEBOUNCE_MS);
      cleanups.push(refreshLiveOrderBook.cancel);
      cleanups.push(
        onOrderBookUpdated(liveMarketId, (snapshot) => {
          if (cancelled || !isCurrentRoute(id, generation)) return;
          receivedSnapshot = true;
          refreshLiveOrderBook.cancel();
          const liveBook = mapSnapshotToOrderBook(snapshot);
          invalidatePreviewForMarket();
          dispatchMarketData({
            type: "orderBookUpdated",
            marketId: id,
            outcomeSetId,
            orderBook: liveBook,
            expectedRouteId: id,
          });
        }),
      );
      cleanups.push(
        onOrderCancelled(liveMarketId, () => {
          if (cancelled || !isCurrentRoute(id, generation)) return;
          refreshLiveOrderBook();
        }),
      );
      cleanups.push(
        onMarketRejoined(liveMarketId, () => {
          if (cancelled || !isCurrentRoute(id, generation)) return;
          refreshAuthoritativeMarket();
          if (!receivedSnapshot) refreshLiveOrderBook();
        }),
      );
      // JoinMarket sends available depth before it completes. A cold, failed
      // or already shared join may finish without a snapshot for this page.
      void joinMarket(liveMarketId)
        .catch((err) => console.warn("[MarketDetailPage] joinMarket failed:", err))
        .then(async () => {
          if (receivedSnapshot || cancelled || !isCurrentRoute(id, generation)) return;
          const book = await refreshOrderBook(liveMarketId, depthSignal);
          if (receivedSnapshot || cancelled || !isCurrentRoute(id, generation)) return;
          invalidatePreviewForMarket();
          dispatchMarketData({
            type: "booksLoaded",
            marketId: id,
            booksByOutcomeSetId: { [outcomeSetId]: book },
            replaceOutcomeSetIds: [outcomeSetId],
          });
        })
        .catch((err) => console.warn("[MarketDetailPage] initial order-book read failed:", err));
    }

    return () => {
      cancelled = true;
      for (const cleanup of cleanups) cleanup();
      for (const outcomeSetId of outcomeSetIds) {
        void leaveMarket(outcomeSetMarketId(id, outcomeSetId));
      }
    };
  }, [id, invalidatePreviewForMarket, isCurrentRoute, loadMarket, market?.id]);

  useEffect(() => {
    if (!id || !market || market.id !== id) return;
    const generation = routeGenerationRef.current;
    const repair = createDisplayResyncRepair({
      initialJitterMs: 250,
      repair: async (signal) => {
        signal.throwIfAborted();
        const result = await loadMarket({ showLoading: false, requireAllBooks: true, signal });
        signal.throwIfAborted();
        if (!isCurrentRoute(id, generation) || result !== "success")
          throw new Error("Market display repair is unavailable.");
      },
    });
    const unsubscribe = onMarketResyncRequired(id, (token) => repair.request(token));
    return () => {
      unsubscribe();
      void repair.dispose();
    };
  }, [id, market?.id, isCurrentRoute, loadMarket]);

  const topComments = useMarketTopComments(market);
  useMarketDetailSnapshots({
    market: market?.id === currentRouteId ? market : null,
    timeframe: chartTimeframe,
    onHistoryStatus: (status) => {
      if (market)
        dispatchMarketData({
          type: "historyStatusChanged",
          marketId: market.id,
          timeframe: chartTimeframe,
          status,
        });
    },
    onHistory: (response) => {
      if (!market || response.timeframe !== chartTimeframe) return;
      const { timeframe, historiesByOutcomeSetId } = historiesByOutcomeSetFromResponse(
        market,
        response,
      );
      dispatchMarketData({
        type: "historyLoaded",
        marketId: market.id,
        timeframe,
        historiesByOutcomeSetId,
        expectedRouteId: market.id,
      });
    },
    onCommentsStatus: (status) => {
      // A refresh keeps the last result until it completes.
      if (market && status !== "refreshing")
        dispatchMarketData({
          type: "commentsUnavailableChanged",
          marketId: market.id,
          unavailable: status === "unavailable",
        });
    },
    onComments: (response) => {
      if (!market) return;
      dispatchMarketData({
        type: "commentsLoaded",
        marketId: market.id,
        comments: commentsFromResponse(market, response),
        expectedRouteId: market.id,
      });
    },
    onInvalidateHistory: () => {
      if (market)
        dispatchMarketData({
          type: "historyInvalidated",
          marketId: market.id,
          timeframe: chartTimeframe,
        });
    },
  });

  const marketDivisibility = market
    ? normalizeMarketDivisibility(market.divisibility, marketBaseAsset)
    : 1_000;
  const discoveryPrice = discoveryLimitPrice(tradeSide, marketDivisibility);

  const tradeFaceAmountSubunits = displaySharesToFaceSubunits(
    tradeAmount,
    marketBaseAsset,
    marketDivisibility,
  );

  // A Retry from a failure notice opens this form with the same order. The
  // preview reads the book again, and the user confirms as usual.
  const retryRequest = useTradeRetryRequest((state) => state.request);
  const [tradeTabRequest, setTradeTabRequest] = useState<{ readonly side: TradeSide } | null>(null);
  // A request applies once. A remount after a route change or a reload must
  // not show its side again after the user chose another tab.
  const clearTradeTabRequest = useCallback((applied: { readonly side: TradeSide }) => {
    setTradeTabRequest((current) => (current === applied ? null : current));
  }, []);
  useEffect(() => {
    if (retryRequest === null || market === null || isTradeSubmitting) return;
    if (retryRequest.conditionId !== market.id) return;
    takeTradeRetryRequest(retryRequest);
    const selection = tradeSelectionForRetry(market, retryRequest);
    if (selection === null) return;
    tradeInputGenerationRef.current += 1;
    setTradeSubmitStatus(null);
    setTradeSide(retryRequest.side);
    setTradeTabRequest({ side: retryRequest.side });
    setTradeSelection(selection);
    setTradeAmount(
      faceSubunitsToDisplayShares(retryRequest.amountSubunits, marketBaseAsset, marketDivisibility),
    );
    invalidatePreviewForMarket();
  }, [
    retryRequest,
    market,
    isTradeSubmitting,
    marketBaseAsset,
    marketDivisibility,
    invalidatePreviewForMarket,
  ]);
  // The YES or NO button of a market card opens this page. Select it once for each
  // navigation, so a later refresh keeps what the user chose.
  const cardSelection = location.state?.tradeSelection as MarketCardSelection | undefined;
  const cardSelectionKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (cardSelection === undefined || market === null || market.id !== id) return;
    if (cardSelectionKeyRef.current === location.key) return;
    cardSelectionKeyRef.current = location.key;
    const selection = tradeSelectionForCard(market, cardSelection);
    if (selection === null) return;
    tradeInputGenerationRef.current += 1;
    setTradeSide("Buy");
    setTradeTabRequest({ side: "Buy" });
    setTradeSelection(selection);
  }, [cardSelection, id, location.key, market]);

  const previewClient = useMemo(
    () =>
      !walletReady
        ? new BitcasterEngineClient({ baseUrl: window.location.origin })
        : createAuthenticatedBrowserEngineClient(),
    [walletReady],
  );
  const previewIdentityKey = useMemo(
    () => currentTradePreviewIdentityKey(currentRouteId ?? ""),
    [currentRouteId, nostrProfilePubkey, nostrSignerMode, signerRevision, walletMnemonic],
  );
  useEffect(() => {
    setTradeSubmitStatus((status) =>
      status?.reviewedFeeIdentityKey && status.reviewedFeeIdentityKey !== previewIdentityKey
        ? { kind: status.kind, message: status.message }
        : status,
    );
  }, [previewIdentityKey]);
  const displayedAttemptedTradeFeeFacts =
    tradeSubmitStatus?.reviewedFeeIdentityKey === previewIdentityKey
      ? tradeSubmitStatus.reviewedFeeFacts
      : null;
  const capacityRequest = useMemo<PreviewFokOrderCapacityRequest | null>(() => {
    if (!market || !tradeSelection) return null;
    const resolved = resolveOutcomeSets(market, tradeSelection);
    if (!resolved) return null;
    const request: PreviewFokOrderCapacityRequest = {
      marketId: outcomeSetMarketId(market.id, resolved.publicOutcomeSetId),
      side: tradeSide,
      tokenSide: resolved.tokenSide,
      price: discoveryPrice,
    };
    return request;
  }, [market, tradeSelection, tradeSide, discoveryPrice]);
  const capacityInvalidationKey = useMemo(
    () => [previewIdentityKey, previewMarketRevision, tradeRecovery.invalidationKey].join("\u0000"),
    [previewIdentityKey, previewMarketRevision, tradeRecovery.invalidationKey],
  );
  const capacityPreview = useFokOrderCapacityPreview({
    client: previewClient,
    request: isTradeSubmitting ? null : capacityRequest,
    invalidationKey: capacityInvalidationKey,
    debounceMs: 200,
  });
  const currentTradeTicket = useMemo(() => {
    if (!market || !tradeSelection || tradeAmount <= 0 || marketDivisibility <= 1) {
      return null;
    }
    try {
      const tradeBooks = resolveTradeOrderBooks(market, tradeSelection);
      return buildTradeTicket({
        market,
        selection: tradeSelection,
        amountSubunits: tradeFaceAmountSubunits,
        side: tradeSide,
        orderType: "limit",
        limitPrice: discoveryPrice,
        orderBook: tradeBooks?.selectedBook,
        complementaryOrderBook: tradeBooks?.complementBook,
      });
    } catch {
      return null;
    }
  }, [
    market,
    tradeSelection,
    tradeAmount,
    tradeFaceAmountSubunits,
    tradeSide,
    marketDivisibility,
    discoveryPrice,
  ]);
  const previewRequest = useMemo<PreviewFokOrderRequest | null>(() => {
    if (currentTradeTicket === null) return null;
    return {
      marketId: currentTradeTicket.marketId,
      side: currentTradeTicket.request.side,
      tokenSide: currentTradeTicket.request.tokenSide,
      price: currentTradeTicket.request.price,
      faceAmountSubunits: currentTradeTicket.request.amountSubunits,
    };
  }, [currentTradeTicket]);
  const selectedSellOutcomeSetId = useMemo(
    () =>
      market && tradeSelection
        ? (resolveOutcomeSets(market, tradeSelection)?.selectedOutcomeSetId ?? null)
        : null,
    [market, tradeSelection],
  );
  const selectedSellHolding =
    tradeSide === "Sell" && sellHoldings.status === "ready" && selectedSellOutcomeSetId !== null
      ? (sellHoldings.byOutcomeSetId.get(selectedSellOutcomeSetId) ?? {
          selectableSubunits: 0,
          reservedSubunits: 0,
        })
      : null;
  const selectedSellAvailableShares =
    selectedSellHolding === null
      ? null
      : Math.floor(selectedSellHolding.selectableSubunits / marketDivisibility);
  const selectedSellHoldingVersion = JSON.stringify([
    sellHoldings.status,
    selectedSellOutcomeSetId,
    selectedSellHolding?.selectableSubunits ?? null,
    selectedSellHolding?.reservedSubunits ?? null,
  ]);
  const previewInvalidationKey = useMemo(() => {
    const confirmedTradeFacts = JSON.stringify(market?.latestConfirmedTrades ?? []);
    return [
      previewIdentityKey,
      previewMarketRevision,
      tradeRecovery.invalidationKey,
      selectedSellHoldingVersion,
      market?.latestConfirmedTradesValid === true ? "valid" : "invalid",
      confirmedTradeFacts,
    ].join("\u0000");
  }, [
    market?.latestConfirmedTrades,
    market?.latestConfirmedTradesValid,
    previewIdentityKey,
    previewMarketRevision,
    tradeRecovery.invalidationKey,
    selectedSellHoldingVersion,
  ]);
  const previewIdentityRef = useRef<string | null>(null);
  const previewIdentityIsCurrent = previewIdentityRef.current === previewIdentityKey;
  useEffect(() => {
    if (previewIdentityRef.current !== null && previewIdentityRef.current !== previewIdentityKey)
      quoteRefreshAbortRef.current?.abort();
    previewIdentityRef.current = previewIdentityKey;
  }, [previewIdentityKey]);
  const fokPreview = useFokOrderPreview({
    client: previewClient,
    request: isTradeSubmitting ? null : previewRequest,
    invalidationKey: previewInvalidationKey,
    debounceMs: 200,
  });
  const tradePreview = fokPreview;
  const protectedTradeTicket = useMemo(() => {
    if (
      currentTradeTicket === null ||
      previewRequest === null ||
      !previewIdentityIsCurrent ||
      fokPreview.status !== "ready" ||
      fokPreview.response === null
    ) {
      return null;
    }
    try {
      return buildProtectedTradeTicket({
        ticket: currentTradeTicket,
        previewRequest,
        previewResponse: fokPreview.response,
      });
    } catch {
      return null;
    }
  }, [
    currentTradeTicket,
    fokPreview.response,
    fokPreview.status,
    previewIdentityIsCurrent,
    previewRequest,
  ]);
  const rangeFeePreviewKey = useMemo(
    () =>
      protectedTradeTicket && activeMintUrl && market
        ? tradeFeeConsentKey({
            market,
            mintUrl: activeMintUrl,
            ticket: protectedTradeTicket,
            previewIdentityKey,
            selectedSellHoldingVersion,
            recoveryInvalidationKey: tradeRecovery.invalidationKey,
          })
        : null,
    [
      activeMintUrl,
      market,
      protectedTradeTicket,
      previewIdentityKey,
      selectedSellHoldingVersion,
      tradeRecovery.invalidationKey,
    ],
  );
  const displayedTradeFeeFacts =
    rangeFeePreviewKey !== null && rangeFeePreview?.key === rangeFeePreviewKey
      ? rangeFeePreview.feeFacts
      : null;
  const scorePreview = displayedTradeFeeFacts ? rangeFeePreview?.scorePreview : undefined;
  const feeConsentCurrent =
    displayedTradeFeeFacts !== null &&
    participationScore !== undefined &&
    (!participationScore?.enabled || scorePreview !== undefined);
  const participationScoreOrderCost = scorePreview
    ? participationScoreOrderCostFor(participationScore ?? null, scorePreview)
    : null;
  // The sats that a Buy sets aside: its worst price, the mint fees, and the first-trade fee.
  const buyFeeMsat =
    protectedTradeTicket?.request.side === "Buy" && displayedTradeFeeFacts !== null
      ? Number(regularCtfRangeOrderFeeTotal(displayedTradeFeeFacts))
      : undefined;
  const buyCostMsat =
    market && protectedTradeTicket && buyFeeMsat !== undefined
      ? Math.ceil(
          (protectedTradeTicket.request.price * protectedTradeTicket.request.amountSubunits) /
            market.divisibility,
        ) +
        buyFeeMsat +
        (participationScoreOrderCost?.purchaseScore ?? 0) * 1_000
      : 0;
  const buyBalanceMsat = displayedTradeFeeFacts ? (rangeFeePreview?.balanceMsat ?? null) : null;
  const tradeFeasibility = useMemo(() => {
    if (rangeFeePreviewKey === null || tradeFeasibilityResult?.key !== rangeFeePreviewKey)
      return null;
    const result =
      tradeFeasibilityResult.canBack && buyBalanceMsat !== null && buyBalanceMsat < buyCostMsat
        ? { key: rangeFeePreviewKey, canBack: false, reason: "funds" as const }
        : tradeFeasibilityResult;
    // A top-up starts from the full cost. Wait for the first-trade fee.
    const costPending = buyFeeMsat !== undefined && !feeConsentCurrent;
    return result.reason === "funds" && costPending ? null : result;
  }, [
    buyBalanceMsat,
    buyCostMsat,
    buyFeeMsat,
    feeConsentCurrent,
    rangeFeePreviewKey,
    tradeFeasibilityResult,
  ]);
  const feeInputsRef = useRef({ market, protectedTradeTicket });
  feeInputsRef.current = { market, protectedTradeTicket };
  const hasTradeSelection = tradeSelection !== null;

  useEffect(() => {
    // The semantic key owns fee invalidation. Read the latest matching inputs
    // when it changes; unrelated display updates must not cancel custody reads.
    const { market, protectedTradeTicket } = feeInputsRef.current;
    if (
      !walletReady ||
      !activeMintUrl ||
      !market ||
      !hasTradeSelection ||
      tradeAmount <= 0 ||
      !protectedTradeTicket ||
      !rangeFeePreviewKey
    ) {
      setTradeFeasibility(null);
      return;
    }

    const routeId = market.id;
    const generation = routeGenerationRef.current;
    if (!isCurrentRoute(routeId, generation)) {
      setTradeFeasibility(null);
      return;
    }
    if (tradeSide === "Sell") {
      if (
        sellHoldings.status !== "ready" ||
        selectedSellAvailableShares === null ||
        tradeAmount > selectedSellAvailableShares
      ) {
        setTradeFeasibility({
          key: rangeFeePreviewKey,
          canBack: false,
          reason: "outcome-tokens",
          message: "Insufficient selectable outcome tokens",
        });
        return;
      }
    }
    let cancelled = false;
    setTradeFeasibility(null);
    setRangeFeePreview(null);
    const evaluate = async () => {
      const order = { market, ticket: protectedTradeTicket, mintUrl: activeMintUrl };
      const balanceMsat =
        tradeSide === "Buy"
          ? await getExactUnitBalance(activeMintUrl, "msat").catch(() => null)
          : null;
      try {
        const feePreview = await previewBrowserCtfRangeOrderFees(order);
        if (cancelled || !isCurrentRoute(routeId, generation)) return;
        setRangeFeePreview({ key: rangeFeePreviewKey, feeFacts: feePreview, balanceMsat });
        setTradeFeasibility({ key: rangeFeePreviewKey, canBack: true });
      } catch (error) {
        if (cancelled || !isCurrentRoute(routeId, generation)) return;
        const reason = rangeFeePreviewRefusalReason(error, tradeSide);
        // Show the full cost before the wallet has the funds, so that one deposit is enough.
        const estimate =
          reason === "funds"
            ? await estimateBrowserCtfRangeOrderFees(order).catch(() => null)
            : null;
        if (cancelled || !isCurrentRoute(routeId, generation)) return;
        if (estimate !== null)
          setRangeFeePreview({ key: rangeFeePreviewKey, feeFacts: estimate, balanceMsat });
        // The panel shows a coarse reason. Log the code for diagnosis, not the proof details.
        console.warn(
          "[MarketDetailPage] trade cost check refused:",
          error instanceof BrowserCtfRangeOrderError ? error.code : (error as Error)?.name,
        );
        setTradeFeasibility({
          key: rangeFeePreviewKey,
          canBack: false,
          reason,
        });
      }
    };
    void evaluate();
    return () => {
      cancelled = true;
    };
  }, [
    walletReady,
    activeMintUrl,
    hasTradeSelection,
    tradeAmount,
    tradeSide,
    marketDivisibility,
    sellHoldings.status,
    selectedSellAvailableShares,
    feeFactsRefreshGeneration,
    isCurrentRoute,
    rangeFeePreviewKey,
    selectableInventoryWake,
  ]);

  useEffect(() => {
    const { market, protectedTradeTicket } = feeInputsRef.current;
    if (
      !market ||
      !protectedTradeTicket ||
      !activeMintUrl ||
      !rangeFeePreview ||
      rangeFeePreview.key !== rangeFeePreviewKey ||
      rangeFeePreview.scorePreview !== undefined
    )
      return;
    let cancelled = false;
    void previewBrowserCtfRangeOrderScore({
      market,
      ticket: protectedTradeTicket,
      mintUrl: activeMintUrl,
    })
      .catch(() => null)
      .then((scorePreview) => {
        if (!cancelled)
          setRangeFeePreview((current) =>
            current === rangeFeePreview ? { ...current, scorePreview } : current,
          );
      });
    return () => {
      cancelled = true;
    };
  }, [activeMintUrl, rangeFeePreview, rangeFeePreviewKey]);

  // Reuse consent only for the same ticket and wallet. A new fee calculation
  // needs confirmation; it must not silently authorize a changed cost.
  const placeOrder = useCallback(
    async (
      reviewedPurchaseScore: number,
      comment?: string,
      capturedTicket?: TradeTicket,
      capturedInputGeneration?: number,
      reviewedFeeMsat?: number,
    ) => {
      if (!market || !tradeSelection || !tradeAmount) return;
      const ticket = capturedTicket ?? protectedTradeTicket;
      if (ticket === null || ticket === undefined) {
        setTradeSubmitStatus({
          kind: "info",
          message: "Review the current fillable price preview before submitting the order.",
        });
        return;
      }
      const routeId = market.id;
      const generation = routeGenerationRef.current;
      const routeStillActive = () => isCurrentRoute(routeId, generation);
      const capturedPreviewIdentityKey = previewIdentityKey;
      const capturedRecoveryInvalidationKey = tradeRecovery.invalidationKey;
      const inputGeneration = capturedInputGeneration ?? tradeInputGenerationRef.current;
      const abortIfAttemptStale = () => {
        if (!routeStillActive()) return true;
        const previewIdentityIsCurrent =
          currentTradePreviewIdentityKey(routeId) === capturedPreviewIdentityKey;
        const recoveryIdentityIsCurrent =
          recoveryInvalidationKeyRef.current === capturedRecoveryInvalidationKey;
        if (previewIdentityIsCurrent && recoveryIdentityIsCurrent) return false;
        if (previewIdentityIsCurrent) {
          setTradeSubmitStatus({ kind: "info", message: t("trade.recoveryConsentChanged") });
        }
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return true;
      };
      if (abortIfAttemptStale()) return;
      try {
        assertMarketAcceptsOrders(market);
      } catch (error) {
        setTradeSubmitStatus({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "This market is closed and no longer accepts orders.",
        });
        return;
      }
      if (tradeSubmitInFlightRef.current) return;
      tradeSubmitInFlightRef.current = true;
      setIsTradeSubmitting(true);
      setTradeSubmitStatus(null);

      let latestMarket: MarketDetailType;
      try {
        const latestDetail = await fetchMarketDetail(routeId);
        if (abortIfAttemptStale() || latestDetail.id !== routeId) return;
        // A book that is refreshing after a fill is skipped, not awaited. The final
        // preview below checks the fill again before the order is sent.
        const books = await fetchMarketOrderBooks(
          routeId,
          latestDetail,
          false,
          depthReadAbortRef.current?.signal,
          false,
          tradeSelection,
        );
        if (abortIfAttemptStale()) return;
        latestMarket = {
          ...latestDetail,
          orderBook: books.orderBook,
          outcomeOrderBooks: books.outcomeOrderBooks,
        };
        invalidatePreviewForMarket();
        dispatchMarketData({
          type: "marketSubmitRefreshLoaded",
          expectedRouteId: routeId,
          detail: latestMarket,
          booksByOutcomeSetId: booksByOutcomeSetFromDetail(
            latestMarket,
            books.fetchedOutcomeSetIds,
          ),
          replaceOutcomeSetIds: books.fetchedOutcomeSetIds,
        });
      } catch {
        if (abortIfAttemptStale()) return;
        setTradeSubmitStatus({
          kind: "error",
          message: "Could not refresh market status before submitting the order.",
        });
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return;
      }
      if (abortIfAttemptStale()) return;
      if (isClosedForTrading(latestMarket)) {
        setTradeSubmitStatus({
          kind: "error",
          message: "This market is closed and no longer accepts orders.",
        });
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return;
      }
      if (!marketShapeMatches(market, latestMarket)) {
        setTradeSubmitStatus({
          kind: "error",
          message: "Market metadata changed before submission. Review the market and try again.",
        });
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return;
      }

      try {
        if (abortIfAttemptStale()) return;
        const finalPreview = await previewClient.previewFokOrder({
          marketId: ticket.marketId,
          side: ticket.request.side,
          tokenSide: ticket.request.tokenSide,
          price: ticket.request.price,
          faceAmountSubunits: ticket.request.amountSubunits,
        });
        if (abortIfAttemptStale()) return;
        if (
          !finalPreview.fullFillAvailable ||
          !acceptedQuotePaymentFits(ticket, finalPreview.quotePaymentSubunits)
        ) {
          throw new Error(
            "The order is no longer fillable at the confirmed terms. Refresh the preview and confirm again.",
          );
        }
      } catch (error) {
        if (abortIfAttemptStale()) return;
        setTradeSubmitStatus({
          kind: "error",
          message:
            error instanceof Error &&
            error.message ===
              "The order is no longer fillable at the confirmed terms. Refresh the preview and confirm again."
              ? error.message
              : "The order preview is temporarily unavailable. Review the terms and try again.",
        });
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return;
      }

      const clientOrderId = crypto.randomUUID();
      let reviewedFeeFacts: BrowserCtfRangeOrderFeePreview | null = null;
      let quoteRefreshController: AbortController | null = null;
      try {
        if (abortIfAttemptStale()) return;
        const signedComment = comment?.trim()
          ? await signTradeComment(latestMarket, comment.trim(), ticket.request)
          : undefined;
        if (abortIfAttemptStale()) return;
        const walletState = useWalletStore.getState();
        const submittedWalletId = browserWalletIdFromMnemonic(walletState.mnemonic);
        if (submittedWalletId === null) throw new Error("The active wallet is unavailable.");
        if (!activeMintUrl) throw new Error("The active mint is unavailable.");
        const exactFeePreviewKey = tradeFeeConsentKey({
          market: latestMarket,
          mintUrl: activeMintUrl,
          ticket,
          previewIdentityKey: capturedPreviewIdentityKey,
          selectedSellHoldingVersion,
          recoveryInvalidationKey: capturedRecoveryInvalidationKey,
        });
        let consentedFeeFacts =
          reviewedFeeMsat === undefined && rangeFeePreview?.key === exactFeePreviewKey
            ? rangeFeePreview.feeFacts
            : null;
        if (consentedFeeFacts === null) {
          const feePreview = await previewBrowserCtfRangeOrderFees({
            market: latestMarket,
            ticket,
            mintUrl: activeMintUrl,
          });
          consentedFeeFacts = feePreview;
          if (abortIfAttemptStale()) return;
          // A top-up changes the source proofs. The same or a lower fee needs no new confirmation.
          if (
            reviewedFeeMsat === undefined ||
            regularCtfRangeOrderFeeTotal(feePreview) > BigInt(reviewedFeeMsat)
          ) {
            setRangeFeePreview({
              key: exactFeePreviewKey,
              feeFacts: consentedFeeFacts,
            });
            throw new Error("Wallet fee facts changed. Review the updated trade cost and retry.");
          }
        }
        if (abortIfAttemptStale()) return;
        reviewedFeeFacts = consentedFeeFacts;
        quoteRefreshController = new AbortController();
        quoteRefreshAbortRef.current = quoteRefreshController;
        setQuoteRefreshWait(null);
        rememberMarketTitle(ticket.marketId, latestMarket.title);
        const response = await submitBrowserCtfRangeOrder({
          market: latestMarket,
          ticket,
          clientOrderId,
          mintUrl: activeMintUrl,
          mnemonic: walletState.mnemonic,
          orderComment: signedComment,
          consentedFeeFacts,
          reviewedPurchaseScore,
          signal: quoteRefreshController.signal,
          onQuotesRefreshing: () => {
            if (routeStillActive() && !quoteRefreshController?.signal.aborted)
              setQuoteRefreshWait("waiting");
          },
          onScoreTopUpRequired: async (input) => {
            const {
              requiredSats,
              balanceSats,
              recoveryStatus = balanceSats === null ? "unavailable" : "insufficient",
            } = input;
            if (
              !routeStillActive() ||
              currentTradePreviewIdentityKey(routeId) !== capturedPreviewIdentityKey
            ) {
              throw new BrowserCtfRangeScoreTopUpCancelledError();
            }
            const intent = buildPendingTopUpOrderIntent({
              market: latestMarket,
              tradeSelection,
              tradeAmount,
              tradeSide,
              comment,
              baseAsset: "sat",
              required: requiredSats,
              protectedTicket: ticket,
              previewIdentityKey,
              inputGeneration,
            });
            if (intent === null) {
              throw new BrowserCtfRangeScoreTopUpCancelledError();
            }
            cancelActiveScoreTopUp();
            const continuation = new Promise<void>((resolve, reject) => {
              activeScoreTopUpRef.current = { intent, resolve, reject };
            });
            setBalanceAtCheck(balanceSats);
            setPendingTopUpComment(comment?.trim() || undefined);
            setPendingTopUpIntent(intent);
            setTopUpReason({ kind: "score", required: requiredSats, recoveryStatus });
            setTopUpStage("modal");
            await continuation;
            if (
              !routeStillActive() ||
              currentTradePreviewIdentityKey(routeId) !== capturedPreviewIdentityKey
            ) {
              throw new BrowserCtfRangeScoreTopUpCancelledError();
            }
          },
        });
        const acceptedBaseAsset = normalizeMarketBaseAsset(response.baseAsset);
        const acceptedDivisibility = normalizeMarketDivisibility(
          response.divisibility,
          acceptedBaseAsset,
        );
        // Only persist the privkey once the engine has accepted the order.
        // Otherwise we accumulate orphaned keys on every failed submission.
        addPendingTrade({
          orderId: response.orderId,
          walletId: submittedWalletId,
          marketId: ticket.marketId,
          marketTitle: latestMarket.title,
          clientOrderId,
          baseAsset: acceptedBaseAsset,
          divisibility: acceptedDivisibility,
          side: ticket.request.side,
          tokenSide: ticket.request.tokenSide,
          priceSubunits: ticket.request.price,
          amountSubunits: ticket.request.amountSubunits,
          submittedAt: Date.now(),
        });
        if (
          !routeStillActive() ||
          currentTradePreviewIdentityKey(routeId) !== capturedPreviewIdentityKey ||
          browserWalletIdFromMnemonic(useWalletStore.getState().mnemonic) !== submittedWalletId
        ) {
          return;
        }
        const submittedOrder: SubmittedTradeOrder = {
          orderId: response.orderId,
          walletId: submittedWalletId,
          marketId: ticket.marketId,
        };
        setSubmittedTradeOrder(submittedOrder);
        addOrderSubmitNotifications({
          add: useNotificationsStore.getState().add,
          orderId: response.orderId,
          marketId: ticket.marketId,
          marketTitle: latestMarket.title,
          divisibility: acceptedDivisibility,
          requestedAmountSubunits: ticket.request.amountSubunits,
          remainingAmountSubunits: response.remainingAmountSubunits,
          fillCount: response.fills?.length ?? 0,
          status: response.status,
        });
        // Acceptance consumes only the draft that supplied this ticket. The
        // selected outcome remains available for the next order.
        if (tradeInputGenerationRef.current === inputGeneration) {
          setTradeAmount(0);
          setTradeComment("");
        }
        switch (response.status) {
          // The engine cancels a FOK only when it cannot fill within the consented total.
          case "cancelled":
            setTradeSubmitStatus({
              kind: "info",
              message: t("trade.fokCancelled"),
              reviewedFeeFacts,
              reviewedFeeIdentityKey: capturedPreviewIdentityKey,
            });
            break;
          case "matched":
            // The order is reserved, not complete. The settled status replaces
            // this notice after the mint commit or a settlement failure.
            setTradeSubmitStatus({
              kind: "info",
              message: t("trade.orderSettling"),
              settlingOrder: submittedOrder,
            });
            break;
          case "failed":
            setTradeSubmitStatus({ kind: "error", message: t("trade.tradeFailed") });
            break;
          // One term names an order that ended without a trade.
          case "expired":
          case "evicted_capacity":
          case "rejected_capacity":
            setTradeSubmitStatus({
              kind: "info",
              message: t("trade.tradeFailed"),
              reviewedFeeFacts,
              reviewedFeeIdentityKey: capturedPreviewIdentityKey,
            });
            break;
          case "filled":
          case "resting":
          case "partially_filled":
            setTradeSubmitStatus({
              kind: "success",
              message:
                response.status === "resting"
                  ? "Order posted to the book."
                  : `Order ${response.status.replace("_", " ")}.`,
            });
            break;
          default:
            assertNever(response.status);
        }
        loadMarket({ showLoading: false, refreshBooks: tradeSelection });
      } catch (e) {
        if (
          !routeStillActive() ||
          currentTradePreviewIdentityKey(routeId) !== capturedPreviewIdentityKey
        )
          return;
        if (e instanceof ParticipationScoreConsentChangedError) {
          setRangeFeePreview(null);
          setFeeFactsRefreshGeneration((current) => current + 1);
          setTradeSubmitStatus({ kind: "info", message: t("trade.scoreConsentChanged") });
          return;
        }
        if (e instanceof BrowserCtfRangeScoreTopUpCancelledError) {
          setTradeSubmitStatus({
            kind: "info",
            message: t("trade.scoreTopUpCancelled"),
            participationScoreHelp: true,
            reviewedFeeFacts,
            reviewedFeeIdentityKey: capturedPreviewIdentityKey,
          });
          return;
        }
        if (e instanceof BrowserCtfRangeScoreTopUpRequiredError) {
          setTradeSubmitStatus({
            kind: "error",
            message: t(scoreTopUpRequiredMessageKey(e.recoveryStatus)),
            participationScoreHelp: true,
            reviewedFeeFacts,
            reviewedFeeIdentityKey: capturedPreviewIdentityKey,
          });
          return;
        }
        if (e instanceof BrowserCtfRangeOrderError && e.code === "source-preparation-failed") {
          setRangeFeePreview(null);
          setFeeFactsRefreshGeneration((current) => current + 1);
          setTradeSubmitStatus({
            kind: "error",
            message: e.message,
            reviewedFeeFacts,
            reviewedFeeIdentityKey: capturedPreviewIdentityKey,
          });
          return;
        }
        if (e instanceof BrowserCtfRangeOrderError && e.code === "source-preparation-pending") {
          const retry = e.retry;
          setTradeSubmitStatus({
            kind: "error",
            message: e.message,
            ...(retry === null
              ? {}
              : { onRetry: () => void retryBrowserCtfRangeOrderRecovery(retry) }),
            reviewedFeeFacts,
            reviewedFeeIdentityKey: capturedPreviewIdentityKey,
          });
          return;
        }
        if (e instanceof Error && e.message.includes(NO_NOSTR_SIGNER_ERROR)) {
          openLogin();
          return;
        }
        // Stop waiting, or a signer change, aborts this controller. The wallet
        // then records the wait as a refused request because no attempt
        // committed, but the engine refused nothing. Show no error; the
        // progress panel shows the order until its refund.
        if (
          quoteRefreshController?.signal.aborted === true &&
          e instanceof BrowserCtfRangeOrderError &&
          e.code === "order-submission-rejected"
        )
          return;
        setTradeSubmitStatus({
          kind: "error",
          message:
            e instanceof BrowserCtfRangeOrderError &&
            (e.code === "order-invalid-note" ||
              e.code === "score-top-up-required" ||
              e.code === "score-top-up-cancelled" ||
              e.code === "settlement-capability-score-required")
              ? t(`walletRecovery.errors.${e.code}`)
              : e instanceof Error
                ? e.message
                : "Failed to submit order.",
          reviewedFeeFacts,
          reviewedFeeIdentityKey: capturedPreviewIdentityKey,
        });
      } finally {
        if (quoteRefreshAbortRef.current === quoteRefreshController)
          quoteRefreshAbortRef.current = null;
        if (routeStillActive()) {
          setQuoteRefreshWait(null);
          tradeSubmitInFlightRef.current = false;
          setIsTradeSubmitting(false);
          setParticipationScoreGeneration((current) => current + 1);
        }
      }
    },
    [
      market,
      tradeSelection,
      tradeAmount,
      tradeSide,
      protectedTradeTicket,
      previewIdentityKey,
      tradeRecovery.invalidationKey,
      activeMintUrl,
      loadMarket,
      addPendingTrade,
      cancelActiveScoreTopUp,
      isCurrentRoute,
      rangeFeePreview,
      selectedSellHoldingVersion,
      previewClient,
      invalidatePreviewForMarket,
      t,
    ],
  );

  // Do not gate Buy on share payout or Sell on pooled collections. The source
  // planner rechecks the selected asset and its fees when submission starts.
  const displayedPurchaseScore = participationScoreOrderCost?.purchaseScore ?? 0;
  const handleTradeConfirm = useCallback(
    async (comment?: string, captured?: PendingTopUpOrderIntent) => {
      if (!market || !tradeSelection || !tradeAmount) return;
      if (!accountReady()) return openLogin();
      const ticket = captured?.protectedTicket ?? protectedTradeTicket;
      if (ticket === null || ticket === undefined) {
        setTradeSubmitStatus({
          kind: "info",
          message: "Review the current fillable price preview before submitting the order.",
        });
        return;
      }
      const routeId = market.id;
      const generation = routeGenerationRef.current;
      const routeStillActive = () => isCurrentRoute(routeId, generation);
      const capturedPreviewIdentityKey = previewIdentityKey;
      const abortIfAttemptStale = () => {
        if (!routeStillActive()) return true;
        if (currentTradePreviewIdentityKey(routeId) === capturedPreviewIdentityKey) return false;
        tradeSubmitInFlightRef.current = false;
        setIsTradeSubmitting(false);
        return true;
      };
      if (abortIfAttemptStale()) return;
      try {
        assertMarketAcceptsOrders(market);
      } catch (error) {
        setTradeSubmitStatus({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "This market is closed and no longer accepts orders.",
        });
        return;
      }
      if (tradeSubmitInFlightRef.current) return;
      if (abortIfAttemptStale()) return;
      await placeOrder(
        captured ? (captured.reviewedPurchaseScore ?? 0) : displayedPurchaseScore,
        captured ? comment : (comment ?? (tradeComment.trim() || undefined)),
        ticket,
        captured?.inputGeneration,
        captured?.reviewedFeeMsat,
      );
    },
    [
      market,
      marketBaseAsset,
      tradeSelection,
      tradeAmount,
      tradeComment,
      tradeFaceAmountSubunits,
      tradeSide,
      activeMintUrl,
      marketDivisibility,
      isCurrentRoute,
      placeOrder,
      displayedPurchaseScore,
      protectedTradeTicket,
      previewIdentityKey,
    ],
  );

  const handleWalletRequired = useCallback(() => {
    if (market) {
      try {
        assertMarketAcceptsOrders(market);
      } catch (error) {
        setTradeSubmitStatus({
          kind: "error",
          message:
            error instanceof Error
              ? error.message
              : "This market is closed and no longer accepts orders.",
        });
        return;
      }
    }
    openLogin();
  }, [market, openLogin]);

  const loginOpen = useLoginDialogStore((s) => s.isOpen);
  const lastReadyKey = useRef<string | null>(null);
  const loginPending = useRef(false);
  useEffect(() => {
    // An extension can finish connecting after the dialog closes. Keep the login pending until the page is ready.
    if (!walletReady) {
      if (loginOpen) loginPending.current = true;
      return;
    }
    const changed =
      loginPending.current ||
      (lastReadyKey.current !== null && lastReadyKey.current !== signerPublicKey);
    lastReadyKey.current = signerPublicKey;
    loginPending.current = false;
    if (!changed || !tradeDraftActive) return;
    invalidateProtectedTradeAttempt();
    setTradeSubmitStatus({
      kind: "info",
      message: t("trade.identityChanged"),
    });
  }, [
    invalidateProtectedTradeAttempt,
    tradeDraftActive,
    walletReady,
    signerPublicKey,
    loginOpen,
    t,
  ]);

  // After a successful top-up, close the overlay and place the order once, but
  // only if the wallet proof store now confirms the exact unit/amount captured
  // when the user first clicked Buy. If the market/selection/amount changed
  // while the interstitial was open, require a fresh confirmation instead of
  // auto-executing a stale intent.
  const handleTopUpSuccess = useCallback(async () => {
    const activeScoreTopUp = activeScoreTopUpRef.current;
    const intent = pendingTopUpIntent;

    if (activeScoreTopUp !== null) {
      const routeIsCurrent =
        intent !== null && isCurrentRoute(intent.marketId, routeGenerationRef.current);
      const intentIsCurrent =
        intent !== null &&
        intent === activeScoreTopUp.intent &&
        pendingTopUpOrderIntentMatches(intent, {
          market,
          tradeSelection,
          tradeAmount,
          tradeSide,
          previewIdentityKey,
        });
      if (!routeIsCurrent || !intentIsCurrent) {
        cancelActiveScoreTopUp();
        setTopUpStage("closed");
        setTopUpReason(null);
        setPendingTopUpIntent(null);
        setPendingTopUpComment(undefined);
        if (routeIsCurrent) {
          setTradeSubmitStatus({
            kind: "info",
            message: t("trade.topUpIntentChanged"),
          });
        }
        return;
      }

      if (!activeMintUrl) {
        cancelActiveScoreTopUp();
        setTopUpStage("closed");
        setTopUpReason(null);
        setPendingTopUpIntent(null);
        setPendingTopUpComment(undefined);
        setTradeSubmitStatus({
          kind: "error",
          message: t("trade.selectActiveMintBeforeSubmit"),
        });
        return;
      }

      let balance: number;
      try {
        balance = await getExactUnitBalance(activeMintUrl, "msat");
      } catch {
        if (!isCurrentRoute(intent.marketId, routeGenerationRef.current)) {
          cancelActiveScoreTopUp();
          return;
        }
        setBalanceAtCheck(null);
        setTopUpReason({
          kind: "score",
          required: intent.required,
          recoveryStatus: "unavailable",
        });
        setTradeSubmitStatus({
          kind: "error",
          message: t("insufficientBalance.localBalanceUnavailable"),
        });
        setTopUpStage("modal");
        return;
      }
      if (!isCurrentRoute(intent.marketId, routeGenerationRef.current)) {
        cancelActiveScoreTopUp();
        return;
      }
      const requiredMsat = cashuAmountToMarketSubunits(intent.required, "sat");
      if (balance < requiredMsat) {
        setBalanceAtCheck(balance / 1_000);
        setTopUpReason({
          kind: "score",
          required: intent.required,
          recoveryStatus: "insufficient",
        });
        setTradeSubmitStatus({
          kind: "error",
          message: t("trade.topUpStillInsufficient"),
        });
        setTopUpStage("modal");
        return;
      }

      activeScoreTopUpRef.current = null;
      setTopUpStage("closed");
      setTopUpReason(null);
      setPendingTopUpIntent(null);
      setPendingTopUpComment(undefined);
      activeScoreTopUp.resolve();
      return;
    }

    setTopUpStage("closed");
    setTopUpReason(null);
    setPendingTopUpIntent(null);
    setPendingTopUpComment(undefined);
    if (!intent) return;
    if (!isCurrentRoute(intent.marketId, routeGenerationRef.current)) return;
    if (
      !pendingTopUpOrderIntentMatches(intent, {
        market,
        tradeSelection,
        tradeAmount,
        tradeSide,
        previewIdentityKey,
      })
    ) {
      setTradeSubmitStatus({
        kind: "info",
        message: t("trade.topUpIntentChanged"),
      });
      return;
    }
    if (!activeMintUrl) {
      setTradeSubmitStatus({
        kind: "error",
        message: t("trade.selectActiveMintBeforeSubmit"),
      });
      return;
    }
    if (!market || !intent.protectedTicket) {
      setTradeSubmitStatus({
        kind: "info",
        message: t("trade.topUpIntentChanged"),
      });
      return;
    }
    // A balance total cannot prove that this asset's exact source plan is
    // affordable. Reuse normal preparation and its fee-consent check.
    await handleTradeConfirm(intent.comment ?? pendingTopUpComment, intent);
  }, [
    activeMintUrl,
    cancelActiveScoreTopUp,
    handleTradeConfirm,
    market,
    pendingTopUpComment,
    pendingTopUpIntent,
    previewIdentityKey,
    isCurrentRoute,
    t,
    tradeAmount,
    tradeSelection,
    tradeSide,
  ]);

  const handleTopUpCancel = useCallback(() => {
    cancelActiveScoreTopUp();
    setTopUpStage("closed");
    setTopUpReason(null);
    setPendingTopUpIntent(null);
    setPendingTopUpComment(undefined);
  }, [cancelActiveScoreTopUp]);

  const handleScoreTopUpRetry = useCallback(() => {
    const activeScoreTopUp = activeScoreTopUpRef.current;
    const intent = pendingTopUpIntent;
    if (activeScoreTopUp === null || intent === null) return;

    const routeIsCurrent = isCurrentRoute(intent.marketId, routeGenerationRef.current);
    const intentIsCurrent =
      intent === activeScoreTopUp.intent &&
      pendingTopUpOrderIntentMatches(intent, {
        market,
        tradeSelection,
        tradeAmount,
        tradeSide,
        previewIdentityKey,
      });
    if (!routeIsCurrent || !intentIsCurrent) {
      cancelActiveScoreTopUp();
      setTopUpStage("closed");
      setTopUpReason(null);
      setPendingTopUpIntent(null);
      setPendingTopUpComment(undefined);
      if (routeIsCurrent) {
        setTradeSubmitStatus({
          kind: "info",
          message: t("trade.topUpIntentChanged"),
        });
      }
      return;
    }

    activeScoreTopUpRef.current = null;
    setTopUpStage("closed");
    setTopUpReason(null);
    setPendingTopUpIntent(null);
    setPendingTopUpComment(undefined);
    activeScoreTopUp.resolve();
  }, [
    cancelActiveScoreTopUp,
    market,
    pendingTopUpIntent,
    previewIdentityKey,
    isCurrentRoute,
    t,
    tradeAmount,
    tradeSelection,
    tradeSide,
  ]);

  const handleStartTopUp = useCallback(() => {
    setTopUpStage("overlay");
  }, []);

  const handleTradingPanelTopUp = useCallback(
    (comment?: string) => {
      if (!market || !tradeSelection || tradeAmount <= 0) return;
      if (!accountReady()) return openLogin();
      const capturedComment = comment ?? (tradeComment.trim() || undefined);
      setBalanceAtCheck(buyBalanceMsat ?? 0);
      // Zero when the cost is unknown. Order preparation checks the received funds.
      const required = buyCostMsat;
      const baseAsset = marketBaseAsset;
      setPendingTopUpComment(capturedComment);
      setPendingTopUpIntent(
        buildPendingTopUpOrderIntent({
          market,
          tradeSelection,
          tradeAmount,
          tradeSide,
          comment: capturedComment,
          baseAsset,
          required,
          protectedTicket: protectedTradeTicket,
          reviewedPurchaseScore: displayedPurchaseScore,
          reviewedFeeMsat: buyFeeMsat,
          previewIdentityKey,
          inputGeneration: tradeInputGenerationRef.current,
        }),
      );
      setTopUpReason({
        kind: "collateral",
        required,
        baseAsset,
      });
      setTopUpStage("overlay");
    },
    [
      market,
      marketBaseAsset,
      previewIdentityKey,
      buyBalanceMsat,
      buyCostMsat,
      displayedPurchaseScore,
      buyFeeMsat,
      protectedTradeTicket,
      tradeAmount,
      tradeComment,
      tradeFaceAmountSubunits,
      tradeSelection,
      tradeSide,
    ],
  );

  const handleRelatedMarketClick = useCallback(
    (marketId: string) => {
      navigate(`/markets/${marketId}`);
    },
    [navigate],
  );

  const handleTimeframeChange = useCallback((timeframe: ChartTimeframe) => {
    setChartTimeframe(timeframe);
  }, []);

  // Share button (P7 §/markets/{id}). The hook handles the native share-sheet
  // / clipboard-fallback split internally; the page just hands it the
  // current title + the implicit window.location.href.
  const handleShare = useShareMarket({ title: market?.title ?? "" });

  if (routeTransitioning || loading || (preparingCreation && !market)) {
    return (
      <div className="flex items-center justify-center min-h-[50vh]">
        <div role="status" className="text-slate-400 motion-safe:animate-pulse">
          {preparingCreation ? t("market.preparing") : "Loading market..."}
        </div>
      </div>
    );
  }

  if (visibleError || !market) {
    return (
      <div className="flex flex-col items-center justify-center min-h-[50vh] gap-4">
        <div className="text-red-400">{visibleError ?? "Market not found"}</div>
        <button
          onClick={() => void loadMarket({ singleFlight: true })}
          className="px-4 py-2 bg-[#f7931a] text-black rounded-lg hover:bg-[#e8850f] transition-colors"
        >
          Retry
        </button>
      </div>
    );
  }

  return (
    <>
      <MarketDetail
        tradeTabRequest={tradeTabRequest}
        onTradeTabRequestApplied={clearTradeTabRequest}
        market={market}
        chartTimeframe={chartTimeframe}
        tradeSelection={tradeSelection}
        tradeAmount={tradeAmount}
        tradeComment={tradeComment}
        onTradeCommentChange={(comment) => {
          tradeInputGenerationRef.current += 1;
          clearCompletedTradeNotice();
          setTradeComment(comment);
        }}
        sellHoldings={sellHoldings}
        tradePreview={tradePreview}
        tradeFeeFacts={displayedTradeFeeFacts}
        attemptedTradeFeeFacts={displayedAttemptedTradeFeeFacts}
        participationScore={participationScoreOrderCost}
        feeConsentCurrent={feeConsentCurrent}
        tradeSide={tradeSide}
        tradeCapacityPreview={capacityPreview}
        isFullyEmptyBook={isFullyEmptyBook}
        orderBookSnapshotAvailableByOutcome={Object.fromEntries(
          outcomeSetIdsForMarketBooks(market).map((outcome) => {
            const source = marketData.bookSourcesByMarketId[market.id]?.[outcome];
            return [outcome, source === "rest" || source === "live"];
          }),
        )}
        tradeRecovery={tradeRecovery}
        suppressFundingHint={
          isTradeSubmitting ||
          tradeRecovery.suppressFundingHint ||
          (capacityRequest !== null && capacityPreview.status !== "ready")
        }
        onTimeframeChange={handleTimeframeChange}
        onTradeSelect={(selection) => {
          tradeInputGenerationRef.current += 1;
          clearCompletedTradeNotice();
          setTradeSelection(selection);
        }}
        onTradeClear={() => {
          tradeInputGenerationRef.current += 1;
          clearCompletedTradeNotice();
          setTradeSelection(null);
          setTradeAmount(0);
        }}
        onAmountChange={(amount) => {
          tradeInputGenerationRef.current += 1;
          clearCompletedTradeNotice();
          setTradeAmount(amount);
        }}
        onTradeConfirm={handleTradeConfirm}
        tradeSubmitStatus={tradeSubmitStatus}
        onTradeSubmitStatusDismiss={() => setTradeSubmitStatus(null)}
        tradeFeasibility={tradeFeasibility}
        onTradeFeasibilityRetry={() => setFeeFactsRefreshGeneration((current) => current + 1)}
        isTradeSubmitting={isTradeSubmitting}
        quoteRefreshWait={quoteRefreshWait}
        onCancelQuoteRefresh={() => {
          setQuoteRefreshWait("stopping");
          quoteRefreshAbortRef.current?.abort();
        }}
        onShare={handleShare}
        onTradeSideChange={(side) => {
          tradeInputGenerationRef.current += 1;
          clearCompletedTradeNotice();
          setTradeSide(side);
        }}
        onRelatedMarketClick={handleRelatedMarketClick}
        topComments={topComments.comments}
        topCommentsUnavailable={topComments.unavailable}
        chatPanel={
          <MarketChatPanel
            key={market.id}
            conditionId={market.id}
            superChats={market.comments}
            outcomes={superChatOutcomes(market)}
            walletReady={accountReady}
            onWalletRequired={openLogin}
          />
        }
        walletReady={walletReady}
        signerConnecting={signerConnecting}
        onWalletRequired={handleWalletRequired}
        onTopUpRequired={handleTradingPanelTopUp}
        onFundingCredited={handleFundingCredited}
        onTradeMarketRefresh={() => loadMarket({ showLoading: false, refreshBooks: "all" })}
      />
      {topUpStage === "modal" && (
        <InsufficientBalanceModal
          balance={balanceAtCheck}
          required={topUpReason?.required ?? tradeAmount}
          title={topUpReason?.kind === "score" ? t("insufficientBalance.scoreTitle") : undefined}
          titleHelp={topUpReason?.kind === "score" ? <ParticipationScoreHelp /> : undefined}
          requiredDescription={
            topUpReason?.kind === "score" ? t("insufficientBalance.scoreNeeds") : undefined
          }
          formatAmount={(amount) =>
            topUpReason?.kind === "score"
              ? formatMarketSubunits(Math.round(amount * 1_000), "sat")
              : formatMarketSubunits(amount, marketBaseAsset)
          }
          recoveryUnavailable={
            topUpReason?.kind === "score" && topUpReason.recoveryStatus === "unavailable"
          }
          onRetry={
            topUpReason?.kind === "score" && topUpReason.recoveryStatus === "unavailable"
              ? handleScoreTopUpRetry
              : undefined
          }
          onCancel={handleTopUpCancel}
          onTopUp={handleStartTopUp}
        />
      )}
      {topUpStage === "overlay" && (
        <TopUpOverlay
          deficit={
            topUpReason?.kind === "score"
              ? Math.round(Math.max(topUpReason.required - (balanceAtCheck ?? 0), 0) * 1_000)
              : Math.max((topUpReason?.required ?? tradeAmount) - (balanceAtCheck ?? 0), 0)
          }
          baseAsset={topUpReason?.kind === "score" ? "sat" : marketBaseAsset}
          proofUnit={topUpReason?.kind === "score" ? "msat" : undefined}
          minimumErrorDescription={
            topUpReason?.kind === "score"
              ? t("topUp.scoreMinimumError", {
                  amount: formatMarketSubunits(
                    Math.round(Math.max(topUpReason.required - (balanceAtCheck ?? 0), 0) * 1_000),
                    "sat",
                  ),
                })
              : undefined
          }
          minimumErrorHelp={topUpReason?.kind === "score" ? <ParticipationScoreHelp /> : undefined}
          onSuccess={handleTopUpSuccess}
          onCancel={handleTopUpCancel}
        />
      )}
    </>
  );
}

/** The final trade notice for a settled order, or null while it can still settle. */
/** One term names an order that ended without a trade, here and in the failure notice. */
function settledOrderNotice(
  status: OrderSettlementObservation["status"],
  t: (key: string) => string,
): { kind: "info" | "success" | "error"; message: string } | null {
  switch (status) {
    case "resting":
    case "matched":
    case "partially_filled":
      return null;
    case "filled":
      return { kind: "success", message: "Order filled." };
    case "failed":
      return { kind: "error", message: t("trade.tradeFailed") };
    // The engine cancels a FOK only when it cannot fill within the consented total.
    case "cancelled":
      return { kind: "info", message: t("trade.fokCancelled") };
    case "expired":
    case "evicted_capacity":
    case "rejected_capacity":
      return { kind: "info", message: t("trade.tradeFailed") };
    default:
      return assertNever(status);
  }
}
