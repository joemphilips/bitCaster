import type { FunderShareCashOutResult } from '@bitcaster-market/client-sdk/funderShareCashOut'
import type { BitcasterEngineClient } from '@bitcaster-market/client-sdk/engineClient'
import type {
  AssetMonitoringAssetsQuery,
  AssetMonitoringPortfolioQuery,
  MarketCreationInput,
  NumericMarketCreationInput,
  OracleNostrEvent,
  QueryMarketsParams as EngineQueryMarketsParams,
} from '@bitcaster-market/client-sdk'
import type { WalletPaymentQuote } from '@bitcaster-market/client-sdk/walletPaymentQuote'
export type { WalletPaymentQuote } from '@bitcaster-market/client-sdk/walletPaymentQuote'
import type { MarketFundingDeliveryAttempt } from '@bitcaster-market/client-sdk/marketFundingDelivery'
import type { CtfRangeOrderFeeFacts } from '@bitcaster-market/client-sdk/ctfRangeOrderFeeComposition'
import type { TradeNoteLanguage } from '@bitcaster-market/client-sdk/tradeNote'
import { DURABLE_CUSTODY_RECOVERY_PAGE_BYTES_MAX } from '@bitcaster-market/client-sdk/durableCustody'

/** Another process holds the profile run lock. Wait for its health response. */
export const DAEMON_RUN_LOCK_BUSY_EXIT_CODE = 75

export const DAEMON_WATCH_MEDIA_TYPE = 'application/x-ndjson'
export const DAEMON_WATCH_REQUEST_BYTES_MAX = 64 * 1024
export const DAEMON_WATCH_FRAME_BYTES_MAX = DURABLE_CUSTODY_RECOVERY_PAGE_BYTES_MAX
export const DAEMON_MARKET_WATCH_CONDITIONS_MAX = 200
export const DAEMON_ACTIVITY_PAGE_SIZE_MAX = 50
export const DAEMON_ACTIVITY_CURSOR_BYTES_MAX = 512

export interface WalletActivityParams {
  walletId?: string
  cursor?: string | null
  pageSize?: number
}

export function validateWalletActivityParams(value: unknown): WalletActivityParams {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Wallet Activity request is invalid')
  }
  const params = value as Record<string, unknown>
  if (
    Object.keys(params).some((key) => !['walletId', 'cursor', 'pageSize'].includes(key)) ||
    (params.walletId !== undefined &&
      (typeof params.walletId !== 'string' || !/^[0-9a-f]{64}$/.test(params.walletId))) ||
    (params.cursor !== undefined &&
      params.cursor !== null &&
      (typeof params.cursor !== 'string' ||
        params.cursor.length === 0 ||
        new TextEncoder().encode(params.cursor).byteLength > DAEMON_ACTIVITY_CURSOR_BYTES_MAX)) ||
    (params.pageSize !== undefined &&
      (typeof params.pageSize !== 'number' ||
        !Number.isSafeInteger(params.pageSize) ||
        params.pageSize < 1 ||
        params.pageSize > DAEMON_ACTIVITY_PAGE_SIZE_MAX))
  ) {
    throw new Error('Wallet Activity request is invalid')
  }
  return params as WalletActivityParams
}

export const DAEMON_ACTIVITY_SYNC_ROWS_MAX = 500

export interface WalletActivitySyncParams {
  walletId?: string
  limit?: number
  publish?: boolean
}

export function validateWalletActivitySyncParams(value: unknown): WalletActivitySyncParams {
  if (value === undefined) return {}
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new Error('Wallet Activity sync request is invalid')
  const params = value as Record<string, unknown>
  if (
    Object.keys(params).some((key) => !['walletId', 'limit', 'publish'].includes(key)) ||
    (params.walletId !== undefined &&
      (typeof params.walletId !== 'string' || !/^[0-9a-f]{64}$/.test(params.walletId))) ||
    (params.limit !== undefined &&
      (typeof params.limit !== 'number' ||
        !Number.isSafeInteger(params.limit) ||
        params.limit < 1 ||
        params.limit > DAEMON_ACTIVITY_SYNC_ROWS_MAX)) ||
    (params.publish !== undefined && typeof params.publish !== 'boolean')
  )
    throw new Error('Wallet Activity sync request is invalid')
  return params as WalletActivitySyncParams
}

export interface WalletActivitySyncResult {
  readonly walletId: string
  readonly importedRows: number
  readonly unchangedRows: number
  readonly nativeRowsKept: number
  readonly ignoredRows: number
  readonly invalidEnvelopes: number
  readonly remoteEventId: string | null
  readonly queryComplete: boolean
  readonly completedRelayCount: number
  readonly selectedRelayCount: number
  readonly completeHistory: false
  readonly window: {
    readonly localLimit: number
    readonly localRows: number
    readonly localTruncated: boolean
    readonly remoteRowsPerEnvelopeMax: 500
    readonly remoteObservedRows: number
    readonly relaySnapshotsMax: 16
  }
  readonly publication: {
    readonly requested: boolean
    readonly status: 'not-requested' | 'refused' | 'acknowledged' | 'partial' | 'failed'
    readonly reason: string | null
    readonly eventId: string | null
    readonly plaintextBytes: number | null
    readonly acknowledgedRelayCount: number
    readonly bestEffort: true
    readonly remainingReadPublishRace: boolean
  }
}

export type DaemonWatchCommand =
  | { method: 'market.watch'; params: { conditionIds: string[] } | { liked: true } }
  | { method: 'wallet.watch'; params?: undefined }
  | { method: 'wallet.request.watch'; params: { requestId: string } }

export interface DaemonWatchEvent<T = unknown> {
  type: 'event'
  event: string
  sourceRevision?: string | number
  data: T
}

export type DaemonWatchFrame<T = unknown> =
  | DaemonWatchEvent<T>
  | { type: 'complete' }
  | {
      type: 'error'
      code: 'watch-unavailable' | 'watch-failed' | 'watch-numeric-market'
      error: string
    }

export function isDaemonWatchCommand(value: unknown): value is DaemonWatchCommand {
  if (value === null || typeof value !== 'object') return false
  const method = (value as { method?: unknown }).method
  return method === 'market.watch' || method === 'wallet.watch' || method === 'wallet.request.watch'
}

export function validateDaemonWatchCommand(value: unknown): DaemonWatchCommand {
  if (!isDaemonWatchCommand(value)) throw new Error('invalid daemon watch command')
  switch (value.method) {
    case 'wallet.request.watch':
      if (
        value.params === undefined ||
        value.params === null ||
        typeof value.params !== 'object' ||
        Array.isArray(value.params) ||
        Object.keys(value.params).length !== 1 ||
        typeof value.params.requestId !== 'string' ||
        value.params.requestId.length === 0 ||
        new TextEncoder().encode(value.params.requestId).byteLength > 256
      )
        throw new Error('invalid daemon watch command')
      return { method: value.method, params: { requestId: value.params.requestId } }
    case 'wallet.watch':
      if (value.params !== undefined) throw new Error('invalid daemon watch command')
      return { method: value.method }
    case 'market.watch': {
      const params = value.params
      if (
        !params ||
        typeof params !== 'object' ||
        Array.isArray(params) ||
        Object.keys(params).length !== 1
      )
        throw new Error('invalid daemon watch command')
      if ('liked' in params) {
        if (params.liked !== true) throw new Error('invalid daemon watch command')
        return { method: value.method, params: { liked: true } }
      }
      const ids = 'conditionIds' in params ? params.conditionIds : undefined
      if (
        !Array.isArray(ids) ||
        ids.length < 1 ||
        ids.length > DAEMON_MARKET_WATCH_CONDITIONS_MAX ||
        ids.some((id) => typeof id !== 'string' || !/^[0-9a-f]{64}$/.test(id)) ||
        new Set(ids).size !== ids.length
      )
        throw new Error('invalid daemon watch command')
      return { method: value.method, params: { conditionIds: [...ids] } }
    }
  }
}

export function decodeDaemonWatchFrame(value: unknown): DaemonWatchFrame {
  if (value === null || typeof value !== 'object') throw new Error('invalid daemon watch frame')
  const frame = value as Record<string, unknown>
  switch (frame.type) {
    case 'complete':
      return { type: 'complete' }
    case 'error':
      if (typeof frame.error !== 'string') break
      switch (frame.code) {
        case 'watch-unavailable':
          return { type: 'error', code: frame.code, error: 'daemon watch is unavailable' }
        case 'watch-failed':
          return { type: 'error', code: frame.code, error: 'daemon watch failed' }
        case 'watch-numeric-market':
          return { type: 'error', code: frame.code, error: NUMERIC_MARKET_NO_WATCH_MESSAGE }
      }
      break
    case 'event':
      if (
        typeof frame.event !== 'string' ||
        frame.event.length === 0 ||
        !Object.hasOwn(frame, 'data') ||
        (frame.sourceRevision !== undefined &&
          typeof frame.sourceRevision !== 'string' &&
          !(typeof frame.sourceRevision === 'number' && Number.isSafeInteger(frame.sourceRevision)))
      )
        break
      return {
        type: 'event',
        event: frame.event,
        data: frame.data,
        ...(frame.sourceRevision === undefined
          ? {}
          : { sourceRevision: frame.sourceRevision as string | number }),
      }
  }
  throw new Error('invalid daemon watch frame')
}

export type DaemonCommand =
  | { method: 'health'; params?: undefined }
  | { method: 'daemon.status'; params?: undefined }
  | { method: 'market.create'; params: MarketCreateParams }
  | {
      method: 'market.create-numeric'
      params: NumericMarketCreationInput & {
        step: 'mint' | 'engine'
        maxWalletDebitMsat: number
      }
    }
  | { method: 'market.create-native'; params: MarketCreateNativeParams }
  | { method: 'market.creation-resume'; params: MarketCreationResumeParams }
  | { method: 'market.creation-status'; params: { creationId: string } }
  | { method: 'market.creation-quote'; params: { outcomes: string[] } }
  | { method: 'market.close'; params: MarketCloseParams }
  | {
      method: 'market.oracle-backup-list'
      params: {
        relay?: string
        cursor?: import('@bitcaster-market/client-sdk').OracleBackupScanCursor
      }
    }
  | { method: 'market.oracle-backup-restore'; params: { eventId: string; relay: string } }
  | {
      method: 'market.oracle-backup-status'
      params: { conditionId?: string; cursor?: string; limit?: number }
    }
  | { method: 'market.oracle-backup-retry'; params: { conditionId: string } }
  | { method: 'market.announcement-republish'; params: { conditionId: string } }
  | {
      method: 'market.attest'
      params: { conditionId: string; outcome: string; explanation?: string }
    }
  | {
      method: 'market.attestation-retry'
      params: { conditionId: string; republish?: boolean }
    }
  | { method: 'market.resolution-status'; params: { conditionId: string } }
  | { method: 'markets.query'; params: QueryMarketsParams }
  | { method: 'markets.show'; params: { conditionId: string } }
  | { method: 'numeric.market'; params: { conditionId: string } }
  | { method: 'numeric.collect'; params: { conditionId: string; page: number } }
  | { method: 'funder-shares.list'; params?: undefined }
  | { method: 'funder-shares.cash-out'; params: { conditionId: string } }
  | { method: 'market.funding.quote'; params: { conditionId: string; requestedAmountMsat: number } }
  | { method: 'market.funding.head'; params: { conditionId: string } }
  | { method: 'market.fund'; params: MarketFundParams }
  | { method: 'score.show'; params?: undefined }
  | { method: 'score.history'; params?: undefined }
  | { method: 'score.quote'; params: { deliveryId: string; scorePoints: number } }
  | { method: 'score.buy'; params: { consent: ScorePurchaseConsent } }
  | { method: 'score.status'; params: { consent: ScorePurchaseConsent } }
  | { method: 'wallet.balance'; params?: undefined }
  | { method: 'wallet.positions'; params?: { offline: boolean } }
  | {
      method: 'wallet.portfolio'
      params?: Pick<AssetMonitoringPortfolioQuery, 'timeframe' | 'pageSize'>
    }
  | {
      method: 'wallet.assets'
      params?: Pick<AssetMonitoringAssetsQuery, 'cursor' | 'pageSize'>
    }
  | {
      method: 'wallet.onchain.quote'
      params: { address: string; amountSat: number; feeIndex?: number; quoteId?: string }
    }
  | { method: 'wallet.pay.quote'; params: { invoice: string } }
  | { method: 'wallet.pay.execute'; params: { consent: WalletPaymentQuote } }
  | { method: 'wallet.pay.status'; params: { operationId: string } }
  | { method: 'wallet.receive'; params: WalletReceiveParams }
  | { method: 'wallet.request.create'; params?: { requestId?: string } }
  | { method: 'wallet.request.status'; params: { requestId: string } }
  | { method: 'wallet.request.recover'; params: { requestId: string } }
  | { method: 'wallet.request.list'; params?: { cursor?: string | null; pageSize?: number } }
  | {
      method: 'wallet.send'
      params: { amountMsat: number; mintUrl?: string; operationId?: string }
    }
  | { method: 'wallet.onchain.deposit'; params: { amountSat: number } }
  | { method: 'wallet.onchain.show'; params: { quoteRecordId: string } }
  | { method: 'wallet.onchain.recover'; params: { quoteId: string; counterStart?: number } }
  | { method: 'wallet.invoice.create'; params: { amountMsat: number } }
  | { method: 'wallet.invoice.show'; params: { quoteRecordId: string } }
  | { method: 'wallet.invoice.hide'; params: { quoteRecordId: string } }
  | {
      method: 'wallet.invoice.replace'
      params: { quoteRecordId: string; amountMsat: number }
    }
  | { method: 'wallet.reclaim'; params: { transferId: string; feeMsat?: number } }
  | { method: 'wallet.splitCompleteSet'; params: WalletSplitCompleteSetParams }
  | { method: 'wallet.consolidateAll'; params: Pick<WalletConsolidateMarketParams, 'type'> }
  | { method: 'wallet.consolidateAllPreview'; params: Pick<WalletConsolidateMarketParams, 'type'> }
  | { method: 'wallet.consolidateMarket'; params: WalletConsolidateMarketParams }
  | { method: 'wallet.consolidatePreview'; params: WalletConsolidateMarketParams }
  | { method: 'wallet.retireCondition'; params: WalletRetireConditionParams }
  | { method: 'wallet.claimPosition'; params: WalletClaimPositionParams }
  | { method: 'wallet.removePreview'; params: WalletClaimPositionParams }
  | { method: 'wallet.removePosition'; params: { preview: WalletRemovePreview; acknowledge: true } }
  | { method: 'wallet.operations'; params?: { kind?: string; state?: string } }
  | { method: 'wallet.activity'; params?: WalletActivityParams }
  | { method: 'wallet.activity-sync'; params?: WalletActivitySyncParams }
  | { method: 'wallet.recover'; params?: undefined }
  | { method: 'wallet.backup.status'; params?: undefined }
  | { method: 'order.roll'; params: { marketId: string; shares?: number; confirm?: unknown } }
  | { method: 'order.rolls'; params?: undefined }
  | { method: 'order.submit'; params: SubmitOrderParams }
  | { method: 'order.fee-preview'; params: OrderDraftParams }
  | { method: 'order.status'; params: { marketId: string; orderId: string } }
  | { method: 'order.settlement-failure'; params: { marketId: string; orderId: string } }
  | { method: 'order.list'; params?: { marketId?: string; status?: string } }
  | { method: 'order.cancel'; params: { marketId: string; orderId: string } }
  | { method: 'order.recovery'; params?: undefined }
  | { method: 'order.retry'; params: { operationId: string } }
  | { method: 'order.book'; params: { marketId: string } }

export interface FunderSharesResult {
  /** Null in a failed response, when the engine gave no valid list. */
  shares: Awaited<ReturnType<BitcasterEngineClient['getOwnFunderShares']>>['shares'] | null
  unfinished: { conditionId: string; amountMsat: number; mintUrl: string }[]
}

export interface FunderSharePaymentResult {
  conditionId: string
  amountMsat: number
  /** `not-payable`: the engine lists no payable amount, and this wallet has no plan. */
  state: FunderShareCashOutResult | 'not-payable'
}

export interface OrderDraftParams {
  marketId: string
  outcomeId: string
  tokenSide?: 'Outcome' | 'Complement'
  side: 'Buy' | 'Sell'
  price?: number
  maxQuotePaymentSubunits?: number | null
  minQuotePaymentSubunits?: number | null
  amountSubunits: number
  minimumFillAmountSubunits?: number
  consolidateProofs?: boolean
  timeInForce: 'FOK'
  expiresAt?: string | null
}

export interface WalletClaimPositionParams {
  conditionId: string
  outcomeCollection: string
}

export interface WalletRemovePreview extends WalletClaimPositionParams {
  version: 1
  scopeId: string
  mintUrl: string
  targets: Array<{
    proofId: string
    keysetId: string
    amountSubunits: number
    proofSnapshot: string
    operationId: string
    operationSnapshot: string
    canonicalSnapshot: string | null
  }>
  batchDigest: string
  moreProofsRemain: boolean
}

export interface WalletClaimPositionResult extends WalletClaimPositionParams {
  legs: Array<{
    operationId: string
    keysetId: string
    state: 'completed' | 'losing' | 'pending'
    payoutAmountSubunits: number
    oracleEvidence?: import('@bitcaster-market/client-sdk/conditionOracleEvidence').ConditionOracleEvidenceSummary
  }>
  /** The amount of the pages that pay nothing after the input fee. Their proofs stay. */
  retainedAmountSubunits?: number
}

export interface ProtectedOrderConsentRequest {
  marketId: string
  outcomeId: string
  tokenSide: 'Outcome' | 'Complement'
  side: 'Buy' | 'Sell'
  price: number
  maxQuotePaymentSubunits: number | null
  minQuotePaymentSubunits: number | null
  amountSubunits: number
  minimumFillAmountSubunits: number
  consolidateProofs: boolean
  timeInForce: 'FOK'
}

export interface OrderFeeConsent {
  purchaseScore?: number
  request: ProtectedOrderConsentRequest
  feeFacts: CtfRangeOrderFeeFacts
}

export interface SubmitOrderParams extends OrderDraftParams {
  feeConsent: OrderFeeConsent
  comment?: { content: string; marketUrl: string }
  /**
   * Post the comment as a super chat note on Nostr, only with `comment`. The
   * daemon sends a plain comment when the server policy is off or the note is
   * not possible, and the result states why.
   */
  nostrNote?: { language: TradeNoteLanguage }
}

export interface QueryMarketsParams {
  numeric?: EngineQueryMarketsParams['numeric']
  state?: EngineQueryMarketsParams['state']
  sort?: EngineQueryMarketsParams['sort']
  tag?: EngineQueryMarketsParams['tag']
  creator?: string
  ids?: string[]
  search?: string
  limit?: number
  cursor?: string
}

export interface MarketCreateParams {
  conditionId: string
  title: string
  description: string
  outcomes: string[]
  tags?: string[]
  /** Local file path on the daemon host. */
  thumbnailPath?: string
}

export interface MarketCreateNativeParams {
  creationId: string
  eventId: string
  market: MarketCreationInput
  relayUrls: string[]
  /** Local file path on the daemon host. */
  thumbnailPath?: string
  /** Maximum wallet debit for a nonzero registration fee. */
  maxWalletDebitMsat?: number
}

export interface MarketCreationResumeParams {
  creationId: string
  /** Maximum wallet debit for a nonzero registration fee. */
  maxWalletDebitMsat?: number
  /** Retry with the exact same thumbnail bytes that the creation first used. */
  thumbnailPath?: string
}

export interface MarketCloseParams {
  conditionId: string
  /** Signed kind-89 DLC oracle attestation event JSON. */
  attestationEvent: OracleNostrEvent
}

export interface MarketFundParams {
  conditionId: string
  attempt: MarketFundingDeliveryAttempt
  /** Required only when a new begin reaches wallet preparation. */
  maxWalletDebitMsat?: number
}

export interface ScorePurchaseRequest {
  deliveryId: string
  scorePoints: number
  amountMsat: number
  purchasedTotalEpoch: number
  engineBaseUrl: string
  accountSubject: string
  walletId: string
  mintUrl: string
}

export interface ScorePurchaseCost {
  amountMsat: number
  sendPreparationFeeMsat: number
  totalWalletDebitMsat: number
}

export interface ScorePurchaseConsent {
  request: ScorePurchaseRequest
  cost: ScorePurchaseCost
}

export interface WalletReceiveParams {
  token: string
  conditionId?: string
  outcomeSetId?: string
}

export interface WalletSplitCompleteSetParams {
  conditionId: string
  amountMsat: number
  mintUrl?: string
  operationId?: string
}

export interface WalletConsolidateMarketParams {
  marketId: string
  // CLI strategy names: merge→t1, sweep→t2, reclaim→t3
  type: 't1' | 't2' | 't3'
}

export interface WalletRetireConditionParams {
  conditionId: string
  acknowledge: boolean
}

export interface WalletRetireConditionResult {
  conditionId: string
  state: 'preview' | 'retired'
  action: 'redeem-winning-and-retain-losing'
  proofCount: number
  redeemableProofCount: number
  retainedProofCount: number
  grossAmountSubunits: number
  retainedAmountSubunits: number
  estimatedInputFeeSubunits: number
  netAmountSubunits: number
}

export interface WalletConsolidationProofSummary {
  id: string
  amount: number
  label: string
  keysetId: string
}

export interface WalletConsolidationResult {
  marketId: string
  conditionId: string
  type: 't1' | 't2' | 't3'
  status: 'consolidated' | 'skipped'
  reason?: string
  convertFeeMsat: number
  collateralReturnedMsat: number
  spentInputs: WalletConsolidationProofSummary[]
  outputs: WalletConsolidationProofSummary[]
}

export type WalletBulkConsolidationResult = Array<{
  marketId: string
  response: DaemonResponse<WalletConsolidationResult | { status: 'planned' }>
}>

export interface DaemonResponse<T = unknown> {
  ok: boolean
  result?: T
  error?: string
  code?: string
  /** The coded mint refusal that ended an order attempt. */
  mintError?: { code: number; detail: string }
  /** The keys of the settings that differ, for `daemon-settings-mismatch`. It holds no value. */
  settings?: string[]
  clientOrderId?: string
  operationId?: string
  orderId?: string
  /** Warnings about the held funds of the profile. A response with no warning omits it. */
  warnings?: DaemonWarning[]
}

/** The warning code of a held conditional keyset whose final expiry is near. */
export const CONDITIONAL_KEYSET_FINAL_EXPIRY_WARNING_CODE = 'conditional-keyset-final-expiry-soon'

/**
 * A held conditional keyset reaches its NUT-02 `final_expiry` in less than
 * 7 days, or is past it. After that time the mint does not have to honor its
 * proofs. The warning holds no amount and no proof secret.
 */
export interface ConditionalKeysetFinalExpiryWarning {
  code: typeof CONDITIONAL_KEYSET_FINAL_EXPIRY_WARNING_CODE
  conditionId: string
  keysetId: string
  /** The `final_expiry` of the keyset as an ISO 8601 UTC time. */
  finalExpiryAt: string
}

export type DaemonWarning = ConditionalKeysetFinalExpiryWarning

export interface DaemonHealth {
  status: 'ok'
  service: 'bitcaster-daemon'
  sdk: '@bitcaster-market/client-sdk'
  state: 'ready' | 'order-hub-start-failed' | 'custody-recovery-pending' | 'missing-profile'
}

/** Recovery only reads the order. It never sends the order again. */
export const ORDER_SUBMISSION_UNCERTAIN_MESSAGE =
  'Order submission is uncertain; recovery reads the order and never sends it again. It appears in `order list` once found'
export const ORDER_SUBMISSION_UNCERTAIN_CODE = 'order-submission-unconfirmed'
/** Preparation stops before the order request, so no order exists. */
export const ORDER_PREPARATION_UNCERTAIN_MESSAGE =
  'Order preparation did not finish; no order was sent. Recovery returns the reserved funds'
export const ORDER_PREPARATION_UNCERTAIN_CODE = 'order-preparation-incomplete'
/** The answer of `order.book`. The CLI gives the same answer when it reads the engine. */
export const numericMarketNoBook = () => ({
  ok: false as const,
  code: 'numeric-market-no-book',
  error: 'A numeric market has no order book. Use `order preview` to see its price.',
})
export const NUMERIC_MARKET_NO_WATCH_MESSAGE =
  'A numeric market has no market watch. Use `order preview` to see its price.'

/** Mutating submission stream. Never reconnect or replay this RPC automatically. */
export const DAEMON_ORDER_SUBMISSION_MEDIA_TYPE =
  'application/vnd.bitcaster.order-submission+ndjson'
export const DAEMON_ORDER_SUBMISSION_FRAME_BYTES_MAX = 1024 * 1024 + 4096
export type OrderSubmissionFrame =
  | { type: 'quotes-refreshing'; attempt: number; remainingMs: number }
  | { type: 'result'; response: DaemonResponse }

export function decodeOrderSubmissionFrame(value: unknown): OrderSubmissionFrame {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Invalid submission frame')
  const frame = value as Record<string, unknown>
  if (
    frame.type === 'quotes-refreshing' &&
    Object.keys(frame).length === 3 &&
    Number.isSafeInteger(frame.attempt) &&
    (frame.attempt as number) >= 1 &&
    (frame.attempt as number) <= 29 &&
    Number.isSafeInteger(frame.remainingMs) &&
    (frame.remainingMs as number) >= 0 &&
    (frame.remainingMs as number) <= 60000
  )
    return frame as unknown as OrderSubmissionFrame
  if (
    frame.type === 'result' &&
    Object.keys(frame).length === 2 &&
    typeof frame.response === 'object' &&
    frame.response !== null &&
    !Array.isArray(frame.response) &&
    typeof (frame.response as Record<string, unknown>).ok === 'boolean'
  )
    return frame as unknown as OrderSubmissionFrame
  throw new Error('Invalid submission frame')
}
