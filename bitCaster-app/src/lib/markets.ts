import {
  isNumericRegistration,
  NUMERIC_OUTCOMES,
  isNumericMarketRoute,
} from "@bitcaster/client-sdk/ctfNumericCondition";
import { readNumericMarketEntry } from "@bitcaster/client-sdk/numericMarket";
import { numericMarketDetail } from "@/lib/numericMarket";
import { collectCtfListing, CTF_LISTING_PAGE_SIZE } from "@bitcaster/client-sdk/ctfListing";
import type { CurrentOdds, LatestConfirmedTrade, Market, FilterState } from "@/types/market";
import type {
  Comment,
  MarketDetail,
  NumericMarketDetail,
  OrderBook,
  Order,
  PriceHistory,
} from "@/types/market-detail";
import type { MarketSort } from "@/hooks/useMarketSort";
import type { components } from "@/generated/api";
import {
  BitcasterEngineClient,
  CreateMarketError,
  createMarketViaEngine,
  createPreparedMarketViaEngine,
  type PreparedMarketCreationRequest,
  submitOracleAttestationViaEngine,
  createTradeCommentTemplate,
  createTradeNoteTemplate,
  planTradeNote,
  signTradeNotePair,
  tradeCommentToWire,
} from "@bitcaster/client-sdk";
import { npubEncode } from "nostr-tools/nip19";
import { getEventHash } from "nostr-tools/pure";
import i18next from "i18next";
import { storedTradeNotesEnabled, useSettingsStore } from "@/stores/settings";
import type { TradeTicket } from "@bitcaster/client-sdk/tradeTicket";
import {
  buildMarketsQueryString,
  type MarketSnapshotReadOptions,
  type SubmitOrderComment,
} from "@bitcaster/client-sdk/engineClient";
import {
  NUMERIC_MARKET_DIVISIBILITY,
  marketUnitLabel,
  normalizeMarketBaseAsset,
  normalizeMarketDivisibility,
} from "@bitcaster/client-sdk/marketUnits";
import { getNdk } from "@/lib/nostr";
import { resolveApiSigningUrl } from "@/lib/hubUrl";
import { canonicalizeOutcomeSet } from "@/lib/outcomeSets";
export { windowPriceHistory } from "@/lib/priceHistory";
import { NDKEvent, type NDKSigner } from "@nostr-dev-kit/ndk";
import { bytesToHex } from "nostr-tools/utils";
import {
  registerCtfCondition,
  type CtfConditionRegistrationRequest,
} from "@bitcaster/client-sdk/ctfRegistration";
export { MintError } from "@bitcaster/client-sdk/ctfRegistration";
import {
  decodeDurableRecipientDeliverySubmission,
  type DurableRecipientDeliveryStatus,
  type DurableRecipientDeliverySubmission,
} from "@bitcaster/client-sdk/durableRecipientDelivery";
import { NO_NOSTR_SIGNER_ERROR } from "./nostrSignerError";

export { requiredMarketCreationOutcomeCollections } from "@bitcaster/client-sdk/ctfRegistration";
export { CreateMarketError };

// Types from generated OpenAPI spec

export type OrderBookSnapshot = components["schemas"]["OrderBookSnapshot"];
export type LevelDto = components["schemas"]["LevelDto"];
export type Fill = components["schemas"]["Fill"];
export type CreateMarketRequest = components["schemas"]["CreateMarketRequest"];
export type CreateMarketResponse = components["schemas"]["CreateMarketResponse"];
export type CreatorMarketEntry = components["schemas"]["CreatorMarketEntry"];
export type CreatorMarketsResponse = components["schemas"]["CreatorMarketsResponse"];
export type OracleNostrEvent = components["schemas"]["OracleNostrEvent"];
export type OracleAttestationResponse = components["schemas"]["OracleAttestationResponse"];
export type MarketPriceHistoryResponse = components["schemas"]["MarketPriceHistoryResponse"];
export type MarketCommentsResponse = components["schemas"]["MarketCommentsResponse"];
export type NostrKind1Event = components["schemas"]["NostrKind1Event"];

// CDK mint response types

export interface AttestationState {
  status: "pending" | "attested" | "expired" | "violation";
  winning_outcome: string | null;
  attested_at: number | null;
}

export interface ConditionInfo {
  condition_id: string;
  tags?: string[][]; // NIP-88 tag array (new spec)
  description?: string; // Legacy field (pre-tags CDK)
  threshold: number;
  announcements: string[];
  keysets: Record<string, string>;
  attestation: AttestationState;
  condition_type?: string; // "enum" (default, omitted) or "numeric"
}

export function getTagValue(tags: string[][], key: string): string | undefined {
  const tag = tags.find((t) => t.length >= 2 && t[0] === key);
  return tag?.[1];
}

export function getTagValues(tags: string[][], key: string): string[] {
  const tag = tags.find((t) => t.length >= 2 && t[0] === key);
  return tag ? tag.slice(1) : [];
}

const KNOWN_TAG_KEYS = new Set(["description", "title", "n"]);

/**
 * Identify the canonical two-outcome `Yes`/`No` universe so the mappers can
 * branch on the dedicated `type: 'yesno'` shape. P19 made outcome labels
 * oracle-verbatim, so this is a deliberate label match (`yes`/`no`,
 * case-insensitive) rather than a count-only test.
 */
function isYesNoUniverse(outcomes: readonly string[]): boolean {
  return (
    outcomes.length === 2 &&
    outcomes[0]?.toLowerCase() === "yes" &&
    outcomes[1]?.toLowerCase() === "no"
  );
}

function orderAtomicOutcomes(outcomes: string[]): string[] {
  const yes = outcomes.find((outcome) => outcome.toLowerCase() === "yes");
  const no = outcomes.find((outcome) => outcome.toLowerCase() === "no");
  return outcomes.length === 2 && yes && no ? [yes, no] : outcomes;
}

export function extractCategoryTagIds(tags: string[][]): string[] {
  return tags.filter((t) => t.length >= 2 && !KNOWN_TAG_KEYS.has(t[0])).map((t) => t[1]);
}

interface ConditionsResponse {
  conditions: ConditionInfo[];
  next_cursor: string | null;
}

/**
 * Fetch the full mintd condition catalogue. ADR-009 now keeps routine
 * list/detail rendering engine-first, but operation-time checks may still
 * call mintd directly before value is spent, locked, claimed, or resolved.
 */
export async function fetchConditions(): Promise<ConditionInfo[]> {
  return collectCtfListing({
    fetchPage: async (cursor) => {
      const query = new URLSearchParams({ limit: String(CTF_LISTING_PAGE_SIZE) });
      if (cursor !== undefined) query.set("cursor", cursor);
      const response = await fetch(`/v1/conditions?${query}`);
      if (!response.ok) throw new Error(`Failed to fetch conditions: ${response.status}`);
      const page: ConditionsResponse = await response.json();
      return { items: page.conditions, next_cursor: page.next_cursor };
    },
    getId: (condition) => condition.condition_id,
    maxRecords: 10_000,
    maxPages: 100,
  });
}

// =============================================================================
// Engine markets-query proxy (ADR-009)
// =============================================================================

const SORT_TO_QUERY: Record<MarketSort, "Trending" | "Popular" | "New"> = {
  trending: "Trending",
  popular: "Popular",
  new: "New",
};

export interface GetMarketsParams {
  signal?: AbortSignal;
  /** Sort dimension. Defaults to engine default (`Trending`) when omitted. */
  sort?: MarketSort;
  /** Repeatable category-tag filter. OR semantics across the supplied tags. */
  tags?: string[];
  /** Bulk-fetch by conditionId (cap 100). Pagination still applies. */
  ids?: string[];
  /** State filter — defaults to `Open`. */
  state?: "Open" | "Closed" | "All";
  /** Opaque HMAC-signed cursor returned in the previous response. */
  cursor?: string;
  /** Page size (default 20, max 50). */
  pageSize?: number;
  /** Full-text market search query. */
  search?: string;
  /** Lowercase hex public key of the market creator. */
  creatorPubkey?: string;
  /** Lowercase hex public key of the announcement signer. */
  oraclePubkey?: string;
}

export interface GetMarketsResult {
  /** Page of markets ordered by the active sort dimension. */
  markets: Market[];
  /** Cursor for the next page, or `null` when this is the last page. */
  nextCursor: string | null;
  /** Mintd-mirror staleness timestamp (ISO-8601). */
  lastSuccessfulRefreshAt: string;
}

export type MarketCatalogueEntry = components["schemas"]["MarketCatalogueEntry"];
export type MarketCatalogueResponse = components["schemas"]["MarketCatalogueResponse"];
export type MarketRegistrationResponse = components["schemas"]["MarketRegistrationResponse"];

const MAX_REGISTERED_PRIMITIVE_OUTCOMES = 8;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RFC3339_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function compareEventOrder(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

/**
 * Validate the exact bounded latest-trade REST representation at ingress.
 * Any malformed, duplicated, unknown, or cross-denominator fact invalidates
 * the complete snapshot so callers never display a partial guess.
 */
export function validateLatestConfirmedTrades(
  raw: unknown,
  registeredPrimitiveOutcomeIds: readonly string[],
  divisibility: number,
): LatestConfirmedTrade[] {
  if (
    !Array.isArray(registeredPrimitiveOutcomeIds) ||
    registeredPrimitiveOutcomeIds.length < 2 ||
    registeredPrimitiveOutcomeIds.length > MAX_REGISTERED_PRIMITIVE_OUTCOMES ||
    new Set(registeredPrimitiveOutcomeIds).size !== registeredPrimitiveOutcomeIds.length ||
    registeredPrimitiveOutcomeIds.some(
      (id) => typeof id !== "string" || id.length === 0 || id.trim() !== id,
    )
  ) {
    return [];
  }
  if (divisibility !== 1_000 && divisibility !== 1_000_000) return [];
  if (!Array.isArray(raw) || raw.length > registeredPrimitiveOutcomeIds.length) return [];

  const allowed = new Set(registeredPrimitiveOutcomeIds);
  const seenOutcomes = new Set<string>();
  const seenFills = new Set<string>();
  const validated: LatestConfirmedTrade[] = [];
  let previousPrimitiveOutcomeId: string | undefined;

  for (const value of raw) {
    if (typeof value !== "object" || value === null) return [];
    const candidate = value as Record<string, unknown>;
    const primitiveOutcomeId = candidate.primitiveOutcomeId;
    const fillId = candidate.fillId;
    const executedAt = candidate.executedAt;
    const eventOrder = candidate.eventOrder;
    const priceTick = candidate.priceTick;
    const factDivisibility = candidate.divisibility;
    const faceAmountSubunits = candidate.faceAmountSubunits;
    if (
      typeof primitiveOutcomeId !== "string" ||
      !allowed.has(primitiveOutcomeId) ||
      (previousPrimitiveOutcomeId !== undefined &&
        primitiveOutcomeId <= previousPrimitiveOutcomeId) ||
      seenOutcomes.has(primitiveOutcomeId) ||
      typeof fillId !== "string" ||
      fillId.length === 0 ||
      fillId.trim() !== fillId ||
      !UUID_RE.test(fillId) ||
      seenFills.has(fillId) ||
      typeof executedAt !== "string" ||
      executedAt.length === 0 ||
      !RFC3339_DATE_TIME_RE.test(executedAt) ||
      !Number.isFinite(Date.parse(executedAt)) ||
      typeof eventOrder !== "string" ||
      eventOrder.length === 0 ||
      eventOrder.trim() !== eventOrder ||
      typeof priceTick !== "number" ||
      !Number.isSafeInteger(priceTick) ||
      priceTick <= 0 ||
      priceTick >= divisibility ||
      factDivisibility !== divisibility ||
      typeof faceAmountSubunits !== "number" ||
      !Number.isSafeInteger(faceAmountSubunits) ||
      faceAmountSubunits <= 0
    ) {
      return [];
    }
    seenOutcomes.add(primitiveOutcomeId);
    seenFills.add(fillId);
    previousPrimitiveOutcomeId = primitiveOutcomeId;
    validated.push(value as LatestConfirmedTrade);
  }

  // The REST contract already promises canonical primitive-outcome order.
  // Preserve that exact representation instead of sorting malformed input
  // into an apparently valid snapshot.
  return validated;
}

export function latestConfirmedTradesAuthorityValid(
  raw: unknown,
  registeredPrimitiveOutcomeIds: readonly string[],
  divisibility: number,
): boolean {
  if (!Array.isArray(raw)) return false;
  if (
    registeredPrimitiveOutcomeIds.length < 2 ||
    registeredPrimitiveOutcomeIds.length > MAX_REGISTERED_PRIMITIVE_OUTCOMES ||
    new Set(registeredPrimitiveOutcomeIds).size !== registeredPrimitiveOutcomeIds.length ||
    registeredPrimitiveOutcomeIds.some(
      (id) => typeof id !== "string" || id.length === 0 || id.trim() !== id,
    )
  ) {
    return false;
  }
  const validated = validateLatestConfirmedTrades(raw, registeredPrimitiveOutcomeIds, divisibility);
  return validated.length === raw.length && validated.every((trade, index) => trade === raw[index]);
}

function latestTradeByOutcome(
  trades: readonly LatestConfirmedTrade[],
): Map<string, LatestConfirmedTrade> {
  const latest = new Map<string, LatestConfirmedTrade>();
  for (const trade of trades) {
    const previous = latest.get(trade.primitiveOutcomeId);
    if (!previous || compareEventOrder(previous.eventOrder, trade.eventOrder) < 0) {
      latest.set(trade.primitiveOutcomeId, trade);
    }
  }
  return latest;
}

function latestTradeAcrossOutcomes(
  trades: readonly LatestConfirmedTrade[],
): LatestConfirmedTrade | null {
  return trades.reduce<LatestConfirmedTrade | null>((latest, trade) => {
    if (!latest || compareEventOrder(latest.eventOrder, trade.eventOrder) < 0) return trade;
    return latest;
  }, null);
}

function primitivePriceForOutcome(
  trade: LatestConfirmedTrade | undefined,
  primitiveOutcomeId: string,
): number | null {
  if (!trade) return null;
  return trade.primitiveOutcomeId === primitiveOutcomeId
    ? trade.priceTick
    : trade.divisibility - trade.priceTick;
}

export function deriveYesNoOdds(
  trades: readonly LatestConfirmedTrade[],
  registeredPrimitiveOutcomeIds: readonly string[],
): CurrentOdds {
  const latest = latestTradeAcrossOutcomes(trades);
  if (!latest) return { yes: null, no: null };
  const yesId = registeredPrimitiveOutcomeIds.find((id) => id.toLowerCase() === "yes");
  const noId = registeredPrimitiveOutcomeIds.find((id) => id.toLowerCase() === "no");
  if (
    !yesId ||
    !noId ||
    (latest.primitiveOutcomeId !== yesId && latest.primitiveOutcomeId !== noId)
  ) {
    return { yes: null, no: null };
  }
  return {
    yes: primitivePriceForOutcome(latest, yesId),
    no: primitivePriceForOutcome(latest, noId),
  };
}

export function deriveCategoricalOdds(
  trades: readonly LatestConfirmedTrade[],
  outcomes: readonly string[],
): Record<string, number | null> {
  const latest = latestTradeByOutcome(trades);
  return Object.fromEntries(
    outcomes.map((outcome) => [outcome, latest.get(outcome)?.priceTick ?? null]),
  );
}

/**
 * Convert one catalogue entry into the frontend `Market` shape used by the
 * markets-list view. The response already carries the public market data the
 * list needs; the mapper just shapes it into the existing `Market` union.
 */
export function mapCatalogueEntryToMarket(entry: MarketCatalogueEntry): Market {
  const registeredPrimitiveOutcomeIds = [...(entry.outcomes ?? [])];
  const outcomes = orderAtomicOutcomes(registeredPrimitiveOutcomeIds);
  const isYesNo = isYesNoUniverse(outcomes);
  const outcomeColors = new Map(
    (entry.outcomeDetails ?? []).map(
      (detail) =>
        [detail.name, typeof detail.color === "string" ? detail.color : undefined] as const,
    ),
  );

  const closingDate = entry.deadline ?? null;
  const title = entry.title ?? "Untitled Market";
  const imageUrl = entry.thumbnailUrl ?? "";
  const baseAsset = normalizeMarketBaseAsset(entry.baseAsset);
  const divisibility = normalizeMarketDivisibility(entry.divisibility, baseAsset);
  const latestConfirmedTrades = validateLatestConfirmedTrades(
    entry.latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
    divisibility,
  );
  const latestConfirmedTradesValid = latestConfirmedTradesAuthorityValid(
    entry.latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
    divisibility,
  );

  const base = {
    id: entry.conditionId,
    title,
    state: decodeEngineMarketState(entry.state),
    imageUrl,
    categoryTags: entry.categoryTags ?? [],
    metaTags: [],
    volume: entry.volumeLifetimeSubunits ?? 0,
    liquidity: entry.liquiditySubunits ?? 0,
    liquiditySubunits: entry.liquiditySubunits ?? 0,
    ammBotBudgetSubunits: entry.ammBotBudgetSubunits ?? 0,
    fundingRevision: entry.fundingRevision,
    registeredPrimitiveOutcomeIds,
    volumeLifetimeSubunits: entry.volumeLifetimeSubunits ?? 0,
    closingDate,
    createdDate: entry.createdAt,
    activeSince: entry.createdAt,
    creatorPubkey: entry.creatorPubkey,
    creatorFeePercent: 0,
    baseAsset,
    divisibility,
    baseMarket: marketUnitLabel(baseAsset),
    latestConfirmedTrades,
    latestConfirmedTradesValid,
    finalOutcome: entry.finalOutcome?.trim() || undefined,
  };

  if (isYesNo) {
    return {
      ...base,
      type: "yesno",
      currentOdds: deriveYesNoOdds(latestConfirmedTrades, registeredPrimitiveOutcomeIds),
    };
  }

  const categoricalOdds = deriveCategoricalOdds(
    latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
  );

  return {
    ...base,
    type: "categorical",
    outcomes: outcomes.map((label) => ({
      ...(outcomeColors.get(label) ? { color: outcomeColors.get(label) } : {}),
      id: label,
      label,
      odds: categoricalOdds[label] ?? null,
    })),
  };
}

const CATALOGUE_RETRY_LIMIT_MS = 30_000;

function catalogueRetryDelay(header: string | null, fallback: number): number {
  if (!header) return fallback;
  if (/^\d+$/.test(header)) return Number(header) * 1_000;
  const delay = Date.parse(header) - Date.now();
  return delay > 0 ? delay : fallback;
}

function waitForCatalogueRetry(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(
      () => {
        signal.removeEventListener("abort", abort);
        resolve();
      },
      Math.min(ms, CATALOGUE_RETRY_LIMIT_MS),
    );
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener("abort", abort, { once: true });
  });
}

async function readCatalogue(url: string, caller?: AbortSignal): Promise<MarketCatalogueResponse> {
  const deadline = new AbortController();
  const signal = caller ? AbortSignal.any([caller, deadline.signal]) : deadline.signal;
  const started = Date.now();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let backoff = 1_000;
  try {
    while (true) {
      signal.throwIfAborted();
      const response = await fetch(url, { headers: { Accept: "application/json" }, signal });
      if (response.ok) return await response.json();
      const error = new Error(`Failed to query markets: ${response.status}`);
      if (response.status !== 503) throw error;
      // Count the initial request against the retry budget, including time spent in flight.
      const remaining = CATALOGUE_RETRY_LIMIT_MS - (Date.now() - started);
      if (remaining <= 0) throw error;
      timer ??= setTimeout(() => deadline.abort(error), remaining);

      const problem = await response.json().catch(() => null);
      if (
        problem?.type !== "/errors/market-latest-trades-unavailable" &&
        problem?.type !== "/errors/market-catalogue-unavailable"
      )
        throw error;

      const delay = catalogueRetryDelay(response.headers.get("Retry-After"), backoff);
      await waitForCatalogueRetry(delay, signal);
      backoff = Math.min(7_000, backoff * 2);
    }
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Fetch a page of markets from the matching-engine catalogue API
 * (`GET /api/v1/markets/query`). The frontend trust contract (ADR-009) is:
 * routine list/detail rendering is engine-first; critical operations must
 * fail closed or perform a later mint-authority check before funds move.
 */
export async function getMarkets(params: GetMarketsParams = {}): Promise<GetMarketsResult> {
  const query = buildMarketsQueryString({
    ...params,
    numeric: params.ids?.length ? "include" : undefined,
    sort: params.sort && SORT_TO_QUERY[params.sort],
    tag: params.tags,
    search: params.search?.trim(),
  });
  const url = `/api/v1/markets/query${query}`;
  const body = await readCatalogue(url, params.signal);
  // Older servers ignore unknown query parameters. Never attribute their entire page to an oracle.
  const entries = body.markets ?? [];
  const markets = (
    params.oraclePubkey
      ? entries.filter((entry) => entry.oraclePubkey === params.oraclePubkey)
      : entries
  ).map(mapCatalogueEntryToMarket);
  return {
    markets,
    nextCursor: body.nextCursor ?? null,
    lastSuccessfulRefreshAt: body.lastSuccessfulRefreshAt,
  };
}

export function filterMarkets(markets: Market[], filter: FilterState): Market[] {
  let result = markets;

  if (filter.searchQuery) {
    const query = filter.searchQuery.toLowerCase();
    result = result.filter((m) => m.title.toLowerCase().includes(query));
  }

  // Multi-tag OR semantics: a market matches if ANY of its meta/category
  // tags is in the selected set. Empty set means "no tag filter".
  if (filter.selectedTags.length > 0) {
    const wanted = new Set(filter.selectedTags);
    result = result.filter(
      (m) => m.metaTags.some((id) => wanted.has(id)) || m.categoryTags.some((id) => wanted.has(id)),
    );
  }

  if (filter.marketTypes.length > 0) {
    result = result.filter((m) => filter.marketTypes.includes(m.type));
  }

  if (filter.volumeRange.min !== undefined) {
    const min = filter.volumeRange.min;
    result = result.filter((m) => m.volume >= min);
  }

  if (filter.volumeRange.max !== undefined) {
    const max = filter.volumeRange.max;
    result = result.filter((m) => m.volume <= max);
  }

  if (filter.closingInDays !== undefined) {
    const days = filter.closingInDays;
    const cutoff = new Date();
    cutoff.setDate(cutoff.getDate() + days);
    result = result.filter(
      (market) => market.closingDate !== null && new Date(market.closingDate) <= cutoff,
    );
  }

  return result;
}

// =============================================================================
// Market Detail Data Fetching
// =============================================================================

function mapCatalogueEntryToMarketDetail(entry: MarketCatalogueEntry): MarketDetail {
  const registeredPrimitiveOutcomeIds = [...(entry.outcomes ?? [])];
  const outcomes = orderAtomicOutcomes(registeredPrimitiveOutcomeIds);
  const isYesNo = isYesNoUniverse(outcomes);
  const outcomeColors = new Map(
    (entry.outcomeDetails ?? []).map(
      (detail) =>
        [detail.name, typeof detail.color === "string" ? detail.color : undefined] as const,
    ),
  );
  const mappedOutcomes = outcomes.map((label) => ({
    ...(!isYesNo && outcomeColors.get(label) ? { color: outcomeColors.get(label) } : {}),
    id: label,
    label,
    odds: null,
  }));
  const now = new Date().toISOString();
  const createdAt = entry.createdAt ?? now;
  const title = entry.title?.trim() || "Untitled Market";
  const description = entry.description?.trim();
  const creatorPubkey = entry.creatorPubkey?.trim();
  const oraclePubkey = entry.oraclePubkey ?? undefined;
  const finalOutcome = entry.finalOutcome?.trim() || undefined;
  const resolutionDate = entry.closedAt ?? entry.deadline ?? null;
  const baseAsset = normalizeMarketBaseAsset(entry.baseAsset);
  const divisibility = normalizeMarketDivisibility(entry.divisibility, baseAsset);
  const latestConfirmedTrades = validateLatestConfirmedTrades(
    entry.latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
    divisibility,
  );
  const latestConfirmedTradesValid = latestConfirmedTradesAuthorityValid(
    entry.latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
    divisibility,
  );
  const yesNoOdds = deriveYesNoOdds(latestConfirmedTrades, registeredPrimitiveOutcomeIds);
  const categoricalOdds = deriveCategoricalOdds(
    latestConfirmedTrades,
    registeredPrimitiveOutcomeIds,
  );

  const base = {
    id: entry.conditionId,
    title,
    state: decodeEngineMarketState(entry.state),
    imageUrl: entry.thumbnailUrl ?? undefined,
    categoryTags: (entry.categoryTags ?? []).map((id) => ({
      id,
      label: id,
      marketCount: 0,
    })),
    volume: entry.volumeLifetimeSubunits ?? 0,
    liquidity: entry.liquiditySubunits ?? 0,
    liquiditySubunits: entry.liquiditySubunits ?? 0,
    ammBotBudgetSubunits: entry.ammBotBudgetSubunits ?? 0,
    fundingRevision: entry.fundingRevision,
    volumeLifetimeSubunits: entry.volumeLifetimeSubunits ?? 0,
    closingDate: entry.deadline ?? null,
    createdDate: createdAt,
    activeSince: createdAt,
    baseAsset,
    divisibility,
    baseUnit: marketUnitLabel(baseAsset),
    registeredTitle: entry.title ?? null,
    registeredPrimitiveOutcomeIds,
    latestConfirmedTrades,
    latestConfirmedTradesValid,
    mint: {
      collateral: baseAsset,
      keysetCount: 0,
    },
    creator: creatorPubkey
      ? {
          id: creatorPubkey,
          name: `${creatorPubkey.slice(0, 8)}...${creatorPubkey.slice(-4)}`,
          totalMarketsCreated: 0,
          feePercent: 0,
        }
      : {
          id: "unknown",
          name: "Unknown",
          totalMarketsCreated: 0,
          feePercent: 0,
        },
    oraclePubkey,
    outcomes: mappedOutcomes,
    resolution: {
      conditionId: entry.conditionId,
      criteria: description || title,
      source: "oracle" as const,
      resolutionDate,
      finalOutcome,
    },
    priceHistory: { data: [], timeframe: "7d" as const },
    orderBook: { bids: [], asks: [], spread: 0 },
    recentTrades: [],
    comments: [],
    relatedMarkets: [],
  };

  if (entry.numeric) {
    const numeric = readNumericMarketEntry(entry);
    if (numeric === null) throw new MarketDetailUnavailableError();
    return numericMarketDetail(base, numeric);
  }

  if (isYesNo) {
    return {
      ...base,
      type: "yesno",
      currentOdds: yesNoOdds,
    };
  }

  const categoricalOutcomes = mappedOutcomes.map((outcome) => ({
    ...outcome,
    odds: categoricalOdds[outcome.id] ?? null,
  }));

  return {
    ...base,
    type: "categorical",
    outcomes: categoricalOutcomes,
    outcomePriceHistories: {},
    outcomeOrderBooks: {},
  };
}

/**
 * Resolve the engine catalogue entry for a single `conditionId`. Used by the
 * detail page and same-submission creation reconciliation to read
 * engine-authoritative market metadata.
 * Creator-defined outcome order comes from engine registration metadata, not
 * mintd's one-vs-rest keysets.
 * Returns `null` when the engine has no record or for existing non-503 failures.
 * Propagates temporary service unavailability to the detail page.
 *
 * Single-shot: no retry delay. Callers that need retry-on-not-found (e.g.
 * newly registered markets that haven't been indexed yet) must implement the
 * retry loop in their own post-paint enrichment path so the blocking first
 * render is never delayed.
 */
export async function fetchEngineCatalogueEntry(
  conditionId: string,
  signal?: AbortSignal,
): Promise<MarketCatalogueEntry | null> {
  try {
    const url = `/api/v1/markets/query?ids=${encodeURIComponent(conditionId)}&state=All&numeric=include`;
    const response = await fetch(url, {
      headers: { Accept: "application/json" },
      signal,
    });
    if (response.status === 503) throw new MarketDetailUnavailableError();
    if (!response.ok) return null;
    const body: MarketCatalogueResponse = await response.json();
    return body.markets.find((m) => m.conditionId === conditionId) ?? null;
  } catch (error) {
    if (signal?.aborted || error instanceof MarketDetailUnavailableError) throw error;
    return null;
  }
}

/** The open numeric markets. The view "Futures" shows them. */
export async function fetchFuturesMarkets(): Promise<NumericMarketDetail[]> {
  const response = await fetch("/api/v1/markets/query?numeric=only&state=Open", {
    headers: { Accept: "application/json" },
  });
  if (!response.ok) throw new MarketDetailUnavailableError();
  const { markets }: MarketCatalogueResponse = await response.json();
  return markets.map(mapCatalogueEntryToMarketDetail).filter((market) => market.type === "numeric");
}

/** One numeric market, also after its end. Null when no numeric market has this ID. */
export async function fetchFuturesMarket(conditionId: string): Promise<NumericMarketDetail | null> {
  const entry = await fetchEngineCatalogueEntry(conditionId);
  const market = entry && mapCatalogueEntryToMarketDetail(entry);
  return market?.type === "numeric" ? market : null;
}

/** The stored values of the index of a numeric market, the oldest first. */
export async function fetchIndexHistory(
  conditionId: string,
  timeframe: PriceHistory["timeframe"],
  signal?: AbortSignal,
): Promise<{ time: number; value: number }[]> {
  const response = await fetch(
    `/api/v1/markets/${conditionId}/index-history?timeframe=${timeframe}`,
    { headers: { Accept: "application/json" }, signal },
  );
  if (!response.ok) throw new MarketDetailUnavailableError();
  const { points }: { points: { time: number; index: number }[] } = await response.json();
  return points.map(({ time, index }) => ({ time, value: index }));
}

/**
 * Read exact registration metadata for recovery after an uncertain create.
 * This anonymous read does not depend on the enriched, eventually projected catalogue.
 */
export async function fetchMarketRegistrationForRecovery(
  conditionId: string,
): Promise<MarketRegistrationResponse | null> {
  return new BitcasterEngineClient({
    baseUrl: window.location.origin,
  }).getMarketRegistration(conditionId);
}

export async function fetchNumericMarket(conditionId: string) {
  const registration = await fetchMarketRegistrationForRecovery(conditionId);
  if (!isNumericRegistration(registration) || !registration) return null;
  if (
    registration.conditionId !== conditionId ||
    registration.baseAsset !== "sat" ||
    registration.divisibility !== NUMERIC_MARKET_DIVISIBILITY ||
    registration.outcomes.length !== NUMERIC_OUTCOMES.length ||
    !NUMERIC_OUTCOMES.every((name) => registration.outcomes.includes(name))
  )
    throw new MarketDetailUnavailableError();
  return {
    id: conditionId,
    type: "numeric",
    numeric: registration.numeric!,
    baseAsset: registration.baseAsset,
    divisibility: registration.divisibility,
    outcomes: NUMERIC_OUTCOMES.map((label) => ({ id: label, label, odds: null })),
  } as const;
}

export class MarketDetailUnavailableError extends Error {
  constructor() {
    super("Market details are temporarily unavailable.");
    this.name = "MarketDetailUnavailableError";
  }
}

/**
 * Decode the engine state exactly as defined by the OpenAPI wire contract.
 * Reject unknown values so callers cannot render an unsupported state as open.
 */
function decodeEngineMarketState(raw: unknown): MarketCatalogueEntry["state"] {
  switch (raw) {
    case "open":
      return "open";
    case "closed":
      return "closed";
    default:
      throw new Error("Unsupported engine market state");
  }
}

/**
 * Fetch the minimal engine entry for first-paint. Makes exactly one backend
 * request so the route shell renders immediately without any retry delay.
 *
 * Newly registered markets that have not yet been indexed by the engine will
 * cause this to throw "Market not found". The page's post-paint missing-entry
 * recovery handles that case without blocking initial render.
 */
export async function fetchMarketDetail(
  conditionId: string,
  signal?: AbortSignal,
): Promise<MarketDetail> {
  // First render is engine-first and intentionally narrow: the route shell
  // should not wait on mintd, comments, or price history. Public market
  // outcome order is creator metadata recorded by the engine; mintd keysets
  // are one-vs-rest implementation details and are not an ordered display
  // contract. No retry loop here — one request, no delay.
  const engineEntry = await fetchEngineCatalogueEntry(conditionId, signal);
  if (!engineEntry) {
    throw new Error(`Market not found: ${conditionId}`);
  }
  if (!engineEntry.outcomes || engineEntry.outcomes.length === 0) {
    throw new Error(`Market ${conditionId} is missing outcome metadata`);
  }
  return mapCatalogueEntryToMarketDetail(engineEntry);
}

export async function fetchMarketPriceHistory(
  conditionId: string,
  timeframe: PriceHistory["timeframe"] = "7d",
  options: import("@bitcaster/client-sdk/engineClient").MarketPriceHistoryReadOptions = {},
): Promise<MarketPriceHistoryResponse> {
  return new BitcasterEngineClient({
    baseUrl: window.location.origin,
  }).getMarketPriceHistory(conditionId, timeframe, options);
}

export async function fetchMarketComments(
  conditionId: string,
  options: MarketSnapshotReadOptions = {},
): Promise<MarketCommentsResponse> {
  return new BitcasterEngineClient({
    baseUrl: window.location.origin,
  }).getMarketComments(conditionId, options);
}

/** The author name shown until the author's profile name loads. */
export function commentAuthorFallbackName(pubkey: string): string {
  if (/^[0-9a-f]{64}$/.test(pubkey)) {
    const npub = npubEncode(pubkey);
    return `${npub.slice(0, 12)}...${npub.slice(-8)}`;
  }
  return `${pubkey.slice(0, 8)}…${pubkey.slice(-8)}`;
}

export function marketCommentsFromResponse(response: MarketCommentsResponse): Comment[] {
  return response.comments.map((comment) => ({
    id: comment.commentId,
    userId: comment.authorPubkey,
    userDisplayName: commentAuthorFallbackName(comment.authorPubkey),
    userAvatarUrl: undefined,
    content: comment.content,
    timestamp: comment.createdAt,
    trade: comment.trade,
    tradeValueSubunits: comment.tradeValueSubunits ?? null,
    likeCount: 0,
    isLiked: false,
  }));
}

export function applyMarketComments(
  market: MarketDetail,
  response: MarketCommentsResponse,
): MarketDetail {
  return { ...market, comments: marketCommentsFromResponse(response) };
}

export function priceNumeratorToPercent(price: number, divisibility: number): number {
  if (!Number.isFinite(price)) return 0;
  const normalizedDivisibility = normalizeMarketDivisibility(divisibility, "sat");
  return Math.max(0, Math.min(100, (price / normalizedDivisibility) * 100));
}

function normalizePricePoint(
  point: MarketPriceHistoryResponse["outcomes"][number]["data"][number],
  divisibility: number,
) {
  return {
    eventOrder: point.eventOrder,
    timestamp: point.timestamp,
    price: priceNumeratorToPercent(point.price, divisibility),
    volume: point.volumeSubunits,
    source: point.source,
  };
}

export function applyMarketPriceHistory(
  market: MarketDetail,
  response: MarketPriceHistoryResponse,
): MarketDetail {
  const byOutcomeLabel = new Map(
    (market.outcomes ?? []).map(
      (outcome) => [outcome.label, canonicalizeOutcomeSet([outcome.label])] as const,
    ),
  );
  const toPriceHistory = (
    data: MarketPriceHistoryResponse["outcomes"][number]["data"],
  ): PriceHistory => ({
    timeframe: response.timeframe as PriceHistory["timeframe"],
    asOf: response.asOf,
    snapshotEventOrder: response.snapshotEventOrder,
    receivedAt: performance.now(),
    data: data.map((point) =>
      normalizePricePoint(
        point,
        normalizeMarketDivisibility(market.divisibility, market.baseAsset),
      ),
    ),
  });
  const histories = Object.fromEntries(
    response.outcomes.map((outcome) => {
      const outcomeId = byOutcomeLabel.get(outcome.outcomeId) ?? outcome.outcomeId;
      return [outcomeId, toPriceHistory(outcome.data)] as const;
    }),
  );
  const primary =
    market.type === "yesno"
      ? {
          timeframe: response.timeframe as PriceHistory["timeframe"],
          asOf: response.asOf,
          snapshotEventOrder: response.snapshotEventOrder,
          receivedAt: performance.now(),
          data: response.outcomes
            .flatMap((outcome) =>
              outcome.data.map((point) => {
                return normalizePricePoint(
                  outcome.outcomeId.toLowerCase() === "no"
                    ? { ...point, price: market.divisibility - point.price }
                    : point,
                  market.divisibility,
                );
              }),
            )
            .sort((left, right) => Date.parse(left.timestamp) - Date.parse(right.timestamp)),
        }
      : histories[Object.keys(histories)[0]];

  if (market.type === "categorical") {
    return {
      ...market,
      priceHistory: primary ?? toPriceHistory([]),
      outcomePriceHistories: histories,
    };
  }

  return {
    ...market,
    priceHistory: primary ?? toPriceHistory([]),
  };
}

export function mapSnapshotToOrderBook(snapshot: OrderBookSnapshot): OrderBook {
  let cumulativeBid = 0;
  const bids: Order[] = snapshot.bids.map((level) => {
    cumulativeBid += level.amount;
    return { price: level.price, amount: level.amount, total: cumulativeBid };
  });

  let cumulativeAsk = 0;
  const asks: Order[] = snapshot.asks.map((level) => {
    cumulativeAsk += level.amount;
    return { price: level.price, amount: level.amount, total: cumulativeAsk };
  });

  return {
    bids,
    asks,
    spread: snapshot.spread ?? 0,
    depthLimit: snapshot.depthLimit ?? undefined,
  };
}

export async function fetchOrderBook(
  marketId: string,
  signal?: AbortSignal,
  options: { retryRefreshing?: boolean } = {},
): Promise<OrderBook> {
  if (await isNumericMarketRoute(marketId, fetchMarketRegistrationForRecovery))
    throw new MarketDetailUnavailableError();
  const snapshot = await new BitcasterEngineClient({
    baseUrl: window.location.origin,
  }).getOrderBook(marketId, signal, { retryRefreshing: options.retryRefreshing ?? true });
  return mapSnapshotToOrderBook(snapshot as OrderBookSnapshot);
}

export async function signTradeComment(
  market: Pick<MarketDetail, "id" | "registeredTitle" | "registeredPrimitiveOutcomeIds">,
  content: string,
  request: TradeTicket["request"],
): Promise<SubmitOrderComment> {
  const ndk = getNdk();
  const signer = ndk.signer;
  if (!signer) throw new Error(NO_NOSTR_SIGNER_ERROR);
  const conditionId = market.id;
  // Comments and notes must use the canonical market host even on another app origin.
  const marketUrl = `${import.meta.env.VITE_MARKET_LINK_ORIGIN || window.location.origin}/markets/${encodeURIComponent(conditionId)}`;
  const { tradeNotesEnabled, signerPublicKey } = useSettingsStore.getState();
  if (tradeNotesEnabled) {
    const client = new BitcasterEngineClient({ baseUrl: window.location.origin });
    const plan = await planTradeNote(
      {
        getTradeNotePolicy: () => client.getTradeNotePolicy(AbortSignal.timeout(5000)),
        // The final order check already read the catalogue row.
        getMarket: async () => ({
          conditionId,
          title: market.registeredTitle,
          outcomes: market.registeredPrimitiveOutcomeIds,
        }),
      },
      {
        ...request,
        maxQuotePaymentSubunits: request.maxQuotePaymentSubunits ?? null,
        minQuotePaymentSubunits: request.minQuotePaymentSubunits ?? null,
        conditionId,
        marketUrl,
        comment: content,
        language: i18next.resolvedLanguage === "ja" ? "ja" : "en",
      },
    );
    if (plan.kind === "note" && storedTradeNotesEnabled()) {
      if (!signerPublicKey) throw new Error(NO_NOSTR_SIGNER_ERROR);
      try {
        const pair = await signTradeNotePair(
          createTradeNoteTemplate({ ...plan.input, createdAt: Math.floor(Date.now() / 1000) }),
          async (template) => {
            // NDKEvent.sign can add tags. Sign the exact SDK template instead.
            const unsigned = { ...template, pubkey: signerPublicKey };
            const id = getEventHash(unsigned);
            return { ...unsigned, id, sig: await signer.sign(unsigned) };
          },
          signerPublicKey,
        );
        return { comment: null, ...pair };
      } catch {
        throw new Error(i18next.t("trade.noteSigningFailed"));
      }
    }
  }
  const event = new NDKEvent(ndk);
  const template = createTradeCommentTemplate({
    conditionId,
    marketUrl,
    content,
    createdAt: Math.floor(Date.now() / 1000),
  });
  event.kind = template.kind;
  event.created_at = template.created_at;
  event.content = template.content;
  event.tags = template.tags;
  await event.sign(signer, { skipContentTagging: true });
  const raw = event.rawEvent();
  const comment = tradeCommentToWire({
    id: raw.id ?? "",
    pubkey: raw.pubkey ?? "",
    created_at: raw.created_at ?? template.created_at,
    kind: 1,
    tags: raw.tags ?? event.tags,
    content: raw.content ?? content,
    sig: raw.sig ?? "",
  });
  return { comment };
}

export function createAuthenticatedBrowserEngineClient(
  signer?: NDKSigner,
  requireCurrent?: () => void,
): BitcasterEngineClient {
  return new BitcasterEngineClient({
    baseUrl: window.location.origin,
    authorization: async ({ url, method, bodyText, payloadHash }) => {
      requireCurrent?.();
      const header = await generateNip98Header(
        resolveApiSigningUrl(url),
        method,
        await resolveAuthorizationPayloadHash(bodyText, payloadHash),
        signer,
      );
      // A signer prompt can outlive the wallet that started the request.
      requireCurrent?.();
      return header;
    },
  });
}

// =============================================================================
// Market Creation API
// =============================================================================

export function registerCondition(
  params: CtfConditionRegistrationRequest,
  options?: { mintUrl: string },
) {
  return registerCtfCondition(params, {
    endpoint:
      options === undefined
        ? "/v1/conditions"
        : `${options.mintUrl.replace(/\/+$/, "")}/v1/conditions`,
  });
}

/**
 * Lowercase-hex SHA-256 of a byte buffer. Used to bind NIP-98 tokens to
 * the request body (`payload` tag); the matching engine rejects body-bearing
 * REST verbs whose token's `payload` does not match the digest of the bytes
 * the server actually receives.
 */
export async function sha256Hex(data: BufferSource): Promise<string> {
  const hash = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(hash));
}

async function resolveAuthorizationPayloadHash(
  bodyText?: string,
  payloadHash?: string,
): Promise<string | undefined> {
  if (payloadHash) return payloadHash;
  return bodyText ? sha256Hex(new TextEncoder().encode(bodyText)) : undefined;
}

/**
 * Generate a NIP-98 Authorization header using NDK's active signer.
 * Works with both NIP-07 (browser extension) and nsec (private key) signers.
 *
 * When `payloadHash` is supplied (lowercase-hex SHA-256 of the request body),
 * a `payload` tag is added per NIP-98. The matching engine REQUIRES this for
 * `POST`/`PUT`/`PATCH` — without it, the request is rejected as a replay
 * candidate. GET / DELETE / SignalR-negotiate calls omit the parameter.
 *
 * Exported so other modules (portfolio store, MarketHub helper, etc.) can
 * reuse a single implementation instead of each growing its own NDK wiring.
 */
export async function generateNip98Header(
  url: string,
  method: string,
  payloadHash?: string,
  signer?: NDKSigner,
): Promise<string> {
  const ndk = getNdk();
  const signingSigner = signer ?? ndk.signer;
  if (!signingSigner) throw new Error(NO_NOSTR_SIGNER_ERROR);
  const event = new NDKEvent(ndk);
  event.kind = 27235;
  event.created_at = Math.floor(Date.now() / 1000);
  event.content = "";
  event.tags = [
    ["u", url],
    ["method", method.toUpperCase()],
  ];
  if (payloadHash) {
    event.tags.push(["payload", payloadHash]);
  }
  await event.sign(signingSigner);
  const token = btoa(JSON.stringify(event.rawEvent()));
  return `Nostr ${token}`;
}

export async function createMarket(
  conditionId: string,
  params: CreateMarketRequest,
  thumbnailFile?: File | null,
): Promise<CreateMarketResponse> {
  const thumbnailBytes = thumbnailFile
    ? {
        data: new Uint8Array(await thumbnailFile.arrayBuffer()),
        filename: thumbnailFile.name,
        contentType: thumbnailFile.type,
      }
    : undefined;
  return (await createMarketViaEngine(
    new BitcasterEngineClient({
      baseUrl: window.location.origin,
      authorization: async ({ url, method, bodyText, payloadHash }) =>
        generateNip98Header(
          url,
          method,
          await resolveAuthorizationPayloadHash(bodyText, payloadHash),
        ),
    }),
    conditionId,
    params,
    thumbnailBytes,
  )) as unknown as CreateMarketResponse;
}

export async function createPreparedMarket(
  conditionId: string,
  request: PreparedMarketCreationRequest,
  requireActiveBinding: () => void,
): Promise<import("@bitcaster/client-sdk").CreateMarketResponse> {
  requireActiveBinding();
  return createPreparedMarketViaEngine(
    new BitcasterEngineClient({
      baseUrl: window.location.origin,
      authorization: async ({ url, method, bodyText, payloadHash }) => {
        requireActiveBinding();
        const header = await generateNip98Header(
          url,
          method,
          await resolveAuthorizationPayloadHash(bodyText, payloadHash),
        );
        requireActiveBinding();
        return header;
      },
    }),
    conditionId,
    request,
  );
}

export async function submitOracleAttestation(
  conditionId: string,
  event: OracleNostrEvent,
): Promise<OracleAttestationResponse> {
  return (await submitOracleAttestationViaEngine(
    new BitcasterEngineClient({ baseUrl: window.location.origin }),
    conditionId,
    event,
  )) as unknown as OracleAttestationResponse;
}

export async function fetchThumbnailUrl(conditionId: string): Promise<string | null> {
  try {
    const response = await fetch(`/api/v1/${conditionId}/thumbnail`, {
      method: "HEAD",
    });
    if (response.ok) return `/api/v1/${conditionId}/thumbnail`;
    return null;
  } catch {
    return null;
  }
}

/**
 * Resolve a market's thumbnail URL for rendering. Returns the canonical
 * matching-engine thumbnail URL when the engine reports a stored image,
 * the explicit URL the caller has already resolved, or `null` when no
 * thumbnail is available — the caller renders a placeholder asset instead
 * of letting `<div style="background-image: url()">` produce a broken
 * empty-string URL request (the P6 P4.3 regression).
 */
export function getMarketThumbnail(market: {
  id: string;
  imageUrl?: string | null;
}): string | null {
  const explicit = market.imageUrl;
  if (typeof explicit === "string" && explicit.trim().length > 0) return explicit;
  return null;
}

export type ParticipationScoreResponse = components["schemas"]["ParticipationScoreResponse"];

/** Submit one exact durable Cashu delivery. The response never exposes the token. */
export async function submitDurableCashuDelivery(
  submission: DurableRecipientDeliverySubmission,
): Promise<DurableRecipientDeliveryStatus> {
  const exact = decodeDurableRecipientDeliverySubmission(submission);
  return createAuthenticatedBrowserEngineClient().submitDurableRecipientDelivery(exact);
}

/** Read one exact durable Cashu delivery status. A missing id is not an error. */
export async function getDurableCashuDeliveryStatus(
  deliveryId: string,
): Promise<DurableRecipientDeliveryStatus | null> {
  return createAuthenticatedBrowserEngineClient().getDurableRecipientDeliveryStatus(deliveryId);
}

export async function getParticipationScore(): Promise<ParticipationScoreResponse> {
  return createAuthenticatedBrowserEngineClient().getParticipationScore();
}

/**
 * Fetch the list of markets the matching engine has indexed under a given
 * creator pubkey. The response supplies engine lifecycle and confirmed volume.
 * Local discovery metadata does not establish engine state. Missing or failed
 * enrichment must remain visibly unavailable, not imply an active market.
 */
export async function fetchCreatorMarkets(pubkey: string): Promise<CreatorMarketsResponse> {
  const response = await fetch(`/api/v1/creators/${pubkey}/markets`);
  if (!response.ok) {
    throw new Error(`Failed to fetch creator markets: ${response.status}`);
  }
  return response.json();
}
