import {
  decodeIndexHistory,
  isNumericPage,
  readNumericMarketEntry,
  validReceiptMetadata,
} from './numericMarket.ts'
import {
  OrderQuoteRefreshWaitStopped,
  requireOrderRequestTimeoutMs,
  runOrderQuoteRefreshRetry,
  type SubmitOrderOptions,
} from './orderQuoteRefreshRetry.ts'
export {
  ORDER_REQUEST_TIMEOUT_MS,
  OrderQuoteRefreshWaitStopped,
  type SubmitOrderOptions,
  type OrderQuotesRefreshingProgress,
} from './orderQuoteRefreshRetry.ts'
import {
  decodeMarketPriceHistoryResponse,
  type MarketPriceHistoryValidationContext,
} from './marketPriceHistory.ts'
export {
  decodeMarketPriceHistoryResponse,
  type MarketPriceHistoryValidationContext,
} from './marketPriceHistory.ts'
import type { components, operations } from './generated/api.ts'
import { isCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import {
  parseMarketDivisibility,
  type CtfCollateralUnit,
  type MarketBaseAsset,
  type MarketDivisibility,
} from './marketUnits.ts'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import {
  readAllocationBoundedJsonResponse,
  readAllocationBoundedTextResponse,
} from './boundedJsonResponse.ts'
import {
  ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
  ASSET_MONITORING_RESPONSE_BYTES_MAX,
  canonicalizeAssetMonitoringReportRequest,
  decodeAssetMonitoringAssetsQuery,
  decodeAssetMonitoringAssetsResponse,
  decodeAssetMonitoringHistoryQuery,
  decodeAssetMonitoringHistoryResponse,
  decodeAssetMonitoringPortfolioQuery,
  decodeAssetMonitoringPortfolioResponse,
  decodeAssetMonitoringSummaryResponse,
  decodeAssetMonitoringWalletId,
  type AssetMonitoringAssetsQuery,
  type AssetMonitoringAssetsResponse,
  type AssetMonitoringHistoryQuery,
  type AssetMonitoringHistoryResponse,
  type AssetMonitoringPortfolioQuery,
  type AssetMonitoringPortfolioResponse,
  type AssetMonitoringReportRequest,
  type AssetMonitoringSummaryResponse,
} from './assetMonitoring.ts'
import type { WalletId } from './durableCustody.ts'
import { readSignedOracleEvent } from './oracleResolutionExplanation.ts'
import {
  MarketFundingRejectedError,
  decodeDurableRecipientDeliveryStatus,
  decodeDurableRecipientDeliverySubmission,
  type DurableRecipientDeliveryStatus,
  type DurableRecipientDeliverySubmission,
} from './durableRecipientDelivery.ts'
import {
  canonicalizePreviewFokOrderCapacityRequest,
  canonicalizePreviewFokOrderRequest,
  decodePreviewFokOrderCapacityResponse,
  decodePreviewFokOrderResponse,
  decodePreviewNumericOrderResponse,
  FOK_PREVIEW_RESPONSE_BYTES_MAX,
  type PreviewFokOrderCapacityRequest,
  type PreviewFokOrderCapacityResponse,
  type PreviewFokOrderRequest,
  type PreviewFokOrderResponse,
  type PreviewNumericOrderResponse,
} from './fokOrderPreview.ts'
import type { NostrNoteDeletion, NostrTradeNote, TradeNotePolicyResponse } from './tradeNote.ts'
import {
  decodeMarketChatMessage,
  decodeMarketChatRoomResponse,
  toMarketChatError,
  type MarketChatDraft,
  type MarketChatMessage,
  type MarketChatRoomResponse,
} from './marketChat.ts'
import {
  ACCOUNT_DATA_ERROR_RESPONSE_BYTES_MAX,
  ACCOUNT_DATA_RESPONSE_BYTES_MAX,
  decodeAccountBookmarks,
  decodeAccountFollows,
  decodeAccountNotices,
  decodeAccountSettings,
  decodePushRegistration,
  decodePushRegistrations,
  decodeVapidPublicKey,
  isAccountConditionId,
  PUSH_REGISTRATION_REFUSAL_CODES,
  type AccountNotice,
  type AccountSettingName,
  type AccountSettings,
  type PushRegistration,
  type PushRegistrationRequest,
} from './accountData.ts'

export type EngineFetch = typeof fetch

export class EngineFetchError extends Error {}
export type FunderSharePaymentRequest = components['schemas']['FunderSharePaymentRequest']
export type FunderSharePaymentResponse = components['schemas']['FunderSharePaymentResponse']
export type FunderSharePaymentResult =
  | { state: 'paid'; response: FunderSharePaymentResponse }
  | { state: 'pending' }

export type NumericAllocation =
  operations['getNumericAllocation']['responses'][200]['content']['application/json']
type NumericReturnConflict = components['schemas']['NumericReturnConflict']
type NumericReturnResult =
  | { state: 'paid'; response: components['schemas']['NumericReturnReceipt'] }
  | { state: 'pending' }
  | { state: 'allocation'; allocation: NumericAllocation }
  | ({ state: 'conflict' } & NumericReturnConflict)

const FUNDER_SHARE_RESPONSE_BYTES_MAX = 256 * 1024
export const SETTLEMENT_CAPABILITY_RESULT_RESPONSE_BYTES_MAX = 384 * 1_024
export const SETTLEMENT_CAPABILITY_RESULT_ERROR_RESPONSE_BYTES_MAX = 64 * 1_024
export const SUBMIT_ORDER_RESPONSE_BYTES_MAX = 1024 * 1024
export const CONDITION_ATTESTATION_RESPONSE_BYTES_MAX = 64 * 1_024
export const DURABLE_RECIPIENT_DELIVERY_RESPONSE_BYTES_MAX = 64 * 1_024
export const ORDER_SETTLEMENT_FAILURE_RESPONSE_BYTES_MAX = 4 * 1_024
export const PARTICIPATION_SCORE_HISTORY_RESPONSE_BYTES_MAX = 16 * 1_024
export const TRADE_NOTE_POLICY_RESPONSE_BYTES_MAX = 8 * 1_024
const TRADE_NOTE_POLICY_RELAYS_MAX = 8
/** A room read holds at most 264 messages of about 1.6 KiB each. */
export const MARKET_CHAT_ROOM_RESPONSE_BYTES_MAX = 1024 * 1024
const MARKET_CHAT_RESPONSE_BYTES_MAX = 16 * 1_024
const PARTICIPATION_SCORE_HISTORY_ENTRIES_MAX = 50
const SETTLEMENT_CAPABILITY_RESULT_REQUEST_TIMEOUT_MS = 10_000
const SETTLEMENT_CAPABILITY_RESULT_REQUEST_TIMEOUT_MS_MAX = 60_000
// The first hosted custody receive can take more than 10 seconds. The engine
// completes it after a disconnect, but a shorter wait reports a false failure.
const DURABLE_RECIPIENT_DELIVERY_REQUEST_TIMEOUT_MS = 30_000
const DURABLE_RECIPIENT_DELIVERY_REQUEST_TIMEOUT_MS_MAX = 60_000
/** The engine requires a NIP-98 `payload` tag on every POST, PUT, and PATCH. */
const BODY_HASH_METHODS = new Set(['POST', 'PUT', 'PATCH'])
const EMPTY_BODY_SHA256 = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855'

export interface EngineClientOptions {
  baseUrl: string
  fetchImpl?: EngineFetch
  authorization?: (request: EngineAuthorizationRequest) => string | Promise<string>
  settlementResultRequestTimeoutMs?: number
  durableRecipientDeliveryRequestTimeoutMs?: number
}

export interface EngineAuthorizationRequest {
  url: string
  method: string
  bodyText?: string
  payloadHash?: string
  signal?: AbortSignal
}

export interface SettlementCapabilityReference {
  artifactId: string
  bindingDigest: string
}

export type SettlementCapabilityState =
  | 'staged'
  | 'bindingPending'
  | 'bound'
  | 'selected'
  | 'uncertain'
  | 'terminal'
  | 'quarantined'

export type OrderLifecycleStatus =
  | 'resting'
  | 'matched'
  | 'partially_filled'
  | 'filled'
  | 'cancelled'
  | 'expired'
  | 'evicted_capacity'
  | 'rejected_capacity'
  | 'failed'

export type OrderTimeInForce = 'GTC' | 'FOK' | 'FAK' | 'GTD'
export type SettlementCapabilityTimeInForce = 'FOK'

export interface SettlementOrderIntent extends Pick<
  components['schemas']['SettlementOrderIntent'],
  'maxQuotePaymentSubunits' | 'minQuotePaymentSubunits'
> {
  outcomeId: string
  tokenSide: 'Outcome' | 'Complement'
  side: 'Buy' | 'Sell'
  price: number
  amountSubunits: number
  minimumFillAmountSubunits: number
  baseAsset: MarketBaseAsset
  collateralUnit: CtfCollateralUnit
  timeInForce: SettlementCapabilityTimeInForce
  expiresAt: string | null
}

export interface CreateSettlementCapabilityRequest {
  stageIdempotencyKey: string
  clientOrderId: string
  marketId: string
  orderIntent: SettlementOrderIntent
  artifact: string
}

export interface SettlementCapabilityResponse {
  reference: SettlementCapabilityReference
  orderId: string
  clientOrderId: string
  marketId: string
  artifactDigest: string
  state: SettlementCapabilityState
  version: number
  authorizationExpiresAt: string
  stageExpiresAt: string
  settlementGroup: SettlementGroupSummary | null
}

export interface SettlementCapabilityAdmissionPolicyResponse {
  coordinatorPubkey: string
}

export interface ConditionAttestationResponse {
  readonly conditionId: string
  readonly attestedOutcome: string
  readonly oracleWitness: unknown
  readonly registeredAuthority: unknown
  /** Null when the engine took the result from the mint record without a kind-89 event. */
  readonly attestationEvent: components['schemas']['OracleNostrEvent'] | null
}

export interface SettlementCapabilityResultResponse {
  resultId: string
  reference: SettlementCapabilityReference
  operationId: string
  requestDigest: string
  envelopeDigest: string
  envelope: string
  createdAt: string
  acknowledgedAt?: string | null
  version: number
  settlementGroup: SettlementGroupSummary
}

export interface AcknowledgeSettlementCapabilityResultRequest {
  expectedVersion: number
}

/**
 * The order request (ADR-037 amendment of 2026-11-13). One request carries the
 * capability artifact; the engine binds it and accepts the order in one commit,
 * or writes nothing. The engine no longer accepts the reference form of the
 * old two-step route (amendment of 2026-11-20).
 */
export type SubmitOrderRequest = {
  settlementCapabilityAdmission: CreateSettlementCapabilityRequest
  walletId?: WalletId
} & SubmitOrderComment

/** A plain comment, or a super chat note that is also the comment of its order. */
export type SubmitOrderComment =
  | { comment: NostrKind1Event | null; nostrNote?: never; nostrNoteDeletion?: never }
  | { comment: null; nostrNote: NostrTradeNote; nostrNoteDeletion: NostrNoteDeletion }

/** One accepted order of the authenticated owner, found by condition and client order id. */
export interface OrderLookupResponse {
  orderId: string
  marketId: string
  status: 'accepted' | 'processed'
  settlementCapability: SettlementCapabilityReference
  artifactDigest: string
}

export interface NostrKind1Event {
  id: string
  pubkey: string
  createdAt: number
  kind: 1
  tags: string[][]
  content: string
  sig: string
}

export interface Fill {
  id: string
  makerOrderId: string
  takerOrderId: string
  amountSubunits: number
  executionPrice: number
  path: MatchPath
  status: 'Matched' | 'Filled' | 'Failed'
  filledAt: string
  settlementGroup: SettlementGroupSummary
  baseAsset: MarketBaseAsset
  divisibility: MarketDivisibility
  tokenSide: 'Outcome' | 'Complement'
  quotePaymentSubunits: number
  outcomeFaceAmountSubunits: number
}

export type SettlementGroupStatus = components['schemas']['SettlementGroupStatus']

export type MatchPath = components['schemas']['MatchPath']

export interface SettlementGroupSummary {
  groupId: string
  status: SettlementGroupStatus
  revision: number
  coalescingDeadline: string
  frozenAt: string | null
}

export interface SettlementGroupStateChangedDelta {
  readonly orderId: string
  readonly marketId: string
  readonly settlementGroup: SettlementGroupSummary
}

export interface MatchedDelta {
  readonly marketId: string
  readonly fillId: string
  readonly makerOrderId: string
  readonly takerOrderId: string
  readonly executionPrice: number
  readonly amountSubunits: number
  readonly path: MatchPath
  readonly matchedAt: string
  readonly baseAsset: MarketBaseAsset
  readonly collateralUnit: 'msat'
  readonly divisibility: MarketDivisibility
  readonly quotePaymentSubunits: number
  readonly outcomeFaceAmountSubunits: number
  readonly tokenSide: 'Outcome' | 'Complement'
}

export interface OrderLifecycleChangedDelta {
  readonly orderId: string
  readonly marketId: string
  readonly status: OrderLifecycleStatus
  readonly remainingAmountSubunits: number
  readonly baseAsset: MarketBaseAsset
  readonly collateralUnit: 'msat'
  readonly divisibility: MarketDivisibility
  readonly activeSettlementGroup: SettlementGroupSummary | null
}

export interface SubmitOrderResponse {
  orderId: string
  status: OrderLifecycleStatus
  remainingAmountSubunits: number
  fills: Fill[]
  baseAsset: MarketBaseAsset
  divisibility: MarketDivisibility
  activeSettlementGroup: SettlementGroupSummary | null
  /**
   * The capability of the accepted order. A stored result whose capability the
   * engine no longer keeps has none.
   */
  settlementCapability?: SettlementCapabilityResponse
}

export interface BatchCancelOrdersRequest {
  orderIds: string[]
}

export interface BatchCancelOrdersResponse {
  canceled: string[]
  notCanceled: Record<string, BatchCancelOrderFailure>
}

export interface BatchCancelOrderFailure {
  errorCode: BatchCancelOrderErrorCode
  errorMessage: string
}

export type BatchCancelOrderErrorCode =
  | 'notFoundOrNotActiveOrNotAuthorized'
  | 'duplicateOrderId'
  | 'invalidOrderId'
  | 'bookRejected'

export interface EngineProblem {
  code?: string
  detail?: string
}

export interface OrderStatusResponse extends Pick<
  components['schemas']['OrderStatusResponse'],
  'maxQuotePaymentSubunits' | 'minQuotePaymentSubunits'
> {
  orderId: string
  marketId: string
  status: OrderLifecycleStatus
  remainingAmountSubunits: number
  filledAmountSubunits: number
  fills: Fill[]
  amountSubunits: number
  outcomeId: string
  side: 'Buy' | 'Sell'
  price: number
  placedAt: string
  timeInForce: OrderTimeInForce
  expiresAt?: string | null
  tokenSide: 'Outcome' | 'Complement'
  baseAsset: MarketBaseAsset
  divisibility: MarketDivisibility
  activeSettlementGroup: SettlementGroupSummary | null
}

export interface OrderEntry {
  orderId: string
  marketId: string
  conditionId: string
  baseAsset: MarketBaseAsset
  divisibility: MarketDivisibility
  side: 'Buy' | 'Sell'
  price: number
  amountSubunits: number
  remainingAmountSubunits: number
  tokenSide: 'Outcome' | 'Complement'
  status: OrderLifecycleStatus
  placedAt: string
  filledAt?: string | null
  clientOrderId?: string | null
  activeSettlementGroup: SettlementGroupSummary | null
}

export interface ListMyOrdersResponse {
  orders: OrderEntry[]
  nextCursor?: string | null
}

export interface LevelDto {
  price: number
  amount: number
}

export interface OrderBookSnapshot {
  marketId: string
  bids: LevelDto[]
  asks: LevelDto[]
  spread?: number | null
  depthLimit?: number | null
}

export type MarketTagsParams = Pick<
  NonNullable<operations['getMarketTags']['parameters']['query']>,
  'prefix' | 'state'
>

export interface QueryMarketsParams {
  numeric?: NonNullable<operations['queryMarkets']['parameters']['query']>['numeric']
  state?: NonNullable<NonNullable<operations['queryMarkets']['parameters']['query']>['state']>
  sort?: 'Trending' | 'Popular' | 'New'
  tag?: NonNullable<NonNullable<operations['queryMarkets']['parameters']['query']>['tag']>
  /** @deprecated Use creatorPubkey; OpenAPI wire name is creator_pubkey. */
  creator?: string
  creatorPubkey?: string
  oraclePubkey?: NonNullable<operations['queryMarkets']['parameters']['query']>['oracle_pubkey']
  ids?: string[]
  search?: string
  /** @deprecated Use pageSize; OpenAPI wire name is page_size. */
  limit?: number
  pageSize?: number
  cursor?: string
}

export interface QueryMarketsResponse {
  markets: unknown[]
  nextCursor?: string | null
}

export type PriceHistoryTimeframe = components['schemas']['MarketPriceHistoryResponse']['timeframe']

export type MarketPriceHistoryPoint = components['schemas']['MarketPriceHistoryPoint']

export type MarketOutcomePriceHistory = components['schemas']['MarketOutcomePriceHistory']

export type MarketPriceHistoryResponse = components['schemas']['MarketPriceHistoryResponse']

export type MarketSnapshotReadOptions = NonNullable<
  operations['getMarketComments']['parameters']['query']
> & { signal?: AbortSignal }

export interface OrderBookReadOptions {
  /** Retry only the exact depth-refresh problem, at most five attempts two seconds apart. */
  retryRefreshing?: boolean
}

/** Price history returns the latest applied state. It has no source-position options. */
export type MarketPriceHistoryReadOptions = { signal?: AbortSignal } & Pick<
  MarketPriceHistoryValidationContext,
  'minimumAsOf' | 'outcomeIds' | 'divisibility'
>

export type MarketComment = components['schemas']['MarketComment']
export type MarketCommentsResponse = components['schemas']['MarketCommentsResponse']

export interface ParticipationScoreResponse {
  pubkey: string
  balance: number
  purchasedTotal: number
  consumedTotal: number
  enabled: boolean
}

export type OrderSettlementFailureReason = components['schemas']['OrderSettlementFailureReason']
export type OrderSettlementFailure = components['schemas']['OrderSettlementFailure']
export type OrderSettlementFailureResponse = components['schemas']['OrderSettlementFailureResponse']
export type ParticipationScoreHistoryKind = components['schemas']['ParticipationScoreHistoryKind']
export type ParticipationScoreHistoryEntry = components['schemas']['ParticipationScoreHistoryEntry']
export type ParticipationScoreHistoryResponse =
  components['schemas']['ParticipationScoreHistoryResponse']

export class BitcasterEngineClient {
  private readonly baseUrl: string
  private readonly fetchImpl: EngineFetch
  private readonly authorization?: (request: EngineAuthorizationRequest) => string | Promise<string>
  private readonly settlementResultRequestTimeoutMs: number
  private readonly durableRecipientDeliveryRequestTimeoutMs: number
  private readonly automaticBookmarks = new Set<Promise<void>>()

  constructor(options: EngineClientOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, '')
    this.fetchImpl =
      options.fetchImpl ??
      ((input, init) =>
        globalThis.fetch(input, init).catch((cause) => {
          if (!(cause instanceof TypeError)) throw cause
          throw new EngineFetchError('Engine request failed', { cause })
        }))
    this.authorization = options.authorization
    this.settlementResultRequestTimeoutMs =
      options.settlementResultRequestTimeoutMs ?? SETTLEMENT_CAPABILITY_RESULT_REQUEST_TIMEOUT_MS
    if (
      !Number.isSafeInteger(this.settlementResultRequestTimeoutMs) ||
      this.settlementResultRequestTimeoutMs <= 0 ||
      this.settlementResultRequestTimeoutMs > SETTLEMENT_CAPABILITY_RESULT_REQUEST_TIMEOUT_MS_MAX
    ) {
      throw new Error('settlement capability result request timeout is invalid')
    }
    this.durableRecipientDeliveryRequestTimeoutMs =
      options.durableRecipientDeliveryRequestTimeoutMs ??
      DURABLE_RECIPIENT_DELIVERY_REQUEST_TIMEOUT_MS
    if (
      !Number.isSafeInteger(this.durableRecipientDeliveryRequestTimeoutMs) ||
      this.durableRecipientDeliveryRequestTimeoutMs <= 0 ||
      this.durableRecipientDeliveryRequestTimeoutMs >
        DURABLE_RECIPIENT_DELIVERY_REQUEST_TIMEOUT_MS_MAX
    ) {
      throw new Error('durable recipient delivery request timeout is invalid')
    }
  }

  async submitAssetMonitoringReport(request: AssetMonitoringReportRequest): Promise<void> {
    const bodyText = JSON.stringify(canonicalizeAssetMonitoringReportRequest(request))
    await this.request(
      '/api/v1/asset-monitoring/reports',
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
      },
      bodyText,
      false,
      ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
    )
  }

  async getAssetMonitoringSummary(walletId: string): Promise<AssetMonitoringSummaryResponse> {
    const query = new URLSearchParams({ walletId: decodeAssetMonitoringWalletId(walletId) })
    const response = await this.request(
      `/api/v1/asset-monitoring/summary?${query}`,
      {},
      undefined,
      false,
      ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
    )
    return decodeAssetMonitoringSummaryResponse(
      await readAllocationBoundedJsonResponse(response, ASSET_MONITORING_RESPONSE_BYTES_MAX),
    )
  }

  async getAssetMonitoringAssets(
    queryInput: AssetMonitoringAssetsQuery,
    signal?: AbortSignal,
  ): Promise<AssetMonitoringAssetsResponse> {
    const query = assetMonitoringAssetsQueryString(decodeAssetMonitoringAssetsQuery(queryInput))
    const response = await this.request(
      `/api/v1/asset-monitoring/assets?${query}`,
      { signal },
      undefined,
      false,
      ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
    )
    const body = await readAllocationBoundedJsonResponse(
      response,
      ASSET_MONITORING_RESPONSE_BYTES_MAX,
    )
    signal?.throwIfAborted()
    return decodeAssetMonitoringAssetsResponse(body)
  }

  async getAssetMonitoringHistory(
    queryInput: AssetMonitoringHistoryQuery,
  ): Promise<AssetMonitoringHistoryResponse> {
    const query = assetMonitoringHistoryQueryString(decodeAssetMonitoringHistoryQuery(queryInput))
    const response = await this.request(
      `/api/v1/asset-monitoring/history?${query}`,
      {},
      undefined,
      false,
      ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
    )
    return decodeAssetMonitoringHistoryResponse(
      await readAllocationBoundedJsonResponse(response, ASSET_MONITORING_RESPONSE_BYTES_MAX),
    )
  }

  async getPortfolio(
    queryInput: AssetMonitoringPortfolioQuery,
    signal?: AbortSignal,
  ): Promise<AssetMonitoringPortfolioResponse> {
    const query = assetMonitoringPortfolioQueryString(
      decodeAssetMonitoringPortfolioQuery(queryInput),
    )
    const response = await this.request(
      `/api/v1/portfolio?${query}`,
      { signal },
      undefined,
      false,
      ASSET_MONITORING_ERROR_RESPONSE_BYTES_MAX,
    )
    const body = await readAllocationBoundedJsonResponse(
      response,
      ASSET_MONITORING_RESPONSE_BYTES_MAX,
    )
    signal?.throwIfAborted()
    return decodeAssetMonitoringPortfolioResponse(body)
  }

  async getSettlementCapabilityAdmissionPolicy(): Promise<SettlementCapabilityAdmissionPolicyResponse> {
    const response = await this.request('/api/v1/settlement-capabilities/policy')
    return decodeSettlementCapabilityAdmissionPolicy(await response.json())
  }

  /** Anonymous read: whether the server publishes super chat notes, and to which relays. */
  async getTradeNotePolicy(signal?: AbortSignal): Promise<TradeNotePolicyResponse> {
    const response = await this.request(
      '/api/v1/trade-notes/policy',
      { signal },
      undefined,
      false,
      TRADE_NOTE_POLICY_RESPONSE_BYTES_MAX,
    )
    return decodeTradeNotePolicyResponse(
      await readAllocationBoundedJsonResponse(response, TRADE_NOTE_POLICY_RESPONSE_BYTES_MAX),
    )
  }

  async getSettlementCapability(
    reference: SettlementCapabilityReference,
  ): Promise<SettlementCapabilityResponse | null> {
    const query = new URLSearchParams({ bindingDigest: reference.bindingDigest })
    return this.getOptional<SettlementCapabilityResponse>(
      `/api/v1/settlement-capabilities/${encodePathSegment(reference.artifactId)}?${query}`,
    )
  }

  async getSettlementCapabilityResult(
    resultId: string,
    signal?: AbortSignal,
  ): Promise<SettlementCapabilityResultResponse | null> {
    return this.requestSettlementCapabilityResult(
      `/api/v1/settlement-capability-results/${encodePathSegment(resultId)}`,
      {},
      undefined,
      signal,
    )
  }

  async getSettlementCapabilityResultByOperation(
    operationId: string,
    signal?: AbortSignal,
  ): Promise<SettlementCapabilityResultResponse | null> {
    const query = new URLSearchParams({ operationId })
    return this.requestSettlementCapabilityResult(
      `/api/v1/settlement-capability-results/by-operation?${query}`,
      {},
      undefined,
      signal,
    )
  }

  async acknowledgeSettlementCapabilityResult(
    resultId: string,
    request: AcknowledgeSettlementCapabilityResultRequest,
    signal?: AbortSignal,
  ): Promise<SettlementCapabilityResultResponse | null> {
    const bodyText = JSON.stringify(request)
    return this.requestSettlementCapabilityResult(
      `/api/v1/settlement-capability-results/${encodePathSegment(resultId)}/acknowledgement`,
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
      },
      bodyText,
      signal,
    )
  }

  /**
   * After the engine accepts the order, the client sends the automatic bookmark add of its market in the background
   * (ADR-059 decision 1). The add never changes the order result and never rejects.
   */
  async submitOrder(
    marketId: string,
    request: SubmitOrderRequest,
    options: SubmitOrderOptions = {},
  ): Promise<SubmitOrderResponse> {
    const response = await this.sendOrder(marketId, request, options)
    this.startAutomaticBookmark(marketId)
    return response
  }

  private async sendOrder(
    marketId: string,
    request: SubmitOrderRequest,
    options: SubmitOrderOptions,
  ): Promise<SubmitOrderResponse> {
    // Capture the complete signed protocol body once. Only HTTP authentication changes.
    const bodyText = JSON.stringify(request)
    // A plain comment lasts 60 seconds from signing. Reserve five seconds for delivery.
    const commentDeadlineMs = request.comment ? (request.comment.createdAt + 55) * 1_000 : undefined
    const submit = async (signal?: AbortSignal, beforeSend?: () => void) => {
      const response = await this.request(
        `/api/v1/${encodePathSegment(marketId)}/orders`,
        {
          method: 'POST',
          body: bodyText,
          headers: { 'content-type': 'application/json' },
          signal,
        },
        bodyText,
        false,
        16 * 1024,
        commentDeadlineMs,
        beforeSend,
      )
      return decodeSubmitOrderResponse(
        await readAllocationBoundedJsonResponse(response, SUBMIT_ORDER_RESPONSE_BYTES_MAX),
      )
    }
    if (options.quoteRefreshRetry !== undefined)
      return runOrderQuoteRefreshRetry(
        submit,
        isOrderAdmissionResendableError,
        { ...options, quoteRefreshRetry: options.quoteRefreshRetry },
        commentDeadlineMs,
      )
    if (options.requestTimeoutMs === undefined) return submit(options.signal)
    const lifetime = createBoundedRequestLifetime(
      options.signal,
      requireOrderRequestTimeoutMs(options.requestTimeoutMs),
    )
    try {
      return await awaitAbortable(submit(lifetime.signal), lifetime.signal)
    } finally {
      lifetime.dispose()
    }
  }

  /**
   * The engine applies the add only while the account setting `autoBookmark` is on. An unsigned client has no account,
   * so it sends nothing. Each accepted order sends the add, so a removed bookmark comes back at the next accepted order
   * in its market.
   */
  private startAutomaticBookmark(marketId: string): void {
    // A market ID is `{conditionId}-{outcome}`, and a condition ID is hexadecimal.
    const conditionId = marketId.slice(0, Math.max(marketId.indexOf('-'), 0))
    if (this.authorization === undefined || !isAccountConditionId(conditionId)) return
    const add = this.addAutomaticAccountBookmark(conditionId).catch(() => undefined)
    this.automaticBookmarks.add(add)
    void add.finally(() => this.automaticBookmarks.delete(add))
  }

  /**
   * Resolves when each automatic bookmark add that started before the call has ended. A process can await it before
   * it exits. It never rejects.
   */
  async automaticBookmarksSettled(): Promise<void> {
    await Promise.all(this.automaticBookmarks)
  }

  /**
   * Read-only recovery lookup of one accepted order. It never stages, verifies,
   * or accepts. Only the documented 404 `order-not-found` means absent; any
   * other failure throws.
   */
  async lookupOrderByClientOrderId(
    conditionId: string,
    clientOrderId: string,
    signal?: AbortSignal,
  ): Promise<OrderLookupResponse | null> {
    const query = new URLSearchParams({ clientOrderId })
    const response = await this.request(
      `/api/v1/conditions/${encodePathSegment(conditionId)}/orders/by-client-order-id?${query}`,
      { signal },
      undefined,
      true,
      ORDER_LOOKUP_RESPONSE_BYTES_MAX,
    )
    if (response.status === 404) {
      const detail = await readAllocationBoundedTextResponse(
        response,
        ORDER_LOOKUP_RESPONSE_BYTES_MAX,
      ).catch(() => '')
      const problem = parseEngineProblem(detail)
      if (problem?.code === 'order-not-found') return null
      throw new EngineReadHttpError(404, detail, problem?.code, problem?.detail)
    }
    const value = await readAllocationBoundedJsonResponse(response, ORDER_LOOKUP_RESPONSE_BYTES_MAX)
    signal?.throwIfAborted()
    return decodeOrderLookupResponse(value)
  }

  async previewFokOrder(
    request: PreviewFokOrderRequest,
    signal?: AbortSignal,
  ): Promise<PreviewFokOrderResponse> {
    return decodePreviewFokOrderResponse(await this.readOrderPreview(request, signal), request)
  }

  /** The preview of a numeric market: the same route and request, with its own answer. */
  async previewNumericOrder(
    request: PreviewFokOrderRequest,
    signal?: AbortSignal,
  ): Promise<PreviewNumericOrderResponse> {
    return decodePreviewNumericOrderResponse(await this.readOrderPreview(request, signal), request)
  }

  private async readOrderPreview(
    request: PreviewFokOrderRequest,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const bodyText = JSON.stringify(canonicalizePreviewFokOrderRequest(request))
    const response = await this.request(
      '/api/v1/orders/preview',
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
        signal,
      },
      bodyText,
      false,
      FOK_PREVIEW_RESPONSE_BYTES_MAX,
    )
    return readAllocationBoundedJsonResponse(response, FOK_PREVIEW_RESPONSE_BYTES_MAX)
  }

  async previewFokOrderCapacity(
    request: PreviewFokOrderCapacityRequest,
    signal?: AbortSignal,
  ): Promise<PreviewFokOrderCapacityResponse> {
    const canonicalRequest = canonicalizePreviewFokOrderCapacityRequest(request)
    const bodyText = JSON.stringify(canonicalRequest)
    const response = await this.request(
      '/api/v1/orders/capacity-preview',
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
        signal,
      },
      bodyText,
      false,
      FOK_PREVIEW_RESPONSE_BYTES_MAX,
    )
    return decodeEngineResponse(response, FOK_PREVIEW_RESPONSE_BYTES_MAX, (body) =>
      decodePreviewFokOrderCapacityResponse(body, canonicalRequest),
    )
  }

  async getNumericOrderReceipt(marketId: string, orderId: string, signal?: AbortSignal) {
    const receipt = await this.getOptional<components['schemas']['NumericOrderReceipt']>(
      `/api/v1/${encodePathSegment(marketId)}/orders/${encodePathSegment(orderId)}/numeric-receipt`,
      signal,
    )
    if (receipt !== null && (receipt.marketId !== marketId || receipt.orderId !== orderId))
      throw new EngineResponseInvalidError('wrong receipt identity')
    if (receipt && !validReceiptMetadata(receipt))
      throw new EngineResponseInvalidError('invalid receipt metadata')
    return receipt
  }

  async getOrderStatus(
    marketId: string,
    orderId: string,
    signal?: AbortSignal,
  ): Promise<OrderStatusResponse | null> {
    const response = await this.request(
      `/api/v1/${encodePathSegment(marketId)}/orders/${encodePathSegment(orderId)}`,
      { signal },
      undefined,
      true,
      SUBMIT_ORDER_RESPONSE_BYTES_MAX,
    )
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const value = await readAllocationBoundedJsonResponse(response, SUBMIT_ORDER_RESPONSE_BYTES_MAX)
    signal?.throwIfAborted()
    return decodeOrderStatusResponse(value)
  }

  /** The recorded settlement failure reason of one owned order. Null when the engine does not find the order. */
  async getOrderSettlementFailure(
    marketId: string,
    orderId: string,
    signal?: AbortSignal,
  ): Promise<OrderSettlementFailureResponse | null> {
    const response = await this.request(
      `/api/v1/${encodePathSegment(marketId)}/orders/${encodePathSegment(orderId)}/settlement-failure`,
      { signal },
      undefined,
      true,
      ORDER_SETTLEMENT_FAILURE_RESPONSE_BYTES_MAX,
    )
    if (response.status === 404) {
      await response.body?.cancel().catch(() => {})
      return null
    }
    const value = await readAllocationBoundedJsonResponse(
      response,
      ORDER_SETTLEMENT_FAILURE_RESPONSE_BYTES_MAX,
    )
    signal?.throwIfAborted()
    return decodeOrderSettlementFailureResponse(value, orderId)
  }

  async listMyOrders(conditionId: string, cursor?: string): Promise<ListMyOrdersResponse> {
    return listMyOrders(this.baseUrl, conditionId, cursor, this.fetchImpl, this.authorization)
  }

  async batchCancelOrders(
    conditionId: string,
    request: BatchCancelOrdersRequest,
  ): Promise<BatchCancelOrdersResponse> {
    const bodyText = JSON.stringify(request)
    const response = await this.request(
      `/api/v1/conditions/${encodePathSegment(conditionId)}/orders/cancel-batch`,
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
      },
      bodyText,
    )
    return (await response.json()) as BatchCancelOrdersResponse
  }

  async cancelOrder(marketId: string, orderId: string): Promise<boolean> {
    const response = await this.request(
      `/api/v1/${encodePathSegment(marketId)}/orders/${encodePathSegment(orderId)}`,
      { method: 'DELETE' },
      undefined,
      true,
    )
    return response.status !== 404
  }

  async getOrderBook(
    marketId: string,
    signal?: AbortSignal,
    options: OrderBookReadOptions = {},
  ): Promise<OrderBookSnapshot> {
    const attempts = options.retryRefreshing ? 5 : 1
    for (let attempt = 1; ; attempt++) {
      // Every read is bounded. The option sets only the retries of a refreshing book.
      const lifetime = createBoundedRequestLifetime(signal, 10_000)
      const requestSignal = lifetime.signal
      try {
        const response = await this.request(`/api/v1/${encodePathSegment(marketId)}/orderbook`, {
          signal: requestSignal,
        })
        const snapshot = (await response.json()) as OrderBookSnapshot
        requestSignal.throwIfAborted()
        return snapshot
      } catch (error) {
        requestSignal.throwIfAborted()
        if (attempt >= attempts || !isOrderBookRefreshingError(error)) throw error
      } finally {
        lifetime.dispose()
      }
      await waitForReadRetry(2_000, signal)
    }
  }

  async getMarketTags(
    params: string | MarketTagsParams = {},
    signal?: AbortSignal,
  ): Promise<components['schemas']['MarketTagCount'][]> {
    const { prefix, state } = typeof params === 'string' ? { prefix: params } : params
    const query = new URLSearchParams()
    if (prefix) query.set('prefix', prefix)
    if (state) query.set('state', state)
    const response = await this.request('/api/v1/market-tags' + (query.size ? '?' + query : ''), {
      signal,
    })
    return response.json()
  }

  async queryMarkets(
    params: QueryMarketsParams = {},
    signal?: AbortSignal,
  ): Promise<QueryMarketsResponse> {
    const response = await this.request(`/api/v1/markets/query${buildMarketsQueryString(params)}`, {
      signal,
    })
    const page = (await response.json()) as QueryMarketsResponse
    page.markets = page.markets.filter(
      (row) =>
        !row ||
        typeof row !== 'object' ||
        ((!('numeric' in row) || row.numeric == null) &&
          (!('numericStatus' in row) || row.numericStatus == null)) ||
        readNumericMarketEntry(row) !== null,
    )
    return page
  }

  async getCreatorMarkets(
    pubkey: string,
  ): Promise<components['schemas']['CreatorMarketsResponse']> {
    const response = await this.request(`/api/v1/creators/${encodePathSegment(pubkey)}/markets`)
    return (await response.json()) as components['schemas']['CreatorMarketsResponse']
  }

  async getMarketIndexHistory(
    conditionId: string,
    timeframe: PriceHistoryTimeframe = '7d',
    signal?: AbortSignal,
  ) {
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/index-history?${new URLSearchParams({ timeframe })}`,
      { signal },
    )
    return decodeIndexHistory(await response.json(), conditionId)
  }

  async getMarketPriceHistory(
    conditionId: string,
    timeframe: PriceHistoryTimeframe = '7d',
    options: MarketPriceHistoryReadOptions = {},
  ): Promise<MarketPriceHistoryResponse> {
    const query = new URLSearchParams({ timeframe })
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/price-history?${query}`,
      { signal: options.signal },
    )
    return decodeMarketPriceHistoryResponse(await response.json(), {
      conditionId,
      timeframe,
      minimumAsOf: options.minimumAsOf,
      outcomeIds: options.outcomeIds,
      divisibility: options.divisibility,
    })
  }

  async getMarketComments(
    conditionId: string,
    options: MarketSnapshotReadOptions = {},
  ): Promise<MarketCommentsResponse> {
    const query = new URLSearchParams()
    if (options.minimumEventOrder !== undefined)
      query.set('minimumEventOrder', options.minimumEventOrder)
    if (options.refresh === true) query.set('refresh', 'true')
    if (options.sort !== undefined) query.set('sort', options.sort)
    const suffix = query.size === 0 ? '' : `?${query}`
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/comments${suffix}`,
      { signal: options.signal },
    )
    return (await response.json()) as MarketCommentsResponse
  }

  /** Anonymous read of the newest regular messages and the pins of a market chat room. */
  async getMarketChat(conditionId: string, signal?: AbortSignal): Promise<MarketChatRoomResponse> {
    const response = await this.chatRequest(marketChatPath(conditionId), { signal })
    return decodeMarketChatRoomResponse(
      await readAllocationBoundedJsonResponse(response, MARKET_CHAT_ROOM_RESPONSE_BYTES_MAX),
      conditionId,
    )
  }

  /** Send one message. A retry sends the same draft, so it keeps its client message ID. */
  async sendMarketChatMessage(
    conditionId: string,
    draft: MarketChatDraft,
    signal?: AbortSignal,
  ): Promise<MarketChatMessage> {
    const bodyText = JSON.stringify({ clientMessageId: draft.clientMessageId, text: draft.text })
    const response = await this.chatRequest(
      `${marketChatPath(conditionId)}/messages`,
      { method: 'POST', body: bodyText, headers: { 'content-type': 'application/json' }, signal },
      bodyText,
    )
    const message = await decodeEngineResponse(
      response,
      MARKET_CHAT_RESPONSE_BYTES_MAX,
      decodeMarketChatMessage,
    )
    if (message.clientMessageId !== draft.clientMessageId) {
      throw new EngineResponseInvalidError('market chat send returned another message')
    }
    return message
  }

  /**
   * Operator only. A hide is final. A client deadline for an operator request
   * is at least `MARKET_CHAT_OPERATOR_REQUEST_TIMEOUT_MS`.
   */
  async hideMarketChatMessage(
    conditionId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.chatRequest(
      `${marketChatPath(conditionId)}/messages/${encodePathSegment(messageId)}/hide`,
      { method: 'POST', signal },
    )
  }

  /** Operator only. */
  async pinMarketChatMessage(
    conditionId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.chatRequest(`${marketChatPath(conditionId)}/pins/${encodePathSegment(messageId)}`, {
      method: 'PUT',
      signal,
    })
  }

  /** Operator only. */
  async unpinMarketChatMessage(
    conditionId: string,
    messageId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.chatRequest(`${marketChatPath(conditionId)}/pins/${encodePathSegment(messageId)}`, {
      method: 'DELETE',
      signal,
    })
  }

  /** Operator only. Mute (`true`) or unmute (`false`) one account subject in every room. */
  async changeMarketChatMute(subject: string, muted: boolean, signal?: AbortSignal): Promise<void> {
    const bodyText = JSON.stringify({ subject, muted })
    await this.chatRequest(
      '/api/v1/market-chat/mutes',
      { method: 'POST', body: bodyText, headers: { 'content-type': 'application/json' }, signal },
      bodyText,
    )
  }

  /** Operator only. Hide one super chat. A hide is final. */
  async hideMarketComment(
    conditionId: string,
    commentId: string,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.chatRequest(
      `/api/v1/markets/${encodePathSegment(conditionId)}/comments/${encodePathSegment(commentId)}/hide`,
      { method: 'POST', signal },
    )
  }

  /** The bookmarked condition IDs of the signer, newest first. */
  async listAccountBookmarks(signal?: AbortSignal): Promise<string[]> {
    return decodeAccountBookmarks(await this.accountRead('/api/v1/account/bookmarks', signal))
  }

  /** Add (`true`) or remove (`false`) one bookmark. A change to the current value changes nothing. */
  async changeAccountBookmark(
    conditionId: string,
    bookmarked: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.accountChange(
      `/api/v1/account/bookmarks/${encodePathSegment(conditionId)}`,
      bookmarked ? 'PUT' : 'DELETE',
      signal,
    )
  }

  /**
   * The automatic add after an accepted order (ADR-059 decision 1). The engine applies it only while the account
   * setting `autoBookmark` is on. A market that is a bookmark changes nothing.
   */
  async addAutomaticAccountBookmark(conditionId: string, signal?: AbortSignal): Promise<void> {
    await this.accountChange(
      `/api/v1/account/bookmarks/${encodePathSegment(conditionId)}/automatic`,
      'PUT',
      signal,
    )
  }

  /**
   * The one-time backfill of the held markets, newest position first. The engine adds them up to the bookmark cap
   * and records a marker; with the marker present or the setting `autoBookmark` off, it adds nothing.
   */
  async backfillAccountBookmarks(
    conditionIds: readonly string[],
    signal?: AbortSignal,
  ): Promise<void> {
    await this.accountChange('/api/v1/account/bookmark-backfill', 'POST', signal, { conditionIds })
  }

  async listAccountFollows(signal?: AbortSignal) {
    return decodeAccountFollows(
      await this.accountRead('/api/v1/account/follows', signal, 512 * 1024),
    )
  }

  async importAccountFollows(contactList: import('nostr-tools/pure').Event, signal?: AbortSignal) {
    const response = await this.accountChange('/api/v1/account/follows', 'PUT', signal, {
      contactList,
    })
    return decodeAccountFollows(await readAllocationBoundedJsonResponse(response, 512 * 1024))
  }

  async getAccountSettings(signal?: AbortSignal): Promise<AccountSettings> {
    return decodeAccountSettings(await this.accountRead('/api/v1/account/settings', signal))
  }

  /** The server refuses a change that is not newer than the last change of the setting (`account-stale-change`). */
  async changeAccountSetting(
    setting: AccountSettingName,
    enabled: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    await this.accountChange(`/api/v1/account/settings/${setting}`, 'PUT', signal, { enabled })
  }

  /**
   * Record the push subscription of this browser. A repeated identical request returns the same registration.
   * The request values are sensitive account data. Do not log them.
   */
  async registerPush(
    request: PushRegistrationRequest,
    signal?: AbortSignal,
  ): Promise<PushRegistration> {
    const response = await this.pushChange(
      '/api/v1/account/push-registrations',
      'POST',
      signal,
      request,
    )
    return decodePushRegistration(
      await readAllocationBoundedJsonResponse(response, ACCOUNT_DATA_RESPONSE_BYTES_MAX),
    )
  }

  /** The active push registrations of the account, oldest first. */
  async listPushRegistrations(signal?: AbortSignal): Promise<PushRegistration[]> {
    return decodePushRegistrations(
      await this.accountRead('/api/v1/account/push-registrations', signal),
    )
  }

  async endPushRegistration(registrationId: string, signal?: AbortSignal): Promise<void> {
    await this.pushChange(
      `/api/v1/account/push-registrations/${encodePathSegment(registrationId)}`,
      'DELETE',
      signal,
    )
  }

  async endAllPushRegistrations(signal?: AbortSignal): Promise<void> {
    await this.pushChange('/api/v1/account/push-registrations', 'DELETE', signal)
  }

  /** The notices of the last 30 days for the current bookmarks, follows and settings, newest first. */
  async getAccountNotices(signal?: AbortSignal): Promise<AccountNotice[]> {
    return decodeAccountNotices(
      await this.accountRead('/api/v1/account/notices?numeric=include', signal),
    )
  }

  /** Public. Null when the server has no VAPID key and sends no push. */
  async getVapidPublicKey(signal?: AbortSignal): Promise<string | null> {
    try {
      return decodeVapidPublicKey(
        await this.accountRead('/api/v1/web-push/vapid-public-key', signal),
      )
    } catch (error) {
      if (error instanceof EngineClientError && error.code === 'web-push-unavailable') return null
      throw error
    }
  }

  private async accountRead(
    path: string,
    signal?: AbortSignal,
    maxBytes = ACCOUNT_DATA_RESPONSE_BYTES_MAX,
  ): Promise<unknown> {
    const response = await this.request(
      path,
      { signal },
      undefined,
      false,
      ACCOUNT_DATA_ERROR_RESPONSE_BYTES_MAX,
    )
    return readAllocationBoundedJsonResponse(response, maxBytes)
  }

  private async accountChange(
    path: string,
    method: 'PUT' | 'POST' | 'DELETE',
    signal?: AbortSignal,
    body?: unknown,
  ): Promise<Response> {
    const bodyText = body === undefined ? undefined : JSON.stringify(body)
    const init: RequestInit =
      bodyText === undefined
        ? { method, signal }
        : { method, signal, body: bodyText, headers: { 'content-type': 'application/json' } }
    return this.request(path, init, bodyText, false, ACCOUNT_DATA_ERROR_RESPONSE_BYTES_MAX)
  }

  /**
   * A refusal can echo the subscription, so the error keeps only the status, a known code and the retry time. It
   * keeps no response text.
   */
  private async pushChange(
    path: string,
    method: 'POST' | 'DELETE',
    signal?: AbortSignal,
    body?: PushRegistrationRequest,
  ): Promise<Response> {
    try {
      return await this.accountChange(path, method, signal, body)
    } catch (error) {
      if (!(error instanceof EngineClientError)) throw error
      const code = PUSH_REGISTRATION_REFUSAL_CODES.has(error.code ?? '') ? error.code : undefined
      throw new EngineClientError(error.status, '', code, undefined, error.retryAfterSeconds)
    }
  }

  async getParticipationScore(): Promise<ParticipationScoreResponse> {
    const response = await this.request('/api/v1/participation-score')
    return (await response.json()) as ParticipationScoreResponse
  }

  /** The caller's Score balance and its most recent changes, newest first. */
  async getParticipationScoreHistory(
    signal?: AbortSignal,
  ): Promise<ParticipationScoreHistoryResponse> {
    const response = await this.request(
      '/api/v1/participation-score/history',
      { signal },
      undefined,
      false,
      PARTICIPATION_SCORE_HISTORY_RESPONSE_BYTES_MAX,
    )
    const value = await readAllocationBoundedJsonResponse(
      response,
      PARTICIPATION_SCORE_HISTORY_RESPONSE_BYTES_MAX,
    )
    signal?.throwIfAborted()
    return decodeParticipationScoreHistoryResponse(value)
  }

  async getDurableRecipientDeliveryStatus(
    deliveryId: string,
    signal?: AbortSignal,
  ): Promise<DurableRecipientDeliveryStatus | null> {
    return this.requestDurableRecipientDelivery(
      deliveryId,
      { signal },
      undefined,
      true,
      async (response) => {
        if (response.status === 404) return null
        return decodeDurableRecipientDeliveryStatus(
          await readAllocationBoundedJsonResponse(
            response,
            DURABLE_RECIPIENT_DELIVERY_RESPONSE_BYTES_MAX,
          ),
        )
      },
    )
  }

  async submitDurableRecipientDelivery(
    submission: DurableRecipientDeliverySubmission,
    signal?: AbortSignal,
  ): Promise<DurableRecipientDeliveryStatus> {
    const exact = decodeDurableRecipientDeliverySubmission(submission)
    const bodyText = JSON.stringify(exact)
    return this.requestDurableRecipientDelivery(
      exact.deliveryId,
      {
        method: 'POST',
        body: bodyText,
        headers: { 'content-type': 'application/json' },
        signal,
      },
      bodyText,
      false,
      async (response) =>
        decodeDurableRecipientDeliveryStatus(
          await readAllocationBoundedJsonResponse(
            response,
            DURABLE_RECIPIENT_DELIVERY_RESPONSE_BYTES_MAX,
          ),
        ),
      exact.purpose === 'market-funding',
    )
  }

  async getMarket(conditionId: string, signal?: AbortSignal): Promise<unknown | null> {
    const response = await this.queryMarkets(
      {
        ids: [conditionId],
        numeric: 'include',
        state: 'All',
        pageSize: 1,
      },
      signal,
    )
    return response.markets[0] ?? null
  }

  async getMarketFunderShare(
    conditionId: string,
    signal?: AbortSignal,
  ): Promise<components['schemas']['MarketFunderShareResponse']> {
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/funder-share`,
      { signal, credentials: 'omit' },
    )
    const {
      conditionId: id,
      rateBps,
      state,
      shareBasisMsat,
      sharesTotalMsat,
    } = exactEngineRecord(
      await readAllocationBoundedJsonResponse(response, FUNDER_SHARE_RESPONSE_BYTES_MAX),
      ['conditionId', 'rateBps', 'state', 'shareBasisMsat', 'sharesTotalMsat'],
    )
    if (rateBps !== null) requireNonnegativeSafeInteger(rateBps, 'share rate')
    requireNonnegativeSafeInteger(shareBasisMsat, 'share basis')
    requireNonnegativeSafeInteger(sharesTotalMsat, 'shares total')
    if (id !== conditionId || (rateBps !== null && rateBps > 9999))
      throw new Error('Invalid market funder share')
    switch (state) {
      case 'none':
      case 'accruing':
      case 'final':
        return { conditionId, rateBps, state, shareBasisMsat, sharesTotalMsat }
      default:
        throw new Error('Invalid market funder share state')
    }
  }

  async getOwnFunderShares(
    query: operations['getOwnFunderShares']['parameters']['query'] = {},
    signal?: AbortSignal,
  ): Promise<components['schemas']['OwnFunderSharesResponse']> {
    const params = new URLSearchParams()
    if (query.cursor !== undefined) {
      requireBoundedText(query.cursor, 4096, 'share cursor')
      params.set('cursor', query.cursor)
    }
    if (query.pageSize !== undefined) {
      requirePositiveSafeInteger(query.pageSize, 'share page size')
      if (query.pageSize > 200) throw new Error('Invalid share page size')
      params.set('pageSize', String(query.pageSize))
    }
    const response = await this.request(
      `/api/v1/funder-shares/me${params.size ? '?' + params : ''}`,
      { signal },
    )
    const { shares, nextCursor } = exactEngineRecord(
      await readAllocationBoundedJsonResponse(response, FUNDER_SHARE_RESPONSE_BYTES_MAX),
      ['shares', 'nextCursor'],
    )
    if (nextCursor !== null) requireBoundedText(nextCursor, 4096, 'share cursor')
    return {
      nextCursor,
      shares: boundedEngineArray(shares, 200, 'funder shares').map((item) => {
        const { conditionId, state, amountMsat } = exactEngineRecord(item, [
          'conditionId',
          'state',
          'amountMsat',
        ])
        if (typeof conditionId !== 'string' || !isAccountConditionId(conditionId))
          throw new Error('Invalid share condition')
        requireNonnegativeSafeInteger(amountMsat, 'share amount')
        switch (state) {
          case 'none':
          case 'accruing':
          case 'payable':
          case 'paid':
            return { conditionId, state, amountMsat }
          default:
            throw new Error('Invalid own funder share state')
        }
      }),
    }
  }

  async getNumericAllocation(
    conditionId: string,
    signal = AbortSignal.timeout(8000),
  ): Promise<NumericAllocation | null> {
    requireSha256(conditionId, 'condition')
    const path = `/api/v1/markets/${conditionId}/allocation`
    const limit = FUNDER_SHARE_RESPONSE_BYTES_MAX
    const response = await this.request(path, { signal, redirect: 'error' }, undefined, true, limit)
    if (response.status === 404) return null
    if (response.status !== 200) throw new Error('Unexpected allocation status')
    return readAllocation(await readAllocationBoundedJsonResponse(response, limit), conditionId)
  }

  async returnNumericAllocation(
    conditionId: string,
    request: components['schemas']['NumericReturnRequest'],
    signal = AbortSignal.timeout(90_000),
  ): Promise<NumericReturnResult> {
    requireSha256(conditionId, 'condition')
    exactEngineRecord(request, ['page', 'outputs'])
    const { page, outputs } = request
    if (!isNumericPage(page)) throw new Error('Invalid page')
    if (!Array.isArray(outputs) || outputs.length) checkFunderShareOutputs(outputs, false)
    const body = JSON.stringify(request)
    let response: Response
    try {
      const path = `/api/v1/markets/${conditionId}/allocation/return`
      const headers = { 'content-type': 'application/json' }
      const init: RequestInit = { method: 'POST', headers, body, signal, redirect: 'error' }
      response = await this.request(path, init, body, false, FUNDER_SHARE_RESPONSE_BYTES_MAX)
    } catch (error) {
      if (!(error instanceof EngineClientError && error.status === 409)) throw error
      const { code, allocation }: NumericReturnConflict = JSON.parse(error.detail)
      if (code === 'allocation-wrong-page') {
        const current = readAllocation(allocation, conditionId)
        if (current.state === 'returning' || current.state === 'returned')
          return { state: 'conflict', code, allocation: current }
      } else if (
        allocation == null &&
        (code === 'allocation-none' ||
          code === 'allocation-not-final' ||
          (outputs.length && code === 'allocation-new-outputs-required'))
      )
        return { state: 'conflict', code }
      throw new Error('Invalid allocation conflict')
    }
    const text =
      response.body === null
        ? ''
        : await readAllocationBoundedTextResponse(response, FUNDER_SHARE_RESPONSE_BYTES_MAX)
    if (response.status === 202 && outputs.length && !text) return { state: 'pending' }
    const value = JSON.parse(text)
    if (response.status === 200 && value?.outputs !== undefined) {
      assertFunderSharePayment(value, conditionId, page)
      return { state: 'paid', response: value as components['schemas']['NumericReturnReceipt'] }
    }
    const allocation = readAllocation(value, conditionId)
    const receiving: components['schemas']['NumericAllocationReceiving']['state'] = 'receiving'
    const late = page === 1 && allocation.state === receiving
    if (!outputs.length && (response.status === 200 || (response.status === 202 && late)))
      return { state: 'allocation', allocation }
    throw new Error('Unexpected return status')
  }

  async requestFunderSharePayment(
    conditionId: string,
    request: FunderSharePaymentRequest,
    signal?: AbortSignal,
  ): Promise<FunderSharePaymentResult> {
    exactEngineRecord(request, ['outputs'])
    checkFunderShareOutputs(request.outputs, false)
    const body = JSON.stringify(request)
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/funder-share/payment`,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        signal,
        redirect: 'error',
      },
      body,
      false,
      FUNDER_SHARE_RESPONSE_BYTES_MAX,
    )
    if (response.status === 202) return { state: 'pending' }
    if (response.status !== 200) throw new Error('Unexpected funder share payment status')
    const paid = await readAllocationBoundedJsonResponse(response, FUNDER_SHARE_RESPONSE_BYTES_MAX)
    assertFunderSharePayment(paid, conditionId)
    return { state: 'paid', response: paid }
  }

  async getMarketRegistration(
    conditionId: string,
    signal?: AbortSignal,
  ): Promise<components['schemas']['MarketRegistrationResponse'] | null> {
    const response = await this.request(
      `/api/v1/markets/${encodePathSegment(conditionId)}/registration`,
      { signal },
      undefined,
      true,
    )
    if (response.status === 404) return null
    const registration = await response.json()
    if (registration === null) throw new EngineResponseInvalidError('missing registration')
    return registration
  }

  async getConditionAttestation(
    conditionId: string,
    signal?: AbortSignal,
  ): Promise<ConditionAttestationResponse | null> {
    const response = await this.request(
      `/api/v1/conditions/${encodePathSegment(conditionId)}/attestation`,
      { signal },
      undefined,
      true,
    )
    if (response.status === 404) return null
    const value = exactEngineRecord(
      await readAllocationBoundedJsonResponse(response, CONDITION_ATTESTATION_RESPONSE_BYTES_MAX),
      [
        'conditionId',
        'attestedOutcome',
        'oracleWitness',
        'registeredAuthority',
        'attestationEvent',
      ],
    )
    if (value.conditionId !== conditionId || typeof value.attestedOutcome !== 'string') {
      throw new Error('condition attestation response is invalid')
    }
    return {
      conditionId: value.conditionId,
      attestedOutcome: value.attestedOutcome,
      oracleWitness: value.oracleWitness,
      registeredAuthority: value.registeredAuthority,
      attestationEvent:
        value.attestationEvent === null
          ? null
          : decodeConditionAttestationEvent(value.attestationEvent),
    }
  }

  private async getOptional<T>(path: string, signal?: AbortSignal): Promise<T | null> {
    const response = await this.request(path, { signal }, undefined, true)
    if (response.status === 404) return null
    return (await response.json()) as T
  }

  private async request(
    path: string,
    init: RequestInit = {},
    bodyText?: string,
    allowNotFound = false,
    errorResponseBytesMax?: number,
    sendBeforeMs?: number,
    beforeSend?: () => void,
  ): Promise<Response> {
    init.signal?.throwIfAborted()
    const url = `${this.baseUrl}${path}`
    const headers = await this.authorizedHeaders(url, init, bodyText)
    init.signal?.throwIfAborted()
    beforeSend?.()
    // Signing can finish after the deadline, before the timeout callback runs.
    if (sendBeforeMs !== undefined && Date.now() >= sendBeforeMs)
      throw new Error('Order request timed out')
    const response = await this.fetchImpl(url, { ...init, headers })
    if (init.signal?.aborted) {
      await response.body?.cancel().catch(() => {})
      init.signal.throwIfAborted()
    }
    if (!response.ok && !(allowNotFound && response.status === 404)) {
      const detail =
        errorResponseBytesMax === undefined
          ? await response.text().catch(() => '')
          : await readAllocationBoundedTextResponse(response, errorResponseBytesMax).catch(() => '')
      const problem = parseEngineProblem(detail)
      const HttpError = engineHttpErrorClass(init)
      throw new HttpError(
        response.status,
        detail,
        problem?.code,
        problem?.detail,
        response.status === 429
          ? parseRetryAfterHeader(response.headers.get('retry-after'))
          : undefined,
      )
    }
    return response
  }

  private async chatRequest(path: string, init: RequestInit, bodyText?: string): Promise<Response> {
    try {
      return await this.request(path, init, bodyText, false, MARKET_CHAT_RESPONSE_BYTES_MAX)
    } catch (error) {
      throw (error instanceof EngineClientError && toMarketChatError(error)) || error
    }
  }

  private async requestSettlementCapabilityResult(
    path: string,
    init: RequestInit,
    bodyText: string | undefined,
    callerSignal: AbortSignal | undefined,
  ): Promise<SettlementCapabilityResultResponse | null> {
    const url = `${this.baseUrl}${path}`
    const headers = await this.authorizedHeaders(url, init, bodyText)
    const lifetime = createBoundedRequestLifetime(
      callerSignal,
      this.settlementResultRequestTimeoutMs,
    )
    try {
      let response: Response
      try {
        response = await this.fetchImpl(url, {
          ...init,
          headers,
          redirect: 'error',
          signal: lifetime.signal,
        })
      } catch {
        throw new Error('settlement capability result request failed')
      }
      if (lifetime.signal.aborted) {
        await response.body?.cancel().catch(() => {})
        throw new Error('settlement capability result request failed')
      }
      if (response.status === 404) {
        await response.body?.cancel().catch(() => {})
        return null
      }
      if (!response.ok) throw await boundedSettlementResultError(response, init)
      try {
        return await readSettlementCapabilityResultResponse(response)
      } catch (error) {
        if (lifetime.signal.aborted) {
          throw new Error('settlement capability result request failed')
        }
        throw error
      }
    } finally {
      lifetime.dispose()
    }
  }

  private async requestDurableRecipientDelivery<T>(
    deliveryId: string,
    init: RequestInit,
    bodyText: string | undefined,
    allowNotFound: boolean,
    read: (response: Response) => Promise<T>,
    funding = true,
  ): Promise<T> {
    const path = `/api/v1/cashu-deliveries/${encodePathSegment(deliveryId)}`
    const url = `${this.baseUrl}${path}`
    const lifetime = createBoundedRequestLifetime(
      init.signal ?? undefined,
      this.durableRecipientDeliveryRequestTimeoutMs,
    )
    try {
      if (lifetime.signal.aborted) {
        throw new Error('durable recipient delivery request failed')
      }
      let headers: Record<string, string>
      try {
        headers = await this.authorizedHeaders(url, init, bodyText, lifetime.signal)
      } catch {
        throw new Error('durable recipient delivery request failed')
      }
      if (lifetime.signal.aborted) {
        throw new Error('durable recipient delivery request failed')
      }
      let response: Response
      try {
        response = await this.fetchImpl(url, {
          ...init,
          headers,
          redirect: 'error',
          signal: lifetime.signal,
        })
      } catch {
        throw new Error('durable recipient delivery request failed')
      }
      if (lifetime.signal.aborted) {
        await response.body?.cancel().catch(() => undefined)
        throw new Error('durable recipient delivery request failed')
      }
      if (!response.ok && !(allowNotFound && response.status === 404)) {
        if (response.status === 409 && funding && headers.Authorization) {
          const problem = await readAllocationBoundedJsonResponse(
            response,
            DURABLE_RECIPIENT_DELIVERY_RESPONSE_BYTES_MAX,
          ).catch(() => null)
          // ProblemDetails need not echo the id. The authenticated path binds the answer.
          if (
            !lifetime.signal.aborted &&
            problem &&
            typeof problem === 'object' &&
            'code' in problem &&
            problem.code === 'market-funding-rejected' &&
            (!('status' in problem) || problem.status === 409) &&
            (!('deliveryId' in problem) || problem.deliveryId === deliveryId) &&
            (!('instance' in problem) || problem.instance === path || problem.instance === url)
          )
            throw new MarketFundingRejectedError(deliveryId)
        }
        await response.body?.cancel().catch(() => undefined)
        const message = `durable recipient delivery request failed: HTTP ${response.status}`
        if ((init.method ?? 'GET') === 'GET') {
          throw EngineReadHttpError.withoutDetail(response.status, message)
        }
        throw new Error(message)
      }
      if (allowNotFound && response.status === 404) {
        await response.body?.cancel().catch(() => undefined)
      }
      try {
        return await read(response)
      } catch (error) {
        if (lifetime.signal.aborted) {
          throw new Error('durable recipient delivery request failed')
        }
        throw error
      }
    } finally {
      lifetime.dispose()
    }
  }

  private async authorizedHeaders(
    url: string,
    init: RequestInit,
    bodyText: string | undefined,
    signal?: AbortSignal,
  ): Promise<Record<string, string>> {
    const headers = normalizeHeaders(init.headers)
    if (this.authorization && init.credentials !== 'omit') {
      const method = init.method ?? 'GET'
      const emptyBody = bodyText === undefined && init.body == null
      const authorizationRequest: EngineAuthorizationRequest = {
        url,
        method,
        bodyText,
        ...(emptyBody && BODY_HASH_METHODS.has(method) ? { payloadHash: EMPTY_BODY_SHA256 } : {}),
        ...(signal === undefined ? {} : { signal }),
      }
      const authorization = this.authorization(authorizationRequest)
      headers.Authorization = signal
        ? await awaitAbortable(Promise.resolve(authorization), signal)
        : await authorization
    }
    return headers
  }
}

export async function awaitAbortable<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) {
    // The caller can already have started this operation before cancellation.
    void operation.catch(() => undefined)
    throw new Error('request aborted')
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => {
      cleanup()
      reject(new Error('request aborted'))
    }
    const cleanup = () => signal.removeEventListener('abort', onAbort)
    signal.addEventListener('abort', onAbort, { once: true })
    operation.then(
      (value) => {
        cleanup()
        resolve(value)
      },
      (error: unknown) => {
        cleanup()
        reject(error)
      },
    )
  })
}

async function readSettlementCapabilityResultResponse(
  response: Response,
): Promise<SettlementCapabilityResultResponse> {
  return (await readAllocationBoundedJsonResponse(
    response,
    SETTLEMENT_CAPABILITY_RESULT_RESPONSE_BYTES_MAX,
  )) as SettlementCapabilityResultResponse
}

function assetMonitoringAssetsQueryString(queryInput: AssetMonitoringAssetsQuery): string {
  const query = new URLSearchParams({ walletId: queryInput.walletId })
  if (queryInput.pageSize !== undefined) query.set('pageSize', String(queryInput.pageSize))
  if (queryInput.cursor !== undefined) query.set('cursor', queryInput.cursor)
  return query.toString()
}

function assetMonitoringHistoryQueryString(queryInput: AssetMonitoringHistoryQuery): string {
  const query = new URLSearchParams({ walletId: queryInput.walletId })
  if (queryInput.timeframe !== undefined) query.set('timeframe', queryInput.timeframe)
  return query.toString()
}

function assetMonitoringPortfolioQueryString(queryInput: AssetMonitoringPortfolioQuery): string {
  const query = new URLSearchParams({ walletId: queryInput.walletId })
  if (queryInput.timeframe !== undefined) query.set('timeframe', queryInput.timeframe)
  if (queryInput.pageSize !== undefined) query.set('pageSize', String(queryInput.pageSize))
  return query.toString()
}

export function decodeSubmitOrderResponse(value: unknown): SubmitOrderResponse {
  const response = exactEngineRecord(
    value,
    [
      'orderId',
      'status',
      'remainingAmountSubunits',
      'fills',
      'baseAsset',
      'divisibility',
      'activeSettlementGroup',
    ],
    ['settlementCapability'],
  )
  requireUuid(response.orderId, 'order id')
  requireOrderStatus(response.status)
  requireNonnegativeSafeInteger(response.remainingAmountSubunits, 'remaining order amount')
  const fills = boundedEngineArray(response.fills, 512, 'order fills').map(decodeFill)
  if (response.baseAsset !== 'sat') throw new Error('order response base asset is invalid')
  const divisibility = parseMarketDivisibility(response.divisibility)
  if (divisibility === null) throw new Error('order response divisibility is invalid')
  const activeSettlementGroup =
    response.activeSettlementGroup === null
      ? null
      : decodeSettlementGroup(response.activeSettlementGroup)
  return {
    orderId: response.orderId as string,
    status: response.status as OrderLifecycleStatus,
    remainingAmountSubunits: response.remainingAmountSubunits as number,
    fills,
    baseAsset: 'sat',
    divisibility,
    activeSettlementGroup,
    ...(Object.hasOwn(response, 'settlementCapability')
      ? { settlementCapability: decodeSettlementCapabilityResponse(response.settlementCapability) }
      : {}),
  }
}

const SETTLEMENT_CAPABILITY_STATES = [
  'staged',
  'bindingPending',
  'bound',
  'selected',
  'uncertain',
  'terminal',
  'quarantined',
] as const satisfies readonly SettlementCapabilityState[]

function decodeSettlementCapabilityResponse(value: unknown): SettlementCapabilityResponse {
  const capability = exactEngineRecord(value, [
    'reference',
    'orderId',
    'clientOrderId',
    'marketId',
    'artifactDigest',
    'state',
    'version',
    'authorizationExpiresAt',
    'stageExpiresAt',
    'settlementGroup',
  ])
  const reference = decodeSettlementCapabilityReference(capability.reference)
  requireUuid(capability.orderId, 'capability order id')
  requireBoundedText(capability.clientOrderId, 128, 'capability client order id')
  requireBoundedText(capability.marketId, 256, 'capability market id')
  requireSha256(capability.artifactDigest, 'capability artifact digest')
  if (!SETTLEMENT_CAPABILITY_STATES.includes(capability.state as SettlementCapabilityState)) {
    throw new Error('capability state is invalid')
  }
  requireNonnegativeSafeInteger(capability.version, 'capability version')
  requireIsoEngineTime(capability.authorizationExpiresAt, 'capability authorization expiry')
  requireIsoEngineTime(capability.stageExpiresAt, 'capability stage expiry')
  return {
    reference,
    orderId: capability.orderId,
    clientOrderId: capability.clientOrderId,
    marketId: capability.marketId,
    artifactDigest: capability.artifactDigest,
    state: capability.state as SettlementCapabilityState,
    version: capability.version,
    authorizationExpiresAt: capability.authorizationExpiresAt,
    stageExpiresAt: capability.stageExpiresAt,
    settlementGroup:
      capability.settlementGroup === null
        ? null
        : decodeSettlementGroup(capability.settlementGroup),
  }
}

function decodeSettlementCapabilityReference(value: unknown): SettlementCapabilityReference {
  const reference = exactEngineRecord(value, ['artifactId', 'bindingDigest'])
  requireUuid(reference.artifactId, 'capability artifact id')
  requireSha256(reference.bindingDigest, 'capability binding digest')
  return { artifactId: reference.artifactId, bindingDigest: reference.bindingDigest }
}

export const ORDER_LOOKUP_RESPONSE_BYTES_MAX = 4 * 1024

export function decodeOrderLookupResponse(value: unknown): OrderLookupResponse {
  try {
    const lookup = exactEngineRecord(value, [
      'orderId',
      'marketId',
      'status',
      'settlementCapability',
      'artifactDigest',
    ])
    requireUuid(lookup.orderId, 'order id')
    requireBoundedText(lookup.marketId, 256, 'order market id')
    if (lookup.status !== 'accepted' && lookup.status !== 'processed') {
      throw new Error('order status is invalid')
    }
    requireSha256(lookup.artifactDigest, 'artifact digest')
    return {
      orderId: lookup.orderId,
      marketId: lookup.marketId,
      status: lookup.status,
      settlementCapability: decodeSettlementCapabilityReference(lookup.settlementCapability),
      artifactDigest: lookup.artifactDigest,
    }
  } catch {
    throw new Error('engine order lookup response is invalid')
  }
}

export function decodeOrderStatusResponse(value: unknown): OrderStatusResponse {
  const response = exactEngineRecord(
    value,
    [
      'orderId',
      'marketId',
      'status',
      'remainingAmountSubunits',
      'filledAmountSubunits',
      'fills',
      'amountSubunits',
      'outcomeId',
      'side',
      'price',
      'placedAt',
      'timeInForce',
      'tokenSide',
      'baseAsset',
      'divisibility',
      'activeSettlementGroup',
    ],
    ['expiresAt', 'maxQuotePaymentSubunits', 'minQuotePaymentSubunits'],
  )
  requireUuid(response.orderId, 'order id')
  if (typeof response.marketId !== 'string' || response.marketId.length < 1) {
    throw new Error('order market id is invalid')
  }
  requireOrderStatus(response.status)
  requireNonnegativeSafeInteger(response.remainingAmountSubunits, 'remaining order amount')
  requireNonnegativeSafeInteger(response.filledAmountSubunits, 'filled order amount')
  const fills = boundedEngineArray(response.fills, 512, 'order fills').map(decodeFill)
  if (response.tokenSide !== 'Outcome' && response.tokenSide !== 'Complement') {
    throw new Error('order token side is invalid')
  }
  if (response.baseAsset !== 'sat') throw new Error('order base asset is invalid')
  const divisibility = parseMarketDivisibility(response.divisibility)
  if (divisibility === null) throw new Error('order divisibility is invalid')
  const orderFields = decodeOrderStatusFields(response, divisibility)
  const activeSettlementGroup =
    response.activeSettlementGroup === null
      ? null
      : decodeSettlementGroup(response.activeSettlementGroup)
  return {
    orderId: response.orderId as string,
    marketId: response.marketId,
    status: response.status,
    remainingAmountSubunits: response.remainingAmountSubunits as number,
    filledAmountSubunits: response.filledAmountSubunits as number,
    fills,
    ...orderFields,
    ...decodeOrderStatusQuoteBounds(response),
    tokenSide: response.tokenSide,
    baseAsset: 'sat',
    divisibility,
    activeSettlementGroup,
  }
}

/** Decode the settlement failure of the requested order. An unknown reason or field is refused. */
export function decodeOrderSettlementFailureResponse(
  value: unknown,
  orderId: string,
): OrderSettlementFailureResponse {
  const response = exactEngineRecord(value, ['orderId', 'failure'])
  if (response.orderId !== orderId) throw new Error('settlement failure order id is invalid')
  if (response.failure === null) return { orderId, failure: null }
  const failure = exactEngineRecord(response.failure, ['groupId', 'reason', 'failedAt'])
  requireUuid(failure.groupId, 'settlement failure group id')
  requireIsoEngineTime(failure.failedAt, 'settlement failure time')
  return {
    orderId,
    failure: {
      groupId: failure.groupId,
      reason: decodeOrderSettlementFailureReason(failure.reason),
      failedAt: failure.failedAt,
    },
  }
}

function decodeOrderSettlementFailureReason(value: unknown): OrderSettlementFailureReason {
  switch (value) {
    case 'OwnOutputReused':
    case 'GroupOutputReused':
      return value
    default:
      throw new Error('settlement failure reason is invalid')
  }
}

/** Decode the bounded Score history. An unknown kind or field is refused. */
export function decodeParticipationScoreHistoryResponse(
  value: unknown,
): ParticipationScoreHistoryResponse {
  const response = exactEngineRecord(value, ['balance', 'entries'])
  requireSafeInteger(response.balance, 'Score balance')
  const entries = boundedEngineArray(
    response.entries,
    PARTICIPATION_SCORE_HISTORY_ENTRIES_MAX,
    'Score history entries',
  ).map((item): ParticipationScoreHistoryEntry => {
    const entry = exactEngineRecord(item, ['kind', 'amountScore', 'balanceAfter', 'occurredAt'])
    requireSafeInteger(entry.amountScore, 'Score history amount')
    requireSafeInteger(entry.balanceAfter, 'Score history balance')
    requireIsoEngineTime(entry.occurredAt, 'Score history time')
    return {
      kind: decodeParticipationScoreHistoryKind(entry.kind),
      amountScore: entry.amountScore,
      balanceAfter: entry.balanceAfter,
      occurredAt: entry.occurredAt,
    }
  })
  return { balance: response.balance, entries }
}

function decodeParticipationScoreHistoryKind(value: unknown): ParticipationScoreHistoryKind {
  switch (value) {
    case 'purchase':
    case 'capability-binding':
    case 'invalid-capability-validation':
    case 'reused-output-penalty':
      return value
    default:
      throw new Error('Score history kind is invalid')
  }
}

function requireSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value)) throw new Error(`${name} is invalid`)
}

function decodeOrderStatusQuoteBounds(
  response: Record<string, unknown>,
): Pick<OrderStatusResponse, 'maxQuotePaymentSubunits' | 'minQuotePaymentSubunits'> {
  const bounds: Pick<OrderStatusResponse, 'maxQuotePaymentSubunits' | 'minQuotePaymentSubunits'> =
    {}
  for (const field of ['maxQuotePaymentSubunits', 'minQuotePaymentSubunits'] as const) {
    if (!Object.hasOwn(response, field)) continue
    const value = response[field]
    if (value !== null) requireNonnegativeSafeInteger(value, 'order quote-payment bound')
    bounds[field] = value
  }
  return bounds
}

function decodeOrderStatusFields(
  response: Record<string, unknown>,
  divisibility: MarketDivisibility,
): Pick<
  OrderStatusResponse,
  'amountSubunits' | 'outcomeId' | 'side' | 'price' | 'placedAt' | 'timeInForce' | 'expiresAt'
> {
  requirePositiveSafeInteger(response.amountSubunits, 'order amount')
  if (typeof response.outcomeId !== 'string' || response.outcomeId.length === 0) {
    throw new Error('order outcome id is invalid')
  }
  if (response.side !== 'Buy' && response.side !== 'Sell') {
    throw new Error('order side is invalid')
  }
  requirePositiveSafeInteger(response.price, 'order price')
  if (response.price >= divisibility) throw new Error('order price is invalid')
  requireIsoEngineTime(response.placedAt, 'order placed time')
  if (
    response.timeInForce !== 'GTC' &&
    response.timeInForce !== 'GTD' &&
    response.timeInForce !== 'FOK' &&
    response.timeInForce !== 'FAK'
  ) {
    throw new Error('order time in force is invalid')
  }
  requireOptionalIsoEngineTime(response.expiresAt, 'order expiry')
  return {
    amountSubunits: response.amountSubunits,
    outcomeId: response.outcomeId,
    side: response.side,
    price: response.price,
    placedAt: response.placedAt as string,
    timeInForce: response.timeInForce,
    ...(response.expiresAt === undefined ? {} : { expiresAt: response.expiresAt as string | null }),
  }
}

function requireOptionalIsoEngineTime(value: unknown, name: string): void {
  if (value !== undefined && value !== null) requireIsoEngineTime(value, name)
}

function decodeFill(value: unknown): Fill {
  const fill = exactEngineRecord(value, [
    'id',
    'makerOrderId',
    'takerOrderId',
    'amountSubunits',
    'executionPrice',
    'path',
    'status',
    'filledAt',
    'settlementGroup',
    'baseAsset',
    'divisibility',
    'tokenSide',
    'quotePaymentSubunits',
    'outcomeFaceAmountSubunits',
  ])
  requireUuid(fill.id, 'fill id')
  requireUuid(fill.makerOrderId, 'maker order id')
  requireUuid(fill.takerOrderId, 'taker order id')
  requirePositiveSafeInteger(fill.amountSubunits, 'fill amount')
  const path = decodeMatchPath(fill.path, 'fill path is invalid')
  if (fill.status !== 'Matched' && fill.status !== 'Filled' && fill.status !== 'Failed') {
    throw new Error('fill status is invalid')
  }
  requireIsoEngineTime(fill.filledAt, 'fill time')
  if (fill.baseAsset !== 'sat') throw new Error('fill base asset is invalid')
  const divisibility = parseMarketDivisibility(fill.divisibility)
  if (divisibility === null) throw new Error('fill divisibility is invalid')
  requirePositiveSafeInteger(fill.executionPrice, 'fill execution price')
  if ((fill.executionPrice as number) >= divisibility) {
    throw new Error('fill execution price is invalid')
  }
  if (fill.tokenSide !== 'Outcome' && fill.tokenSide !== 'Complement') {
    throw new Error('fill token side is invalid')
  }
  requireNonnegativeSafeInteger(fill.quotePaymentSubunits, 'fill quote payment')
  requirePositiveSafeInteger(fill.outcomeFaceAmountSubunits, 'fill outcome amount')
  return {
    id: fill.id as string,
    makerOrderId: fill.makerOrderId as string,
    takerOrderId: fill.takerOrderId as string,
    amountSubunits: fill.amountSubunits as number,
    executionPrice: fill.executionPrice as number,
    path,
    status: fill.status,
    filledAt: fill.filledAt as string,
    settlementGroup: decodeSettlementGroup(fill.settlementGroup),
    baseAsset: 'sat',
    divisibility,
    tokenSide: fill.tokenSide,
    quotePaymentSubunits: fill.quotePaymentSubunits as number,
    outcomeFaceAmountSubunits: fill.outcomeFaceAmountSubunits as number,
  }
}

function decodeSettlementGroup(value: unknown): SettlementGroupSummary {
  const group = exactEngineRecord(value, [
    'groupId',
    'status',
    'revision',
    'coalescingDeadline',
    'frozenAt',
  ])
  requireUuid(group.groupId, 'settlement group id')
  if (
    group.status !== 'Prepared' &&
    group.status !== 'SubmissionPending' &&
    group.status !== 'Reconciling' &&
    group.status !== 'Confirmed' &&
    group.status !== 'DefinitivelyRejected' &&
    group.status !== 'Refundable' &&
    group.status !== 'ExpiredBeforeSubmission' &&
    group.status !== 'RejectedBeforeSubmission'
  ) {
    throw new Error('settlement group status is invalid')
  }
  requireNonnegativeSafeInteger(group.revision, 'settlement group revision')
  requireIsoEngineTime(group.coalescingDeadline, 'settlement group deadline')
  if (group.frozenAt !== null) requireIsoEngineTime(group.frozenAt, 'settlement group freeze time')
  return {
    groupId: group.groupId as string,
    status: group.status,
    revision: group.revision as number,
    coalescingDeadline: group.coalescingDeadline as string,
    frozenAt: group.frozenAt as string | null,
  }
}

export function decodeSettlementGroupStateChangedDelta(
  value: unknown,
): SettlementGroupStateChangedDelta {
  const delta = exactEngineRecord(value, ['orderId', 'marketId', 'settlementGroup'])
  requireUuid(delta.orderId, 'settlement group order id')
  if (typeof delta.marketId !== 'string' || delta.marketId.length === 0) {
    throw new Error('settlement group market id is invalid')
  }
  return {
    orderId: delta.orderId,
    marketId: delta.marketId,
    settlementGroup: decodeSettlementGroup(delta.settlementGroup),
  }
}

export function decodeMatchedDelta(value: unknown): MatchedDelta {
  const delta = exactEngineRecord(value, [
    'marketId',
    'fillId',
    'makerOrderId',
    'takerOrderId',
    'executionPrice',
    'amountSubunits',
    'path',
    'matchedAt',
    'baseAsset',
    'collateralUnit',
    'divisibility',
    'quotePaymentSubunits',
    'outcomeFaceAmountSubunits',
    'tokenSide',
  ])
  if (typeof delta.marketId !== 'string' || delta.marketId.length === 0) {
    throw new Error('matched market id is invalid')
  }
  requireUuid(delta.fillId, 'matched fill id')
  requireUuid(delta.makerOrderId, 'matched maker order id')
  requireUuid(delta.takerOrderId, 'matched taker order id')
  requirePositiveSafeInteger(delta.executionPrice, 'matched execution price')
  requirePositiveSafeInteger(delta.amountSubunits, 'matched amount')
  const path = decodeMatchPath(delta.path, 'matched path is invalid')
  requireIsoEngineTime(delta.matchedAt, 'matched time')
  if (delta.baseAsset !== 'sat') throw new Error('matched base asset is invalid')
  if (delta.collateralUnit !== 'msat') throw new Error('matched collateral unit is invalid')
  const divisibility = parseMarketDivisibility(delta.divisibility)
  if (divisibility === null || (delta.executionPrice as number) >= divisibility) {
    throw new Error('matched divisibility is invalid')
  }
  requirePositiveSafeInteger(delta.quotePaymentSubunits, 'matched quote payment')
  requirePositiveSafeInteger(delta.outcomeFaceAmountSubunits, 'matched outcome amount')
  if (delta.tokenSide !== 'Outcome' && delta.tokenSide !== 'Complement') {
    throw new Error('matched token side is invalid')
  }
  return {
    marketId: delta.marketId,
    fillId: delta.fillId,
    makerOrderId: delta.makerOrderId,
    takerOrderId: delta.takerOrderId,
    executionPrice: delta.executionPrice,
    amountSubunits: delta.amountSubunits,
    path,
    matchedAt: delta.matchedAt,
    baseAsset: 'sat',
    collateralUnit: 'msat',
    divisibility,
    quotePaymentSubunits: delta.quotePaymentSubunits,
    outcomeFaceAmountSubunits: delta.outcomeFaceAmountSubunits,
    tokenSide: delta.tokenSide,
  }
}

export function decodeOrderLifecycleChangedDelta(value: unknown): OrderLifecycleChangedDelta {
  const delta = exactEngineRecord(value, [
    'orderId',
    'marketId',
    'status',
    'remainingAmountSubunits',
    'baseAsset',
    'collateralUnit',
    'divisibility',
    'activeSettlementGroup',
  ])
  requireUuid(delta.orderId, 'order lifecycle order id')
  if (typeof delta.marketId !== 'string' || delta.marketId.length === 0) {
    throw new Error('order lifecycle market id is invalid')
  }
  requireOrderStatus(delta.status)
  requireNonnegativeSafeInteger(delta.remainingAmountSubunits, 'order lifecycle remaining amount')
  if (delta.baseAsset !== 'sat') throw new Error('order lifecycle base asset is invalid')
  if (delta.collateralUnit !== 'msat') throw new Error('order lifecycle collateral unit is invalid')
  const divisibility = parseMarketDivisibility(delta.divisibility)
  if (divisibility === null) throw new Error('order lifecycle divisibility is invalid')
  return {
    orderId: delta.orderId as string,
    marketId: delta.marketId,
    status: delta.status,
    remainingAmountSubunits: delta.remainingAmountSubunits as number,
    baseAsset: 'sat',
    collateralUnit: 'msat',
    divisibility,
    activeSettlementGroup:
      delta.activeSettlementGroup === null
        ? null
        : decodeSettlementGroup(delta.activeSettlementGroup),
  }
}

// The readers accept every contract value. The engine sends `Merge` for a Sell
// matched against a Sell of the complementary set. A new generated value is a
// compile error here.
const MATCH_PATHS: Readonly<Record<MatchPath, true>> = {
  Complementary: true,
  Mint: true,
  Merge: true,
}

function decodeMatchPath(value: unknown, error: string): MatchPath {
  if (typeof value !== 'string' || !Object.hasOwn(MATCH_PATHS, value)) throw new Error(error)
  return value as MatchPath
}

/**
 * The class of a public order status for the client wallet checks.
 * `active`: the engine can still match or settle the order, so a refund waits.
 * `settling`: the order filled, and its settlement result can still arrive.
 * `ended-without-fill`: no settlement result can arrive.
 */
export type PublicOrderStatusClass = 'active' | 'settling' | 'ended-without-fill'

// The only list of order statuses. A new generated value is a compile error here.
const ORDER_STATUS_CLASSES: Readonly<Record<OrderLifecycleStatus, PublicOrderStatusClass>> = {
  resting: 'active',
  matched: 'active',
  partially_filled: 'active',
  filled: 'settling',
  cancelled: 'ended-without-fill',
  expired: 'ended-without-fill',
  evicted_capacity: 'ended-without-fill',
  rejected_capacity: 'ended-without-fill',
  failed: 'ended-without-fill',
}

/** Refuses a value outside the contract, so no check gives it a meaning. */
export function classifyPublicOrderStatus(status: OrderLifecycleStatus): PublicOrderStatusClass {
  requireOrderStatus(status)
  return ORDER_STATUS_CLASSES[status]
}

/** An active order can still match, and an ended order with a live group can still settle. */
export function publicOrderBlocksRefund(
  order: Pick<OrderStatusResponse, 'status' | 'activeSettlementGroup'>,
): boolean {
  const statusClass = classifyPublicOrderStatus(order.status)
  return (
    statusClass === 'active' || (statusClass !== 'settling' && order.activeSettlementGroup !== null)
  )
}

/** Whether the engine can still give a settlement result for the order. */
export function publicOrderCanStillSettle(
  order: Pick<OrderStatusResponse, 'status' | 'activeSettlementGroup'>,
): boolean {
  return (
    order.activeSettlementGroup !== null ||
    classifyPublicOrderStatus(order.status) !== 'ended-without-fill'
  )
}

function requireOrderStatus(value: unknown): asserts value is OrderLifecycleStatus {
  if (typeof value !== 'string' || !Object.hasOwn(ORDER_STATUS_CLASSES, value)) {
    throw new Error('order response status is invalid')
  }
}

function decodeConditionAttestationEvent(
  value: unknown,
): components['schemas']['OracleNostrEvent'] {
  const wire = exactEngineRecord(value, [
    'id',
    'pubkey',
    'createdAt',
    'kind',
    'tags',
    'content',
    'sig',
  ])
  const { createdAt, ...signed } = wire
  const event = readSignedOracleEvent(JSON.stringify({ ...signed, created_at: createdAt }), 89)
  return {
    id: event.id,
    pubkey: event.pubkey,
    createdAt: event.created_at,
    kind: 89,
    tags: event.tags,
    content: event.content,
    sig: event.sig,
  }
}

function readAllocation(value: unknown, conditionId: string): NumericAllocation {
  const fields = ['conditionId', 'state']
  if (!value || typeof value !== 'object') throw new Error('Invalid allocation')
  const a = value as Record<string, unknown>
  if (a.conditionId !== conditionId) throw new Error('Wrong allocation condition')
  if (a.state !== 'none') {
    fields.push('paidMsat')
    requirePositiveSafeInteger(a.paidMsat, 'payment')
    switch (a.state) {
      case 'receiving':
      case 'live':
      case 'closing':
        break
      case 'returning':
        fields.push('page', 'amountMsat')
        if (!isNumericPage(a.page)) throw new Error('Invalid page')
        requireNonnegativeSafeInteger(a.amountMsat, 'return')
        if (a.amountMsat && a.amountMsat < 1000) throw new Error('Invalid page amount')
        break
      case 'returned':
        fields.push('creditedMsat', 'returnedMsat', 'keptMsat', 'completedAt')
        requirePositiveSafeInteger(a.creditedMsat, 'credit')
        requireNonnegativeSafeInteger(a.returnedMsat, 'returned')
        requireNonnegativeSafeInteger(a.keptMsat, 'kept')
        requireIsoEngineTime(a.completedAt, 'completion')
        if (
          a.creditedMsat > a.paidMsat ||
          new Date(a.completedAt.slice(0, 19) + 'Z').toISOString().slice(0, 19) !==
            a.completedAt.slice(0, 19) ||
          !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(a.completedAt)
        )
          throw new Error('Invalid statement')
        break
      default:
        throw new Error('Invalid allocation state')
    }
  }
  return exactEngineRecord(a, fields) as NumericAllocation
}

export function assertFunderSharePayment(
  value: unknown,
  conditionId: string,
  page?: number,
): asserts value is FunderSharePaymentResponse {
  const fields = ['conditionId', 'amountMsat', 'outputs']
  if (page !== undefined) fields.push('page')
  const paid = exactEngineRecord(value, fields)
  requirePositiveSafeInteger(paid.amountMsat, 'payment amount')
  if (
    paid.conditionId !== conditionId ||
    (page !== undefined && (paid.page !== page || Number(paid.amountMsat) < 1000)) ||
    paid.amountMsat !== checkFunderShareOutputs(paid.outputs, true)
  )
    throw new Error('Invalid funder share payment')
}

function checkFunderShareOutputs(value: unknown, paid: boolean): number {
  const outputs = boundedEngineArray(value, 256, 'share outputs')
  const points = new Set<string>()
  let total = 0
  let keyset: string | undefined
  for (const item of outputs) {
    const { id, amount, B_, C_, dleq } = exactEngineRecord(
      item,
      paid ? ['amount', 'id', 'B_', 'C_', 'dleq'] : ['amount', 'id', 'B_'],
    )
    requirePositiveSafeInteger(amount, 'share denomination')
    if (
      !isCanonicalNut02V2KeysetId(id) ||
      (keyset && keyset !== id) ||
      typeof B_ !== 'string' ||
      !/^0[23][0-9a-f]{64}$/.test(B_) ||
      points.has(B_)
    )
      throw new Error('Invalid funder share output')
    keyset = id
    points.add(B_)
    total += amount
    if (paid) {
      if (typeof C_ !== 'string' || !/^0[23][0-9a-f]{64}$/.test(C_))
        throw new Error('Invalid blind signature')
      const { e, s } = exactEngineRecord(dleq, ['e', 's'])
      requireSha256(e, 'DLEQ challenge')
      requireSha256(s, 'DLEQ response')
    }
  }
  requirePositiveSafeInteger(total, 'share output total')
  return total
}

function exactEngineRecord(
  value: unknown,
  required: readonly string[],
  optional: readonly string[] = [],
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('engine response object is invalid')
  }
  const record = value as Record<string, unknown>
  const keys = Object.keys(record)
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    keys.some((key) => !required.includes(key) && !optional.includes(key))
  ) {
    throw new Error('engine response fields are invalid')
  }
  return record
}

function boundedEngineArray(value: unknown, maximum: number, name: string): unknown[] {
  if (!Array.isArray(value) || value.length > maximum) {
    throw new Error(`${name} are invalid`)
  }
  return value
}

function requireUuid(value: unknown, name: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
  ) {
    throw new Error(`${name} is invalid`)
  }
}

function requireSha256(value: unknown, name: string): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error(`${name} is invalid`)
  }
}

function requireBoundedText(
  value: unknown,
  maximum: number,
  name: string,
): asserts value is string {
  if (typeof value !== 'string' || value.length < 1 || value.length > maximum) {
    throw new Error(`${name} is invalid`)
  }
}

function requireNonnegativeSafeInteger(value: unknown, name: string): asserts value is number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${name} is invalid`)
  }
}

function requirePositiveSafeInteger(value: unknown, name: string): asserts value is number {
  requireNonnegativeSafeInteger(value, name)
  if (value === 0) throw new Error(`${name} is invalid`)
}

function requireIsoEngineTime(value: unknown, name: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length < 20 ||
    value.length > 64 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error(`${name} is invalid`)
  }
}

async function boundedSettlementResultError(
  response: Response,
  init: RequestInit,
): Promise<EngineClientError> {
  let detail = ''
  try {
    detail = await readAllocationBoundedTextResponse(
      response,
      SETTLEMENT_CAPABILITY_RESULT_ERROR_RESPONSE_BYTES_MAX,
    )
  } catch {
    detail = ''
  }
  const problem = parseEngineProblem(detail)
  const HttpError = engineHttpErrorClass(init)
  return new HttpError(response.status, detail, problem?.code, problem?.detail)
}

function createBoundedRequestLifetime(
  callerSignal: AbortSignal | undefined,
  timeoutMs: number,
): { signal: AbortSignal; dispose(): void } {
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timeout = setTimeout(forwardAbort, timeoutMs)
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timeout)
      callerSignal?.removeEventListener('abort', forwardAbort)
    },
  }
}

// Two permits, then one every 15 s, leave room for another client of the same caller.
const portfolioIntervalMs = 15_000

/** Share one budget across Portfolio and history reads for a tab or wallet watch. */
export class PortfolioReadBudget {
  private nextReadAtMs = 0
  private refusedUntilMs = 0

  async read<T>(send: () => Promise<T>, signal: AbortSignal, onWait?: () => void, manual = false) {
    let retries = 0
    for (;;) {
      signal.throwIfAborted()
      const now = performance.now()
      const permit = manual && !retries ? now : this.nextReadAtMs - portfolioIntervalMs
      const delay = Math.max(permit, this.refusedUntilMs) - now
      if (delay > 0) {
        onWait?.()
        await waitForReadRetry(Math.min(Math.ceil(delay), 60_000), signal)
        continue // Another reader can spend the permit while this one waits.
      }
      this.nextReadAtMs = Math.min(
        Math.max(now, this.nextReadAtMs) + portfolioIntervalMs,
        now + 2 * portfolioIntervalMs,
      )
      try {
        return await send()
      } catch (error) {
        if (!(error instanceof EngineClientError) || error.status !== 429) throw error
        // Jitter the fallback by ±25%. Bound the server delay after jitter.
        const seconds = error.retryAfterSeconds
        const backoff =
          seconds === undefined
            ? 5_000 * 2 ** retries * (0.75 + Math.random() * 0.5)
            : Math.min(60_000, seconds * 1_000 * (1 + Math.random() * 0.25))
        this.refusedUntilMs = Math.max(this.refusedUntilMs, performance.now() + Math.round(backoff))
        if (++retries > 4) throw error
      }
    }
  }
}

function waitForReadRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

function decodeTradeNotePolicyResponse(value: unknown): TradeNotePolicyResponse {
  const record = value as Record<string, unknown>
  const relays = record?.relays
  if (
    typeof value !== 'object' ||
    value === null ||
    Object.keys(record).sort().join() !== 'enabled,relays' ||
    typeof record.enabled !== 'boolean' ||
    !Array.isArray(relays) ||
    relays.length > TRADE_NOTE_POLICY_RELAYS_MAX ||
    relays.some((relay) => typeof relay !== 'string' || !/^wss?:\/\//.test(relay)) ||
    (!record.enabled && relays.length > 0)
  ) {
    throw new Error('trade note policy is malformed')
  }
  return { enabled: record.enabled, relays: [...(relays as string[])] }
}

function decodeSettlementCapabilityAdmissionPolicy(
  value: unknown,
): SettlementCapabilityAdmissionPolicyResponse {
  if (
    typeof value !== 'object' ||
    value === null ||
    Array.isArray(value) ||
    Object.keys(value).length !== 1 ||
    !Object.hasOwn(value, 'coordinatorPubkey')
  ) {
    throw new Error('settlement capability admission policy is malformed')
  }
  const coordinatorPubkey = (value as { coordinatorPubkey?: unknown }).coordinatorPubkey
  if (typeof coordinatorPubkey !== 'string' || !/^[0-9a-f]{64}$/.test(coordinatorPubkey)) {
    throw new Error('settlement coordinator public key is malformed')
  }
  try {
    secp256k1.Point.fromHex(`02${coordinatorPubkey}`)
  } catch (error) {
    throw new Error('settlement coordinator public key is invalid', { cause: error })
  }
  return { coordinatorPubkey }
}

export async function listMyOrders(
  baseUrl: string,
  conditionId: string,
  cursor?: string,
  fetchImpl: EngineFetch = fetch,
  authorization?: (request: EngineAuthorizationRequest) => string | Promise<string>,
): Promise<ListMyOrdersResponse> {
  const normalizedBaseUrl = baseUrl.replace(/\/+$/, '')
  const query = new URLSearchParams({ conditionId })
  if (cursor) query.set('cursor', cursor)
  const path = `/api/v1/orders/mine?${query}`
  const url = `${normalizedBaseUrl}${path}`
  const headers: Record<string, string> = {}
  if (authorization) {
    headers.Authorization = await authorization({ url, method: 'GET' })
  }
  const response = await fetchImpl(url, { method: 'GET', headers })
  if (!response.ok) {
    const detail = await response.text().catch(() => '')
    const problem = parseEngineProblem(detail)
    throw new EngineReadHttpError(response.status, detail, problem?.code, problem?.detail)
  }
  return (await response.json()) as ListMyOrdersResponse
}

export function buildMarketsQueryString(params: QueryMarketsParams): string {
  const query = new URLSearchParams()
  if (params.state) query.set('state', params.state)
  if (params.numeric !== undefined) query.set('numeric', params.numeric)
  if (params.sort) query.set('sort', params.sort)
  for (const tag of params.tag ?? []) query.append('tag', tag)
  const creatorPubkey = params.creatorPubkey ?? params.creator
  if (creatorPubkey) query.set('creator_pubkey', creatorPubkey)
  if (params.oraclePubkey !== undefined) query.set('oracle_pubkey', params.oraclePubkey)
  if (params.ids?.length) query.set('ids', params.ids.join(','))
  if (params.search) query.set('search', params.search)
  const pageSize = params.pageSize ?? params.limit
  if (pageSize !== undefined) query.set('page_size', String(pageSize))
  if (params.cursor) query.set('cursor', params.cursor)
  const text = query.toString()
  return text ? `?${text}` : ''
}

export class EngineResponseInvalidError extends Error {
  override name = 'EngineResponseInvalidError'
}

async function decodeEngineResponse<T>(
  response: Response,
  limit: number,
  decode: (body: unknown) => T,
): Promise<T> {
  try {
    return decode(await readAllocationBoundedJsonResponse(response, limit))
  } catch (cause) {
    if (!(cause instanceof Error) || cause.name === 'AbortError' || cause.name === 'TimeoutError')
      throw cause
    throw new EngineResponseInvalidError(cause.message, { cause })
  }
}

export class EngineClientError extends Error {
  public readonly status: number
  public readonly detail: string
  public readonly code?: string
  public readonly problemDetail?: string
  public readonly retryAfterSeconds?: number

  constructor(
    status: number,
    detail: string,
    code?: string,
    problemDetail?: string,
    retryAfterSeconds?: number,
  ) {
    super(formatEngineClientError(status, detail, code, problemDetail))
    this.name = 'EngineClientError'
    this.status = status
    this.detail = detail
    this.code = code
    this.problemDetail = problemDetail
    this.retryAfterSeconds = retryAfterSeconds
  }
}

export class EngineReadHttpError extends EngineClientError {
  override name = 'EngineReadHttpError'

  static withoutDetail(status: number, message: string): EngineReadHttpError {
    const error = new EngineReadHttpError(status, '')
    error.message = message
    return error
  }
}

/** Repeats a read after a lost connection, a 5xx or a 429, at most five times. Never use it for a request that changes something. */
export async function retryEngineRead<T>(get: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  for (let tries = 0; ; tries++) {
    try {
      return await get()
    } catch (e) {
      const answer = e instanceof EngineClientError ? e : null
      const isShort = answer
        ? answer.status === 429 || answer.status >= 500
        : e instanceof EngineFetchError || e instanceof TypeError
      if (!isShort || tries === 5) throw e
      const seconds = Math.min(answer?.retryAfterSeconds ?? 1, 5)
      await new Promise((done) => setTimeout(done, 1_000 * seconds))
      signal?.throwIfAborted()
    }
  }
}

function engineHttpErrorClass(init: RequestInit): typeof EngineClientError {
  return (init.method ?? 'GET') === 'GET' ? EngineReadHttpError : EngineClientError
}

/**
 * The client outcome of a failed admission-form order request (ADR-037
 * amendment of 2026-11-13, decision 6). `rejected` is a documented refusal that
 * committed nothing: the journal records `order-request-rejected`. Every other
 * failure is `uncertain`: the record stays `order-requested`, and recovery only
 * reads the order. The resend loop consumes the refusals that permit the
 * in-flow resend; alone they are uncertain here. When the loop stops (budget,
 * expiry or a user cancel), the stop is a refusal only if every attempt got
 * one of those refusals; a stop that interrupts an attempt stays uncertain.
 */
export type OrderSubmissionFailure =
  | { readonly kind: 'rejected'; readonly code: string | null }
  | { readonly kind: 'uncertain' }

// The admission form can also replay a stored result through the reference
// form, after this request's commit exists. That replay can answer 403
// `market-closed`, 404 `order-capability-not-found`, 409
// `order-capability-route-mismatch` and 409 `order-capability-not-current`.
// The client cannot tell such an answer from a refusal, so those four stay
// uncertain: recovery reads the order instead of reporting that no order exists.
//
// A numeric market refuses an order before it stores an acceptance:
// 403 `numeric-market-ended` and 409 `numeric-near-bound`,
// `numeric-position-limit` and `numeric-order-too-small`. Such a refusal ends
// this request only. The engine could still accept the same bytes later, so
// `rejected` means that the wallet sends them no more. The loop sends one
// attempt at a time, and an attempt without an answer is `uncertain`, so no
// request is open after a refusal. The funds stay locked until the expiry of
// the authorization, and the refund then reads the proof states at the mint
// before it spends.
const REJECTED_ORDER_SUBMISSION_CODES: Readonly<Record<number, readonly string[]>> = {
  403: ['numeric-market-ended'],
  404: ['order-market-not-found', 'settlement-capability-not-found'],
  409: [
    'order-processing-conflict',
    'order-market-closed',
    'settlement-capability-conflict',
    'settlement-capability-market-unavailable',
    'numeric-near-bound',
    'numeric-position-limit',
    'numeric-order-too-small',
  ],
}

export function classifyOrderSubmissionFailure(error: unknown): OrderSubmissionFailure {
  // The in-flow resend stopped (budget, expiry or cancel). Only refusals that
  // commit nothing make it definitive; an interrupted attempt stays uncertain.
  if (error instanceof OrderQuoteRefreshWaitStopped) {
    return error.allAttemptsRefused
      ? { kind: 'rejected', code: error.lastRefusalCode }
      : { kind: 'uncertain' }
  }
  if (!(error instanceof EngineClientError)) return { kind: 'uncertain' }
  const code = error.code ?? null
  switch (error.status) {
    // Request validation (also framework validation without a code), the
    // Participation Score tariff, the body limit before authentication, and
    // the rate and capacity limits all refuse before any write.
    case 400:
    case 402:
    case 413:
    case 429:
      return { kind: 'rejected', code }
    case 403:
    case 404:
    case 409:
      return code !== null && REJECTED_ORDER_SUBMISSION_CODES[error.status]!.includes(code)
        ? { kind: 'rejected', code }
        : { kind: 'uncertain' }
    default:
      return { kind: 'uncertain' }
  }
}

/**
 * In the active submit flow, these refusals commit nothing and permit an
 * exact resend of the identical bytes (ADR-037 amendment of 2026-11-13). The
 * loop of orderQuoteRefreshRetry bounds the resend. A numeric market adds 503
 * `order-price-unavailable` and 409 `numeric-flow-limit`. Each code counts
 * only with its own status.
 */
export function isOrderAdmissionResendableError(error: unknown): boolean {
  if (isQuotesRefreshingProblem(error)) return true
  if (!(error instanceof EngineClientError)) return false
  switch (error.code) {
    case 'order-book-conflict':
    case 'numeric-flow-limit':
      return error.status === 409
    case 'order-price-unavailable':
      return error.status === 503
    default:
      return false
  }
}

function encodePathSegment(segment: string): string {
  return encodeURIComponent(segment)
}

function marketChatPath(conditionId: string): string {
  return `/api/v1/markets/${encodePathSegment(conditionId)}/chat`
}

function formatEngineClientError(
  status: number,
  detail: string,
  code?: string,
  problemDetail?: string,
): string {
  if (problemDetail) {
    return code
      ? `Engine request failed: ${status} ${code}: ${problemDetail}`
      : `Engine request failed: ${status} ${problemDetail}`
  }
  const trimmed = detail.trim()
  return trimmed
    ? `Engine request failed: ${status} ${trimmed}`
    : `Engine request failed: ${status}`
}

function parseEngineProblem(text: string): EngineProblem | null {
  try {
    const parsed = JSON.parse(text) as unknown
    if (typeof parsed !== 'object' || parsed === null) return null
    const body = parsed as {
      code?: unknown
      detail?: unknown
      Code?: unknown
      Detail?: unknown
    }
    const code =
      typeof body.code === 'string'
        ? body.code
        : typeof body.Code === 'string'
          ? body.Code
          : undefined
    const detail =
      typeof body.detail === 'string'
        ? body.detail
        : typeof body.Detail === 'string'
          ? body.Detail
          : undefined
    return code || detail ? { code, detail } : null
  } catch {
    return null
  }
}

function parseRetryAfterHeader(value: string | null): number | undefined {
  if (value === null || !/^[1-9][0-9]*$/.test(value)) return undefined
  const seconds = Number(value)
  return Number.isSafeInteger(seconds) ? seconds : undefined
}

function normalizeHeaders(headers: HeadersInit | undefined): Record<string, string> {
  if (!headers) return {}
  if (headers instanceof Headers) {
    const result: Record<string, string> = {}
    headers.forEach((value, key) => {
      result[key] = value
    })
    return result
  }
  if (Array.isArray(headers)) return Object.fromEntries(headers)
  return { ...headers }
}

/** A failed depth read preserves last-known display data; it is not an empty book. */
export function isOrderBookRefreshingError(error: unknown): boolean {
  return isQuotesRefreshingProblem(error)
}

function isQuotesRefreshingProblem(error: unknown): boolean {
  if (!(error instanceof EngineClientError) || error.status !== 503) return false
  try {
    const problem: unknown = JSON.parse(error.detail)
    if (typeof problem !== 'object' || problem === null || Array.isArray(problem)) return false
    const value = problem as Record<string, unknown>
    return (
      value.type === '/errors/order-quotes-refreshing' &&
      value.status === 503 &&
      value.code === 'order-quotes-refreshing'
    )
  } catch {
    return false
  }
}
