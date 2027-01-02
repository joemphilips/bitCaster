import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  DURABLE_OUTGOING_CASHU_TOKEN_PROOF_LIMIT_MAX,
  decodeDurableOutgoingCashuTransfer,
  type DurableOutgoingCashuDeliveryIntent,
  type DurableOutgoingCashuRecipientAcknowledgement,
  type DurableOutgoingCashuTransfer,
} from './durableOutgoingCashuTransfer.ts'
import {
  DURABLE_RECIPIENT_TOKEN_BYTES_MAX,
  MarketFundingRejectedError,
  assertDurableRecipientDeliveryStatusAuthority,
  decodeDurableRecipientDeliverySubmission,
  deriveDurableRecipientDeliveryResultFingerprint,
  deriveDurableRecipientTokenAllowance,
  reconcileDurableRecipientDelivery,
  type DurableRecipientDeliveryClient,
  type DurableRecipientDeliveryStatus,
  type DurableRecipientDeliveryMetadata,
  type DurableRecipientDeliverySubmission,
} from './durableRecipientDelivery.ts'
import {
  decodeCanonicalMintOrigin,
  deriveDurableCustodyArtifactFingerprint,
} from './durableCustody.ts'
import { NUMERIC_MARKET_DIVISIBILITY, parseMarketDivisibility } from './marketUnits.ts'

const MARKET_FUNDING_DELIVERY_DOMAIN = 'bitcaster/market-funding-delivery/v1'
const MINIMUM_ACTIVATION_NET_MSAT = new Map([
  [2, 1],
  [3, 2],
  [4, 2],
  [5, 2],
  [6, 2],
  [7, 2],
  [8, 3],
])

export function requireMarketFundingActivationAmount(input: {
  readonly grossMsat: number
  readonly receiveFeeMsat: number
  readonly outcomeCount: number
}): number {
  const { grossMsat, receiveFeeMsat, outcomeCount } = input
  if (
    !Number.isSafeInteger(grossMsat) ||
    grossMsat < 1 ||
    !Number.isSafeInteger(receiveFeeMsat) ||
    receiveFeeMsat < 0 ||
    !Number.isInteger(outcomeCount) ||
    outcomeCount < 2 ||
    outcomeCount > 8
  ) {
    throw new Error('market funding preview is invalid')
  }
  const netMsat = grossMsat - receiveFeeMsat
  // An unconfirmed activation cannot justify the smaller subsequent-payment bound.
  // These integer minima cover the conservative first-activation loss bound.
  const minimumNetMsat = MINIMUM_ACTIVATION_NET_MSAT.get(outcomeCount)
  if (minimumNetMsat === undefined) throw new Error('market funding outcome count is invalid')
  if (netMsat < minimumNetMsat) {
    throw new Error('market funding amount is too small after the receive fee')
  }
  return netMsat
}

export class MarketFundingCapError extends Error {
  readonly capMsat: number

  constructor(capMsat: number) {
    super(
      `Requested gross amount exceeds the bot funding cap of ${capMsat} msat. No payment was started.`,
    )
    this.capMsat = capMsat
  }
}

export function exceedsMarketFundingCap(grossMsat: number, capMsat: number | bigint): boolean {
  if (!Number.isSafeInteger(grossMsat) || grossMsat < 1) {
    throw new Error('market funding requested amount is invalid')
  }
  return BigInt(grossMsat) > BigInt(capMsat)
}

/** Check gross before proof preparation. Only the server knows the exact net and remaining capacity. */
export async function requireMarketFundingWithinCap(
  conditionId: string,
  grossMsat: number,
  readMarket: (conditionId: string, signal: AbortSignal) => Promise<unknown>,
): Promise<void> {
  let market: unknown
  try {
    market = await readMarket(conditionId, AbortSignal.timeout(5000))
  } catch {
    return // An unavailable catalogue leaves admission to the server.
  }
  if (
    !market ||
    typeof market !== 'object' ||
    !('conditionId' in market) ||
    market.conditionId !== conditionId ||
    !('botFundingCapMsat' in market)
  )
    return
  const cap = market.botFundingCapMsat
  if (typeof cap !== 'string' || !/^[1-9][0-9]{0,18}$/.test(cap)) return
  // A cap smaller than a safe integer gross amount is also safe to display as a number.
  if (exceedsMarketFundingCap(grossMsat, BigInt(cap))) throw new MarketFundingCapError(Number(cap))
}

export interface MarketFundingDeliveryInput {
  readonly deliveryId: string
  readonly accountSubject: string
  readonly conditionId: string
  readonly mintUrl: string
  readonly unit: 'msat'
  readonly requestedAmount: string
  readonly divisibility: number
}

export type MarketFundingDeliveryAttempt =
  | {
      readonly kind: 'begin'
      readonly expectedPreviousTransferId: string | null
      readonly newAttemptId: string
      readonly requestedAmount: string
    }
  | { readonly kind: 'resume'; readonly transferId: string }

export type MarketFundingRefreshAttempt = { readonly kind: 'refresh'; readonly transferId: string }
export type MarketFundingDeliveryProgress = 'pending' | 'received' | 'credited' | 'rejected'

export interface MarketFundingDeliveryResult {
  readonly submissionFailed?: boolean
  readonly transfer: DurableOutgoingCashuTransfer
  readonly progress: MarketFundingDeliveryProgress
}

export interface MarketFundingDeliveryPorts extends DurableRecipientDeliveryClient {
  readMarket?(conditionId: string, signal: AbortSignal): Promise<unknown>
  readTransfer(transferId: string): Promise<DurableOutgoingCashuTransfer | null>
  findSuccessor(input: {
    readonly productBindingSha256: string
    readonly predecessorTransferId: string | null
  }): Promise<DurableOutgoingCashuTransfer | null>
  /** requireCredited is read-only because the caller can hold the wallet lock. */
  prepareTransfer(input: {
    readonly metadata: DurableRecipientDeliveryMetadata
    readonly attempt: Extract<MarketFundingDeliveryAttempt, { kind: 'begin' }>
    readonly requireCredited: (predecessor: DurableOutgoingCashuTransfer) => Promise<void>
  }): Promise<DurableOutgoingCashuTransfer>
  recoverTransfer(
    transfer: DurableOutgoingCashuTransfer,
  ): Promise<DurableOutgoingCashuTransfer | null>
  persistRejection?(transfer: DurableOutgoingCashuTransfer): Promise<void>
  acknowledgeRecipient(input: {
    readonly transfer: DurableOutgoingCashuTransfer
    readonly receipt: DurableOutgoingCashuRecipientAcknowledgement
  }): Promise<DurableOutgoingCashuTransfer>
}

export function requireNewFundingAmount(amount: number, divisibility: number) {
  if (divisibility !== NUMERIC_MARKET_DIVISIBILITY) return
  if (amount < 10_000_000 || amount % divisibility !== 0)
    throw new Error('invalid numeric funding amount')
}

/** Coordinate one explicit funding payment without owning the wallet or its storage transaction. */
export async function executeMarketFundingDelivery(input: {
  readonly funding: Omit<MarketFundingDeliveryInput, 'deliveryId' | 'requestedAmount'>
  readonly attempt: MarketFundingDeliveryAttempt | MarketFundingRefreshAttempt
  readonly ports: MarketFundingDeliveryPorts
}): Promise<MarketFundingDeliveryResult> {
  const { funding, attempt, ports } = input
  if (attempt.kind === 'resume' || attempt.kind === 'refresh') {
    const persisted = await ports.readTransfer(attempt.transferId)
    if (persisted === null) throw new Error('market funding transfer is not persisted')
    if (persisted.transferId !== attempt.transferId)
      throw new Error('market funding transfer id conflicts')
    if (attempt.kind === 'refresh') {
      return reconcileMarketFundingDelivery({
        metadata: persistedMarketFundingMetadata(funding, persisted),
        transfer: persisted,
        ports,
        statusOnly: true,
      })
    }
    return reconcileOrRecoverMarketFunding({ funding, transfer: persisted, ports })
  }
  const productBindingSha256 = deriveMarketFundingProductBinding(funding)
  const successor = await ports.findSuccessor({
    productBindingSha256,
    predecessorTransferId: attempt.expectedPreviousTransferId,
  })
  if (successor !== null) {
    if (
      funding.divisibility === NUMERIC_MARKET_DIVISIBILITY &&
      successor.requestedAmount !== attempt.requestedAmount
    )
      throw new Error('market funding amount differs from the saved payment')
    if (
      successor.deliveryIntent.policy !== 'durable-recipient-ack' ||
      successor.recipientSequence === null ||
      successor.recipientSequence.predecessorTransferId !== attempt.expectedPreviousTransferId
    ) {
      throw new Error('market funding successor sequence conflicts')
    }
    return reconcileOrRecoverMarketFunding({ funding, transfer: successor, ports })
  }
  requireNewFundingAmount(Number(attempt.requestedAmount), funding.divisibility)
  const metadata = createMarketFundingDeliveryMetadata({
    ...funding,
    deliveryId: attempt.newAttemptId,
    requestedAmount: attempt.requestedAmount,
  })
  if (ports.readMarket) {
    await requireMarketFundingWithinCap(
      funding.conditionId,
      Number(metadata.requestedAmount),
      ports.readMarket,
    )
  }
  const transfer = await ports.prepareTransfer({
    metadata,
    attempt,
    requireCredited: (predecessor) =>
      requireCreditedMarketFundingPredecessor({ funding, transfer: predecessor, ports }),
  })
  return reconcileMarketFundingDelivery({
    metadata: persistedMarketFundingMetadata(funding, transfer),
    transfer,
    ports,
  })
}

async function reconcileOrRecoverMarketFunding(input: {
  readonly funding: Omit<MarketFundingDeliveryInput, 'deliveryId' | 'requestedAmount'>
  readonly transfer: DurableOutgoingCashuTransfer
  readonly ports: MarketFundingDeliveryPorts
}): Promise<MarketFundingDeliveryResult> {
  marketFundingMetadata(
    input.transfer,
    persistedMarketFundingMetadata(input.funding, input.transfer),
  )
  if (input.transfer.token !== null) {
    return reconcileMarketFundingDelivery({
      metadata: persistedMarketFundingMetadata(input.funding, input.transfer),
      transfer: input.transfer,
      ports: input.ports,
    })
  }
  const recovered = await input.ports.recoverTransfer(input.transfer)
  if (recovered === null) throw new Error('market funding transfer disappeared during recovery')
  return reconcileMarketFundingDelivery({
    metadata: persistedMarketFundingMetadata(input.funding, recovered),
    transfer: recovered,
    ports: input.ports,
  })
}

// A delayed received answer can confirm a credit, but must never replace it.
export function resolveMarketFundingReceipt(
  current: DurableOutgoingCashuRecipientAcknowledgement | null,
  incoming: DurableOutgoingCashuRecipientAcknowledgement,
): DurableOutgoingCashuRecipientAcknowledgement {
  if (!current) return incoming
  const { receivedResultFingerprint: prior, durableResultFingerprint: saved, ...a } = current
  const { receivedResultFingerprint: next, durableResultFingerprint: result, ...b } = incoming
  if (deriveDurableCustodyArtifactFingerprint(a) === deriveDurableCustodyArtifactFingerprint(b)) {
    if (prior && !next && prior === result) return current
    if (!prior && saved === next) return incoming
    // Older credits stored only the full fingerprint.
    if (saved === result && (!prior || prior === next)) return incoming
  }
  throw new Error('market funding recipient integrity conflict')
}

// Apply inside the transfer store's revision check, including writes by stale callers.
export function assertMarketFundingOutcomeTransition(
  current: DurableOutgoingCashuTransfer,
  next: Pick<
    DurableOutgoingCashuTransfer,
    'recipientReceipt' | 'recipientRejection' | 'deliveryState'
  >,
): void {
  if (
    (current.recipientReceipt &&
      (!next.recipientReceipt ||
        resolveMarketFundingReceipt(current.recipientReceipt, next.recipientReceipt) !==
          next.recipientReceipt)) ||
    (current.recipientRejection && !next.recipientRejection) ||
    (!current.recipientRejection &&
      next.recipientRejection &&
      (current.deliveryState !== 'delivery-pending' || next.deliveryState !== 'recipient-rejected'))
  )
    throw new Error('market funding recipient integrity conflict')
}

export function requireResolvedFundingRejection(transfer: DurableOutgoingCashuTransfer): void {
  if (
    transfer.recipientRejection &&
    transfer.deliveryState !== 'reclaimed' &&
    transfer.deliveryState !== 'bearer-spent'
  )
    throw new Error('market funding predecessor requires reclaim')
}

async function requireCreditedMarketFundingPredecessor(input: {
  readonly funding: Omit<MarketFundingDeliveryInput, 'deliveryId' | 'requestedAmount'>
  readonly transfer: DurableOutgoingCashuTransfer
  readonly ports: MarketFundingDeliveryPorts
}): Promise<void> {
  if (input.transfer.token === null)
    throw new Error('market funding predecessor has no stored token')
  const metadata = marketFundingMetadata(
    input.transfer,
    persistedMarketFundingMetadata(input.funding, input.transfer),
  )
  if (input.transfer.recipientRejection) return requireResolvedFundingRejection(input.transfer)
  const submission = createMarketFundingDeliverySubmission({
    metadata,
    token: input.transfer.token.encodedToken,
  })
  const status = await input.ports
    .getDurableRecipientDeliveryStatus(input.transfer.transferId)
    .catch((error) => {
      if (error instanceof MarketFundingRejectedError)
        throw new Error('market funding predecessor requires reclaim')
      throw error
    })
  if (status === null) throw new Error('market funding predecessor status is unavailable')
  assertDurableRecipientDeliveryStatusAuthority({ expected: submission, status })
  if (status.state !== 'credited') throw new Error('market funding predecessor is not credited')
}

/** Persist only a final refusal bound to this exact funding attempt. */
export async function rejectMarketFundingDelivery(
  transfer: DurableOutgoingCashuTransfer,
  error: unknown,
  persist: MarketFundingDeliveryPorts['persistRejection'],
): Promise<DurableOutgoingCashuTransfer> {
  if (
    !(error instanceof MarketFundingRejectedError) ||
    error.deliveryId !== transfer.transferId ||
    transfer.recipientSequence === null
  )
    throw error
  if (transfer.recipientRejection) return transfer
  if (transfer.deliveryState !== 'delivery-pending')
    throw new Error('market funding recipient integrity conflict')
  if (!persist) throw error
  const rejected = decodeDurableOutgoingCashuTransfer({
    ...transfer,
    deliveryState: 'recipient-rejected',
    recipientRejection: error.code,
    revision: transfer.revision + 1,
  })
  await persist(rejected)
  return rejected
}

/** Reconcile only the exact stored bearer token and persist the recipient acknowledgement. */
export async function reconcileMarketFundingDelivery(input: {
  readonly statusOnly?: boolean
  readonly metadata: MarketFundingDeliveryInput
  readonly transfer: DurableOutgoingCashuTransfer
  readonly ports: Pick<
    MarketFundingDeliveryPorts,
    | 'getDurableRecipientDeliveryStatus'
    | 'submitDurableRecipientDelivery'
    | 'acknowledgeRecipient'
    | 'persistRejection'
  >
}): Promise<MarketFundingDeliveryResult> {
  const { transfer, ports } = input
  if (transfer.token === null) throw new Error('market funding transfer has no stored token')
  const metadata = marketFundingMetadata(transfer, input.metadata)
  const submission = createMarketFundingDeliverySubmission({
    metadata,
    token: transfer.token.encodedToken,
  })
  let submissionFailed = false
  let status
  try {
    status =
      input.statusOnly || transfer.recipientRejection
        ? await ports.getDurableRecipientDeliveryStatus(transfer.transferId)
        : await reconcileDurableRecipientDelivery({
            client: ports,
            submission,
            onSubmissionFailure: () => {
              submissionFailed = true
            },
          })
  } catch (error) {
    const rejected = await rejectMarketFundingDelivery(transfer, error, ports.persistRejection)
    return { transfer: rejected, progress: 'rejected' }
  }
  if (status !== null)
    assertDurableRecipientDeliveryStatusAuthority({ expected: submission, status })
  if (transfer.recipientRejection) {
    if (status !== null && status.state !== 'pending')
      throw new Error('market funding recipient integrity conflict')
    return { transfer, progress: 'rejected' }
  }
  if (status === null) return { transfer, progress: 'pending' }
  if (status.state === 'pending') return { transfer, progress: 'pending', submissionFailed }
  if (transfer.deliveryIntent.policy !== 'durable-recipient-ack') {
    throw new Error('market funding transfer is missing recipient delivery authority')
  }
  const receipt = resolveMarketFundingReceipt(transfer.recipientReceipt, {
    transferId: transfer.transferId,
    expectedSubject: transfer.deliveryIntent.expectedSubject,
    opaqueProductBinding: transfer.deliveryIntent.opaqueProductBinding,
    mintUrl: transfer.mintUrl,
    unit: transfer.unit,
    requestedAmount: transfer.requestedAmount,
    tokenSha256: transfer.token.sha256,
    tokenLength: transfer.token.encodedLength,
    receiveOperationId: status.result.receiveOperationId,
    ...marketFundingReceiptFingerprints(status),
  })
  const acknowledged = await ports.acknowledgeRecipient({ transfer, receipt })
  return { transfer: acknowledged, progress: status.state }
}

export function marketFundingReceiptFingerprints(
  status: Exclude<DurableRecipientDeliveryStatus, { state: 'pending' }>,
) {
  const durableResultFingerprint = deriveDurableRecipientDeliveryResultFingerprint(status)
  if (status.state !== 'credited') return { durableResultFingerprint }
  const { businessEventId: _id, businessEventAt: _at, ...result } = status.result
  return {
    durableResultFingerprint,
    receivedResultFingerprint: deriveDurableRecipientDeliveryResultFingerprint({
      ...status,
      state: 'received',
      result,
    }),
  }
}

function persistedMarketFundingMetadata(
  funding: Omit<MarketFundingDeliveryInput, 'deliveryId' | 'requestedAmount'>,
  transfer: DurableOutgoingCashuTransfer,
): MarketFundingDeliveryInput {
  return { ...funding, deliveryId: transfer.transferId, requestedAmount: transfer.requestedAmount }
}

function marketFundingMetadata(
  transfer: DurableOutgoingCashuTransfer,
  metadata: MarketFundingDeliveryInput,
): DurableRecipientDeliveryMetadata {
  if (transfer.deliveryIntent.policy !== 'durable-recipient-ack') {
    throw new Error('market funding transfer is missing recipient delivery authority')
  }
  if (metadata.deliveryId !== transfer.transferId) {
    throw new Error('market funding delivery id conflicts with the stored transfer')
  }
  if (
    metadata.accountSubject !== transfer.deliveryIntent.expectedSubject ||
    metadata.mintUrl !== transfer.mintUrl ||
    metadata.unit !== transfer.unit ||
    metadata.requestedAmount !== transfer.requestedAmount
  ) {
    throw new Error('market funding delivery metadata conflicts with the stored transfer')
  }
  const durableMetadata = createMarketFundingDeliveryMetadata(metadata)
  if (durableMetadata.productBindingSha256 !== transfer.deliveryIntent.opaqueProductBinding) {
    throw new Error('market funding product binding conflicts with the stored transfer')
  }
  return durableMetadata
}

/** Build the immutable durable-recipient metadata for AMM market funding. */
export function createMarketFundingDeliveryMetadata(
  input: MarketFundingDeliveryInput,
): DurableRecipientDeliveryMetadata {
  if (input.unit !== 'msat') {
    throw new Error('market funding unit must be msat')
  }
  const conditionId = requireConditionId(input.conditionId)
  const accountSubject = requireAccountSubject(input.accountSubject)
  const divisibility = requireDivisibility(input.divisibility)
  const requestedAmount = requireRequestedAmount(input.requestedAmount, divisibility)
  const metadata: DurableRecipientDeliveryMetadata = {
    schemaVersion: 1,
    deliveryId: input.deliveryId,
    accountSubject,
    recipientKind: 'matching-engine',
    purpose: 'market-funding',
    destinationId: conditionId,
    productBindingSha256: deriveMarketFundingProductBinding({
      conditionId,
      divisibility,
      accountSubject,
    }),
    mintUrl: decodeCanonicalMintOrigin(input.mintUrl),
    unit: input.unit,
    requestedAmount,
    creditPolicy: 'net-of-receive-fee',
  }
  deriveDurableRecipientTokenAllowance(metadata)
  return metadata
}

/** Bind the AMM product fields that determine the credited market product. */
export function deriveMarketFundingProductBinding(input: {
  readonly conditionId: string
  readonly divisibility: number
  readonly accountSubject: string
}): string {
  const conditionId = requireConditionId(input.conditionId)
  const accountSubject = requireAccountSubject(input.accountSubject)
  const divisibility = requireDivisibility(input.divisibility)
  return bytesToHex(
    sha256(
      new TextEncoder().encode(
        [
          MARKET_FUNDING_DELIVERY_DOMAIN,
          conditionId,
          String(divisibility),
          'true',
          accountSubject,
        ].join('\0'),
      ),
    ),
  )
}

/** Bind the exact persisted bearer token to the already prepared market-funding tuple. */
export function createMarketFundingDeliverySubmission(input: {
  readonly metadata: DurableRecipientDeliveryMetadata
  readonly token: string
}): DurableRecipientDeliverySubmission {
  const encodedToken = new TextEncoder().encode(input.token)
  if (encodedToken.byteLength > DURABLE_RECIPIENT_TOKEN_BYTES_MAX) {
    throw new Error('market funding delivery token exceeds its limit')
  }
  return decodeDurableRecipientDeliverySubmission({
    ...input.metadata,
    tokenSha256: bytesToHex(sha256(encodedToken)),
    tokenEncodedLength: encodedToken.byteLength,
    token: input.token,
  })
}

/** Use the shared durable-recipient policy without creating another payment protocol. */
export function marketFundingDeliveryIntent(input: {
  readonly accountSubject: string
  readonly productBindingSha256: string
  readonly tokenBytesLimit: number
}): DurableOutgoingCashuDeliveryIntent {
  return {
    policy: 'durable-recipient-ack',
    expectedSubject: requireAccountSubject(input.accountSubject),
    opaqueProductBinding: requireDigest(input.productBindingSha256),
    tokenBytesLimit: input.tokenBytesLimit,
    tokenProofLimit: DURABLE_OUTGOING_CASHU_TOKEN_PROOF_LIMIT_MAX,
  }
}

function requireConditionId(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{1,128}$/.test(value)) {
    throw new Error('market funding condition id is invalid')
  }
  return value
}

function requireAccountSubject(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > 256 ||
    /[^\x20-\x7e]/.test(value) ||
    value.includes('\0')
  ) {
    throw new Error('market funding account subject is invalid')
  }
  return value
}

function requireDivisibility(value: unknown): number {
  const divisibility = parseMarketDivisibility(value)
  if (divisibility === null) {
    throw new Error('market funding divisibility is invalid')
  }
  return divisibility
}

function requireRequestedAmount(value: unknown, divisibility: number): string {
  if (typeof value !== 'string' || !/^[1-9][0-9]*$/.test(value)) {
    throw new Error('market funding requested amount is invalid')
  }
  const amount = Number(value)
  if (!Number.isSafeInteger(amount) || amount < 1 || amount % divisibility !== 0) {
    throw new Error('market funding requested amount is invalid')
  }
  return value
}

function requireDigest(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('market funding product binding is invalid')
  }
  return value
}
