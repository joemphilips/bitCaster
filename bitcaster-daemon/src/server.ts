import type { DatabaseSync } from 'node:sqlite'
import {
  RollError,
  previewRoll,
  readRolls,
  runRoll,
  type Roll,
  type RollAdapter,
} from '@bitcaster-market/client-sdk/numericRoll'
import { isNumericPage, readNumericMarketEntry } from '@bitcaster-market/client-sdk/numericMarket'
import { NUMERIC_MARKET_DIVISIBILITY } from '@bitcaster-market/client-sdk/marketUnits'
import type { TradeTicket } from '@bitcaster-market/client-sdk/tradeTicket'
import { rollStore } from './numericRollSqlite.ts'
import { serveOrderSubmission } from './orderSubmissionTransport.ts'
import { mintKnowsCondition, readMintCtfCondition } from './mintCtfCondition.ts'
import { DAEMON_ORDER_SUBMISSION_MEDIA_TYPE } from './protocol.ts'
import type {
  SubmitOrderOptions,
  OrderQuotesRefreshingProgress,
} from '@bitcaster-market/client-sdk/engineClient'
import { syncNativeActivity, type NativeActivitySyncOptions } from './nativeActivitySync.ts'
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { randomUUID } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { measureOrderPhase, type OrderTimelineObserver } from './orderTimeline.ts'
import { createConnection } from 'node:net'
import { chmod, unlink } from 'node:fs/promises'
import { readMarketThumbnailFile } from '@bitcaster-market/client-sdk/marketThumbnailFile'
import { createAuthenticatedBitcasterEngineClient } from './engineClient.ts'
import { activeNativeConfig } from './nativeConfig.ts'
import {
  DAEMON_SETTINGS_MISMATCH_CODE,
  NATIVE_SETTING_DIGEST_HEADER,
  differingNativeSettings,
  nativeSettingName,
  type NativeSettingKey,
} from './nativeConfigLayers.ts'
import { dispatchNativeMarketCreation } from './nativeMarketCreationRpc.ts'
import {
  dispatchNativeOracleAccess,
  type NativeOracleAccessRpcPorts,
} from './nativeOracleBackupRpc.ts'
import { publishNativeOracleBackup } from './nativeOracleBackup.ts'
import { publishNativeOracleBackupEvent } from './nativeOracleBackupRelay.ts'
import {
  createNativeOracleCreationStore,
  nativeOracleDestinations,
} from './nativeOracleCreationStore.ts'
import { createNativeOracleHelperAdapter, type NativeOracleHelper } from './nativeOracleHelper.ts'
import {
  publishNativeMarketOutcome,
  retryNativeMarketPublication,
  nativeOraclePublicationRpcResult,
  type NativeOraclePublicationPorts,
} from './nativeOraclePublicationCoordinator.ts'
import { publishNativeOracleEvent } from './nativeOraclePublication.ts'
import { MintConditionAttestationRefusedError } from '@bitcaster-market/client-sdk/conditionResolution'
import { canonicalProofOperationMintIdentity } from '@bitcaster-market/client-sdk/ctfRedeem'
import { Mint, type Proof } from '@cashu/cashu-ts'
import { cashOutFunderShare } from '@bitcaster-market/client-sdk/funderShareCashOut'
import {
  createNativeFunderShareStore,
  funderShareMint,
  numericPages,
  unfinishedFunderShares,
} from './nativeFunderShareStore.ts'
import { withDurableCustodyFencedRead } from './durableCustodyUnitOfWork.ts'
import { sumProofs } from '@bitcaster-market/client-sdk/proofSelection'
import {
  classifyHeldPosition,
  type HeldPositionMarketFacts,
} from '@bitcaster-market/client-sdk/heldPositionStatus'
import { SpentTokenError } from './durableWalletReceiveCoordinator.ts'
import { boundedMintAnswer } from './mintErrorText.ts'
import {
  BitcasterEngineClient,
  classifyOrderSubmissionFailure,
  OrderQuoteRefreshWaitStopped,
  type OrderBookSnapshot,
  type OrderLookupResponse,
  type OrderSettlementFailureResponse,
  type OrderStatusResponse,
  type ParticipationScoreHistoryResponse,
  type ParticipationScoreResponse,
  type QueryMarketsParams,
  type QueryMarketsResponse,
  type CreateSettlementCapabilityRequest,
  type AcknowledgeSettlementCapabilityResultRequest,
  type SettlementCapabilityAdmissionPolicyResponse,
  type SettlementCapabilityResponse,
  type SettlementCapabilityResultResponse,
  type SubmitOrderComment,
  type SubmitOrderRequest,
  type SubmitOrderResponse,
} from '@bitcaster-market/client-sdk/engineClient'
import type {
  DurableRecipientDeliveryStatus,
  DurableRecipientDeliverySubmission,
} from '@bitcaster-market/client-sdk/durableRecipientDelivery'
import {
  type AssetMonitoringAssetsQuery,
  type AssetMonitoringAssetsResponse,
  type AssetMonitoringPortfolioQuery,
  type AssetMonitoringPortfolioResponse,
  decodeAssetMonitoringAssetsQuery,
  decodeAssetMonitoringPortfolioQuery,
  createMarketViaEngine,
  conditionIdFromMarketId,
  isKind89NostrEvent,
  marketCatalogueIdBatches,
  NUT20_QUOTE_KEY_COUNTER_MAX,
  parseMarketOutcomes,
  requireNumericMarketRegistration,
  requireNewFundingAmount,
  parseOutcomeSetId,
  validateMarketCreateEngineUrl,
  type CreateMarketOutcome,
} from '@bitcaster-market/client-sdk'
import {
  isWalletPaymentOperationId,
  isWalletPaymentQuote,
} from '@bitcaster-market/client-sdk/walletPaymentQuote'
import {
  planParticipationScoreTopUp,
  ParticipationScoreConsentChangedError,
  type ParticipationScoreTopUpPlan,
} from '@bitcaster-market/client-sdk/participationScore'
import {
  validateOrderIntent,
  validateOrderRoutingIdentity,
} from '@bitcaster-market/client-sdk/orderValidation'
import { checkOrderSettlementSupport } from '@bitcaster-market/client-sdk/settlementSupport'
import {
  buildNumericTradeTicket,
  buildProtectedTradeTicket,
  decodeOrderQuotePaymentBounds,
} from '@bitcaster-market/client-sdk/tradeTicket'
import {
  decodeCtfRangeOrderFeeFacts,
  type CtfRangeOrderFeeFacts,
} from '@bitcaster-market/client-sdk/ctfRangeOrderFeeComposition'
import { createTradeCommentTemplate } from '@bitcaster-market/client-sdk/tradeComment'
import {
  isTradeNoteLanguage,
  planTradeNote,
  type TradeNoteLanguage,
  type TradeNotePlan,
  type TradeNotePolicyResponse,
  type TradeNoteSkipReason,
} from '@bitcaster-market/client-sdk/tradeNote'
import {
  isNumericMarketRoute,
  isNumericRegistration,
} from '@bitcaster-market/client-sdk/ctfNumericCondition'
import {
  discoveryLimitPrice,
  type PreviewFokOrderRequest,
  type PreviewFokOrderResponse,
  type PreviewFokOrderCapacityRequest,
  type PreviewFokOrderCapacityResponse,
} from '@bitcaster-market/client-sdk/fokOrderPreview'
import {
  CTF_CONSOLIDATION_PAGE_INPUT_LIMIT,
  planCtfConsolidationAmounts,
  selectCtfConsolidationPage,
  type CtfConsolidationStrategy,
} from '@bitcaster-market/client-sdk/ctfConsolidation'
import {
  normalizeMarketBaseAsset,
  normalizeMarketDivisibility,
  parseSatsToMsat,
  parseMarketDivisibility,
  type MarketBaseAsset,
} from '@bitcaster-market/client-sdk/marketUnits'
import { signNativeTradeComment, signNativeTradeNote } from './nostrAuth.ts'
import { CompleteSetSplitRefusedError, splitWalletCompleteSet } from './completeSetConversion.ts'
import { composeStartupCustodyRecovery, outgoingCashuRecoveryStatus } from './startupRecovery.ts'
import type { ManualCustodyRecoveryStatus } from './startupRecovery.ts'
import { OnchainDepositError, type NativeLightningOps } from './nativeLightningOps.ts'
import type { DaemonRecoveryIndexStatus } from './daemonRecoveryIndex.ts'
import {
  NativeMintPaymentAmountError,
  nativeMintPaymentAmountFailure,
  nativeMintPaymentLimitReachedFailure,
} from './nativeMintPaymentLimits.ts'
import type { NativePaymentRequestService } from './nativePaymentRequestService.ts'
import type {
  DaemonCommand,
  DaemonHealth,
  FunderSharesResult,
  FunderSharePaymentResult,
  DaemonResponse,
  DaemonWarning,
  OrderDraftParams,
  OrderFeeConsent,
  ProtectedOrderConsentRequest,
  ScorePurchaseConsent,
  SubmitOrderParams,
  WalletPaymentQuote,
} from './protocol.ts'
import { WithdrawalError, type NativeWalletPaymentOps } from './nativeWalletPaymentOps.ts'
import type { NativeWalletPaymentRecoveryScan } from './nativeWalletPaymentRecovery.ts'
import {
  isMissingDaemonProfileError,
  profileDir,
  readProfile,
  type DaemonProfile,
} from './profile.ts'
import { readDaemonConditionalKeysetExpiryWarnings } from './conditionalKeysetExpiryWarnings.ts'
import { bearerToken, readRpcToken, rpcSocketPath, tokenMatches } from './rpcAuth.ts'
import {
  readSecrets,
  readSelectedDaemonSigner,
  hasUnfinishedDaemonAccountWork,
  type DaemonSecrets,
} from './secrets.ts'
import {
  CustodyRepairRequiredError,
  ensureState,
  listProofOperations,
  readScopeId,
  listLocalOrders,
  readSpendableMarketProofsFenced,
  readSpendableWalletProofsFromDatabase,
  recordSubmittedOrder,
  recordOrderStatus,
  type CashuProofRecord,
} from './state.ts'
import {
  recoverPreparedWalletSends,
  recoverDurableWalletReceives,
  recoverDurableWalletProofImports,
  recoverDurableOutgoingCashuTransfers,
  reclaimDurableOutgoingCashuTransfer,
  deliverParticipationScoreCashu,
  ParticipationScoreRetryUnavailableError,
  quoteParticipationScoreCashu,
  readParticipationScoreDeliveryStatus,
  resumesParticipationScoreDeliveryCashu,
  deliverMarketFundingCashu,
  quoteMarketFundingCashu,
  readMarketFundingHeadCashu,
  receiveWalletToken,
  sendWalletToken,
  executeCtfConsolidationPlan,
  CtfConversionRefusedError,
  resolveCtfConsolidationInputFees,
  resolveCtfConsolidationOutputKeysets,
  resolveMintKeysByKeyset,
  type WalletOpsDependencies,
} from './walletOps.ts'
import { readDaemonAvailableRegularMsatBalance, readDaemonTokenHoldings } from './walletHoldings.ts'
import {
  InsufficientParticipationScoreBackingError,
  participationScoreToMsat,
  planDaemonParticipationScoreTopUp,
} from './participationScoreTopUp.ts'
import { readDaemonWalletBalance, readWalletBalanceFromDatabase } from './walletBalance.ts'
import { NativeActivitySqlite } from './nativeActivitySqlite.ts'
import { createDaemonStateSqliteSession } from './stateSqlite.ts'
import { validateWalletActivityParams, validateWalletActivitySyncParams } from './protocol.ts'
import { deriveDurableCustodyWalletId } from '@bitcaster-market/client-sdk/durableCustody'
import type { CustodyScopeFence } from './profileFencing.ts'
import {
  ConditionRetirementCustodyIncompleteError,
  ConditionRetirementResultUnavailableError,
  resumeDaemonConditionRetirements,
  retireDaemonConditionInventory,
} from './managedConditionRetirement.ts'
import { claimDaemonPosition, recoverDaemonPositionClaims } from './nativePositionClaim.ts'
import {
  CONDITION_RESOLUTION_READ_TIMEOUT_MS,
  SuppliedAttestationInvalidError,
  closeConditionWithAttestation,
  createDaemonConditionResolution,
  enumConditionResolution,
  daemonOracleRelayUrls,
  PositionClaimResultUnavailableError,
  type DaemonConditionResolution,
} from './nativeConditionResolution.ts'
import { previewDaemonPositionRemove, removeDaemonPosition } from './nativePositionRemove.ts'
import { streamDaemonWatch, type DaemonWatchProvider } from './watchTransport.ts'
import {
  SALE_FEE_SHORTFALL,
  loadEngineMarket,
  type DaemonCtfRangeOrderCoordinator,
} from './ctfRangeOrderCoordinator.ts'
import {
  CtfRangeOrderInsufficientFundsError,
  CtfRangeOrderReleasedError,
  CtfRangeSellPreparationPendingError,
  type DaemonCtfRangeRecoveryStatus,
} from './ctfRangeOrderRelease.ts'
import {
  NEW_WALLET_OPERATION_INPUT_LIMIT,
  WalletOperationTooLargeError,
} from '@bitcaster-market/client-sdk/walletOperationSize'
import { COMBINE_PROOFS, USE_SMALLER_AMOUNT } from './walletOperationAdvice.ts'
import { CtfRangeOrderOutputCheckError } from '@bitcaster-market/client-sdk/ctfRangeOrderOutputCheck'
import {
  DAEMON_WATCH_MEDIA_TYPE,
  DAEMON_WATCH_REQUEST_BYTES_MAX,
  numericMarketNoBook,
  ORDER_PREPARATION_UNCERTAIN_CODE,
  ORDER_PREPARATION_UNCERTAIN_MESSAGE,
  ORDER_SUBMISSION_UNCERTAIN_CODE,
  ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
  isDaemonWatchCommand,
  validateDaemonWatchCommand,
  type WalletConsolidationResult,
} from './protocol.ts'

export interface DaemonServerOptions {
  observeOrderTimeline?: OrderTimelineObserver
  nativePaymentRequests?: NativePaymentRequestService
  watch?: DaemonWatchProvider
  host?: string
  port?: number
  socketPath?: string
  trackOwnedOrder?: (marketId: string, orderId: string) => Promise<void>
  rollCoordinator?: DispatchDependencies['rollCoordinator']
  prepareSettlementCapability?: PrepareSettlementCapability
  previewSettlementCapabilityFees?: PreviewSettlementCapabilityFees
  triggerSettlementRecovery?: () => void
  readSettlementRecovery?: () => DaemonCtfRangeRecoveryStatus
  retrySettlementRecovery?: (operationId: string) => boolean
  triggerCustodyRecovery?: () => void
  getCustodyFence?: () => CustodyScopeFence
  isCustodyReady?: () => boolean
  orderHubStartFailed?: () => boolean
  markCustodyReady?: () => void
  onManualCustodyRecoveryStatus?: (status: ManualCustodyRecoveryStatus) => void
  onOutcomeProofsReceived?: (conditionId: string, outcomeSetId: string) => Promise<void>
  nativeLightningOps?: NativeLightningOps
  nativeWalletPaymentOps?: DispatchDependencies['nativeWalletPaymentOps']
  readRecoveryIndexStatus?: () => DaemonRecoveryIndexStatus
  /** The setting digests of the overrides that the starting CLI passed. Absent: no check. */
  launchSettingDigests?: string
}

export interface EngineClientLike {
  getNumericAllocation: BitcasterEngineClient['getNumericAllocation']
  returnNumericAllocation: BitcasterEngineClient['returnNumericAllocation']
  getOwnFunderShares?: BitcasterEngineClient['getOwnFunderShares']
  requestFunderSharePayment?: BitcasterEngineClient['requestFunderSharePayment']
  submitOrder(
    marketId: string,
    request: SubmitOrderRequest,
    options?: SubmitOrderOptions,
  ): Promise<SubmitOrderResponse>
  getOrderStatus(marketId: string, orderId: string): Promise<OrderStatusResponse | null>
  getOrderSettlementFailure?(
    marketId: string,
    orderId: string,
  ): Promise<OrderSettlementFailureResponse | null>
  cancelOrder(marketId: string, orderId: string): Promise<boolean>
  getOrderBook(marketId: string): Promise<OrderBookSnapshot>
  getAssetMonitoringAssets?(
    query: AssetMonitoringAssetsQuery,
  ): Promise<AssetMonitoringAssetsResponse>
  getPortfolio?(query: AssetMonitoringPortfolioQuery): Promise<AssetMonitoringPortfolioResponse>
  queryMarkets(params: QueryMarketsParams): Promise<QueryMarketsResponse>
  getParticipationScore(): Promise<ParticipationScoreResponse>
  getParticipationScoreHistory?(): Promise<ParticipationScoreHistoryResponse>
  getDurableRecipientDeliveryStatus?(
    deliveryId: string,
  ): Promise<DurableRecipientDeliveryStatus | null>
  submitDurableRecipientDelivery?(
    submission: DurableRecipientDeliverySubmission,
  ): Promise<DurableRecipientDeliveryStatus>
  getMarket?(conditionId: string): Promise<unknown | null>
  getMarketRegistration?: BitcasterEngineClient['getMarketRegistration']
  /** Read-only recovery lookup of an `order-requested` record. It never creates an order. */
  lookupOrderByClientOrderId?(
    conditionId: string,
    clientOrderId: string,
  ): Promise<OrderLookupResponse | null>
  getSettlementCapabilityAdmissionPolicy?(): Promise<SettlementCapabilityAdmissionPolicyResponse>
  getTradeNotePolicy?(): Promise<TradeNotePolicyResponse>
  getSettlementCapabilityResultByOperation?(
    operationId: string,
  ): Promise<SettlementCapabilityResultResponse | null>
  acknowledgeSettlementCapabilityResult?(
    resultId: string,
    request: AcknowledgeSettlementCapabilityResultRequest,
  ): Promise<SettlementCapabilityResultResponse | null>
  previewFokOrder?(request: PreviewFokOrderRequest): Promise<PreviewFokOrderResponse>
  previewNumericOrder?: BitcasterEngineClient['previewNumericOrder']
  previewFokOrderCapacity?(
    request: PreviewFokOrderCapacityRequest,
  ): Promise<PreviewFokOrderCapacityResponse>
}

export interface PrepareSettlementCapabilityInput {
  roll?: Roll
  clientOrderId: string
  marketId: string
  conditionId: string
  outcomeId: string
  tokenSide: 'Outcome' | 'Complement'
  side: 'Buy' | 'Sell'
  price: number
  maxQuotePaymentSubunits: number | null
  minQuotePaymentSubunits: number | null
  amountSubunits: number
  minimumFillAmountSubunits: number
  consolidateProofs: boolean
  baseAsset: 'sat'
  collateralUnit: 'msat'
  divisibility: number
  timeInForce: 'FOK'
  expiresAt: string | null
  mintUrl: string
  walletSeedHex: string
}

/**
 * A prepared one-step order request (ADR-037 amendment of 2026-11-13). The
 * journal holds `order-requested` before the caller sends `admission`.
 */
export interface PreparedOrderAdmission {
  /** Original locally prepared authorization expiry. Never renew on submission. */
  authorizationExpiresAtUnixSeconds: number
  operationId: string
  /** The exact capability request rebuilt from the durable snapshot. */
  admission: CreateSettlementCapabilityRequest
  /**
   * Check the capability of an accepted response against the local artifact and
   * record `order-submitted`. A foreign or absent capability throws and keeps
   * `order-requested` for recovery.
   */
  recordAccepted(response: SubmitOrderResponse): Promise<SettlementCapabilityResponse>
  /** Record `order-request-rejected` after a definitive refusal. */
  recordRejected(): Promise<void>
  consolidation: {
    operationIds: string[]
    feeSubunits: number
  }
}

export type BeforeCreateSettlementCapability = (requiredScore: number) => Promise<void>

export type PrepareSettlementCapability = (
  input: PrepareSettlementCapabilityInput,
  client: EngineClientLike,
  beforeCreateCapability?: BeforeCreateSettlementCapability,
  consentedFeeFacts?: CtfRangeOrderFeeFacts,
) => Promise<PreparedOrderAdmission>

export type PreviewSettlementCapabilityFees = (
  input: PrepareSettlementCapabilityInput,
  client: EngineClientLike,
) => Promise<{ fees: CtfRangeOrderFeeFacts; tariff?: number }>

type DaemonParticipationScorePreflightResult =
  | { kind: 'disabled' | 'sufficient'; score: ParticipationScoreResponse }
  | {
      kind: 'paid'
      score: ParticipationScoreResponse
      deliveryId: string
      deliveryState: 'credited'
      operationId: string
    }

export interface DispatchDependencies extends WalletOpsDependencies {
  orderSubmissionSignal?: AbortSignal
  onOrderQuotesRefreshing?: (progress: OrderQuotesRefreshingProgress) => void
  /** Transport seam for public mint registration during consolidation. */
  fetchConsolidationCondition?: typeof globalThis.fetch
  fetchPositionMarkets?: typeof globalThis.fetch
  nativeActivitySyncOptions?: NativeActivitySyncOptions
  nativeOracleAccessPorts?: NativeOracleAccessRpcPorts
  nativeOraclePublicationPorts?: NativeOraclePublicationPorts
  nativeOracleHelper?: NativeOracleHelper
  observeOrderTimeline?: OrderTimelineObserver
  nativePaymentRequests?: NativePaymentRequestService
  watch?: DaemonWatchProvider
  createEngineClient?: (options: { baseUrl: string; nostrSecretKeyHex: string }) => EngineClientLike
  /** Test seam for the engine-free condition result: the mint record, then the oracle relays. */
  conditionResolution?: DaemonConditionResolution
  /** Test seam for the native portfolio privacy setting. */
  isAssetMonitoringEnabled?: () => boolean
  /** Test seam for the three existing native funding operations. */
  marketFundingOps?: {
    quote: typeof quoteMarketFundingCashu
    head: typeof readMarketFundingHeadCashu
    deliver: typeof deliverMarketFundingCashu
  }
  participationScoreOps?: {
    quote: typeof quoteParticipationScoreCashu
    deliver: typeof deliverParticipationScoreCashu
  }
  nativeWalletPaymentOps?: Pick<
    NativeWalletPaymentOps,
    'quote' | 'quoteOnchain' | 'pay' | 'status'
  > & {
    recoverPage(): Promise<NativeWalletPaymentRecoveryScan>
  }
  rollCoordinator?: Pick<
    DaemonCtfRangeOrderCoordinator,
    'rollFees' | 'rollResult' | 'waitForRollOrder'
  >
  prepareSettlementCapability?: PrepareSettlementCapability
  previewSettlementCapabilityFees?: PreviewSettlementCapabilityFees
  trackOwnedOrder?: (marketId: string, orderId: string) => Promise<void>
  triggerSettlementRecovery?: () => void
  readSettlementRecovery?: () => DaemonCtfRangeRecoveryStatus
  retrySettlementRecovery?: (operationId: string) => boolean
  triggerCustodyRecovery?: () => void
  getCustodyFence?: () => CustodyScopeFence
  isCustodyReady?: () => boolean
  orderHubStartFailed?: () => boolean
  markCustodyReady?: () => void
  onManualCustodyRecoveryStatus?: (status: ManualCustodyRecoveryStatus) => void
  onOutcomeProofsReceived?: (conditionId: string, outcomeSetId: string) => Promise<void>
  nativeLightningOps?: NativeLightningOps
  waitForParticipationScoreDeliveryRetry?: (attempt: number, delayMs: number) => Promise<void>
  /** The recovery index writer of the running daemon. */
  readRecoveryIndexStatus?: () => DaemonRecoveryIndexStatus
  /** The setting digests of the overrides that the starting CLI passed at the start. */
  launchSettingDigests?: string
}

const PARTICIPATION_SCORE_DELIVERY_POLL_ATTEMPTS = 10
const PARTICIPATION_SCORE_DELIVERY_POLL_INTERVAL_MS = 8_000

export async function startDaemonServer(options: DaemonServerOptions = {}): Promise<Server> {
  const socketPath =
    options.socketPath ?? (options.host || options.port ? undefined : defaultRpcSocketPath())
  const host = options.host ?? '127.0.0.1'
  if (!socketPath && !isLoopbackBindHost(host)) {
    throw new Error(`bitcaster-daemon refuses to bind non-loopback host ${host}`)
  }
  // A running daemon cannot replace its profile authority. Validate and pin
  // the RPC token once at startup so concurrent WAL commits cannot turn
  // per-request immutable profile inspection into a process-level failure.
  const expectedToken = await readRpcToken()
  const server = createServer((req, res) => {
    void handleRequest(req, res, expectedToken, {
      observeOrderTimeline: options.observeOrderTimeline,
      watch: options.watch,
      nativePaymentRequests: options.nativePaymentRequests,
      trackOwnedOrder: options.trackOwnedOrder,
      rollCoordinator: options.rollCoordinator,
      prepareSettlementCapability: options.prepareSettlementCapability,
      previewSettlementCapabilityFees: options.previewSettlementCapabilityFees,
      triggerSettlementRecovery: options.triggerSettlementRecovery,
      readSettlementRecovery: options.readSettlementRecovery,
      retrySettlementRecovery: options.retrySettlementRecovery,
      triggerCustodyRecovery: options.triggerCustodyRecovery,
      getCustodyFence: options.getCustodyFence,
      isCustodyReady: options.isCustodyReady,
      orderHubStartFailed: options.orderHubStartFailed,
      markCustodyReady: options.markCustodyReady,
      onManualCustodyRecoveryStatus: options.onManualCustodyRecoveryStatus,
      onOutcomeProofsReceived: options.onOutcomeProofsReceived,
      nativeLightningOps: options.nativeLightningOps,
      nativeWalletPaymentOps: options.nativeWalletPaymentOps,
      readRecoveryIndexStatus: options.readRecoveryIndexStatus,
      launchSettingDigests: options.launchSettingDigests,
    })
  })
  if (socketPath) {
    await unlinkStaleSocket(socketPath)
    await new Promise<void>((resolve) => server.listen(socketPath, resolve))
    try {
      await chmod(socketPath, 0o600)
    } catch (error) {
      await new Promise<void>((resolve) => server.close(() => resolve()))
      await unlink(socketPath).catch(() => undefined)
      throw error
    }
    server.once('close', () => {
      void unlink(socketPath).catch(() => undefined)
    })
    process.stdout.write(`bitcaster-daemon listening on unix://${socketPath}\n`)
    return server
  }

  const port = options.port ?? 42871
  await new Promise<void>((resolve) => server.listen(port, host, resolve))
  const address = server.address()
  const boundPort = typeof address === 'object' && address ? address.port : port
  process.stdout.write(`bitcaster-daemon listening on http://${host}:${boundPort}\n`)
  return server
}

export async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  expectedToken: string | null,
  deps: DispatchDependencies = {},
): Promise<void> {
  if (!isLocalCaller(req.socket.remoteAddress)) {
    return writeJson(res, 403, { ok: false, error: 'forbidden' })
  }

  if (req.method !== 'POST' || req.url !== '/rpc') {
    return writeJson(res, 404, { ok: false, error: 'not found' })
  }

  // Authenticate before body consumption, not after an unbounded JSON decode.
  if (expectedToken && !tokenMatches(bearerToken(req.headers.authorization), expectedToken)) {
    return writeJson(res, 401, { ok: false, error: 'unauthorized' })
  }
  // A CLI checks its own settings, such as the trust of its engine URL. So
  // the daemon serves only a CLI with the environment and option settings
  // that started it. A client without the header has no such settings.
  if (deps.launchSettingDigests !== undefined) {
    const differing = differingNativeSettings(
      headerText(req.headers[NATIVE_SETTING_DIGEST_HEADER]) ?? '',
      deps.launchSettingDigests,
    )
    if (differing === null || differing.length > 0)
      return writeJson(res, 409, launchSettingsMismatch(differing))
  }
  const wantsSubmission = req.headers.accept === DAEMON_ORDER_SUBMISSION_MEDIA_TYPE
  const wantsWatch = req.headers.accept === DAEMON_WATCH_MEDIA_TYPE
  let command: DaemonCommand
  try {
    command = JSON.parse(
      await readBody(
        req,
        wantsWatch || wantsSubmission || !expectedToken
          ? DAEMON_WATCH_REQUEST_BYTES_MAX
          : undefined,
      ),
    ) as DaemonCommand
  } catch {
    return writeJson(res, 400, { ok: false, error: 'invalid JSON command' })
  }
  if (command === null || typeof command !== 'object' || typeof command.method !== 'string') {
    return writeJson(res, 400, { ok: false, error: 'invalid JSON command' })
  }

  if (!expectedToken && command.method !== 'health') {
    return writeJson(res, 401, { ok: false, error: 'daemon RPC token is not initialized' })
  }
  if (wantsSubmission && command.method !== 'order.submit')
    return writeJson(res, 400, { ok: false, error: 'Submission streaming requires order.submit' })
  if ((command.method === 'order.submit' || command.method === 'order.roll') && !wantsWatch) {
    return serveOrderSubmission(req, res, wantsSubmission, (signal, onWaiting) =>
      dispatch(command, {
        ...deps,
        orderSubmissionSignal: signal,
        onOrderQuotesRefreshing: onWaiting,
      }),
    )
  }
  if (isDaemonWatchCommand(command)) {
    if (!wantsWatch)
      return writeJson(res, 406, { ok: false, error: 'daemon watch requires NDJSON acceptance' })
    try {
      const selected = validateDaemonWatchCommand(command)
      const provider =
        selected.method === 'wallet.request.watch'
          ? deps.nativePaymentRequests === undefined
            ? undefined
            : (_command: unknown, signal: AbortSignal) =>
                deps.nativePaymentRequests!.watch(selected.params.requestId, signal)
          : deps.watch
      return await streamDaemonWatch(req, res, selected, provider)
    } catch {
      return writeJson(res, 400, { ok: false, error: 'invalid daemon watch command' })
    }
  }
  if (wantsWatch)
    return writeJson(res, 400, { ok: false, error: 'explicit daemon watch command required' })

  if (command.method === 'wallet.activity-sync') {
    const controller = new AbortController()
    const abort = () => controller.abort()
    const close = () => {
      if (!res.writableEnded) abort()
    }
    req.once('aborted', abort)
    res.once('close', close)
    if (req.aborted || res.destroyed) controller.abort()
    try {
      const response = await dispatch(command, {
        ...deps,
        nativeActivitySyncOptions: {
          ...deps.nativeActivitySyncOptions,
          signal:
            deps.nativeActivitySyncOptions?.signal === undefined
              ? controller.signal
              : AbortSignal.any([controller.signal, deps.nativeActivitySyncOptions.signal]),
        },
      })
      if (!controller.signal.aborted) return writeJson(res, 200, response)
      return
    } catch {
      if (!controller.signal.aborted)
        return writeJson(res, 500, {
          ok: false,
          code: 'wallet-activity-sync-failed',
          error:
            'Wallet Activity sync failed. Check the current signer, wallet, and relay selection.',
        })
      return
    } finally {
      req.off('aborted', abort)
      res.off('close', close)
    }
  }

  try {
    return writeJson(res, 200, await dispatch(command, deps))
  } catch (err) {
    return writeJson(res, 500, normalizeRpcError(err))
  }
}

/**
 * The operator log names the cause of a refused claim. A message can hold an
 * amount, an id, or mint text, so the log keeps it only when it is fixed text:
 * lowercase words and spaces, with no digit or symbol.
 */
function positionClaimRefusalCause(error: unknown): string {
  const name = error instanceof Error && /^[A-Za-z]{1,64}$/.test(error.name) ? error.name : 'Error'
  const reason =
    error instanceof Error && /^[a-z]+(?: [a-z]+){0,23}$/.test(error.message)
      ? error.message
      : 'unclassified'
  return `(${name}): ${reason}`
}

function normalizeRpcError(err: unknown): DaemonResponse {
  const repair = walletRefusalResponse(err)
  if (repair !== null) return repair
  const mintFailure = mintAnswerRpcError(err)
  if (mintFailure !== null) return mintFailure
  if (!(err instanceof Error)) {
    return { ok: false, error: String(err) }
  }

  const status = 'status' in err && typeof err.status === 'number' ? err.status : undefined
  const cause = 'cause' in err && err.cause instanceof Error ? err.cause.message : undefined
  const detail = [err.message, status ? `status=${status}` : null, cause].filter(Boolean).join('; ')
  return { ok: false, error: detail || err.message }
}

/** A wallet command that is refused before any effect, with its fixed code and text. */
function walletRefusalResponse(err: unknown, tooLargeAdvice?: string): DaemonResponse | null {
  if (err instanceof WalletOperationTooLargeError)
    return {
      ok: false,
      code: err.code,
      error: tooLargeAdvice === undefined ? err.message : `${err.message} ${tooLargeAdvice}`,
    }
  return err instanceof CustodyRepairRequiredError
    ? { ok: false, code: err.code, error: err.message }
    : null
}

/** An RPC error that holds a mint answer gets fixed text, or null without one. */
function mintAnswerRpcError(err: unknown): DaemonResponse | null {
  const answer = boundedMintAnswer(err)
  return answer === null ? null : { ok: false, ...answer }
}

function retirementPending(
  retirements: ReadonlyArray<{ readonly conditionId: string; readonly error: string | null }>,
): Array<{ operationId: string; error: string }> {
  return retirements
    .filter((entry) => entry.error !== null)
    .map((entry) => ({
      operationId: `condition-retirement:${entry.conditionId}`,
      error: entry.error!,
    }))
}

/**
 * A command that shows or uses the held funds carries the final expiry
 * warnings of the held conditional keysets. The daemon reads them before the
 * command, so a failed read stops the command before any effect. The read
 * can then not hide the result of an order submission. An unsupported public
 * order is refused first, before any local read.
 */
export async function dispatch(
  command: DaemonCommand,
  deps: DispatchDependencies = {},
): Promise<DaemonResponse> {
  const unsupportedPublicOrder = rejectUnsupportedPublicOrder(command)
  if (unsupportedPublicOrder !== null) return unsupportedPublicOrder
  const warnings = carriesHeldKeysetWarnings(command.method) ? await readHeldKeysetWarnings() : []
  const response = await dispatchCommand(command, deps).catch((error) => {
    if (!(error instanceof SpentTokenError)) throw error
    return { ...mintAnswerRpcError(error.cause), ok: false, error: error.message }
  })
  return warnings.length === 0 ? response : { ...response, warnings }
}

function carriesHeldKeysetWarnings(method: DaemonCommand['method']): boolean {
  return (
    method === 'health' ||
    method === 'daemon.status' ||
    method === 'wallet.balance' ||
    method === 'wallet.positions' ||
    method === 'wallet.portfolio' ||
    method === 'order.roll' ||
    method === 'order.rolls' ||
    method === 'order.submit'
  )
}

async function readHeldKeysetWarnings(): Promise<DaemonWarning[]> {
  try {
    return await readDaemonConditionalKeysetExpiryWarnings(profileDir(), Date.now())
  } catch (error) {
    // A daemon without a profile holds no keyset.
    if (await isMissingDaemonProfileError(error)) return []
    throw error
  }
}

async function dispatchCommand(
  command: DaemonCommand,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  if (deps.isCustodyReady?.() === false && requiresReadyCustody(command.method)) {
    return custodyRecoveryPending()
  }
  if (
    requiresApplicationSigner(command.method) &&
    (await readProfile()) !== null &&
    !(await readSelectedDaemonSigner()).enabled
  )
    return { ok: false, code: 'signer-disconnected', error: 'Application signer is disconnected.' }
  switch (command.method) {
    case 'wallet.request.create':
    case 'wallet.request.status':
    case 'wallet.request.list':
    case 'wallet.request.recover':
      return dispatchNativePaymentRequest(command, deps)
    case 'health':
      return {
        ok: true,
        result: {
          status: 'ok',
          service: 'bitcaster-daemon',
          sdk: '@bitcaster-market/client-sdk',
          state: (await readProfile())
            ? deps.isCustodyReady?.() === false
              ? 'custody-recovery-pending'
              : deps.orderHubStartFailed?.()
                ? 'order-hub-start-failed'
                : 'ready'
            : 'missing-profile',
        } satisfies DaemonHealth,
      }
    case 'daemon.status': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const state = await ensureState()
      return {
        ok: true,
        result: {
          profile,
          counts: {
            proofs: state.wallet.proofs.length,
            proofOperations: Object.keys(state.proofOperations).length,
            orders: Object.keys(state.orders).length,
          },
          wallet: await readDaemonWalletBalance(profileDir()),
        },
      }
    }
    case 'market.oracle-backup-list':
    case 'market.oracle-backup-restore':
    case 'market.oracle-backup-status':
    case 'market.oracle-backup-retry':
    case 'market.announcement-republish':
      return dispatchNativeOracleAccess(command, deps.nativeOracleAccessPorts)
    case 'market.create-numeric':
    case 'market.create-native':
    case 'market.creation-resume':
    case 'market.creation-status':
    case 'market.creation-quote':
      return dispatchNativeMarketCreation(command, deps)
    case 'market.create': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const engineUrlValidation = validateMarketCreateEngineUrl(profile.engineBaseUrl, true)
      if (!engineUrlValidation.ok) {
        return {
          ok: false,
          error: engineUrlValidation.error,
          code: engineUrlValidation.code,
        }
      }
      const client = createAuthenticatedBitcasterEngineClient({
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const thumbnailBytes = command.params.thumbnailPath
        ? await readMarketThumbnailFile(command.params.thumbnailPath)
        : undefined
      const response = await createMarketViaEngine(
        client,
        command.params.conditionId,
        {
          baseAsset: 'sat',
          title: command.params.title,
          description: command.params.description,
          outcomes: createMarketOutcomes(command.params.outcomes),
          ...(command.params.tags !== undefined ? { categoryTags: command.params.tags } : {}),
        },
        thumbnailBytes,
      )
      return { ok: true, result: response }
    }
    case 'market.resolution-status': {
      const profile = await readProfile()
      if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
      const saved = await createNativeOracleCreationStore(profileDir()).readAuthorityByConditionId(
        command.params.conditionId,
      )
      if (!saved)
        return { ok: false, error: 'This profile did not create the oracle announcement.' }
      return {
        ok: true,
        result: {
          conditionId: command.params.conditionId,
          chosenOutcome: saved.chosenOutcome,
          attestationPrepared: saved.attestation !== null,
          relayPublished: saved.relayPublished,
          // The native resolution saves the evidence of the mint record in `engineEvidence`.
          mintRecorded: saved.engineEvidence !== null,
          explanationPrepared: saved.explanationEventJson !== null,
          explanationDraftSaved: saved.explanationDraft !== null,
          explanationRelayPublished: saved.explanationRelayPublished,
          attestationEventId:
            saved.attestation === null
              ? null
              : JSON.parse(saved.attestation.attestationNostrEventJson).id,
          explanationEventId:
            saved.explanationEventJson === null ? null : JSON.parse(saved.explanationEventJson).id,
        },
      }
    }
    case 'market.attest':
    case 'market.attestation-retry': {
      try {
        if (command.method === 'market.attest' && 'republish' in command.params) throw new Error()
        if (
          command.method === 'market.attestation-retry' &&
          command.params.republish !== undefined &&
          typeof command.params.republish !== 'boolean'
        )
          throw new Error()
        const profile = await readProfile()
        if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
        const store =
          deps.nativeOraclePublicationPorts?.store ?? createNativeOracleCreationStore(profileDir())
        const creation = await store.readAuthorityByConditionId(command.params.conditionId)
        if (creation?.announcement == null)
          return { ok: false, error: 'Local oracle authority is unavailable.' }
        const destination = nativeOracleDestinations(creation)
        // The result goes to the mint of this profile, never to the engine. The mint of another
        // market cannot record it, so the daemon refuses before it signs.
        if (!sameMintUrl(destination.mintUrl, profile.mintUrl))
          return {
            ok: false,
            code: 'oracle-mint-mismatch',
            error: 'The market uses another mint than this profile. Select that mint, then retry.',
          }
        const mint = async () => {
          const secrets = await readSecrets()
          if (!secrets) throw new Error('daemon secrets are not initialized')
          return dispatchConditionResolution(profile, secrets, deps)
        }
        const ports: NativeOraclePublicationPorts = deps.nativeOraclePublicationPorts ?? {
          store,
          helper: deps.nativeOracleHelper ?? createNativeOracleHelperAdapter(),
          async readSigner() {
            const secrets = await readSecrets()
            if (!secrets) throw new Error('Native oracle signer is unavailable.')
            return {
              secretKeyHex:
                creation.kind === 'created'
                  ? (await store.readCreationSigner(creation.creationId)).secretKeyHex
                  : secrets.nostrSecretKeyHex,
              nonceSeedHex: secrets.nativeOracleNonceSeedHex,
            }
          },
          async publishRelay(eventJson) {
            const saved = await store.readAuthorityByConditionId(command.params.conditionId)
            if (saved?.announcement == null || saved.attestation === null) throw new Error()
            return publishNativeOracleEvent(destination.relayUrls, eventJson, undefined, {
              oraclePubkey: saved.creatorPublicKeyHex,
              announcementEventJson: saved.announcement.announcementNostrEventJson,
              attestationEventJson: saved.attestation.attestationNostrEventJson,
            })
          },
          readMintRecord: async (conditionId) => {
            const resolution = await mint()
            return enumConditionResolution(
              await resolution.read(conditionId, {
                signal: AbortSignal.timeout(CONDITION_RESOLUTION_READ_TIMEOUT_MS),
                readRelays: () => false,
              }),
            )
          },
          submitMintAttestation: async (conditionId, witness) =>
            (await mint()).submit(
              conditionId,
              witness,
              AbortSignal.timeout(CONDITION_RESOLUTION_READ_TIMEOUT_MS),
            ),
        }
        const options =
          command.method === 'market.attestation-retry' && command.params.republish === true
            ? { republishAttestation: true }
            : {}
        const result =
          command.method === 'market.attestation-retry'
            ? await retryNativeMarketPublication(ports, command.params.conditionId, options)
            : await publishNativeMarketOutcome(
                ports,
                command.params.conditionId,
                command.params.outcome,
                command.params.explanation,
                options,
              )
        if (result.record.relayPublished) {
          // Backup failure cannot undo the durable resolution. Status reconstructs pending work.
          try {
            await publishNativeOracleBackup(
              {
                store,
                helper: ports.helper,
                nowSeconds: () => Math.floor(Date.now() / 1000),
                publishRelay:
                  deps.nativeOracleAccessPorts?.publishBackup ?? publishNativeOracleBackupEvent,
              },
              command.params.conditionId,
            )
          } catch {
            /* The primary result remains successful. */
          }
        }
        return { ok: true, result: nativeOraclePublicationRpcResult(result) }
      } catch {
        return {
          ok: false,
          code: 'oracle-publication-incomplete',
          error:
            'Oracle publication did not complete. Check resolution-status and retry the exact saved operation.',
        }
      }
    }
    case 'market.close': {
      if ('republish' in command.params)
        return {
          ok: false,
          code: 'invalid-oracle-publication-options',
          error: 'Supplied wire attestations do not accept native publication options.',
        }
      const profile = await readProfile()
      if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
      const secrets = await readSecrets()
      if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
      if (!isKind89NostrEvent(command.params.attestationEvent)) {
        return { ok: false, error: 'attestationEvent must be a kind-89 Nostr event' }
      }
      const { createdAt, ...signed } = command.params.attestationEvent
      const conditionId = command.params.conditionId
      try {
        // The mint and the relays close the market. The engine is not contacted.
        const relayUrls = daemonOracleRelayUrls(
          () => activeNativeConfig().config.daemon.nostrRelays,
        )
        return {
          ok: true,
          result: await closeConditionWithAttestation({
            conditionId,
            eventJson: JSON.stringify({ ...signed, created_at: createdAt }),
            resolution: dispatchConditionResolution(profile, secrets, deps),
            publishRelay: async (eventJson) =>
              publishNativeOracleEvent(await relayUrls(conditionId), eventJson),
          }),
        }
      } catch (error) {
        if (error instanceof SuppliedAttestationInvalidError)
          return { ok: false, code: error.code, error: error.message }
        if (error instanceof MintConditionAttestationRefusedError)
          return { ok: false, code: 'oracle-attestation-refused', error: error.message }
        return {
          ok: false,
          code: 'oracle-attestation-incomplete',
          error: 'The mint did not record the attestation. Retry the same command.',
        }
      }
    }
    case 'wallet.balance': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      await ensureState()
      return {
        ok: true,
        result: await createDaemonStateSqliteSession(profileDir()).read((db) => {
          const asset = { kind: 'sats', baseAsset: 'sat', unit: 'msat' } as const
          const { proofs } = readSpendableWalletProofsFromDatabase(db, profile.mintUrl, asset)
          const spendableMsat = sumProofs(proofs.map((p) => p.proof))
          return { ...readWalletBalanceFromDatabase(db), spendableMsat }
        }),
      }
    }
    case 'wallet.backup.status':
      // The writer runs in the daemon process and reads no engine data here.
      return deps.readRecoveryIndexStatus === undefined
        ? {
            ok: false,
            code: 'recovery-index-unavailable',
            error: 'the recovery index writer is not running',
          }
        : { ok: true, result: deps.readRecoveryIndexStatus() }
    case 'wallet.positions': {
      const context = await readWalletMonitoringContext(deps)
      if (!context) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const positions = await walletPositions(
        context.localHoldings.outcomePositions,
        context.monitoringEnabled && !command.params?.offline
          ? context.profile.engineBaseUrl
          : undefined,
        deps,
      )
      return { ok: true, result: { positions } }
    }
    case 'wallet.portfolio':
      return dispatchWalletPortfolio(command.params, deps)
    case 'wallet.assets':
      return dispatchWalletAssets(command.params, deps)
    case 'wallet.onchain.quote':
    case 'wallet.pay.quote':
    case 'wallet.pay.execute':
    case 'wallet.pay.status':
      return dispatchNativeWalletPayment(command, deps)
    case 'wallet.onchain.deposit':
    case 'wallet.onchain.recover':
    case 'wallet.onchain.show':
    case 'wallet.invoice.create':
    case 'wallet.invoice.show':
    case 'wallet.invoice.hide':
    case 'wallet.invoice.replace':
      return dispatchNativeLightningInvoice(command, deps)
    case 'wallet.receive': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const received = await receiveWalletToken(
        command.params.token,
        profile,
        secrets,
        deps,
        command.params,
      ).finally(() => deps.triggerCustodyRecovery?.())
      if (received.asset.kind === 'Outcome') {
        await deps.onOutcomeProofsReceived?.(
          received.asset.conditionId,
          received.asset.outcomeSetId,
        )
      }
      return { ok: true, result: received }
    }
    case 'wallet.send': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      try {
        return {
          ok: true,
          result: await sendWalletToken(
            command.params.amountMsat,
            profile,
            secrets,
            deps,
            command.params.mintUrl,
            command.params.operationId,
          ),
        }
      } catch (error) {
        const repair = walletRefusalResponse(error, USE_SMALLER_AMOUNT)
        if (repair !== null) return repair
        throw error
      } finally {
        deps.triggerCustodyRecovery?.()
      }
    }
    case 'wallet.reclaim': {
      const profile = await readProfile()
      if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
      const secrets = await readSecrets()
      if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
      try {
        return {
          ok: true,
          result: await reclaimDurableOutgoingCashuTransfer(
            command.params.transferId,
            secrets,
            deps,
            command.params.feeMsat,
          ),
        }
      } finally {
        deps.triggerCustodyRecovery?.()
      }
    }
    case 'wallet.splitCompleteSet': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      try {
        return {
          ok: true,
          result: await splitWalletCompleteSet({
            mintUrl: command.params.mintUrl ?? profile.mintUrl,
            conditionId: command.params.conditionId,
            amountMsat: command.params.amountMsat,
            operationId:
              command.params.operationId ??
              `wallet-split-complete-set:${command.params.conditionId}:${Date.now()}`,
            secrets,
            deps,
          }),
        }
      } catch (error) {
        const repair = walletRefusalResponse(error)
        if (repair !== null) return repair
        if (error instanceof CompleteSetSplitRefusedError)
          return {
            ok: false,
            ...(error.code === null ? {} : { code: error.code }),
            error: error.message,
            ...(error.result === null ? {} : { result: error.result }),
          }
        throw error
      }
    }
    case 'wallet.consolidateAll':
    case 'wallet.consolidateAllPreview':
    case 'wallet.consolidatePreview':
    case 'wallet.consolidateMarket': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const preview =
        command.method === 'wallet.consolidatePreview' ||
        command.method === 'wallet.consolidateAllPreview'
      const secrets = preview ? null : await readSecrets()
      if (!preview && !secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const input = { preview, type: command.params.type, mintUrl: profile.mintUrl, secrets, deps }
      if (
        command.method === 'wallet.consolidateAll' ||
        command.method === 'wallet.consolidateAllPreview'
      ) {
        const { outcomePositions } = await readDaemonWalletBalance(profileDir())
        // A convert plans the whole condition. A mixed collection is not itself a market id.
        const markets = new Set<string>()
        const conditions = new Set<string>()
        for (const { mintUrl, conditionId, outcomeSetId } of outcomePositions) {
          if (mintUrl !== profile.mintUrl || (preview && conditions.has(conditionId))) continue
          const [outcome] = parseOutcomeSetId(outcomeSetId)
          if (!outcome) continue
          conditions.add(conditionId)
          markets.add(`${conditionId}-${outcome}`)
        }
        const result = []
        for (const marketId of [...markets].sort()) {
          const response =
            deps.isCustodyReady?.() === false
              ? custodyRecoveryPending()
              : await consolidateMarket({ ...input, marketId }).catch(normalizeRpcError)
          result.push({ marketId, response })
        }
        return { ok: true, result }
      }
      try {
        return await consolidateMarket({ ...input, marketId: command.params.marketId })
      } catch (error) {
        const repair = walletRefusalResponse(error)
        if (repair !== null) return repair
        throw error
      }
    }
    case 'wallet.removePreview':
    case 'wallet.removePosition': {
      const profile = await readProfile()
      if (!profile || !deps.getCustodyFence)
        return { ok: false, error: 'position removal requires initialized custody authority' }
      try {
        const context = {
          profile,
          fence: deps.getCustodyFence(),
          isCustodyReady: () => deps.isCustodyReady?.() !== false,
        }
        return {
          ok: true,
          result:
            command.method === 'wallet.removePreview'
              ? await previewDaemonPositionRemove({
                  ...context,
                  conditionId: command.params.conditionId,
                  outcomeCollection: command.params.outcomeCollection,
                })
              : await removeDaemonPosition({
                  ...context,
                  preview: command.params.preview,
                  acknowledge: command.params.acknowledge,
                }),
        }
      } catch {
        return {
          ok: false,
          code: 'position-remove-refused',
          error: 'position removal could not use the acknowledged exact losing batch',
        }
      }
    }
    case 'wallet.claimPosition': {
      const profile = await readProfile()
      if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
      const secrets = await readSecrets()
      if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
      if (!deps.getCustodyFence)
        return { ok: false, error: 'position claim requires custody authority' }
      try {
        const result = await claimDaemonPosition({
          ...command.params,
          profile,
          secrets,
          fence: deps.getCustodyFence(),
          walletDependencies: deps,
          resolution: dispatchConditionResolution(profile, secrets, deps),
        })
        if (result.legs.some((leg) => leg.state === 'pending')) deps.triggerCustodyRecovery?.()
        return { ok: true, result }
      } catch (error) {
        // The mint cannot redeem the claim now. The claim saved nothing, so the user can retry.
        if (error instanceof PositionClaimResultUnavailableError)
          return { ok: false, code: error.code, error: error.message }
        process.stderr.write(`Position claim refused ${positionClaimRefusalCause(error)}\n`)
        return {
          ok: false,
          code: 'position-claim-refused',
          error: 'position claim could not use the exact custody target',
        }
      }
    }
    case 'wallet.retireCondition': {
      const profile = await readProfile()
      if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
      const secrets = await readSecrets()
      if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
      if (!deps.getCustodyFence) {
        return { ok: false, error: 'condition retirement requires custody authority' }
      }
      try {
        return {
          ok: true,
          result: await retireDaemonConditionInventory({
            conditionId: command.params.conditionId,
            acknowledge: command.params.acknowledge,
            intentKind: 'explicit-user-command',
            profile,
            secrets,
            fence: deps.getCustodyFence(),
            resolution: dispatchConditionResolution(profile, secrets, deps),
            walletDependencies: deps,
          }),
        }
      } catch (error) {
        // No verified result, or custody lacks a position. The retirement saved nothing.
        if (
          error instanceof ConditionRetirementResultUnavailableError ||
          error instanceof ConditionRetirementCustodyIncompleteError
        )
          return { ok: false, code: error.code, error: error.message }
        throw error
      }
    }
    case 'wallet.recover': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const wallet = await recoverPreparedWalletSends(deps)
      if (!deps.getCustodyFence) return { ok: true, result: wallet }
      const getCustodyFence = deps.getCustodyFence
      const receives = await recoverDurableWalletReceives(secrets, deps)
      const imports = await recoverDurableWalletProofImports(secrets, deps)
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const signerEnabled = (await readSelectedDaemonSigner()).enabled
      const accountRecoveryPending = !signerEnabled && (await hasUnfinishedDaemonAccountWork())
      const outgoing = await recoverDurableOutgoingCashuTransfers(
        secrets,
        deps,
        signerEnabled
          ? {
              client: {
                getDurableRecipientDeliveryStatus: async (deliveryId) => {
                  if (!client.getDurableRecipientDeliveryStatus) {
                    throw new Error(
                      'daemon engine client does not support durable Cashu deliveries',
                    )
                  }
                  return client.getDurableRecipientDeliveryStatus(deliveryId)
                },
                submitDurableRecipientDelivery: async (submission) => {
                  if (!client.submitDurableRecipientDelivery) {
                    throw new Error(
                      'daemon engine client does not support durable Cashu deliveries',
                    )
                  }
                  return client.submitDurableRecipientDelivery(submission)
                },
              },
              accountSubject: secrets.nostrPublicKeyHex,
            }
          : undefined,
      )
      const outgoingStatus = outgoingCashuRecoveryStatus(outgoing)
      const positionClaims = await recoverDaemonPositionClaims({
        profile,
        secrets,
        fence: getCustodyFence(),
        walletDependencies: deps,
      })
      const invoiceRecovery = await deps.nativeLightningOps?.recoverPage()
      const paymentRecovery = await deps.nativeWalletPaymentOps?.recoverPage()
      const retirements = await resumeDaemonConditionRetirements({
        profile,
        secrets,
        fence: getCustodyFence(),
        resolution: dispatchConditionResolution(profile, secrets, deps),
        walletDependencies: deps,
      })
      const retired = retirements
        .filter((entry) => entry.error === null)
        .map((entry) => entry.conditionId)
      const result = composeStartupCustodyRecovery([
        wallet,
        receives,
        imports,
        outgoing,
        positionClaims,
        ...(invoiceRecovery === undefined ? [] : [invoiceRecovery.recovery]),
        ...(paymentRecovery === undefined ? [] : [paymentRecovery.recovery]),
        { recovered: retired, pending: retirementPending(retirements) },
        ...(accountRecoveryPending
          ? [
              {
                recovered: [],
                pending: [
                  {
                    operationId: 'application-account-recovery',
                    error: 'Application signer is disconnected.',
                  },
                ],
              },
            ]
          : []),
      ])
      deps.onManualCustodyRecoveryStatus?.({
        nonRetirementPending:
          accountRecoveryPending ||
          wallet.pending.length > 0 ||
          receives.pending.length > 0 ||
          receives.pendingCount > 0 ||
          receives.hasMore ||
          imports.pendingCount > 0 ||
          imports.hasMore ||
          outgoingStatus.blockingPending ||
          positionClaims.pending.length > 0 ||
          (invoiceRecovery?.blockingPending ?? false) ||
          (paymentRecovery?.blockingPending ?? false),
        retryPending:
          accountRecoveryPending ||
          wallet.pending.length > 0 ||
          receives.pending.length > 0 ||
          receives.pendingCount > 0 ||
          receives.hasMore ||
          imports.pendingCount > 0 ||
          imports.hasMore ||
          outgoingStatus.retryPending ||
          positionClaims.pending.length > 0 ||
          (invoiceRecovery?.retryPending ?? false) ||
          (paymentRecovery?.retryPending ?? false),
        retirementPending: retirements.some((entry) => entry.error !== null),
      })
      if (imports.hasMore || invoiceRecovery?.hasMore || paymentRecovery?.hasMore) {
        deps.triggerCustodyRecovery?.()
      }
      if (
        !deps.onManualCustodyRecoveryStatus &&
        result.pending.length === 0 &&
        receives.pendingCount === 0 &&
        !receives.hasMore &&
        imports.pendingCount === 0 &&
        !imports.hasMore &&
        !outgoingStatus.blockingPending &&
        !(invoiceRecovery?.blockingPending ?? false) &&
        !(paymentRecovery?.blockingPending ?? false)
      ) {
        deps.markCustodyReady?.()
      }
      await deps.nativePaymentRequests?.resumeReceiving().catch(() => false)
      return {
        ok: true,
        result,
      }
    }
    case 'wallet.operations': {
      if (!(await readProfile())) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const { kind, state } = command.params ?? {}
      const operations = await listProofOperations(command.params ?? {})
      if ((kind && kind !== 'funder-share') || (state && state !== 'prepared'))
        return { ok: true, result: operations }
      try {
        const shares = await createDaemonStateSqliteSession(profileDir()).read((db) =>
          unfinishedFunderShares(db, readScopeId(db)),
        )
        return {
          ok: true,
          result: [
            ...shares.map((share) => ({ kind: 'funder-share', state: 'prepared', ...share })),
            ...operations,
          ],
        }
      } catch {
        return {
          ok: false,
          code: 'funder-share-unavailable',
          error: 'Cannot read local cash-outs.',
        }
      }
    }
    case 'wallet.activity':
      return dispatchWalletActivity(command.params)
    case 'wallet.activity-sync':
      return dispatchWalletActivitySync(command.params, deps)
    case 'markets.query': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      return {
        ok: true,
        result: await client.queryMarkets(command.params),
      }
    }
    case 'markets.show': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const market =
        client.getMarket !== undefined
          ? await client.getMarket(command.params.conditionId)
          : ((
              await client.queryMarkets({
                ids: [command.params.conditionId],
                numeric: 'include',
                state: 'All',
                limit: 1,
              })
            ).markets[0] ?? null)
      return {
        ok: true,
        result: market,
      }
    }
    case 'numeric.market':
    case 'numeric.collect':
    case 'funder-shares.list':
    case 'funder-shares.cash-out':
      return dispatchFunderShares(command, deps)
    case 'market.funding.quote':
    case 'market.funding.head':
    case 'market.fund':
      return dispatchMarketFunding(command, deps)
    case 'score.show':
    case 'score.history':
    case 'score.quote':
    case 'score.buy':
    case 'score.status':
      return dispatchParticipationScore(command, deps)
    case 'order.roll':
    case 'order.rolls':
      return dispatchRoll(command, deps)
    case 'order.fee-preview':
      return dispatchOrderFeePreview(command.params, deps)
    case 'order.submit':
      return dispatchProtectedOrderSubmit(command.params, deps)
    case 'order.status': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const status = await client.getOrderStatus(command.params.marketId, command.params.orderId)
      const marketUnit = status
        ? await loadMarketUnit(client, conditionIdFromMarketId(command.params.marketId))
        : null
      const local = status
        ? await recordOrderStatus(
            command.params.marketId,
            command.params.orderId,
            status,
            marketUnit?.baseAsset,
            marketUnit?.divisibility,
          )
        : null
      if (local && deps.isCustodyReady?.() !== false) {
        await trackOwnedOrderBestEffort(deps.trackOwnedOrder, local.marketId, local.orderId)
      }
      return {
        ok: true,
        result: { engine: status, local },
      }
    }
    case 'order.settlement-failure': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      if (!client.getOrderSettlementFailure) {
        return { ok: false, error: 'engine settlement failure reads are unavailable' }
      }
      return {
        ok: true,
        result: await client.getOrderSettlementFailure(
          command.params.marketId,
          command.params.orderId,
        ),
      }
    }
    case 'order.list': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      return {
        ok: true,
        result: await listLocalOrders(command.params ?? {}),
      }
    }
    case 'order.recovery': {
      if (!deps.readSettlementRecovery) {
        return { ok: false, error: 'daemon order recovery is unavailable' }
      }
      return { ok: true, result: deps.readSettlementRecovery() }
    }
    case 'order.retry': {
      const operationId = (command.params as { operationId?: unknown } | undefined)?.operationId
      if (
        typeof operationId !== 'string' ||
        operationId.length < 1 ||
        operationId.length > 1_024 ||
        operationId !== operationId.trim()
      ) {
        return { ok: false, error: 'order retry operation id is invalid' }
      }
      if (!deps.retrySettlementRecovery?.(operationId)) {
        return {
          ok: false,
          code: 'order-recovery-not-halted',
          error:
            'No stopped order recovery has this operation id. Run bitcaster-cli order recovery to see the pending operations.',
          operationId,
        }
      }
      deps.triggerSettlementRecovery?.()
      return { ok: true, result: { operationId, retrying: true } }
    }
    case 'order.cancel': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const cancelled = await client.cancelOrder(command.params.marketId, command.params.orderId)
      const marketUnit = cancelled
        ? await loadMarketUnit(client, conditionIdFromMarketId(command.params.marketId))
        : null
      const local = cancelled
        ? await recordOrderStatus(
            command.params.marketId,
            command.params.orderId,
            {
              orderId: command.params.orderId,
              marketId: command.params.marketId,
              status: 'cancelled',
            },
            marketUnit?.baseAsset,
            marketUnit?.divisibility,
          )
        : null
      return {
        ok: true,
        result: { cancelled, local },
      }
    }
    case 'order.book': {
      const profile = await readProfile()
      if (!profile) {
        return { ok: false, error: 'daemon profile is not initialized' }
      }
      const secrets = await readSecrets()
      if (!secrets) {
        return { ok: false, error: 'daemon secrets are not initialized' }
      }
      const client = await createEngineClient(deps, {
        baseUrl: profile.engineBaseUrl,
        nostrSecretKeyHex: secrets.nostrSecretKeyHex,
      })
      const { marketId } = command.params
      if (await isNumericMarketRoute(marketId, async (id) => client.getMarketRegistration?.(id)))
        return numericMarketNoBook()
      return { ok: true, result: await client.getOrderBook(marketId) }
    }
  }
}

async function dispatchWalletPortfolio(
  rawQuery: unknown,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const query = decodeDaemonPortfolioOptions(rawQuery)
  if (query === null) {
    return {
      ok: false,
      code: 'invalid-portfolio-query',
      error: 'wallet portfolio accepts only a bounded timeframe and page size',
    }
  }
  const context = await readWalletMonitoringContext(deps)
  if (context === null) return { ok: false, error: 'daemon profile is not initialized' }
  const { profile, localHoldings } = context
  if (!context.monitoringEnabled) {
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'disabled' } },
    }
  }

  try {
    const { client, walletId } = await createWalletMonitoringClient(profile, deps)
    if (client.getPortfolio === undefined) throw new Error('portfolio query is unavailable')
    const portfolioQuery: AssetMonitoringPortfolioQuery = {
      walletId,
      ...(query.timeframe === undefined ? {} : { timeframe: query.timeframe }),
      ...(query.pageSize === undefined ? {} : { pageSize: query.pageSize }),
    }
    const portfolio = await client.getPortfolio(portfolioQuery)
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'available', portfolio } },
    }
  } catch {
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'unavailable' } },
    }
  }
}

async function dispatchWalletAssets(
  rawQuery: unknown,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const query = decodeDaemonAssetsOptions(rawQuery)
  if (query === null) {
    return {
      ok: false,
      code: 'invalid-asset-query',
      error: 'wallet assets accepts only a bounded cursor and page size',
    }
  }
  const context = await readWalletMonitoringContext(deps)
  if (context === null) return { ok: false, error: 'daemon profile is not initialized' }
  const { profile, localHoldings } = context
  if (!context.monitoringEnabled) {
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'disabled' } },
    }
  }

  try {
    const { client, walletId } = await createWalletMonitoringClient(profile, deps)
    if (client.getAssetMonitoringAssets === undefined) {
      throw new Error('asset page query is unavailable')
    }
    const assetsQuery: AssetMonitoringAssetsQuery = {
      walletId,
      ...(query.pageSize === undefined ? {} : { pageSize: query.pageSize }),
      ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    }
    const assets = await client.getAssetMonitoringAssets(assetsQuery)
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'available', assets } },
    }
  } catch {
    return {
      ok: true,
      result: { localHoldings, monitoring: { status: 'unavailable' } },
    }
  }
}

async function walletPositions(
  rows: Awaited<ReturnType<typeof readDaemonWalletBalance>>['outcomePositions'],
  baseUrl: string | undefined,
  deps: DispatchDependencies,
) {
  const markets = new Map<string, HeldPositionMarketFacts>()
  if (baseUrl && rows.length) {
    const client = new BitcasterEngineClient({ baseUrl, fetchImpl: deps.fetchPositionMarkets })
    const signal = AbortSignal.timeout(8_000)
    for (const ids of marketCatalogueIdBatches(rows.map((row) => row.conditionId))) {
      try {
        const page = await client.queryMarkets(
          { ids, numeric: 'include', state: 'All', pageSize: ids.length },
          signal,
        )
        for (const entry of page.markets) {
          const market = entry as HeldPositionMarketFacts & { conditionId: string }
          // A numeric market has no `finalOutcome`: its result is a number.
          if (
            ids.includes(market.conditionId) &&
            (market.state === 'closed' || market.state === 'open') &&
            (market.finalOutcome == null || typeof market.finalOutcome === 'string')
          )
            markets.set(market.conditionId, market)
        }
      } catch {
        // Keep local balances and any other pages that answered.
        if (signal.aborted) break
      }
    }
  }
  return rows.map((row) => {
    const facts = markets.get(row.conditionId)
    // A balance lock alone is no evidence of a loss or a pending claim.
    const market = facts
      ? classifyHeldPosition(
          {
            outcomeCollection: row.outcomeSetId,
            amount: sumProofs(
              [row.availableSats, row.reservedSats, row.lockedSats].map((sats) => ({
                amount: parseSatsToMsat(String(sats)),
              })),
            ),
            retainedUnverifiedAmount: 0,
            allVerifiedLosing: false,
            claimRecoveryPending: false,
          },
          facts,
        )
      : null
    if (!market) return { ...row, market: null }
    const { claimableAmount: claimableAmountMsat, ...status } = market
    return { ...row, market: { ...status, claimableAmountMsat } }
  })
}

async function readWalletMonitoringContext(deps: DispatchDependencies): Promise<{
  profile: NonNullable<Awaited<ReturnType<typeof readProfile>>>
  localHoldings: Awaited<ReturnType<typeof readDaemonWalletBalance>>
  monitoringEnabled: boolean
} | null> {
  const profile = await readProfile()
  if (!profile) return null
  await ensureState()
  const localHoldings = await readDaemonWalletBalance(profileDir())
  const monitoringEnabled =
    (await readSelectedDaemonSigner()).enabled &&
    (deps.isAssetMonitoringEnabled?.() ?? activeNativeConfig().config.daemon.assetMonitoringEnabled)
  return { profile, localHoldings, monitoringEnabled }
}

async function createWalletMonitoringClient(
  profile: NonNullable<Awaited<ReturnType<typeof readProfile>>>,
  deps: DispatchDependencies,
): Promise<{ client: EngineClientLike; walletId: string }> {
  const secrets = await readSecrets()
  if (!secrets) throw new Error('daemon secrets are not initialized')
  const client = await createEngineClient(deps, {
    baseUrl: profile.engineBaseUrl,
    nostrSecretKeyHex: secrets.nostrSecretKeyHex,
  })
  return {
    client,
    walletId: deriveDurableCustodyWalletId(Buffer.from(secrets.walletSeedHex, 'hex')),
  }
}

function decodeDaemonPortfolioOptions(
  value: unknown,
): Omit<AssetMonitoringPortfolioQuery, 'walletId'> | null {
  const options = value ?? {}
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return null
  const record = options as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'timeframe' && key !== 'pageSize')) return null
  try {
    const decoded = decodeAssetMonitoringPortfolioQuery({
      walletId: '00'.repeat(32),
      ...(record.timeframe === undefined ? {} : { timeframe: record.timeframe }),
      ...(record.pageSize === undefined ? {} : { pageSize: record.pageSize }),
    })
    return {
      ...(decoded.timeframe === undefined ? {} : { timeframe: decoded.timeframe }),
      ...(decoded.pageSize === undefined ? {} : { pageSize: decoded.pageSize }),
    }
  } catch {
    return null
  }
}

function decodeDaemonAssetsOptions(
  value: unknown,
): Omit<AssetMonitoringAssetsQuery, 'walletId'> | null {
  const options = value ?? {}
  if (typeof options !== 'object' || options === null || Array.isArray(options)) return null
  const record = options as Record<string, unknown>
  if (Object.keys(record).some((key) => key !== 'cursor' && key !== 'pageSize')) return null
  try {
    const decoded = decodeAssetMonitoringAssetsQuery({
      walletId: '00'.repeat(32),
      ...(record.pageSize === undefined ? {} : { pageSize: record.pageSize }),
      ...(record.cursor === undefined ? {} : { cursor: record.cursor }),
    })
    return {
      ...(decoded.pageSize === undefined ? {} : { pageSize: decoded.pageSize }),
      ...(decoded.cursor === undefined ? {} : { cursor: decoded.cursor }),
    }
  } catch {
    return null
  }
}

type ResolvedProtectedOrder = {
  request: ProtectedOrderConsentRequest
  conditionId: string
  marketUnit: Awaited<ReturnType<typeof loadMarketUnit>>
  profile: NonNullable<Awaited<ReturnType<typeof readProfile>>>
  secrets: NonNullable<Awaited<ReturnType<typeof readSecrets>>>
  client: EngineClientLike
}

async function resolveProtectedOrderDraft(
  params: OrderDraftParams,
  deps: DispatchDependencies,
  acceptedRequest?: ProtectedOrderConsentRequest,
): Promise<
  { ok: true; value: ResolvedProtectedOrder } | { ok: false; error: string; code?: string }
> {
  const draft = { tokenSide: 'Outcome' as const, ...params }
  const shape = validateOrderRoutingIdentity(draft)
  if (!shape.valid) return { ok: false, error: shape.message }
  if (draft.price !== undefined && (!Number.isSafeInteger(draft.price) || draft.price <= 0)) {
    return { ok: false, error: 'Order rejected: price must be a positive integer.' }
  }
  if (draft.consolidateProofs !== undefined && typeof draft.consolidateProofs !== 'boolean') {
    return { ok: false, error: 'Order rejected: proof consolidation policy must be boolean' }
  }
  if (draft.expiresAt !== undefined && draft.expiresAt !== null) {
    return { ok: false, error: 'Order rejected: public FOK orders cannot expire' }
  }
  const support = checkOrderSettlementSupport({ request: { side: draft.side } })
  if (!support.supported) return { ok: false, error: support.message }
  const profile = await readProfile()
  if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
  const secrets = await readSecrets()
  if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
  const client = await createEngineClient(deps, {
    baseUrl: profile.engineBaseUrl,
    nostrSecretKeyHex: secrets.nostrSecretKeyHex,
  })
  const conditionId = conditionIdFromMarketId(draft.marketId)
  const marketUnit = await loadMarketUnit(client, conditionId)
  const minimumFillAmountSubunits =
    draft.minimumFillAmountSubunits === undefined
      ? marketUnit.numeric
        ? draft.amountSubunits
        : marketUnit.divisibility
      : draft.minimumFillAmountSubunits
  if (
    !Number.isSafeInteger(minimumFillAmountSubunits) ||
    minimumFillAmountSubunits <= 0 ||
    minimumFillAmountSubunits > draft.amountSubunits ||
    minimumFillAmountSubunits % marketUnit.divisibility !== 0
  ) {
    return {
      ok: false,
      error: `Order rejected: minimum fill must be a positive multiple of ${marketUnit.divisibility} and no larger than the order amount`,
    }
  }
  if (marketUnit.numeric && minimumFillAmountSubunits !== draft.amountSubunits) {
    return {
      ok: false,
      error: 'Order rejected: an order of a numeric market has no partial minimum fill.',
    }
  }
  if (acceptedRequest !== undefined) {
    const expected = {
      marketId: draft.marketId,
      outcomeId: draft.outcomeId,
      tokenSide: draft.tokenSide,
      side: draft.side,
      price: draft.price ?? acceptedRequest.price,
      maxQuotePaymentSubunits:
        draft.maxQuotePaymentSubunits === undefined
          ? acceptedRequest.maxQuotePaymentSubunits
          : draft.maxQuotePaymentSubunits,
      minQuotePaymentSubunits:
        draft.minQuotePaymentSubunits === undefined
          ? acceptedRequest.minQuotePaymentSubunits
          : draft.minQuotePaymentSubunits,
      amountSubunits: draft.amountSubunits,
      minimumFillAmountSubunits,
      consolidateProofs: draft.consolidateProofs === true,
      timeInForce: draft.timeInForce,
    }
    const intent = validateOrderIntent({
      ...draft,
      ...expected,
      baseAsset: marketUnit.baseAsset,
      divisibility: marketUnit.divisibility,
    })
    if (!intent.valid) return { ok: false, error: intent.message }
    if (!isDeepStrictEqual(acceptedRequest, expected)) {
      return {
        ok: false,
        code: 'fee-consent-mismatch',
        error: 'Order fee consent does not match the current order',
      }
    }
    return {
      ok: true,
      value: {
        request: structuredClone(acceptedRequest),
        conditionId,
        marketUnit,
        profile,
        secrets,
        client,
      },
    }
  }
  let limitPrice =
    draft.price ??
    (marketUnit.numeric ? discoveryLimitPrice(draft.side, marketUnit.divisibility) : undefined)
  if (limitPrice === undefined) {
    if (!client.previewFokOrderCapacity) {
      return { ok: false, error: 'daemon order capacity preview is unavailable' }
    }
    const capacity = await client.previewFokOrderCapacity({
      marketId: draft.marketId,
      side: draft.side,
      tokenSide: draft.tokenSide,
    })
    if (capacity.status !== 'ready' || !Number.isSafeInteger(capacity.effectiveLimitPrice)) {
      return { ok: false, error: 'Order rejected: Auto price is unavailable' }
    }
    limitPrice = capacity.effectiveLimitPrice!
  }
  const intent = validateOrderIntent({
    ...draft,
    price: limitPrice,
    baseAsset: marketUnit.baseAsset,
    divisibility: marketUnit.divisibility,
  })
  if (!intent.valid) return { ok: false, error: intent.message }
  const previewOrder = marketUnit.numeric ? client.previewNumericOrder : client.previewFokOrder
  if (!previewOrder) return { ok: false, error: 'daemon order preview is unavailable' }
  const previewRequest: PreviewFokOrderRequest = {
    marketId: draft.marketId,
    side: draft.side,
    tokenSide: draft.tokenSide,
    price: limitPrice,
    faceAmountSubunits: draft.amountSubunits,
  }
  const previewResponse = await previewOrder.call(client, previewRequest)
  let protectedRequest: ReturnType<typeof buildProtectedTradeTicket>['request']
  try {
    const ticket = marketUnit.numeric
      ? buildNumericTradeTicket({ previewRequest, previewResponse, limitPrice: draft.price })
      : buildProtectedTradeTicket({
          ticket: {
            marketId: draft.marketId,
            request: {
              outcomeId: draft.outcomeId,
              tokenSide: draft.tokenSide,
              side: draft.side,
              price: limitPrice,
              amountSubunits: draft.amountSubunits,
              timeInForce: 'FOK',
            },
          },
          previewRequest,
          previewResponse,
          priceOverride: draft.price ?? null,
        })
    protectedRequest = ticket.request
    if (
      draft.maxQuotePaymentSubunits !== undefined ||
      draft.minQuotePaymentSubunits !== undefined
    ) {
      const bounds = decodeOrderQuotePaymentBounds(draft.side, draft)
      if (
        bounds.maxQuotePaymentSubunits !== protectedRequest.maxQuotePaymentSubunits ||
        bounds.minQuotePaymentSubunits !== protectedRequest.minQuotePaymentSubunits
      ) {
        throw new Error('accepted quote payment conflicts with preview')
      }
    }
  } catch {
    return {
      ok: false,
      code: 'order-not-executable',
      error: 'Order rejected: protected FOK preview is not executable',
    }
  }
  return {
    ok: true,
    value: {
      request: {
        marketId: draft.marketId,
        outcomeId: draft.outcomeId,
        tokenSide: draft.tokenSide,
        side: draft.side,
        price: protectedRequest.price,
        ...decodeOrderQuotePaymentBounds(draft.side, protectedRequest),
        amountSubunits: draft.amountSubunits,
        minimumFillAmountSubunits,
        consolidateProofs: draft.consolidateProofs === true,
        timeInForce: 'FOK',
      },
      conditionId,
      marketUnit,
      profile,
      secrets,
      client,
    },
  }
}

function preparationInput(
  resolved: ResolvedProtectedOrder,
  clientOrderId: string,
): PrepareSettlementCapabilityInput {
  const { request, conditionId, marketUnit, profile, secrets } = resolved
  return {
    clientOrderId,
    marketId: request.marketId,
    conditionId,
    outcomeId: request.outcomeId,
    tokenSide: request.tokenSide,
    side: request.side,
    price: request.price,
    maxQuotePaymentSubunits: request.maxQuotePaymentSubunits,
    minQuotePaymentSubunits: request.minQuotePaymentSubunits,
    amountSubunits: request.amountSubunits,
    minimumFillAmountSubunits: request.minimumFillAmountSubunits,
    consolidateProofs: request.consolidateProofs,
    baseAsset: marketUnit.baseAsset,
    collateralUnit: 'msat',
    divisibility: marketUnit.divisibility,
    timeInForce: 'FOK',
    expiresAt: null,
    mintUrl: profile.mintUrl,
    walletSeedHex: secrets.walletSeedHex,
  }
}

async function dispatchOrderFeePreview(
  params: OrderDraftParams,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  let resolved: Awaited<ReturnType<typeof resolveProtectedOrderDraft>>
  try {
    resolved = await resolveProtectedOrderDraft(params, deps)
  } catch {
    return { ok: false, code: 'order-preview-unavailable', error: 'Order preview is unavailable' }
  }
  if (!resolved.ok) return resolved
  if (!deps.previewSettlementCapabilityFees) {
    return { ok: false, error: 'daemon fee preview is unavailable' }
  }
  const { request, client, marketUnit } = resolved.value
  try {
    const { fees, tariff } = await deps.previewSettlementCapabilityFees(
      preparationInput(resolved.value, randomUUID()),
      client,
    )
    const feeFacts = decodeCtfRangeOrderFeeFacts(fees)
    if (!marketUnit.numeric) return { ok: true, result: { request, feeFacts } }
    if (tariff === undefined) throw new Error('Missing numeric tariff')
    const plan = planParticipationScoreTopUp(await client.getParticipationScore(), tariff, true)
    const purchaseScore = plan.kind === 'needs-top-up' ? plan.topUpScore : 0
    return { ok: true, result: { request, feeFacts, purchaseScore } }
  } catch (error) {
    if (error instanceof CtfRangeOrderInsufficientFundsError)
      return insufficientFundsResponse(error)
    return { ok: false, code: 'fee-preview-unavailable', error: 'Order fee preview is unavailable' }
  }
}

/** The browser uses the same code. The amounts are in msat, as order amounts are. */
function insufficientFundsResponse(error: CtfRangeOrderInsufficientFundsError): DaemonResponse {
  return {
    ok: false,
    code: 'insufficient-funds',
    error: error.message,
    result: { requiredMsat: error.requiredMsat, availableMsat: error.availableMsat },
  }
}

function decodeOrderFeeConsent(value: unknown): OrderFeeConsent | null {
  if (
    !isRpcRecord(value) ||
    Object.keys(value).some((k) => !['request', 'feeFacts', 'purchaseScore'].includes(k))
  ) {
    return null
  }
  try {
    const { purchaseScore = 0 } = value
    if (
      typeof purchaseScore !== 'number' ||
      !Number.isSafeInteger(purchaseScore) ||
      purchaseScore < 0
    )
      return null
    const feeFacts = decodeCtfRangeOrderFeeFacts(value.feeFacts)
    if (!isDeepStrictEqual(value.feeFacts, feeFacts)) return null
    const request = value.request
    const keys = [
      'marketId',
      'outcomeId',
      'tokenSide',
      'side',
      'price',
      'maxQuotePaymentSubunits',
      'minQuotePaymentSubunits',
      'amountSubunits',
      'minimumFillAmountSubunits',
      'consolidateProofs',
      'timeInForce',
    ]
    if (
      !isRpcRecord(request) ||
      Object.keys(request).length !== keys.length ||
      Object.keys(request).some((key) => !keys.includes(key)) ||
      typeof request.marketId !== 'string' ||
      typeof request.outcomeId !== 'string' ||
      (request.tokenSide !== 'Outcome' && request.tokenSide !== 'Complement') ||
      (request.side !== 'Buy' && request.side !== 'Sell') ||
      typeof request.price !== 'number' ||
      !Number.isSafeInteger(request.price) ||
      request.price <= 0 ||
      typeof request.amountSubunits !== 'number' ||
      !Number.isSafeInteger(request.amountSubunits) ||
      request.amountSubunits <= 0 ||
      typeof request.minimumFillAmountSubunits !== 'number' ||
      !Number.isSafeInteger(request.minimumFillAmountSubunits) ||
      request.minimumFillAmountSubunits <= 0 ||
      typeof request.consolidateProofs !== 'boolean' ||
      request.timeInForce !== 'FOK'
    )
      return null
    const bounds = decodeOrderQuotePaymentBounds(request.side, request)
    if (
      !isDeepStrictEqual(bounds, {
        maxQuotePaymentSubunits: request.maxQuotePaymentSubunits,
        minQuotePaymentSubunits: request.minQuotePaymentSubunits,
      })
    )
      return null
    return {
      request: structuredClone(request) as unknown as ProtectedOrderConsentRequest,
      purchaseScore,
      feeFacts,
    }
  } catch {
    return null
  }
}

async function dispatchRoll(
  command: Extract<DaemonCommand, { method: 'order.roll' | 'order.rolls' }>,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const profile = await readProfile(),
    secrets = await readSecrets(),
    coordinator = deps.rollCoordinator
  if (!profile || !secrets || !coordinator) return { ok: false, error: 'Roll wallet unavailable' }
  const client = await createEngineClient(deps, {
    baseUrl: profile.engineBaseUrl,
    nostrSecretKeyHex: secrets.nostrSecretKeyHex,
  })
  const signal = deps.orderSubmissionSignal
  const store = rollStore(createDaemonStateSqliteSession(profileDir()))
  const request = ({ marketId, request }: TradeTicket) =>
    ({ ...request, marketId, consolidateProofs: false }) as ProtectedOrderConsentRequest
  const adapter: RollAdapter = {
    ...store,
    mint: profile.mintUrl,
    score: () => client.getParticipationScore(),
    async market(id) {
      const page = await client.queryMarkets({ ids: [id], numeric: 'include', state: 'All' })
      const entry = readNumericMarketEntry(page.markets[0])
      if (!entry) throw new Error('Numeric market unavailable')
      return entry
    },
    async held(conditionId, side) {
      const h = await readDaemonTokenHoldings(profileDir(), {
        mintUrl: profile.mintUrl,
        conditionId,
        baseAsset: 'sat',
      })
      return Math.floor((h.primitiveProofsByAtom[side] ?? 0) / NUMERIC_MARKET_DIVISIBILITY)
    },
    preview: (r) => client.previewNumericOrder!(r, signal),
    result: (row, link) => coordinator.rollResult(secrets.walletSeedHex, row, link),
    async fees(ticket, estimate, cash) {
      const r = request(ticket)
      const resolved = await resolveProtectedOrderDraft(r, deps, r)
      if (!resolved.ok) throw new Error('Order unavailable')
      try {
        const input = preparationInput(resolved.value, randomUUID())
        return await coordinator.rollFees(input, client, estimate)
      } catch (error) {
        if (error instanceof CtfRangeOrderInsufficientFundsError) {
          if (error.requiredMsat > cash) return null
          throw new RollError('funds')
        }
        if (error instanceof Error && error.message === SALE_FEE_SHORTFALL)
          throw new RollError('funds')
        throw error
      }
    },
    async place(row, { ticket, fees, retryReady }, deadline) {
      if (signal?.aborted) return 'interrupted'
      const r = request(ticket)
      const params = { ...r, feeConsent: { request: r, feeFacts: fees } }
      const roll = { row, deadline, retryReady }
      const answer = await dispatchProtectedOrderSubmit(params, deps, roll)
      if (!answer.ok) {
        const code = answer.code ?? ''
        if (code === 'numeric-market-ended') return 'market'
        if (code === 'settlement-capability-score-required') return 'score'
        if (['insufficient-funds', 'fee-consent-required', 'fee-consent-mismatch'].includes(code))
          return 'funds'
        return answer.error === 'Order submission was rejected' ? 'refused' : 'interrupted'
      }
      deps.triggerSettlementRecovery?.()
      const { operationId } = answer.result as { operationId: string }
      return (await coordinator.waitForRollOrder(operationId, signal)) ? null : 'interrupted'
    },
  }
  try {
    if (command.method === 'order.rolls') return { ok: true, result: await readRolls(adapter) }
    const { marketId, shares, confirm } = command.params
    const preview = await previewRoll(adapter, marketId, shares)
    const { row, previous } = preview
    const { mint, targetConditionId: target, revision } = row
    const consent = { marketId, mint, target, shares: row.shares, previous, revision }
    if (confirm === undefined)
      return { ok: true, result: { ...preview.progress, order: preview.order, consent } }
    if (!isDeepStrictEqual(confirm, consent)) {
      if (row.rollId === previous?.rollId) return { ok: true, result: preview.progress }
      return { ok: false, error: 'Roll changed. Check the preview again.' }
    }
    return { ok: true, result: await runRoll(adapter, preview) }
  } catch (e) {
    const error = e instanceof RollError ? e.message : 'Roll unavailable. Check order rolls.'
    return { ok: false, error }
  }
}

async function dispatchProtectedOrderSubmit(
  params: SubmitOrderParams,
  deps: DispatchDependencies,
  roll?: { row: Roll; deadline: number; retryReady(): Promise<boolean> },
): Promise<DaemonResponse> {
  const feeConsent = decodeOrderFeeConsent(isRpcRecord(params) ? params.feeConsent : undefined)
  if (!feeConsent) {
    return { ok: false, code: 'fee-consent-required', error: 'Order fee consent is required' }
  }
  let resolved: Awaited<ReturnType<typeof resolveProtectedOrderDraft>>
  try {
    resolved = await resolveProtectedOrderDraft(params, deps, feeConsent.request)
  } catch {
    return { ok: false, code: 'order-preview-unavailable', error: 'Order preview is unavailable' }
  }
  if (!resolved.ok) return resolved
  const { request, profile, secrets, client, marketUnit, conditionId } = resolved.value
  if (!isDeepStrictEqual(feeConsent.request, request)) {
    return {
      ok: false,
      code: 'fee-consent-mismatch',
      error: 'Order fee consent does not match the current order',
    }
  }
  const comment = (params as { comment?: unknown }).comment
  if (comment !== undefined) {
    if (
      !isRpcRecord(comment) ||
      Object.keys(comment).length !== 2 ||
      typeof comment.content !== 'string' ||
      typeof comment.marketUrl !== 'string'
    ) {
      return { ok: false, error: 'Order comment is invalid' }
    }
    try {
      createTradeCommentTemplate({
        conditionId,
        content: comment.content,
        marketUrl: comment.marketUrl,
        createdAt: Math.floor(Date.now() / 1_000),
      })
    } catch {
      return { ok: false, error: 'Order comment is invalid' }
    }
  }
  const note = (params as { nostrNote?: unknown }).nostrNote
  if (note !== undefined && (comment === undefined || !isOrderNoteRequest(note))) {
    return { ok: false, error: 'Order note is invalid' }
  }
  // Read the policy and the title before funds work; sign only after it, close to the request.
  const notePlan =
    note === undefined
      ? undefined
      : await planDaemonTradeNote(client, request, conditionId, comment as OrderComment, note)
  if (!deps.prepareSettlementCapability) {
    return { ok: false, error: 'daemon settlement capability coordinator is unavailable' }
  }
  const clientOrderId = randomUUID()
  let operationId: string | undefined
  let orderId: string | undefined
  let participationScore: DaemonParticipationScorePreflightResult | undefined
  let prepared: PreparedOrderAdmission
  try {
    prepared = await deps.prepareSettlementCapability(
      { ...preparationInput(resolved.value, clientOrderId), ...(roll && { roll: roll.row }) },
      client,
      async (requiredScore) => {
        const score = await client.getParticipationScore()
        if (roll) {
          const plan = planParticipationScoreTopUp(score, requiredScore, marketUnit.numeric)
          if (plan.kind === 'needs-top-up') throw new RollError('score')
          participationScore = { kind: plan.kind, score }
          return
        }
        const plan = await planOrderParticipationScoreTopUp({
          score,
          requiredScore,
          numeric: marketUnit.numeric,
          purchaseScore: feeConsent.purchaseScore,
          profile,
          secrets,
          deps,
        })
        participationScore = await ensureDaemonParticipationScoreForNextMatch({
          client,
          profile,
          secrets,
          deps,
          score,
          plan,
          requiredScore,
          numeric: marketUnit.numeric,
          purchaseScore: feeConsent.purchaseScore,
        })
      },
      feeConsent.feeFacts,
    )
    operationId = prepared.operationId
    assertPreparedOrderAdmission(prepared, { clientOrderId, marketId: request.marketId })
    if (!participationScore)
      throw new Error('daemon settlement capability coordinator skipped Score admission')
  } catch (error) {
    if (
      roll &&
      (error instanceof RollError ||
        (error instanceof Error && error.message === SALE_FEE_SHORTFALL))
    ) {
      deps.triggerSettlementRecovery?.()
      if (error instanceof RollError) throw error
      return { ok: false, code: 'insufficient-funds', error: error.message }
    }
    if (error instanceof ParticipationScoreConsentChangedError) {
      deps.triggerSettlementRecovery?.()
      return {
        ok: false,
        code: 'fee-consent-mismatch',
        error: 'Score purchase increased. Run order fee-preview again.',
      }
    }
    if (error instanceof InsufficientParticipationScoreBackingError) {
      deps.triggerSettlementRecovery?.()
      return { ok: false, error: error.message, clientOrderId, operationId, orderId }
    }
    if (error instanceof CtfRangeOrderReleasedError) {
      // The mint refusal ended this attempt and released its funds. Nothing
      // remains to recover, and no order exists.
      return {
        ok: false,
        code: 'order-attempt-released',
        error: error.message,
        mintError: error.mintError,
        clientOrderId,
      }
    }
    if (error instanceof CtfRangeOrderOutputCheckError) {
      // The mint did not confirm that the outputs of this order are unused.
      // The order sent no mint request and holds no funds, so nothing remains
      // to recover. The message is fixed; it holds no mint text.
      return {
        ok: false,
        code: 'order-output-check-failed',
        error: error.message,
        clientOrderId,
      }
    }
    if (error instanceof CtfRangeOrderInsufficientFundsError) {
      // No order was sent and no funds stay reserved, so recovery has no work.
      // A completed consolidation round can already have paid its fee.
      return { ...insufficientFundsResponse(error), clientOrderId }
    }
    if (error instanceof CtfRangeSellPreparationPendingError) {
      // This sell reserved nothing and ended its attempt. The earlier sell
      // keeps its own recovery.
      return {
        ok: false,
        code: 'order-sell-preparation-pending',
        error: error.message,
        clientOrderId,
      }
    }
    deps.triggerSettlementRecovery?.()
    return {
      ok: false,
      code: ORDER_PREPARATION_UNCERTAIN_CODE,
      error: ORDER_PREPARATION_UNCERTAIN_MESSAGE,
      clientOrderId,
      operationId,
      orderId,
    }
  }
  let submitted: SubmitOrderResponse
  let signedComment: Awaited<ReturnType<typeof signOrderComment>>
  try {
    signedComment = await signOrderComment(
      secrets,
      conditionId,
      comment as OrderComment | undefined,
      notePlan,
    )
    submitted = await measureOrderPhase(
      deps.observeOrderTimeline,
      'order-submit',
      {
        clientOrderId,
        operationId,
        orderId,
      },
      () =>
        client.submitOrder(
          request.marketId,
          {
            settlementCapabilityAdmission: prepared.admission,
            ...signedComment.fields,
          },
          {
            signal: deps.orderSubmissionSignal,
            quoteRefreshRetry: {
              authorizationExpiresAtUnixSeconds: prepared.authorizationExpiresAtUnixSeconds,
              divisibility: marketUnit.divisibility,
              ...(roll && { rollDeadline: roll.deadline, retryReady: roll.retryReady }),
              onWaiting: deps.onOrderQuotesRefreshing,
            },
          },
        ),
    )
  } catch (error) {
    const failure = classifyOrderSubmissionFailure(error)
    switch (failure.kind) {
      case 'rejected':
        // The engine committed nothing, but the inputs stay locked until
        // authorization expiry. A recovery pass schedules the refund at expiry,
        // as the browser does for every non-terminal record.
        try {
          await prepared.recordRejected()
        } catch {
          // Recovery reconciles the record that the refusal could not move.
        }
        deps.triggerSettlementRecovery?.()
        if (roll && error instanceof OrderQuoteRefreshWaitStopped && error.cause) throw error.cause
        return {
          ok: false,
          ...(failure.code === null ? {} : { code: failure.code }),
          error: 'Order submission was rejected',
          clientOrderId,
          operationId,
        }
      case 'uncertain':
        // Recovery only reads the order; it never sends it again.
        deps.triggerSettlementRecovery?.()
        return {
          ok: false,
          code: ORDER_SUBMISSION_UNCERTAIN_CODE,
          error: ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
          clientOrderId,
          operationId,
        }
      default:
        return assertNeverOrderSubmissionFailure(failure)
    }
  }
  let settlementCapability: SettlementCapabilityResponse
  try {
    settlementCapability = await prepared.recordAccepted(submitted)
    orderId = submitted.orderId
  } catch {
    deps.triggerSettlementRecovery?.()
    return {
      ok: false,
      code: ORDER_SUBMISSION_UNCERTAIN_CODE,
      error: ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
      clientOrderId,
      operationId,
    }
  }
  try {
    const local = await measureOrderPhase(
      deps.observeOrderTimeline,
      'submitted-record',
      {
        clientOrderId,
        operationId,
        orderId,
      },
      async () => {
        const recorded = await recordSubmittedOrder(
          request.marketId,
          clientOrderId,
          submitted,
          null,
          request.tokenSide,
          request.side,
          request.price,
          request.amountSubunits,
          marketUnit.baseAsset,
          marketUnit.divisibility,
        )
        return recorded
      },
    )
    await trackOwnedOrderBestEffort(
      deps.trackOwnedOrder,
      local.marketId,
      local.orderId,
      deps.triggerSettlementRecovery,
    )
    return {
      ok: true,
      result: {
        engine: submitted,
        local,
        participationScore,
        settlementCapability,
        operationId,
        consolidation: prepared.consolidation,
        ...(signedComment.nostrNote === undefined ? {} : { nostrNote: signedComment.nostrNote }),
      },
    }
  } catch {
    deps.triggerSettlementRecovery?.()
    return {
      ok: false,
      code: ORDER_SUBMISSION_UNCERTAIN_CODE,
      error: ORDER_SUBMISSION_UNCERTAIN_MESSAGE,
      clientOrderId,
      operationId,
      orderId,
    }
  }
}

type OrderComment = NonNullable<SubmitOrderParams['comment']>

/** The result states the note ID, or why the order sent a plain comment. */
type OrderNoteResult = { noteId: string } | { noteId: null; reason: TradeNoteSkipReason }

function isOrderNoteRequest(value: unknown): value is { language: TradeNoteLanguage } {
  return (
    isRpcRecord(value) && Object.keys(value).length === 1 && isTradeNoteLanguage(value.language)
  )
}

function planDaemonTradeNote(
  client: EngineClientLike,
  request: ProtectedOrderConsentRequest,
  conditionId: string,
  comment: OrderComment,
  note: { language: TradeNoteLanguage },
): Promise<TradeNotePlan> {
  const unavailable = () => Promise.reject(new Error('engine client cannot read the note inputs'))
  return planTradeNote(
    {
      getTradeNotePolicy: () => client.getTradeNotePolicy?.() ?? unavailable(),
      getMarket: (id) => client.getMarket?.(id) ?? unavailable(),
    },
    {
      language: note.language,
      conditionId,
      marketUrl: comment.marketUrl,
      comment: comment.content,
      side: request.side,
      outcomeId: request.outcomeId,
      tokenSide: request.tokenSide,
      maxQuotePaymentSubunits: request.maxQuotePaymentSubunits,
      minQuotePaymentSubunits: request.minQuotePaymentSubunits,
    },
  )
}

async function signOrderComment(
  secrets: Pick<DaemonSecrets, 'nostrSecretKeyHex' | 'nostrPublicKeyHex'>,
  conditionId: string,
  comment: OrderComment | undefined,
  notePlan: TradeNotePlan | undefined,
): Promise<{ fields: SubmitOrderComment; nostrNote?: OrderNoteResult }> {
  if (comment === undefined) return { fields: { comment: null } }
  const identity = { privateKeyHex: secrets.nostrSecretKeyHex }
  const createdAt = Math.floor(Date.now() / 1_000)
  switch (notePlan?.kind) {
    case 'note': {
      // The NIP-98 identity of the order request must also sign the note.
      const pair = await signNativeTradeNote(identity, secrets.nostrPublicKeyHex, {
        ...notePlan.input,
        createdAt,
      })
      return { fields: { comment: null, ...pair }, nostrNote: { noteId: pair.nostrNote.id } }
    }
    case 'comment':
    case undefined:
      return {
        fields: {
          comment: signNativeTradeComment(identity, {
            conditionId,
            content: comment.content,
            marketUrl: comment.marketUrl,
            createdAt,
          }),
        },
        ...(notePlan === undefined ? {} : { nostrNote: { noteId: null, reason: notePlan.reason } }),
      }
  }
}

async function dispatchWalletActivitySync(
  params: unknown,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  let request: ReturnType<typeof validateWalletActivitySyncParams>
  try {
    request = validateWalletActivitySyncParams(params)
  } catch {
    return {
      ok: false,
      code: 'invalid-wallet-activity-sync-request',
      error: 'Wallet Activity sync request is invalid',
    }
  }
  try {
    if (!(await readProfile())) return { ok: false, error: 'daemon profile is not initialized' }
    if (!deps.getCustodyFence)
      return {
        ok: false,
        code: 'activity-sync-unavailable',
        error: 'Wallet Activity sync requires the current profile owner',
      }
    if (!(await readSelectedDaemonSigner()).enabled)
      return {
        ok: false,
        code: 'signer-disconnected',
        error: 'Application signer is disconnected.',
      }
    return {
      ok: true,
      result: await syncNativeActivity(
        profileDir(),
        deps.getCustodyFence,
        request,
        deps.nativeActivitySyncOptions,
      ),
    }
  } catch {
    return {
      ok: false,
      code: 'wallet-activity-sync-failed',
      error: 'Wallet Activity sync failed. Check the current signer, wallet, and relay selection.',
    }
  }
}

async function dispatchWalletActivity(params: unknown): Promise<DaemonResponse> {
  let request: ReturnType<typeof validateWalletActivityParams>
  try {
    request = validateWalletActivityParams(params)
  } catch {
    return {
      ok: false,
      code: 'invalid-wallet-activity-request',
      error: 'Wallet Activity request is invalid',
    }
  }
  if (!(await readProfile())) {
    return { ok: false, error: 'daemon profile is not initialized' }
  }
  const secrets = await readSecrets()
  if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
  const walletId = deriveDurableCustodyWalletId(Buffer.from(secrets.walletSeedHex, 'hex'))
  if (request.walletId !== undefined && request.walletId !== walletId) {
    return {
      ok: false,
      code: 'wallet-activity-wallet-mismatch',
      error: 'Wallet Activity wallet ID does not match the selected wallet',
    }
  }
  const session = createDaemonStateSqliteSession(profileDir())
  const page = await session.read((database) =>
    new NativeActivitySqlite(database).page({ ...request, walletId }),
  )
  return { ok: true, result: page }
}

function custodyRecoveryPending(): DaemonResponse {
  return {
    ok: false,
    code: 'custody-recovery-pending',
    error: 'wallet recovery must complete before this command can use funds',
  }
}

function requiresReadyCustody(method: DaemonCommand['method']): boolean {
  return (
    method === 'market.create' ||
    method === 'market.create-numeric' ||
    method === 'market.create-native' ||
    method === 'market.creation-resume' ||
    method === 'market.creation-quote' ||
    method === 'numeric.collect' ||
    method === 'funder-shares.list' ||
    method === 'funder-shares.cash-out' ||
    method === 'market.funding.quote' ||
    method === 'market.funding.head' ||
    method === 'market.fund' ||
    method === 'score.quote' ||
    method === 'score.buy' ||
    method === 'wallet.receive' ||
    method === 'wallet.request.create' ||
    method === 'wallet.send' ||
    method === 'wallet.onchain.quote' ||
    method === 'wallet.pay.quote' ||
    method === 'wallet.pay.execute' ||
    method === 'wallet.onchain.deposit' ||
    method === 'wallet.invoice.create' ||
    method === 'wallet.invoice.replace' ||
    method === 'wallet.splitCompleteSet' ||
    method === 'wallet.consolidateAll' ||
    method === 'wallet.consolidateAllPreview' ||
    method === 'wallet.consolidateMarket' ||
    method === 'wallet.consolidatePreview' ||
    method === 'wallet.retireCondition' ||
    method === 'wallet.claimPosition' ||
    method === 'wallet.removePreview' ||
    method === 'wallet.removePosition' ||
    method === 'order.roll' ||
    method === 'order.rolls' ||
    method === 'order.submit' ||
    method === 'order.fee-preview'
  )
}

async function dispatchNativePaymentRequest(
  command: Extract<
    DaemonCommand,
    {
      method:
        | 'wallet.request.create'
        | 'wallet.request.status'
        | 'wallet.request.list'
        | 'wallet.request.recover'
    }
  >,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const params: unknown = command.params
  if (
    params !== undefined &&
    (typeof params !== 'object' || params === null || Array.isArray(params))
  )
    return {
      ok: false,
      code: 'invalid-payment-request',
      error: 'invalid native payment request command',
    }
  const row = (params ?? {}) as Record<string, unknown>
  const validId = (value: unknown) =>
    typeof value === 'string' && value.length > 0 && Buffer.byteLength(value) <= 256
  let valid: boolean
  switch (command.method) {
    case 'wallet.request.create':
      valid =
        Object.keys(row).every((key) => key === 'requestId') &&
        (row.requestId === undefined || validId(row.requestId))
      break
    case 'wallet.request.status':
    case 'wallet.request.recover':
      valid = Object.keys(row).length === 1 && validId(row.requestId)
      break
    case 'wallet.request.list':
      valid =
        Object.keys(row).every((key) => key === 'cursor' || key === 'pageSize') &&
        (row.cursor === undefined ||
          row.cursor === null ||
          (typeof row.cursor === 'string' && Buffer.byteLength(row.cursor) <= 4096)) &&
        (row.pageSize === undefined ||
          (Number.isSafeInteger(row.pageSize) &&
            Number(row.pageSize) >= 1 &&
            Number(row.pageSize) <= 256))
      break
  }
  if (!valid)
    return {
      ok: false,
      code: 'invalid-payment-request',
      error: 'invalid native payment request command',
    }
  if (deps.nativePaymentRequests === undefined)
    return {
      ok: false,
      code: 'payment-request-unavailable',
      error: 'native payment request service is unavailable',
    }
  try {
    switch (command.method) {
      case 'wallet.request.create':
        return { ok: true, result: await deps.nativePaymentRequests.create(command.params) }
      case 'wallet.request.status':
        return { ok: true, result: await deps.nativePaymentRequests.status(command.params) }
      case 'wallet.request.recover':
        return { ok: true, result: await deps.nativePaymentRequests.recover(command.params) }
      case 'wallet.request.list':
        return {
          ok: true,
          result: await deps.nativePaymentRequests.list({
            cursor: command.params?.cursor ?? null,
            limit: command.params?.pageSize,
          }),
        }
    }
  } catch {
    return {
      ok: false,
      code: 'payment-request-failed',
      error: 'native payment request command failed',
    }
  }
}

type NativeLightningInvoiceCommand = Extract<
  DaemonCommand,
  {
    method:
      | 'wallet.onchain.deposit'
      | 'wallet.onchain.show'
      | 'wallet.onchain.recover'
      | 'wallet.invoice.create'
      | 'wallet.invoice.show'
      | 'wallet.invoice.hide'
      | 'wallet.invoice.replace'
  }
>

async function dispatchNativeLightningInvoice(
  command: NativeLightningInvoiceCommand,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  if (!isValidNativeLightningInvoiceParams(command.method, command.params as unknown)) {
    if (command.method.startsWith('wallet.onchain.'))
      return { ok: false, error: 'Invalid on-chain deposit request' }
    return invalidNativeLightningInvoiceRequest()
  }

  if (!(await readProfile())) {
    return { ok: false, error: 'daemon profile is not initialized' }
  }
  const ops = deps.nativeLightningOps
  if (!ops) return { ok: false, error: 'native Lightning invoice operations are unavailable' }

  try {
    switch (command.method) {
      case 'wallet.onchain.show':
      case 'wallet.onchain.deposit':
      case 'wallet.onchain.recover': {
        if (!ops.onchain) throw new Error('Unavailable')
        if (command.method === 'wallet.onchain.show') {
          const result = await ops.onchain.show(command.params.quoteRecordId)
          return result ? { ok: true, result } : { ok: false, error: 'Deposit not found' }
        }
        const result =
          command.method === 'wallet.onchain.deposit'
            ? await ops.onchain.deposit(command.params.amountSat)
            : await ops.onchain.recover(command.params.quoteId, command.params.counterStart)
        deps.triggerCustodyRecovery?.()
        return { ok: true, result }
      }
      case 'wallet.invoice.create': {
        const invoice = await ops.createInvoice(command.params.amountMsat)
        deps.triggerCustodyRecovery?.()
        return { ok: true, result: invoice }
      }
      case 'wallet.invoice.show': {
        const invoice = await ops.showInvoice(command.params.quoteRecordId)
        return invoice === null
          ? { ok: false, code: 'invoice-not-found', error: 'invoice was not found' }
          : { ok: true, result: invoice }
      }
      case 'wallet.invoice.hide':
        return { ok: true, result: await ops.hideInvoice(command.params.quoteRecordId) }
      case 'wallet.invoice.replace': {
        const replacement = await ops.replaceInvoice(
          command.params.quoteRecordId,
          command.params.amountMsat,
        )
        deps.triggerCustodyRecovery?.()
        return { ok: true, result: replacement }
      }
    }
  } catch (error) {
    if (error instanceof NativeMintPaymentAmountError) return nativeMintPaymentAmountFailure(error)
    if (error instanceof OnchainDepositError) return { ok: false, error: error.message }
    if (command.method.startsWith('wallet.onchain.'))
      return { ok: false, error: 'On-chain deposit failed. Check the saved quote before retrying.' }
    return {
      ok: false,
      code: 'invoice-operation-failed',
      error: 'Invoice operation failed. Inspect saved invoices before retrying.',
    }
  }
}

function isValidNativeLightningInvoiceParams(
  method: NativeLightningInvoiceCommand['method'],
  value: unknown,
): boolean {
  if (!isRpcRecord(value)) return false
  switch (method) {
    case 'wallet.onchain.deposit':
      return isPositiveSafeMsat(value.amountSat) && Number.isSafeInteger(value.amountSat * 1000)
    case 'wallet.onchain.recover':
      const { counterStart: start = 0 } = value
      return (
        typeof value.quoteId === 'string' &&
        !!value.quoteId.trim() &&
        typeof start === 'number' &&
        Number.isInteger(start) &&
        start >= 0 &&
        start <= NUT20_QUOTE_KEY_COUNTER_MAX
      )
    case 'wallet.invoice.create':
      return isPositiveSafeMsat(value.amountMsat)
    case 'wallet.onchain.show':
    case 'wallet.invoice.show':
    case 'wallet.invoice.hide':
      return isNativeInvoiceRecordId(value.quoteRecordId)
    case 'wallet.invoice.replace':
      return isNativeInvoiceRecordId(value.quoteRecordId) && isPositiveSafeMsat(value.amountMsat)
  }
  return false
}

function invalidNativeLightningInvoiceRequest(): DaemonResponse {
  return {
    ok: false,
    code: 'invalid-invoice-request',
    error: 'Invoice request is invalid',
  }
}

function isNativeInvoiceRecordId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

type NativeWalletPaymentCommand = Extract<
  DaemonCommand,
  {
    method: 'wallet.onchain.quote' | 'wallet.pay.quote' | 'wallet.pay.execute' | 'wallet.pay.status'
  }
>

async function dispatchNativeWalletPayment(
  command: NativeWalletPaymentCommand,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const params = command.params as unknown
  if (!isRpcRecord(params)) return invalidNativeWalletPaymentRequest()
  if (command.method === 'wallet.pay.quote') {
    if (
      typeof params.invoice !== 'string' ||
      params.invoice.length === 0 ||
      params.invoice.length > 10_000 ||
      params.invoice.trim() !== params.invoice
    ) {
      return invalidNativeWalletPaymentRequest()
    }
  } else if (command.method === 'wallet.onchain.quote') {
    const { address, amountSat, feeIndex, quoteId } = command.params
    if (
      typeof address !== 'string' ||
      !address.trim() ||
      address.length > 10000 ||
      !isPositiveSafeMsat(amountSat) ||
      !Number.isSafeInteger(amountSat * 1000) ||
      (quoteId !== undefined &&
        (typeof quoteId !== 'string' ||
          !quoteId ||
          quoteId.length > 2048 ||
          feeIndex === undefined)) ||
      (feeIndex !== undefined &&
        (!Number.isInteger(feeIndex) || feeIndex < 0 || feeIndex > 0xffff_ffff))
    )
      return invalidNativeWalletPaymentRequest()
  } else if (command.method === 'wallet.pay.execute') {
    if (!isWalletPaymentQuote(params.consent)) return invalidNativeWalletPaymentRequest()
  } else if (!isWalletPaymentOperationId(params.operationId)) {
    return invalidNativeWalletPaymentRequest()
  }

  if (!(await readProfile())) {
    return { ok: false, error: 'daemon profile is not initialized' }
  }
  const ops = deps.nativeWalletPaymentOps
  if (!ops) {
    return { ok: false, code: 'wallet-payment-unavailable', error: 'Wallet payment is unavailable' }
  }

  switch (command.method) {
    case 'wallet.onchain.quote':
    case 'wallet.pay.quote':
      try {
        if (command.method === 'wallet.onchain.quote')
          return { ok: true, result: await ops.quoteOnchain(command.params) }
        return { ok: true, result: await ops.quote({ invoice: params.invoice as string }) }
      } catch (error) {
        if (error instanceof WithdrawalError)
          return {
            ok: false,
            error: error.message,
            ...(error.feeOptions && { result: { feeOptions: error.feeOptions } }),
          }
        if (error instanceof NativeMintPaymentAmountError) {
          return nativeMintPaymentAmountFailure(error)
        }
        const repair = walletRefusalResponse(error, USE_SMALLER_AMOUNT)
        if (repair !== null) return repair
        return {
          ok: false,
          code: 'wallet-payment-quote-unavailable',
          error:
            command.method === 'wallet.onchain.quote'
              ? 'Withdrawal quote unavailable. No payment was started.'
              : 'Invoice payment quote is unavailable; no payment was started',
        }
      }
    case 'wallet.pay.execute': {
      const consent = params.consent as WalletPaymentQuote
      try {
        const result = await ops.pay({
          ...consent,
          approvedMaxDebitMsat: consent.totalWalletDebitMsat,
        })
        return result.state === 'unpaid' && result.unpaidReason === 'mint-limit'
          ? nativeMintPaymentLimitReachedFailure(result)
          : { ok: true, result }
      } catch (error) {
        if (error instanceof NativeMintPaymentAmountError)
          return nativeMintPaymentAmountFailure(error)
        const repair = walletRefusalResponse(error, USE_SMALLER_AMOUNT)
        if (repair !== null) return repair
        return {
          ok: false,
          code: 'wallet-payment-unconfirmed',
          error: 'Wallet payment could not be confirmed; inspect status before retrying',
          result: { operationId: consent.operationId },
        }
      } finally {
        deps.triggerCustodyRecovery?.()
      }
    }
    case 'wallet.pay.status':
      try {
        return {
          ok: true,
          result: await ops.status({ operationId: params.operationId as string }),
        }
      } catch {
        return {
          ok: false,
          code: 'wallet-payment-status-unavailable',
          error: 'Wallet payment status is unavailable',
        }
      }
  }
  return invalidNativeWalletPaymentRequest()
}

function invalidNativeWalletPaymentRequest(): DaemonResponse {
  return {
    ok: false,
    code: 'invalid-wallet-payment-request',
    error: 'Wallet payment request is invalid',
  }
}

type ParticipationScoreCommand = Extract<
  DaemonCommand,
  { method: 'score.show' | 'score.history' | 'score.quote' | 'score.buy' | 'score.status' }
>

interface ParticipationScoreContext {
  readonly engineBaseUrl: string
  readonly accountSubject: string
  readonly walletId: string
  readonly mintUrl: string
}

function readParticipationScoreHistory(
  client: EngineClientLike,
): Promise<ParticipationScoreHistoryResponse> {
  if (!client.getParticipationScoreHistory) throw new Error('Score history is unavailable')
  return client.getParticipationScoreHistory()
}

/** Handle native Score reads and explicitly approved Score purchases. */
async function dispatchParticipationScore(
  command: ParticipationScoreCommand,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const profile = await readProfile()
  if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
  const secrets = await readSecrets()
  if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
  const client = await createEngineClient(deps, {
    baseUrl: profile.engineBaseUrl,
    nostrSecretKeyHex: secrets.nostrSecretKeyHex,
  })
  if (command.method === 'score.show' || command.method === 'score.history') {
    try {
      return {
        ok: true,
        result:
          command.method === 'score.show'
            ? await client.getParticipationScore()
            : await readParticipationScoreHistory(client),
      }
    } catch {
      return {
        ok: false,
        code: 'score-unavailable',
        error: 'Participation Score is unavailable',
      }
    }
  }

  const context = readParticipationScoreContext(
    profile.engineBaseUrl,
    profile.mintUrl,
    secrets.nostrPublicKeyHex,
    deps,
  )
  if (context === null) {
    return {
      ok: false,
      code: 'score-wallet-unavailable',
      error: 'Participation Score requires the configured wallet custody profile',
    }
  }

  if (command.method === 'score.quote') {
    const params = command.params as unknown
    if (
      !isRpcRecord(params) ||
      !isTransferId(params.deliveryId) ||
      !isPositiveSafeScore(params.scorePoints)
    ) {
      return {
        ok: false,
        code: 'invalid-score-purchase',
        error: 'Score purchase request is invalid',
      }
    }
    const amountMsat = scorePointsToMsat(params.scorePoints)
    if (amountMsat === null) {
      return {
        ok: false,
        code: 'invalid-score-purchase',
        error: 'Score purchase amount is invalid',
      }
    }
    try {
      const score = await client.getParticipationScore()
      if (!isParticipationScoreForAccount(score, context.accountSubject)) {
        return { ok: false, code: 'score-account-mismatch', error: 'Score account context changed' }
      }
      const cost = await (deps.participationScoreOps?.quote ?? quoteParticipationScoreCashu)({
        amountMsat,
        profile,
        secrets,
        deps,
      })
      if (!isScorePurchaseCost(cost, amountMsat)) {
        return {
          ok: false,
          code: 'score-quote-invalid',
          error: 'The wallet returned an invalid Score purchase quote',
        }
      }
      return {
        ok: true,
        result: {
          request: {
            deliveryId: params.deliveryId,
            scorePoints: params.scorePoints,
            amountMsat,
            purchasedTotalEpoch: score.purchasedTotal,
            ...context,
          },
          cost,
        },
      }
    } catch (error) {
      const repair = walletRefusalResponse(error, COMBINE_PROOFS)
      if (repair !== null) return repair
      return {
        ok: false,
        code: 'score-quote-unavailable',
        error: 'Participation Score purchase cost is unavailable',
      }
    }
  }

  const consent = decodeScorePurchaseConsent(command.params?.consent)
  if (consent === null) {
    return { ok: false, code: 'invalid-score-purchase', error: 'Score purchase consent is invalid' }
  }
  if (!scoreConsentMatchesContext(consent, context)) {
    return {
      ok: false,
      code: 'score-consent-context-mismatch',
      error: 'Score purchase consent belongs to a different engine, account, wallet, or mint',
    }
  }
  const { request, cost } = consent
  const recipientClient = {
    getDurableRecipientDeliveryStatus: (deliveryId: string) => {
      if (client.getDurableRecipientDeliveryStatus === undefined) {
        throw new Error('engine does not support durable recipient delivery status')
      }
      return client.getDurableRecipientDeliveryStatus(deliveryId)
    },
    submitDurableRecipientDelivery: (submission: DurableRecipientDeliverySubmission) => {
      if (client.submitDurableRecipientDelivery === undefined) {
        throw new Error('engine does not support durable recipient delivery submission')
      }
      return client.submitDurableRecipientDelivery(submission)
    },
  }

  let remoteStatus: DurableRecipientDeliveryStatus | null
  try {
    remoteStatus = await readParticipationScoreDeliveryStatus({
      deliveryId: request.deliveryId,
      accountSubject: context.accountSubject,
      amountMsat: request.amountMsat,
      mintUrl: context.mintUrl,
      client: recipientClient,
    })
  } catch {
    return {
      ok: false,
      code: 'score-status-unavailable',
      error: 'Participation Score delivery status is unavailable; no new payment was started',
    }
  }
  if (
    remoteStatus !== null &&
    (remoteStatus.state === 'credited' || command.method === 'score.status')
  ) {
    return {
      ok: true,
      result: scoreDeliveryStatusResult(consent, remoteStatus.state, remoteStatus.result),
    }
  }
  if (command.method === 'score.status') {
    return {
      ok: true,
      result: scoreDeliveryStatusResult(consent, 'not-found', null),
    }
  }

  if (remoteStatus === null) {
    let score: ParticipationScoreResponse
    try {
      score = await client.getParticipationScore()
    } catch {
      return {
        ok: false,
        code: 'score-unavailable',
        error: 'Current Participation Score is unavailable; no new payment was started',
      }
    }
    if (
      !isParticipationScoreForAccount(score, context.accountSubject) ||
      score.purchasedTotal !== request.purchasedTotalEpoch
    ) {
      return {
        ok: false,
        code: 'score-consent-stale',
        error: 'Participation Score changed after this quote; create a new quote before payment',
      }
    }
  }
  try {
    const delivery = await (deps.participationScoreOps?.deliver ?? deliverParticipationScoreCashu)({
      deliveryId: request.deliveryId,
      accountSubject: context.accountSubject,
      amountMsat: request.amountMsat,
      purchasedTotalEpoch: request.purchasedTotalEpoch,
      maxWalletDebitMsat: cost.totalWalletDebitMsat,
      requireExactRequest: true,
      retryOnly: remoteStatus !== null,
      profile,
      secrets,
      client: recipientClient,
      deps,
    })
    return {
      ok: true,
      result: {
        deliveryId: delivery.deliveryId,
        transferId: delivery.transferId,
        scorePoints: request.scorePoints,
        amountMsat: request.amountMsat,
        totalWalletDebitMsat: cost.totalWalletDebitMsat,
        state: delivery.state,
      },
    }
  } catch (error) {
    if (error instanceof ParticipationScoreRetryUnavailableError && remoteStatus !== null) {
      return {
        ok: true,
        result: scoreDeliveryStatusResult(consent, remoteStatus.state, remoteStatus.result),
      }
    }
    const repair = walletRefusalResponse(error, COMBINE_PROOFS)
    if (repair !== null) return repair
    const message =
      error instanceof Error &&
      (error.message === 'outgoing wallet debit exceeds the approved maximum' ||
        error.message === 'Participation Score purchase conflicts with the active delivery')
        ? error.message
        : 'Participation Score purchase could not be confirmed; reuse the same quote to check status'
    return { ok: false, code: 'score-purchase-unconfirmed', error: message }
  } finally {
    deps.triggerCustodyRecovery?.()
  }
}

function readParticipationScoreContext(
  engineBaseUrl: string,
  mintUrl: string,
  accountSubject: string,
  deps: DispatchDependencies,
): ParticipationScoreContext | null {
  const fence = deps.getCustodyFence?.()
  const prefix = 'custody:wallet:'
  if (fence === undefined || !fence.scopeId.startsWith(prefix)) return null
  const walletId = fence.scopeId.slice(prefix.length)
  if (!/^[0-9a-f]{64}$/.test(walletId)) return null
  return { engineBaseUrl, accountSubject, walletId, mintUrl }
}

function decodeScorePurchaseConsent(value: unknown): ScorePurchaseConsent | null {
  if (!isRpcRecord(value) || !isRpcRecord(value.request) || !isRpcRecord(value.cost)) return null
  const request = value.request
  const cost = value.cost
  if (
    !isTransferId(request.deliveryId) ||
    !isPositiveSafeScore(request.scorePoints) ||
    !isPositiveSafeMsat(request.amountMsat) ||
    !Number.isSafeInteger(request.purchasedTotalEpoch) ||
    (request.purchasedTotalEpoch as number) < 0 ||
    typeof request.engineBaseUrl !== 'string' ||
    typeof request.accountSubject !== 'string' ||
    typeof request.walletId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(request.walletId) ||
    typeof request.mintUrl !== 'string' ||
    !isNonNegativeSafeInteger(cost.sendPreparationFeeMsat) ||
    !isPositiveSafeMsat(cost.totalWalletDebitMsat)
  ) {
    return null
  }
  const amountMsat = scorePointsToMsat(request.scorePoints)
  if (
    amountMsat === null ||
    amountMsat !== request.amountMsat ||
    cost.amountMsat !== request.amountMsat ||
    cost.totalWalletDebitMsat !== request.amountMsat + cost.sendPreparationFeeMsat
  ) {
    return null
  }
  return value as unknown as ScorePurchaseConsent
}

function scoreConsentMatchesContext(
  consent: ScorePurchaseConsent,
  context: ParticipationScoreContext,
): boolean {
  return (
    consent.request.engineBaseUrl === context.engineBaseUrl &&
    consent.request.accountSubject === context.accountSubject &&
    consent.request.walletId === context.walletId &&
    consent.request.mintUrl === context.mintUrl
  )
}

function isScorePurchaseCost(
  value: { amountMsat: number; sendPreparationFeeMsat: number; totalWalletDebitMsat: number },
  amountMsat: number,
): boolean {
  return (
    value.amountMsat === amountMsat &&
    isNonNegativeSafeInteger(value.sendPreparationFeeMsat) &&
    isPositiveSafeMsat(value.totalWalletDebitMsat) &&
    Number.isSafeInteger(amountMsat + value.sendPreparationFeeMsat) &&
    value.totalWalletDebitMsat === amountMsat + value.sendPreparationFeeMsat
  )
}

function isParticipationScoreForAccount(
  score: ParticipationScoreResponse,
  accountSubject: string,
): boolean {
  return (
    score.pubkey === accountSubject &&
    Number.isSafeInteger(score.purchasedTotal) &&
    score.purchasedTotal >= 0
  )
}

function isPositiveSafeScore(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

function scorePointsToMsat(scorePoints: number): number | null {
  const amountMsat = scorePoints * 1_000
  return Number.isSafeInteger(amountMsat) ? amountMsat : null
}

function scoreDeliveryStatusResult(
  consent: ScorePurchaseConsent,
  state: DurableRecipientDeliveryStatus['state'] | 'not-found',
  recipientResult: DurableRecipientDeliveryStatus['result'] | null,
) {
  return {
    deliveryId: consent.request.deliveryId,
    transferId: consent.request.deliveryId,
    scorePoints: consent.request.scorePoints,
    amountMsat: consent.request.amountMsat,
    totalWalletDebitMsat: consent.cost.totalWalletDebitMsat,
    state,
    ...(recipientResult === null
      ? {}
      : {
          creditedAmountMsat: recipientResult.creditedAmount,
          receiveFeeMsat: recipientResult.receiveFee,
        }),
  }
}

function assertNeverShareState(_state: never): never {
  throw new Error('Unexpected funder share state')
}

const OWN_SHARES_TIMEOUT_MS = 30_000

async function ownShares(client: EngineClientLike) {
  if (!client.getOwnFunderShares) throw new Error('Missing share endpoint')
  const shares: NonNullable<FunderSharesResult['shares']> = []
  const signal = AbortSignal.timeout(OWN_SHARES_TIMEOUT_MS)
  const seen = new Set<string>()
  let cursor: string | undefined
  for (;;) {
    const page = await client.getOwnFunderShares({ cursor, pageSize: 200 }, signal)
    for (const { conditionId, amountMsat, state } of page.shares)
      shares.push({ conditionId, amountMsat, state })
    if (page.nextCursor === null) return shares
    if (seen.has(page.nextCursor)) throw new Error('Repeated share cursor')
    seen.add(page.nextCursor)
    cursor = page.nextCursor
  }
}

// Concurrent callers share this explicit action. No queued retry after a lost response.
const cashOutCalls = new Map<string, Promise<DaemonResponse>>()

async function dispatchFunderShares(
  command: Extract<
    DaemonCommand,
    {
      method: 'numeric.market' | 'numeric.collect' | 'funder-shares.list' | 'funder-shares.cash-out'
    }
  >,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const params = command.params
  if (
    command.method === 'funder-shares.list'
      ? params !== undefined
      : !isRpcRecord(params) ||
        !isCanonicalConditionId(params.conditionId) ||
        (command.method === 'numeric.collect'
          ? Object.keys(params).length !== 2 || !isNumericPage(command.params.page)
          : Object.keys(params).length !== 1)
  )
    return { ok: false, code: 'invalid-funder-share', error: 'Invalid funder share request.' }
  try {
    const profile = await readProfile()
    if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
    const secrets = await readSecrets()
    if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
    if (!deps.getCustodyFence)
      return { ok: false, error: 'funder shares require custody authority' }
    const fence = deps.getCustodyFence()
    const storage = createDaemonStateSqliteSession(profileDir())
    const accountSubject = secrets.nostrPublicKeyHex
    const client = await createEngineClient(deps, {
      baseUrl: profile.engineBaseUrl,
      nostrSecretKeyHex: secrets.nostrSecretKeyHex,
    })
    if (command.method === 'funder-shares.list') {
      const unfinished = await withDurableCustodyFencedRead(storage, fence, Date.now(), (db) =>
        unfinishedFunderShares(db, fence.scopeId, accountSubject),
      )
      try {
        return { ok: true, result: { shares: await ownShares(client), unfinished } }
      } catch {
        // The open payments of this wallet stay visible.
        return {
          ok: false,
          code: 'funder-share-unavailable',
          error: 'The engine gave no valid list of funder shares.',
          result: { shares: null, unfinished },
        }
      }
    }
    const { conditionId } = command.params
    const seed = Buffer.from(secrets.walletSeedHex, 'hex')
    const scope = {
      walletId: deriveDurableCustodyWalletId(seed),
      accountSubject,
      conditionId,
    }
    const mintUrl = profile.mintUrl
    const pages = (page?: number) => {
      const read = (db: DatabaseSync) =>
        numericPages(db, fence.scopeId, { ...scope, mintUrl, page })
      return withDurableCustodyFencedRead(storage, fence, Date.now(), read, { snapshot: true })
    }
    const allocation = async () =>
      (await client.getNumericAllocation(conditionId)) ?? { state: 'unregistered' as const }
    if (command.method === 'numeric.market') {
      const { openPage, unknownPages } = await pages()
      const head = await (deps.marketFundingOps?.head ?? readMarketFundingHeadCashu)({
        ...scope,
        divisibility: NUMERIC_MARKET_DIVISIBILITY,
        profile,
        deps,
      })
      let payment = null
      if (head) {
        const { transferId, deliveryState, createdAtMs, amountMsat } = head
        payment = { transferId, deliveryState, createdAtMs, amountMsat }
      }
      const result = { allocation: await allocation(), payment, openPage, unknownPages }
      return { ok: true, result }
    }
    const page = command.method === 'numeric.collect' ? command.params.page : undefined
    const key = JSON.stringify([profileDir(), fence.fencingEpoch, scope, mintUrl, page])
    const existing = cashOutCalls.get(key)
    if (existing) return await existing
    const answer = (amountMsat: number, state: FunderSharePaymentResult['state']) => ({
      ok: true as const,
      result: { conditionId, amountMsat, state },
    })
    const store = createNativeFunderShareStore(storage, fence)
    const collect = async (page: number): Promise<DaemonResponse> => {
      const { openPage, unknownPages, plans, paid } = await pages(page)
      const status = (result: number | 'pending' | 'paid-elsewhere') => ({
        ok: true,
        result:
          typeof result === 'number'
            ? { page, state: 'paid', amountMsat: result }
            : { page, state: result },
      })
      if (paid !== undefined) return status(paid)
      if (unknownPages.includes(page)) return status('paid-elsewhere')
      let amountMsat = plans.at(-1)?.preview.amountMsat
      if (amountMsat === undefined) {
        const current = await allocation()
        const show = (allocation: unknown) => ({
          ok: true,
          result: { state: 'allocation', allocation },
        })
        if (openPage) return show(current)
        if (current.state === 'returning' && current.page === page) amountMsat = current.amountMsat
        else if (current.state !== 'receiving' || page !== 1) return show(current)
        if (!amountMsat) {
          const reply = await client.returnNumericAllocation(conditionId, { page, outputs: [] })
          return show(('allocation' in reply && reply.allocation) || (await allocation()))
        }
        const fetch = deps.fetchConsolidationCondition
        if (!(await mintKnowsCondition({ mintUrl, conditionId, fetch })))
          return { ok: false, code: 'market-not-found', error: 'Unknown market at this mint.' }
      }
      const mint = deps.createCashuMint?.(mintUrl) ?? new Mint(mintUrl)
      const input = { ...scope, mintUrl, page, plans, seed, amountMsat, store, mint }
      return status(await cashOutFunderShare({ ...input, engine: client }))
    }
    const pay = async (): Promise<DaemonResponse<FunderSharePaymentResult>> => {
      // A change of the selected mint must not strand or hide an earlier payment.
      const earlierMint = await withDurableCustodyFencedRead(storage, fence, Date.now(), (db) =>
        funderShareMint(db, fence.scopeId, accountSubject, conditionId),
      )
      const mintUrl = earlierMint ?? profile.mintUrl
      const local = await store.load({ ...scope, mintUrl })
      if (local.state !== 'open') return answer(local.amountMsat, local.state)
      // A lost 200 may already show as paid or disappear from the account list.
      let amountMsat = local.plans.at(-1)?.preview.amountMsat
      if (amountMsat === undefined) {
        const share = (await ownShares(client)).find((s) => s.conditionId === conditionId)
        if (!share) return answer(0, 'not-payable')
        switch (share.state) {
          case 'payable':
            amountMsat = share.amountMsat
            break
          case 'paid':
            return answer(share.amountMsat, 'paid-elsewhere')
          case 'none':
          case 'accruing':
            return answer(share.amountMsat, 'not-payable')
          default:
            return assertNeverShareState(share.state)
        }
        // The first plan fixes the mint. The engine pays only at the mint of the market.
        if (
          !(await mintKnowsCondition({
            mintUrl,
            conditionId,
            fetch: deps.fetchConsolidationCondition,
          }))
        )
          return {
            ok: false,
            code: 'market-not-found',
            error: `The selected mint does not have market ${conditionId}. Select the mint of the market.`,
          }
      }
      if (!client.requestFunderSharePayment) throw new Error('Missing payment endpoint')
      const state = await cashOutFunderShare({
        seed,
        mintUrl,
        accountSubject,
        conditionId,
        amountMsat,
        store,
        mint: deps.createCashuMint?.(mintUrl) ?? new Mint(mintUrl),
        engine: { requestFunderSharePayment: client.requestFunderSharePayment.bind(client) },
      })
      return answer(amountMsat, state)
    }
    const payment = page === undefined ? pay() : collect(page)
    cashOutCalls.set(key, payment)
    try {
      return await payment
    } finally {
      cashOutCalls.delete(key)
    }
  } catch (error) {
    if (command.method === 'numeric.market' || command.method === 'numeric.collect') {
      const failure = {
        ok: false,
        code: 'allocation-unavailable',
        error: 'Allocation unavailable.',
      }
      return walletRefusalResponse(error) ?? failure
    }
    return {
      ok: false,
      code: 'funder-share-unavailable',
      error: 'Funder share request could not be confirmed.',
    }
  }
}

type MarketFundingCommand = Extract<
  DaemonCommand,
  { method: 'market.funding.quote' | 'market.funding.head' | 'market.fund' }
>

/** Resolve product authority at the daemon boundary. The caller cannot choose the subject. */
async function dispatchMarketFunding(
  command: MarketFundingCommand,
  deps: DispatchDependencies,
): Promise<DaemonResponse> {
  const params = command.params as unknown
  if (!isRpcRecord(params) || !isCanonicalConditionId(params.conditionId)) {
    return { ok: false, code: 'invalid-market-funding', error: 'conditionId is invalid' }
  }
  const conditionId = params.conditionId
  if (command.method === 'market.funding.quote') {
    if (!isPositiveSafeMsat(params.requestedAmountMsat)) {
      return { ok: false, code: 'invalid-market-funding', error: 'requestedAmountMsat is invalid' }
    }
  }
  if (command.method === 'market.fund') {
    const attempt = params.attempt
    if (
      !isRpcRecord(attempt) ||
      (attempt.kind === 'begin'
        ? !isTransferId(attempt.newAttemptId) ||
          (attempt.expectedPreviousTransferId !== null &&
            !isTransferId(attempt.expectedPreviousTransferId)) ||
          typeof attempt.requestedAmount !== 'string' ||
          !/^[1-9][0-9]*$/.test(attempt.requestedAmount) ||
          !isPositiveSafeMsat(Number(attempt.requestedAmount))
        : attempt.kind !== 'resume' || !isTransferId(attempt.transferId))
    ) {
      return { ok: false, code: 'invalid-market-funding', error: 'funding attempt is invalid' }
    }
    if (params.maxWalletDebitMsat !== undefined && !isPositiveSafeMsat(params.maxWalletDebitMsat)) {
      return { ok: false, code: 'invalid-market-funding', error: 'maxWalletDebitMsat is invalid' }
    }
  }

  const profile = await readProfile()
  if (!profile) return { ok: false, error: 'daemon profile is not initialized' }
  if (!(await readSelectedDaemonSigner()).enabled)
    return { ok: false, code: 'signer-disconnected', error: 'Application signer is disconnected.' }
  const secrets = await readSecrets()
  if (!secrets) return { ok: false, error: 'daemon secrets are not initialized' }
  if (!deps.getCustodyFence) {
    return { ok: false, error: 'market funding requires custody authority' }
  }
  const client = await createEngineClient(deps, {
    baseUrl: profile.engineBaseUrl,
    nostrSecretKeyHex: secrets.nostrSecretKeyHex,
  })
  let market: unknown
  try {
    market = await loadMarket(client, conditionId)
    if (market === null) {
      const registration = await client.getMarketRegistration?.(conditionId)
      if (isNumericRegistration(registration)) market = registration
    }
  } catch {
    return {
      ok: false,
      code: 'market-funding-unavailable',
      error: 'market funding metadata is unavailable',
    }
  }
  if (market === null) {
    return { ok: false, code: 'market-not-found', error: 'market was not found' }
  }
  let divisibility: number
  let outcomeCount: number
  try {
    if (!isRpcRecord(market) || market.baseAsset !== 'sat') {
      throw new Error('unsupported market')
    }
    if (market.conditionId !== conditionId) {
      throw new Error('market condition mismatch')
    }
    if (parseMarketDivisibility(market.divisibility) === null) {
      throw new Error('market divisibility is invalid')
    }
    divisibility = normalizeMarketDivisibility(market.divisibility, 'sat')
    if (isNumericRegistration(market) || divisibility === NUMERIC_MARKET_DIVISIBILITY)
      requireNumericMarketRegistration(market, conditionId)
    outcomeCount = parseMarketOutcomes(market).length
  } catch {
    return { ok: false, code: 'invalid-market', error: 'market funding metadata is invalid' }
  }
  const product = {
    accountSubject: secrets.nostrPublicKeyHex,
    conditionId,
    divisibility,
    outcomeCount,
    profile,
    deps,
  }
  if (command.method === 'market.funding.head') {
    try {
      const head = await (deps.marketFundingOps?.head ?? readMarketFundingHeadCashu)(product)
      if (head === null) return { ok: true, result: null }
      const { transferId, revision, deliveryState, createdAtMs } = head
      return { ok: true, result: { transferId, revision, deliveryState, createdAtMs } }
    } catch {
      return {
        ok: false,
        code: 'market-funding-unavailable',
        error: 'market funding head is unavailable',
      }
    }
  }
  if (command.method === 'market.funding.quote') {
    try {
      requireNewFundingAmount(command.params.requestedAmountMsat, divisibility)
      const quote = await (deps.marketFundingOps?.quote ?? quoteMarketFundingCashu)({
        requestedAmountMsat: params.requestedAmountMsat as number,
        outcomeCount,
        profile,
        secrets,
        deps,
      })
      return {
        ok: true,
        result: {
          grossFundingMsat: quote.grossFundingMsat,
          sendPreparationFeeMsat: quote.sendPreparationFeeMsat,
          estimatedRecipientReceiveFeeMsat: quote.estimatedRecipientReceiveFeeMsat,
          totalWalletDebitMsat: quote.totalWalletDebitMsat,
          netFundingMsat: quote.netFundingMsat,
        },
      }
    } catch (error) {
      const repair = walletRefusalResponse(error, COMBINE_PROOFS)
      if (repair !== null) return repair
      const refusal = safeMarketFundingRefusal(error)
      if (refusal !== null) {
        return { ok: false, code: 'market-funding-refused', error: refusal }
      }
      return {
        ok: false,
        code: 'market-funding-unavailable',
        error: 'market funding quote is unavailable',
      }
    }
  }
  if (
    client.getDurableRecipientDeliveryStatus === undefined ||
    client.submitDurableRecipientDelivery === undefined
  ) {
    return {
      ok: false,
      code: 'market-funding-unavailable',
      error: 'engine does not support durable funding delivery',
    }
  }
  const attempt = command.params.attempt
  try {
    const delivery = await (deps.marketFundingOps?.deliver ?? deliverMarketFundingCashu)({
      ...product,
      attempt,
      maxWalletDebitMsat: command.params.maxWalletDebitMsat,
      secrets,
      client: {
        getDurableRecipientDeliveryStatus: (id) => client.getDurableRecipientDeliveryStatus!(id),
        submitDurableRecipientDelivery: (submission) =>
          client.submitDurableRecipientDelivery!(submission),
      },
    })
    return {
      ok: true,
      result: {
        deliveryId: delivery.deliveryId,
        transferId: delivery.transferId,
        state: delivery.state,
      },
    }
  } catch (error) {
    const repair = walletRefusalResponse(error, COMBINE_PROOFS)
    if (repair !== null) return repair
    const attemptId = attempt.kind === 'begin' ? attempt.newAttemptId : attempt.transferId
    const refusal = safeMarketFundingRefusal(error)
    return {
      ok: false,
      code: refusal === null ? 'market-funding-unconfirmed' : 'market-funding-refused',
      error: refusal ?? 'Market funding could not be confirmed. Retry the same attempt.',
      result:
        refusal === 'market funding predecessor requires reclaim' &&
        attempt.kind === 'begin' &&
        attempt.expectedPreviousTransferId
          ? { reclaimTransferId: attempt.expectedPreviousTransferId }
          : { attemptId },
    }
  }
}

function isRpcRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function isCanonicalConditionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
}

function isTransferId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(value)
}

function isPositiveSafeMsat(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0
}

function safeMarketFundingRefusal(error: unknown): string | null {
  if (error instanceof Error) {
    if (error.message === 'market funding predecessor requires reclaim') return error.message
    if (error.message === 'market funding recipient integrity conflict') return error.message
    if (error.message === 'market funding predecessor is not credited') return error.message
    if (error.message === 'market funding wallet debit exceeds the approved maximum')
      return error.message
    if (error.message === 'market funding requires an approved maximum wallet debit')
      return error.message
    if (error.message === 'market funding amount is too small after the receive fee')
      return error.message
    if (error.message === 'market funding amount differs from the saved payment')
      return error.message
    if (error.message === 'invalid numeric funding amount') return error.message
    if (error.message === 'market funding head changed') return error.message
  }
  return null
}

function rejectUnsupportedPublicOrder(command: DaemonCommand): DaemonResponse | null {
  if (command.method !== 'order.submit' && command.method !== 'order.fee-preview') return null
  const timeInForce =
    command.params !== null && typeof command.params === 'object'
      ? (command.params as { timeInForce?: unknown }).timeInForce
      : undefined
  if (timeInForce === 'FOK') return null
  return {
    ok: false,
    code: 'invalid-order-type',
    error: 'Order rejected: public orders require FOK',
  }
}

function planOrderParticipationScoreTopUp(input: {
  score: ParticipationScoreResponse
  requiredScore: number
  numeric: boolean
  purchaseScore?: number
  profile: NonNullable<Awaited<ReturnType<typeof readProfile>>>
  secrets: NonNullable<Awaited<ReturnType<typeof readSecrets>>>
  deps: DispatchDependencies
}): Promise<ParticipationScoreTopUpPlan> {
  return planDaemonParticipationScoreTopUp({
    score: input.score,
    requiredScore: input.requiredScore,
    numeric: input.numeric,
    purchaseScore: input.purchaseScore,
    resumesDelivery: () =>
      resumesParticipationScoreDeliveryCashu({
        accountSubject: input.secrets.nostrPublicKeyHex,
        purchasedTotalEpoch: input.score.purchasedTotal,
        profile: input.profile,
        deps: input.deps,
      }),
    readAvailableMsat: () =>
      readDaemonAvailableRegularMsatBalance(profileDir(), { mintUrl: input.profile.mintUrl }),
  })
}

async function ensureDaemonParticipationScoreForNextMatch(input: {
  client: EngineClientLike
  profile: NonNullable<Awaited<ReturnType<typeof readProfile>>>
  secrets: NonNullable<Awaited<ReturnType<typeof readSecrets>>>
  deps: DispatchDependencies
  score: ParticipationScoreResponse
  plan: ParticipationScoreTopUpPlan
  requiredScore: number
  numeric: boolean
  purchaseScore?: number
}): Promise<DaemonParticipationScorePreflightResult> {
  const { score, plan, requiredScore } = input
  if (plan.kind === 'disabled') return { kind: 'disabled', score }
  if (plan.kind === 'sufficient') return { kind: 'sufficient', score }

  if (
    input.client.getDurableRecipientDeliveryStatus === undefined ||
    input.client.submitDurableRecipientDelivery === undefined
  ) {
    throw new Error('daemon engine client does not support durable Cashu deliveries')
  }
  const deliver = (deliveryId: string, amountMsat: number, purchasedTotalEpoch: number) =>
    deliverParticipationScoreCashu({
      deliveryId,
      accountSubject: input.secrets.nostrPublicKeyHex,
      amountMsat,
      purchasedTotalEpoch,
      profile: input.profile,
      secrets: input.secrets,
      client: {
        getDurableRecipientDeliveryStatus: (id) =>
          input.client.getDurableRecipientDeliveryStatus!(id),
        submitDurableRecipientDelivery: (submission) =>
          input.client.submitDurableRecipientDelivery!(submission),
      },
      deps: input.deps,
    })
  const waitForDeliveryRetry =
    input.deps.waitForParticipationScoreDeliveryRetry ??
    (() =>
      new Promise<void>((resolve) =>
        setTimeout(resolve, PARTICIPATION_SCORE_DELIVERY_POLL_INTERVAL_MS),
      ))
  const deliverUntilCredited = async (
    deliveryId: string,
    amountMsat: number,
    purchasedTotalEpoch: number,
  ) => {
    let lastState: 'pending' | 'received' = 'pending'
    for (let attempt = 0; attempt < PARTICIPATION_SCORE_DELIVERY_POLL_ATTEMPTS; attempt += 1) {
      if (attempt > 0)
        await waitForDeliveryRetry(attempt, PARTICIPATION_SCORE_DELIVERY_POLL_INTERVAL_MS)
      const delivery = await deliver(deliveryId, amountMsat, purchasedTotalEpoch)
      if (delivery.state === 'credited') return delivery
      lastState = delivery.state
    }
    throw new Error(`Participation Score delivery remains ${lastState}`)
  }
  const deliveryId = randomUUID()
  try {
    let delivery = await deliverUntilCredited(
      deliveryId,
      participationScoreToMsat(plan.topUpScore),
      score.purchasedTotal,
    )
    let refreshedScore = await input.client.getParticipationScore()
    if (refreshedScore.purchasedTotal <= score.purchasedTotal) {
      throw new Error('Participation Score credit is not available for this capability')
    }
    let refreshedPlan = await planOrderParticipationScoreTopUp({
      score: refreshedScore,
      requiredScore,
      numeric: input.numeric,
      // One approval permits one purchase. An earlier delivery is not a purchase of this order.
      purchaseScore: delivery.deliveryId === deliveryId ? 0 : input.purchaseScore,
      profile: input.profile,
      secrets: input.secrets,
      deps: input.deps,
    })
    if (refreshedPlan.kind === 'needs-top-up') {
      const purchasedBeforeSecondDelivery = refreshedScore.purchasedTotal
      delivery = await deliverUntilCredited(
        randomUUID(),
        participationScoreToMsat(refreshedPlan.topUpScore),
        purchasedBeforeSecondDelivery,
      )
      refreshedScore = await input.client.getParticipationScore()
      if (refreshedScore.purchasedTotal <= purchasedBeforeSecondDelivery) {
        throw new Error('Participation Score credit is not available for this capability')
      }
      refreshedPlan = planParticipationScoreTopUp(refreshedScore, requiredScore, input.numeric)
    }
    if (refreshedPlan.kind === 'needs-top-up') {
      throw new Error('Participation Score credit is not available for this capability')
    }
    return {
      kind: 'paid',
      score: refreshedScore,
      deliveryId: delivery.deliveryId,
      deliveryState: 'credited',
      operationId: delivery.transferId,
    }
  } finally {
    input.deps.triggerCustodyRecovery?.()
  }
}

/** A large consolidation runs one page at a time, up to this many pages for each request. */
const CTF_CONSOLIDATION_PAGES_MAX = 16

async function consolidateMarket(input: {
  preview: boolean
  marketId: string
  type: CtfConsolidationStrategy
  mintUrl: string
  secrets: Awaited<ReturnType<typeof readSecrets>>
  deps: DispatchDependencies
  pagesLeft?: number
}): Promise<DaemonResponse> {
  const conditionId = conditionIdFromMarketId(input.marketId)
  // The mint record is the source of the registration and of the close state.
  const condition = await readMintCtfCondition({
    mintUrl: input.mintUrl,
    conditionId,
    fetch: input.deps.fetchConsolidationCondition,
  })
  if (condition.status === 'not-found') {
    return {
      ok: false,
      code: 'market-not-found',
      error: `market ${conditionId} was not found`,
    }
  }
  if (condition.status === 'not-pending') {
    return {
      ok: false,
      code: 'market-not-pending',
      error: `market ${conditionId} is not pending`,
    }
  }
  const registration = condition.registration

  if (!input.deps.getCustodyFence)
    throw new Error('wallet CTF consolidation requires custody authority')
  const available = await readSpendableMarketProofsFenced({
    mintUrl: input.mintUrl,
    conditionId,
    mutation: { fence: input.deps.getCustodyFence(), observedAtMs: Date.now() },
  })
  const proofsByCollection = proofGroups(available.spendable)
  const outsideCustody = proofGroups(available.outsideCustody)
  const inputFeePpkByKeyset = await resolveCtfConsolidationInputFees(
    input.mintUrl,
    [...Object.values(proofsByCollection), ...Object.values(outsideCustody)].flatMap((proofs) =>
      proofs.map((proof) => proof.id),
    ),
    input.deps,
  )
  const outputKeysetByCollection = await resolveCtfConsolidationOutputKeysets(
    input.mintUrl,
    conditionId,
    input.deps,
  )
  const planFrom = (groups: Record<string, Proof[]>) =>
    planCtfConsolidationAmounts({
      conditionId,
      registration,
      outcomes: [...registration.outcomes],
      marketStatus: 'pending',
      strategy: input.type,
      proofsByCollection: groups,
      inputFeePpkByKeyset,
      outputKeysetByCollection,
    })
  const plan = planFrom(proofsByCollection)

  // Proofs outside custody count in the balance, but a consolidation cannot spend them.
  if (
    plan.kind === 'noop' &&
    Object.keys(outsideCustody).length > 0 &&
    planFrom(mergeProofGroups(proofsByCollection, outsideCustody)).kind === 'plan'
  )
    throw new CustodyRepairRequiredError()

  if (plan.kind === 'noop') {
    if (plan.reason === 'net-collateral-nonpositive') {
      return {
        ok: false,
        code: 'ctf-consolidation-no-gain',
        error: `market ${conditionId} consolidation has no net collateral gain`,
      }
    }
    return {
      ok: true,
      result: {
        marketId: input.marketId,
        conditionId,
        type: input.type,
        status: 'skipped',
        reason: plan.reason,
        convertFeeMsat: plan.feeSubunits ?? 0,
        collateralReturnedMsat: 0,
        spentInputs: [],
        outputs: [],
      },
    }
  }

  // One convert holds one page of inputs. T2 and T3 spend each position, so a larger holding
  // consolidates one page at a time. T1 needs its whole matching set. Without a page plan, the
  // whole plan runs only within the input limit of a new operation (ADR-033).
  const paged =
    input.type !== 't1' &&
    Object.values(plan.inputs).flat().length > CTF_CONSOLIDATION_PAGE_INPUT_LIMIT
      ? planFrom(selectCtfConsolidationPage(proofsByCollection))
      : plan
  const page = paged.kind === 'plan' ? paged : plan
  if (Object.values(page.inputs).flat().length > NEW_WALLET_OPERATION_INPUT_LIMIT)
    throw new WalletOperationTooLargeError()
  if (input.preview) {
    return {
      ok: true,
      result: {
        marketId: input.marketId,
        conditionId,
        type: input.type,
        status: 'planned',
        firstPageOnly: page !== plan,
        convertFeeMsat: page.feeSubunits,
        collateralReturnedMsat: page.collateralOutputSubunits,
        inputAmountsMsat: Object.fromEntries(
          Object.entries(page.inputs).map(([label, proofs]) => [label, sumProofs(proofs)]),
        ),
        outputAmountsMsat: Object.fromEntries(
          page.outputs.map(({ collection, amountSubunits }) => [collection, amountSubunits]),
        ),
      },
    }
  }
  if (!input.secrets) return { ok: false, error: 'daemon secrets are not initialized' }
  const outputKeysets = await resolveMintKeysByKeyset(
    input.mintUrl,
    Object.values(outputKeysetByCollection),
    input.deps,
  )
  let result: WalletConsolidationResult
  try {
    result = await executeCtfConsolidationPlan(
      {
        marketId: input.marketId,
        conditionId,
        type: input.type,
        mintUrl: input.mintUrl,
        plan: page,
        outputKeysets,
        secrets: input.secrets,
      },
      input.deps,
    )
  } catch (error) {
    // The condition got its result after the pending check. The inputs are released.
    if (error instanceof CtfConversionRefusedError)
      return { ok: false, code: error.code, error: `market ${conditionId} is not pending` }
    throw error
  }
  const pagesLeft = (input.pagesLeft ?? CTF_CONSOLIDATION_PAGES_MAX) - 1
  if (page === plan || pagesLeft === 0) return { ok: true, result }
  // Each page is a complete convert, so the request can stop between pages. The next page plans
  // from the wallet again, which now holds the outputs of this page. An error stops the request.
  let rest: DaemonResponse
  try {
    rest = await consolidateMarket({ ...input, pagesLeft })
  } catch (error) {
    rest = normalizeRpcError(error)
  }
  const next = rest.result as WalletConsolidationResult | undefined
  if (!rest.ok || next?.status !== 'consolidated') return { ...rest, ok: true, result }
  return {
    ...rest,
    result: {
      ...result,
      convertFeeMsat: result.convertFeeMsat + next.convertFeeMsat,
      collateralReturnedMsat: result.collateralReturnedMsat + next.collateralReturnedMsat,
      spentInputs: [...result.spentInputs, ...next.spentInputs],
      outputs: [...result.outputs, ...next.outputs],
    },
  }
}

function proofGroups(groups: Record<string, CashuProofRecord[]>): Record<string, Proof[]> {
  return Object.fromEntries(
    Object.entries(groups).map(([collection, proofs]) => [
      collection,
      proofs.map((proof) => proof as Proof),
    ]),
  )
}

function mergeProofGroups(
  left: Record<string, Proof[]>,
  right: Record<string, Proof[]>,
): Record<string, Proof[]> {
  const merged: Record<string, Proof[]> = { ...left }
  for (const [collection, proofs] of Object.entries(right))
    merged[collection] = [...(merged[collection] ?? []), ...proofs]
  return merged
}

function sameMintUrl(left: unknown, right: string): boolean {
  try {
    return canonicalProofOperationMintIdentity(left) === canonicalProofOperationMintIdentity(right)
  } catch {
    return false
  }
}

/** The result of a condition from the mint, then the oracle relays. The engine is not read. */
function dispatchConditionResolution(
  profile: DaemonProfile,
  secrets: NonNullable<Awaited<ReturnType<typeof readSecrets>>>,
  deps: DispatchDependencies,
): DaemonConditionResolution {
  return (
    deps.conditionResolution ??
    createDaemonConditionResolution({
      profile,
      secrets,
      walletDependencies: deps,
      relayUrls: daemonOracleRelayUrls(() => activeNativeConfig().config.daemon.nostrRelays),
    })
  )
}

async function loadMarket(client: EngineClientLike, conditionId: string): Promise<unknown | null> {
  if (client.getMarket) return client.getMarket(conditionId)
  return (
    (
      await client.queryMarkets({
        ids: [conditionId],
        numeric: 'include',
        state: 'All',
        limit: 1,
      })
    ).markets[0] ?? null
  )
}

async function loadMarketUnit(
  client: EngineClientLike,
  conditionId: string,
): Promise<{ baseAsset: MarketBaseAsset; divisibility: number; numeric: boolean }> {
  if (!client.getMarket) throw new Error('engine client does not support market unit lookup')
  const market = await loadEngineMarket(client, conditionId)
  if (!market || typeof market !== 'object') throw new Error('market unit metadata is unavailable')
  const record = market as {
    baseAsset?: unknown
    base_asset?: unknown
    divisibility?: unknown
  }
  return {
    baseAsset: normalizeMarketBaseAsset(
      typeof record.baseAsset === 'string'
        ? record.baseAsset
        : typeof record.base_asset === 'string'
          ? record.base_asset
          : undefined,
    ),
    divisibility: normalizeMarketDivisibility(
      typeof record.divisibility === 'number' ? record.divisibility : undefined,
      'sat',
    ),
    numeric: isNumericRegistration(market),
  }
}

function assertPreparedOrderAdmission(
  prepared: PreparedOrderAdmission,
  expected: { clientOrderId: string; marketId: string },
): void {
  if (
    prepared.operationId.length === 0 ||
    prepared.admission.clientOrderId !== expected.clientOrderId ||
    prepared.admission.marketId !== expected.marketId ||
    !Number.isSafeInteger(prepared.consolidation.feeSubunits) ||
    prepared.consolidation.feeSubunits < 0 ||
    prepared.consolidation.operationIds.some((operationId) => operationId.length === 0)
  ) {
    throw new Error('daemon prepared order request is foreign')
  }
}

function assertNeverOrderSubmissionFailure(value: never): never {
  throw new Error(`order submission failure is invalid: ${JSON.stringify(value)}`)
}

async function trackOwnedOrderBestEffort(
  trackOwnedOrder: DispatchDependencies['trackOwnedOrder'],
  marketId: string,
  orderId: string,
  /** Without the events of the order, the recovery reads its result. */
  triggerSettlementRecovery?: () => void,
): Promise<void> {
  if (!trackOwnedOrder) return
  try {
    await trackOwnedOrder(marketId, orderId)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    process.stderr.write(`order lifecycle subscription failed for ${orderId}: ${message}\n`)
    triggerSettlementRecovery?.()
  }
}

async function createEngineClient(
  deps: DispatchDependencies,
  options: { baseUrl: string; nostrSecretKeyHex: string },
): Promise<EngineClientLike> {
  if (!(await readSelectedDaemonSigner()).enabled)
    return new BitcasterEngineClient({ baseUrl: options.baseUrl })
  if (deps.createEngineClient) return deps.createEngineClient(options)
  return createAuthenticatedBitcasterEngineClient(options)
}

function requiresApplicationSigner(method: DaemonCommand['method']): boolean {
  switch (method) {
    case 'funder-shares.list':
    case 'numeric.collect':
    case 'numeric.market':
    case 'funder-shares.cash-out':
    case 'market.create':
    case 'market.create-numeric':
    case 'market.create-native':
    case 'score.show':
    case 'score.history':
    case 'score.quote':
    case 'score.buy':
    case 'score.status':
    case 'order.roll':
    case 'order.rolls':
    case 'order.fee-preview':
    case 'order.submit':
    case 'order.status':
    case 'order.settlement-failure':
    case 'order.cancel':
    case 'order.retry':
      return true
    case 'health':
    case 'daemon.status':
    case 'market.creation-resume':
    // The funding dispatcher validates its request before checking the signer.
    case 'market.funding.quote':
    case 'market.funding.head':
    case 'market.fund':
    case 'market.oracle-backup-list':
    case 'market.oracle-backup-restore':
    case 'market.oracle-backup-status':
    case 'market.oracle-backup-retry':
    case 'market.announcement-republish':
    case 'market.creation-status':
    case 'market.creation-quote':
    case 'market.close':
    case 'market.attest':
    case 'market.attestation-retry':
    case 'market.resolution-status':
    case 'markets.query':
    case 'markets.show':
    case 'wallet.balance':
    case 'wallet.positions':
    case 'wallet.portfolio':
    case 'wallet.assets':
    case 'wallet.onchain.quote':
    case 'wallet.pay.quote':
    case 'wallet.pay.execute':
    case 'wallet.pay.status':
    case 'wallet.receive':
    case 'wallet.request.create':
    case 'wallet.request.status':
    case 'wallet.request.list':
    case 'wallet.request.recover':
    case 'wallet.send':
    case 'wallet.onchain.deposit':
    case 'wallet.onchain.recover':
    case 'wallet.onchain.show':
    case 'wallet.invoice.create':
    case 'wallet.invoice.show':
    case 'wallet.invoice.hide':
    case 'wallet.invoice.replace':
    case 'wallet.reclaim':
    case 'wallet.splitCompleteSet':
    case 'wallet.consolidateMarket':
    case 'wallet.consolidateAll':
    case 'wallet.consolidateAllPreview':
    case 'wallet.consolidatePreview':
    case 'wallet.retireCondition':
    case 'wallet.claimPosition':
    case 'wallet.removePreview':
    case 'wallet.removePosition':
    case 'wallet.operations':
    case 'wallet.activity':
    case 'wallet.activity-sync':
    case 'wallet.recover':
    case 'wallet.backup.status':
    case 'order.list':
    case 'order.book':
    case 'order.recovery':
      return false
    default: {
      const unsupported: never = method
      throw new Error(`Unknown daemon command: ${unsupported}`)
    }
  }
}

function createMarketOutcomes(outcomes: string[]): CreateMarketOutcome[] {
  return outcomes.map((name) => ({ name }))
}

async function readBody(req: IncomingMessage, maxBytes?: number): Promise<string> {
  const chunks: Buffer[] = []
  let bytes = 0
  for await (const chunk of req) {
    const body = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
    bytes += body.byteLength
    if (maxBytes !== undefined && bytes > maxBytes)
      throw new Error('daemon request exceeds byte limit')
    chunks.push(body)
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Name each setting that differs, never its value. Null: the client sent no readable digests. */
function launchSettingsMismatch(differing: readonly NativeSettingKey[] | null): DaemonResponse {
  const restart = 'Run bitcaster-cli daemon restart with the settings of this command.'
  if (differing === null)
    return {
      ok: false,
      code: DAEMON_SETTINGS_MISMATCH_CODE,
      error: `bitcaster-daemon runs with other environment or option settings. ${restart}`,
    }
  return {
    ok: false,
    code: DAEMON_SETTINGS_MISMATCH_CODE,
    settings: [...differing],
    error: `bitcaster-daemon runs with other environment or option settings: ${differing.map(nativeSettingName).join(', ')}. ${restart}`,
  }
}

function headerText(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value.join(',') : value
}

function writeJson(res: ServerResponse, status: number, body: DaemonResponse): void {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function isLocalCaller(address: string | undefined): boolean {
  if (!address) return true
  return address === '127.0.0.1' || address === '::1' || address === '::ffff:127.0.0.1'
}

function isLoopbackBindHost(host: string): boolean {
  return (
    host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '::ffff:127.0.0.1'
  )
}

function defaultRpcSocketPath(): string | undefined {
  if (process.platform === 'win32') return undefined
  return rpcSocketPath()
}

async function unlinkStaleSocket(socketPath: string): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const socket = createConnection(socketPath)
    socket.once('connect', () => {
      socket.destroy()
      reject(new Error(`bitcaster-daemon RPC socket is already in use: ${socketPath}`))
    })
    socket.once('error', (err) => {
      const code = (err as { code?: unknown }).code
      if (code === 'ENOENT') {
        resolve()
        return
      }
      if (code === 'ECONNREFUSED') {
        unlink(socketPath).then(resolve, reject)
        return
      }
      reject(err)
    })
  })
}
