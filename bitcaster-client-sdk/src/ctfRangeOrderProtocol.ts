import { createCtfPayToUnlockSecret } from '@cashu/cashu-ts'
import {
  assertCounterPreparationRecordBinding,
  decodeCounterCtfRangePreparation,
  type CounterCtfRangePreparation,
} from './ctfRangeOrderCounterPreparation.ts'
import {
  encodeMintOutcomeCollection,
  type VerifiedCtfConditionRegistration,
} from './ctfConditionRegistration.ts'
import {
  requireNumericRegistrationOfMint,
  type VerifiedCtfNumericCondition,
} from './ctfNumericCondition.ts'
import {
  SETTLEMENT_CAPABILITY_ARTIFACT_BYTES_MAX,
  SETTLEMENT_CAPABILITY_ARTIFACT_SCHEMA_VERSION,
  createPoolSettlementCapabilityArtifact,
  deriveSettlementCapabilityArtifactDigest,
  encodeSettlementCapabilityArtifact,
} from './settlementCapabilityArtifact.ts'
import {
  canonicalizeOutcomeSet,
  complementOutcomeSetId,
  parseMarketOutcomes,
} from './outcomeSets.ts'
import {
  decodeCtfRangeOrderPreparationArtifact,
  decodeCtfRangeOrderPreparationRecord,
  encodeCtfRangeOrderPreparationArtifact,
  type CtfRangeOrderPreparationRecord,
} from './ctfRangeOrderJournal.ts'
import { assertOrderRouteBelongsToCondition } from './orderRoute.ts'
import type { CtfRangeOrderAdmissionIdentity } from './ctfRangeOrderAdmission.ts'
import { decodeOrderQuotePaymentBounds } from './tradeTicket.ts'
import { decodeCanonicalMintOrigin, encodeBoundedDurableArtifact } from './durableCustody.ts'
import { assertCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import type {
  DurableCtfRangeExpiryObservation,
  DurableCtfRangeKeysetResolver,
  DurableCtfRangeMintKeyset,
  DurableCtfRangeOperation,
} from './durableCtfRangeOperation.ts'
import type { ActiveCtfRangeMintKeyset } from './ctfRangeOrderPreparation.ts'
import {
  assertCtfRangeOrderRecordFits,
  planCtfRangeOrderAuthorization,
  type CtfRangeOrderAuthorizationPlan,
} from './ctfRangeOrderAuthorization.ts'
import type { TokenImportKeysetLookup } from './tokenImportValidation.ts'
import {
  type CreateSettlementCapabilityRequest,
  type SettlementCapabilityAdmissionPolicyResponse,
} from './engineClient.ts'
import {
  NUMERIC_MARKET_DIVISIBILITY,
  parseMarketDivisibility,
  type MarketDivisibility,
} from './marketUnits.ts'
import { NUMERIC_ORDER_SEND_MARGIN_SECONDS } from './orderQuoteRefreshRetry.ts'
import type { SettlementCapabilityScoreWorkFacts } from './participationScore.ts'

const RANGE_REFUND_SAFETY_MARGIN_SECONDS = 300
const COORDINATOR_PUBLIC_KEY_PATTERN = /^[0-9a-f]{64}$/
const PREPARATION_FIELDS = [
  'version',
  'operationId',
  'sourceOperationId',
  'authorizationId',
  'mintUrl',
  'conditionId',
  'coordinatorPublicKey',
  'side',
  'priceNumerator',
  'amountSubunits',
  'divisibility',
  'offerKeyset',
  'receiveKeyset',
  'complementKeyset',
  'expiryObservation',
  'expiry',
  'maxPoolEntries',
  'maxInputs',
  'request',
] as const
const REQUEST_FIELDS = [
  'clientOrderId',
  'marketId',
  'conditionId',
  'outcomeId',
  'tokenSide',
  'side',
  'price',
  'maxQuotePaymentSubunits',
  'minQuotePaymentSubunits',
  'amountSubunits',
  'minimumFillAmountSubunits',
  'baseAsset',
  'collateralUnit',
  'divisibility',
  'timeInForce',
  'expiresAt',
  'mintUrl',
] as const
const ACTIVE_KEYSET_FIELDS = [
  'canonicalMintUrl',
  'id',
  'unit',
  'active',
  'keys',
  'inputFeePpk',
  'finalExpiry',
] as const
const CONDITIONAL_KEYSET_FIELDS = [
  ...ACTIVE_KEYSET_FIELDS,
  'conditionId',
  'outcomeCollection',
  'outcomeCollectionId',
  'registeredAt',
] as const
const EXPIRY_OBSERVATION_FIELDS = [
  'canonicalMintUrl',
  'freshness',
  'observedAt',
  'maxExpirySeconds',
  'conditionKeysetIds',
  'conditionalKeysets',
] as const
const OBSERVED_CONDITIONAL_KEYSET_FIELDS = [
  'keysetId',
  'conditionId',
  'unit',
  'inputFeePpk',
  'outcomeCollection',
  'outcomeCollectionId',
  'registeredAt',
  'keys',
] as const

export interface CtfRangeOrderRequest {
  readonly clientOrderId: string
  readonly marketId: string
  readonly conditionId: string
  readonly outcomeId: string
  readonly tokenSide: 'Outcome' | 'Complement'
  readonly side: 'Buy' | 'Sell'
  readonly price: number
  readonly maxQuotePaymentSubunits: number | null
  readonly minQuotePaymentSubunits: number | null
  readonly amountSubunits: number
  readonly minimumFillAmountSubunits: number
  readonly baseAsset: 'sat'
  readonly collateralUnit: 'msat'
  readonly divisibility: MarketDivisibility
  readonly timeInForce: 'FOK'
  readonly expiresAt: string | null
  readonly mintUrl: string
}

export interface CtfRangeConditionalMintKeyset extends ActiveCtfRangeMintKeyset {
  readonly conditionId: string
  readonly outcomeCollection: string
  readonly outcomeCollectionId: string
  readonly registeredAt: number
}

/** The facts of the mint record that a preparation uses. Each kind of condition has them. */
export type CtfRangeRegistrationFacts = Pick<
  VerifiedCtfConditionRegistration,
  'conditionId' | 'normalizedMint' | 'unit' | 'canonicalParentCollectionId' | 'outcomes'
>

export interface CtfRangeReviewedMintFacts {
  readonly registration: CtfRangeRegistrationFacts
  /** The verified record of a numeric condition. Absent or null for each other condition. */
  readonly numeric?: VerifiedCtfNumericCondition | null
  readonly regular: readonly ActiveCtfRangeMintKeyset[]
  readonly conditional: readonly CtfRangeConditionalMintKeyset[]
  readonly maxInputs: number
  readonly maxPoolEntries: number
  readonly observation: DurableCtfRangeExpiryObservation
}

export type PersistedCtfRangeOrderPreparation =
  | PersistedCtfRangeOrderPreparationV2
  | CounterCtfRangePreparation

export interface PersistedCtfRangeOrderPreparationV2 {
  readonly version: 2
  readonly operationId: string
  readonly sourceOperationId: string
  readonly authorizationId: string
  readonly mintUrl: string
  readonly conditionId: string
  readonly coordinatorPublicKey: string
  readonly side: 'Buy' | 'Sell'
  readonly priceNumerator: number
  readonly amountSubunits: number
  readonly divisibility: MarketDivisibility
  readonly offerKeyset: ActiveCtfRangeMintKeyset
  readonly receiveKeyset: ActiveCtfRangeMintKeyset
  readonly complementKeyset: CtfRangeConditionalMintKeyset
  readonly expiryObservation: DurableCtfRangeExpiryObservation
  readonly expiry: number
  readonly maxPoolEntries: number
  readonly maxInputs: number
  readonly request: CtfRangeOrderRequest
}

/** Derives the deterministic authorization plan from persisted mint authority. */
export function planPersistedCtfRangeOrderAuthorization(
  preparation: PersistedCtfRangeOrderPreparation,
): CtfRangeOrderAuthorizationPlan {
  return planCtfRangeOrderAuthorization({
    side: preparation.side,
    priceNumerator: preparation.priceNumerator,
    amountSubunits: preparation.amountSubunits,
    divisibility: preparation.divisibility,
    inputFeePpk: preparation.offerKeyset.inputFeePpk,
    offerKeysetKeys: preparation.offerKeyset.keys,
    maxPoolEntries: preparation.maxPoolEntries,
    maxInputs: preparation.maxInputs,
  })
}

export function buildPersistedCtfRangeOrderPreparation(input: {
  readonly request: CtfRangeOrderRequest
  readonly coordinatorPublicKey: string
  readonly mintFacts: CtfRangeReviewedMintFacts
  readonly market: unknown
  readonly nowUnixSeconds: number
  readonly randomId: () => string
  readonly authorizationAmountSubunits?: number
  readonly authorizationLifetimeSeconds?: number
}): PersistedCtfRangeOrderPreparationV2 {
  const request = decodeCtfRangeOrderRequest(input.request)
  const coordinatorPublicKey = decodeCoordinatorPublicKey(input.coordinatorPublicKey)
  const registration = input.mintFacts.registration
  if (
    registration.conditionId !== request.conditionId ||
    registration.normalizedMint !== request.mintUrl ||
    registration.unit !== request.collateralUnit ||
    registration.canonicalParentCollectionId !== null
  )
    throw new Error('range preparation registration authority is foreign')
  const numeric = input.mintFacts.numeric ?? null
  if ((request.divisibility === NUMERIC_MARKET_DIVISIBILITY) !== (numeric !== null))
    throw new Error('range preparation market kind disagrees with the mint condition')
  // For a numeric market, `market` is the registration that the engine shows.
  if (numeric !== null) requireNumericRegistrationOfMint(input.market, numeric)
  const marketOutcomes = parseMarketOutcomes(input.market).map(({ label }) => label)
  if (
    marketOutcomes.length !== registration.outcomes.length ||
    marketOutcomes.some((outcome) => !registration.outcomes.includes(outcome))
  )
    throw new Error('engine market disagrees with registered outcome authority')
  const selectedMembers = selectedOutcomeCollection(input.market, request).split('|')
  const selectedCollection = encodeMintOutcomeCollection(registration.outcomes, selectedMembers)
  const complementCollection = encodeMintOutcomeCollection(
    registration.outcomes,
    registration.outcomes.filter((outcome) => !selectedMembers.includes(outcome)),
  )
  const { regular, conditional, complement } = selectPreparationKeysets(
    input.mintFacts,
    request.conditionId,
    selectedCollection,
    complementCollection,
  )
  const nowUnixSeconds = requireNonnegativeSafeInteger(
    input.nowUnixSeconds,
    'range preparation current time',
  )
  const expiry = derivePreparationExpiry(
    input.mintFacts.observation,
    nowUnixSeconds,
    input.authorizationLifetimeSeconds,
  )
  // The mint horizon can shorten the lifetime. Such an order could never be sent.
  if (numeric !== null && expiry - nowUnixSeconds <= NUMERIC_ORDER_SEND_MARGIN_SECONDS)
    throw new Error('numeric range authorization is too short for the engine')
  // The engine accepts at most 600 seconds. A longer lifetime would lock the proofs for nothing.
  if (numeric !== null && expiry - nowUnixSeconds > 600)
    throw new Error('numeric range authorization is too long for the engine')
  const operationId = requireText(input.randomId(), 'range preparation operation id')
  const preparation = decodePersistedCtfRangeOrderPreparationV2({
    version: 2,
    operationId,
    sourceOperationId: `${operationId}:source`,
    authorizationId: requireText(input.randomId(), 'range preparation authorization id'),
    mintUrl: input.mintFacts.observation.canonicalMintUrl,
    conditionId: request.conditionId,
    coordinatorPublicKey,
    side: request.side,
    priceNumerator: request.price,
    amountSubunits: input.authorizationAmountSubunits ?? request.amountSubunits,
    divisibility: request.divisibility,
    offerKeyset: request.side === 'Buy' ? regular : conditional,
    receiveKeyset: request.side === 'Buy' ? conditional : regular,
    complementKeyset: complement,
    expiryObservation: input.mintFacts.observation,
    expiry,
    maxPoolEntries: input.mintFacts.maxPoolEntries,
    maxInputs: input.mintFacts.maxInputs,
    request,
  })
  // A new order only. A saved order keeps its recovery.
  assertCtfRangeOrderRecordFits({
    operationId,
    offerKeysetId: preparation.offerKeyset.id,
    plan: planPersistedCtfRangeOrderAuthorization(preparation),
  })
  return preparation
}

export function encodePersistedCtfRangeOrderPreparation(
  input: PersistedCtfRangeOrderPreparation,
): Uint8Array {
  return encodeCtfRangeOrderPreparationArtifact(decodePersistedCtfRangeOrderPreparation(input))
}

export function decodePersistedCtfRangeOrderPreparation(
  value: unknown,
): PersistedCtfRangeOrderPreparation {
  if (typeof value === 'object' && value !== null && 'version' in value && value.version === 3)
    return decodeCounterCtfRangePreparation(value)
  return decodePersistedCtfRangeOrderPreparationV2(value)
}

export function decodePersistedCtfRangeOrderPreparationV2(
  value: unknown,
): PersistedCtfRangeOrderPreparationV2 {
  const input = exactRecord(value, PREPARATION_FIELDS, 'range preparation input')
  const request = decodeCtfRangeOrderRequest(input.request)
  const operationId = requireText(input.operationId, 'range preparation operation id')
  const mintUrl = decodeCanonicalMintOrigin(input.mintUrl)
  const conditionId = requireText(input.conditionId, 'range preparation condition id')
  const offerKeyset = decodeActiveKeyset(input.offerKeyset, mintUrl)
  const receiveKeyset = decodeActiveKeyset(input.receiveKeyset, mintUrl)
  const complementKeyset = decodeActiveKeyset(input.complementKeyset, mintUrl)
  if (!hasConditionalMetadata(complementKeyset)) {
    throw new Error('range preparation complement keyset is not conditional')
  }
  const preparation: PersistedCtfRangeOrderPreparationV2 = {
    version: requireExact(input.version, 2, 'range preparation version'),
    operationId,
    sourceOperationId: requireText(
      input.sourceOperationId,
      'range preparation source operation id',
    ),
    authorizationId: requireText(input.authorizationId, 'range preparation authorization id'),
    mintUrl,
    conditionId,
    coordinatorPublicKey: decodeCoordinatorPublicKey(input.coordinatorPublicKey),
    side: requireClosed(input.side, ['Buy', 'Sell'], 'range preparation side'),
    priceNumerator: requirePositiveSafeInteger(input.priceNumerator, 'range preparation price'),
    amountSubunits: requirePositiveSafeInteger(input.amountSubunits, 'range preparation amount'),
    divisibility: requireDivisibility(input.divisibility),
    offerKeyset,
    receiveKeyset,
    complementKeyset,
    expiryObservation: decodeExpiryObservation(input.expiryObservation, mintUrl, conditionId),
    expiry: requirePositiveSafeInteger(input.expiry, 'range preparation expiry'),
    maxPoolEntries: requirePositiveSafeInteger(
      input.maxPoolEntries,
      'range preparation pool limit',
    ),
    maxInputs: requirePositiveSafeInteger(input.maxInputs, 'range preparation input limit'),
    request,
  }
  assertPreparationConsistency(preparation)
  return preparation
}

export function decodePersistedCtfRangeOrderPreparationBytes(
  bytes: Uint8Array,
): PersistedCtfRangeOrderPreparation {
  return decodePersistedCtfRangeOrderPreparation(decodeCtfRangeOrderPreparationArtifact(bytes))
}

export function decodeCtfRangeOrderPreparationFromRecord(
  recordValue: CtfRangeOrderPreparationRecord,
  expectedRequest?: CtfRangeOrderRequest,
): PersistedCtfRangeOrderPreparation {
  const record = decodeCtfRangeOrderPreparationRecord(recordValue)
  const input = decodePersistedCtfRangeOrderPreparationBytes(record.preparationBytes)
  if (input.version === 3) assertCounterPreparationRecordBinding(input, record)
  const expected =
    expectedRequest === undefined ? undefined : decodeCtfRangeOrderRequest(expectedRequest)
  if (!recordMatchesPreparation(record, input) || !requestMatches(input.request, expected)) {
    throw new Error(`Range operation ${record.rangeOperationId} preparation is foreign`)
  }
  return input
}

export function decodeSettlementCoordinatorPublicKey(
  policy: SettlementCapabilityAdmissionPolicyResponse,
): string {
  return decodeCoordinatorPublicKey(policy.coordinatorPubkey)
}

export function createCtfRangeSettlementCapabilityRequest(
  preparationValue: PersistedCtfRangeOrderPreparation,
  operation: DurableCtfRangeOperation,
): CreateSettlementCapabilityRequest {
  const preparation = decodePersistedCtfRangeOrderPreparation(preparationValue)
  const request = preparation.request
  assertOperationMatchesPreparation(operation, preparation)
  const artifact = createPoolSettlementCapabilityArtifact(operation)
  return {
    stageIdempotencyKey: operation.authorizationId,
    clientOrderId: request.clientOrderId,
    marketId: request.marketId,
    orderIntent: {
      outcomeId: request.outcomeId,
      tokenSide: request.tokenSide,
      side: request.side,
      price: request.price,
      maxQuotePaymentSubunits: request.maxQuotePaymentSubunits,
      minQuotePaymentSubunits: request.minQuotePaymentSubunits,
      amountSubunits: request.amountSubunits,
      minimumFillAmountSubunits: request.minimumFillAmountSubunits,
      baseAsset: request.baseAsset,
      collateralUnit: request.collateralUnit,
      timeInForce: 'FOK',
      expiresAt: request.expiresAt,
    },
    artifact: bytesToBase64(encodeSettlementCapabilityArtifact(artifact)),
  }
}

/** Work facts of the capability artifact. Every tariff rule reads the same facts. */
export function settlementCapabilityWorkFacts(
  operation: DurableCtfRangeOperation,
): SettlementCapabilityScoreWorkFacts {
  const artifact = createPoolSettlementCapabilityArtifact(operation)
  const canonicalBytes = encodeSettlementCapabilityArtifact(artifact)
  return {
    inputCount: artifact.inputs.length,
    manifestCount: artifact.manifest.entries.length,
    artifactByteCount: canonicalBytes.byteLength,
  }
}

const PREVIEW_POINT = `02${'00'.repeat(32)}`
const PREVIEW_HASH = '00'.repeat(32)
const PREVIEW_UUID = '00000000-0000-4000-8000-000000000000'

/**
 * Work facts of the capability that a new submission of this preparation
 * creates, before the wallet reserves counters or the mint signs.
 *
 * The counts come from the authorization plan. Every point, hash, nonce,
 * signature, and UUID in the artifact has a fixed length, so placeholders of
 * that length give the exact canonical byte count without curve operations.
 * Tests compare this shape with the artifact of a real counter submission.
 * Use the result only for display. The submission computes the tariff again
 * from its real artifact.
 */
export function previewCtfRangeSettlementCapabilityWorkFacts(
  value: PersistedCtfRangeOrderPreparationV2,
): SettlementCapabilityScoreWorkFacts {
  const preparation = decodePersistedCtfRangeOrderPreparationV2(value)
  const plan = planPersistedCtfRangeOrderAuthorization(preparation)
  const secret = createCtfPayToUnlockSecret({
    nonce: PREVIEW_HASH,
    data: PREVIEW_HASH,
    offerKeyset: preparation.offerKeyset.id,
    expiry: preparation.expiry,
    // The refund key is an x-only key of the same length.
    refund: preparation.coordinatorPublicKey,
    coordinatorPublicKey: preparation.coordinatorPublicKey,
    poolPolicy: plan.policy,
  })
  const entries = [
    ...rangeEntryAmounts(plan.manifest.maxReceive).map((amount) => ({
      amount,
      id: preparation.receiveKeyset.id,
      role: 'receive',
    })),
    ...rangeEntryAmounts(plan.manifest.maxChange).map((amount) => ({
      amount,
      id: preparation.offerKeyset.id,
      role: 'change',
    })),
  ].map((entry, index) => ({ B_: PREVIEW_POINT, ...entry, index: String(index) }))
  if (entries.length !== plan.manifest.entryCount) {
    throw new Error('range capability preview manifest does not match its plan')
  }
  const artifact = {
    schemaVersion: SETTLEMENT_CAPABILITY_ARTIFACT_SCHEMA_VERSION,
    authorizationMode: 'pool',
    operationId: PREVIEW_UUID,
    authorizationId: PREVIEW_UUID,
    mintUrl: preparation.mintUrl,
    unit: 'msat',
    conditionId: preparation.conditionId,
    parentCollectionId: '0'.repeat(64),
    offerKeysetId: preparation.offerKeyset.id,
    receiveKeysetId: preparation.receiveKeyset.id,
    expiry: preparation.expiry,
    policy: plan.policy,
    inputFeePpkByKeyset: { [preparation.offerKeyset.id]: preparation.offerKeyset.inputFeePpk },
    inputProofYs: plan.authorizationAmounts.map(() => PREVIEW_POINT),
    inputs: plan.authorizationAmounts.map((amount) => ({
      id: preparation.offerKeyset.id,
      amount,
      secret,
      C: PREVIEW_POINT,
      dleq: { e: PREVIEW_HASH, s: PREVIEW_HASH, r: PREVIEW_HASH },
      p2pkE: null,
      witness: null,
    })),
    manifest: { commitment: PREVIEW_HASH, entries },
  }
  return {
    inputCount: plan.authorizationAmounts.length,
    manifestCount: entries.length,
    artifactByteCount: encodeBoundedDurableArtifact(
      artifact,
      SETTLEMENT_CAPABILITY_ARTIFACT_BYTES_MAX,
    ).byteLength,
  }
}

/** The powers-of-two entry amounts that cover `maximum`, as the range manifest uses. */
function rangeEntryAmounts(maximum: string): string[] {
  const max = BigInt(maximum)
  const amounts: string[] = []
  let capacity = 0n
  for (let amount = 1n; capacity < max; amount <<= 1n) {
    amounts.push(amount.toString())
    capacity += amount
  }
  return amounts
}

/**
 * The local facts that an admission-form response or an order lookup must
 * match: the order identity and the digest of the local capability artifact.
 */
export function ctfRangeOrderAdmissionIdentity(
  preparationValue: PersistedCtfRangeOrderPreparation,
  operation: DurableCtfRangeOperation,
): CtfRangeOrderAdmissionIdentity {
  const preparation = decodePersistedCtfRangeOrderPreparation(preparationValue)
  assertOperationMatchesPreparation(operation, preparation)
  return {
    rangeOperationId: preparation.operationId,
    conditionId: preparation.conditionId,
    clientOrderId: preparation.request.clientOrderId,
    marketId: preparation.request.marketId,
    artifactDigest: deriveSettlementCapabilityArtifactDigest(
      createPoolSettlementCapabilityArtifact(operation),
    ),
    authorizationExpiresAtUnixSeconds: operation.expiry,
  }
}

export function ctfRangeOrderPreparationKeysetLookup(
  input: PersistedCtfRangeOrderPreparation,
): TokenImportKeysetLookup {
  const preparation = decodePersistedCtfRangeOrderPreparation(input)
  const keysets = [preparation.offerKeyset, preparation.receiveKeyset]
  const regularKeysets = keysets
    .filter((keyset) => !hasConditionalMetadata(keyset))
    .map(preparationKeysetMetadata)
  const conditionalKeysets = keysets.filter(hasConditionalMetadata).map((keyset) => ({
    ...preparationKeysetMetadata(keyset),
    conditionId: keyset.conditionId,
    outcomeCollection: keyset.outcomeCollection,
    outcomeCollectionId: keyset.outcomeCollectionId,
    registeredAt: keyset.registeredAt,
  }))
  if (regularKeysets.length !== 1 || conditionalKeysets.length !== 1) {
    throw new Error('range preparation keyset source authority is incomplete')
  }
  return {
    canonicalMintUrl: preparation.mintUrl,
    freshness: 'fresh',
    regularKeysets,
    conditionalKeysets,
  }
}

export function exactCtfRangeOrderPreparationMintKeysets(
  input: PersistedCtfRangeOrderPreparation,
): ReadonlyMap<string, DurableCtfRangeMintKeyset> {
  const preparation = decodePersistedCtfRangeOrderPreparation(input)
  return new Map(
    [preparation.offerKeyset, preparation.receiveKeyset].map((keyset) => [
      keyset.id,
      durableMintKeyset(keyset),
    ]),
  )
}

export function createCtfRangeOrderPreparationKeysetResolver(
  input: PersistedCtfRangeOrderPreparation,
): DurableCtfRangeKeysetResolver {
  const preparation = decodePersistedCtfRangeOrderPreparation(input)
  const keysets = exactCtfRangeOrderPreparationMintKeysets(preparation)
  return (mintUrl, keysetId) =>
    mintUrl === preparation.mintUrl ? keysets.get(keysetId) : undefined
}

export function decodeCtfRangeOrderRequest(value: unknown): CtfRangeOrderRequest {
  const request = exactRecord(value, REQUEST_FIELDS, 'range preparation request')
  const conditionId = requireText(request.conditionId, 'range preparation request condition id')
  const marketId = requireText(request.marketId, 'range preparation request market id')
  assertOrderRouteBelongsToCondition(marketId, conditionId)
  const divisibility = requireDivisibility(request.divisibility)
  const price = requirePositiveSafeInteger(request.price, 'range preparation request price')
  if (price >= divisibility) throw new Error('range preparation request price is invalid')
  const amountSubunits = requirePositiveSafeInteger(
    request.amountSubunits,
    'range preparation request amount',
  )
  const minimumFillAmountSubunits = requirePositiveSafeInteger(
    request.minimumFillAmountSubunits,
    'range preparation request minimum fill amount',
  )
  if (
    amountSubunits % divisibility !== 0 ||
    minimumFillAmountSubunits % divisibility !== 0 ||
    minimumFillAmountSubunits > amountSubunits
  ) {
    throw new Error('range preparation request fill amount is invalid')
  }
  if (
    divisibility === NUMERIC_MARKET_DIVISIBILITY &&
    (minimumFillAmountSubunits !== amountSubunits || request.tokenSide !== 'Outcome')
  ) {
    throw new Error('numeric range order must fill completely on the route of its own side')
  }
  const side = requireClosed(request.side, ['Buy', 'Sell'], 'range preparation request side')
  const bounds = decodeOrderQuotePaymentBounds(side, request)
  // The mint policy comes from the price. The bound that the user confirmed must say the same.
  if (
    divisibility === NUMERIC_MARKET_DIVISIBILITY &&
    (side === 'Buy' ? bounds.maxQuotePaymentSubunits : bounds.minQuotePaymentSubunits) !==
      (amountSubunits / divisibility) * price
  ) {
    throw new Error('numeric range order payment bound is not its amount at the limit price')
  }
  const timeInForce = requireExact(
    request.timeInForce,
    'FOK',
    'range preparation request time in force',
  )
  const expiresAt = decodeOrderExpiry(request.expiresAt)
  return {
    clientOrderId: requireText(request.clientOrderId, 'range preparation request client order id'),
    marketId,
    conditionId,
    outcomeId: requireText(request.outcomeId, 'range preparation request outcome id'),
    tokenSide: requireClosed(
      request.tokenSide,
      ['Outcome', 'Complement'],
      'range preparation request token side',
    ),
    side,
    ...bounds,
    price,
    amountSubunits,
    minimumFillAmountSubunits,
    baseAsset: requireExact(request.baseAsset, 'sat', 'range preparation request base asset'),
    collateralUnit: requireExact(
      request.collateralUnit,
      'msat',
      'range preparation request collateral unit',
    ),
    divisibility,
    timeInForce,
    expiresAt,
    mintUrl: decodeCanonicalMintOrigin(request.mintUrl),
  }
}

function selectPreparationKeysets(
  facts: CtfRangeReviewedMintFacts,
  conditionId: string,
  selectedCollection: string,
  complementCollection: string,
): {
  regular: ActiveCtfRangeMintKeyset
  conditional: CtfRangeConditionalMintKeyset
  complement: CtfRangeConditionalMintKeyset
} {
  const regular = [...facts.regular].sort(compareKeysetPreference)[0]
  const conditional = facts.conditional.find(
    (keyset) =>
      keyset.conditionId === conditionId &&
      keyset.outcomeCollection === selectedCollection &&
      keyset.active,
  )
  const complement = facts.conditional.find(
    (keyset) =>
      keyset.conditionId === conditionId &&
      keyset.outcomeCollection === complementCollection &&
      keyset.active,
  )
  if (regular === undefined || conditional === undefined || complement === undefined) {
    throw new Error('mint does not expose the selected active range keysets')
  }
  return { regular, conditional, complement }
}

function compareKeysetPreference(
  left: ActiveCtfRangeMintKeyset,
  right: ActiveCtfRangeMintKeyset,
): number {
  return (
    left.inputFeePpk - right.inputFeePpk ||
    (right.finalExpiry ?? Number.MAX_SAFE_INTEGER) -
      (left.finalExpiry ?? Number.MAX_SAFE_INTEGER) ||
    left.id.localeCompare(right.id)
  )
}

function derivePreparationExpiry(
  observation: DurableCtfRangeExpiryObservation,
  nowUnixSeconds: number,
  authorizationLifetimeSeconds?: number,
): number {
  const fallback = observation.observedAt + observation.maxExpirySeconds
  if (!Number.isSafeInteger(fallback)) {
    throw new Error('mint settlement expiry ceiling exceeds the safe integer range')
  }
  const ceiling = observation.conditionalKeysets.reduce((current, keyset) => {
    const finalExpiry = keyset.finalExpiry
    return finalExpiry === undefined || finalExpiry === null
      ? current
      : Math.min(current, requirePositiveSafeInteger(finalExpiry, 'condition keyset final expiry'))
  }, fallback)
  const mintExpiry = ceiling - RANGE_REFUND_SAFETY_MARGIN_SECONDS
  let expiry = mintExpiry
  if (authorizationLifetimeSeconds !== undefined) {
    const lifetime = requirePositiveSafeInteger(
      authorizationLifetimeSeconds,
      'range authorization lifetime',
    )
    const cappedExpiry = nowUnixSeconds + lifetime
    if (!Number.isSafeInteger(cappedExpiry)) {
      throw new Error('range authorization lifetime exceeds the safe integer range')
    }
    expiry = Math.min(expiry, cappedExpiry)
  }
  if (expiry <= nowUnixSeconds) {
    throw new Error('mint CTF range authorization horizon is exhausted')
  }
  return expiry
}

function decodeOrderExpiry(value: unknown): string | null {
  return requireExact(value, null, 'range preparation request expiry')
}

function selectedOutcomeCollection(market: unknown, request: CtfRangeOrderRequest): string {
  const outcomes = parseMarketOutcomes(market)
  if (outcomes.length < 2) throw new Error('engine market outcome authority is incomplete')
  const route = assertOrderRouteBelongsToCondition(request.marketId, request.conditionId)
  const selected = outcomes.filter(
    (outcome) => outcome.id === request.outcomeId || outcome.label === request.outcomeId,
  )
  if (selected.length !== 1 || selected[0]?.label !== route.outcomeId) {
    throw new Error('selected outcome does not match the exact engine order route')
  }
  const primitive = canonicalizeOutcomeSet([selected[0].label])
  return request.tokenSide === 'Outcome'
    ? primitive
    : complementOutcomeSetId(
        outcomes.map(({ label }) => label),
        primitive,
      )
}

function recordMatchesPreparation(
  record: CtfRangeOrderPreparationRecord,
  input: PersistedCtfRangeOrderPreparation,
): boolean {
  return (
    input.operationId === record.rangeOperationId &&
    input.sourceOperationId === record.sourceOperationId &&
    input.authorizationId === record.authorizationId &&
    input.request.clientOrderId === record.clientOrderId &&
    input.request.marketId === record.orderRouteId &&
    input.mintUrl === record.normalizedMint &&
    input.request.mintUrl === record.normalizedMint &&
    input.conditionId === record.conditionId &&
    input.request.conditionId === input.conditionId &&
    input.request.tokenSide === record.tokenSide &&
    input.side === record.side &&
    input.request.side === record.side &&
    input.priceNumerator === record.priceSubunits &&
    input.request.price === record.priceSubunits &&
    input.amountSubunits === record.amountSubunits &&
    sourceAmountMatchesRecord(input, record.amountSubunits) &&
    input.request.minimumFillAmountSubunits === record.minimumFillAmountSubunits &&
    input.divisibility === record.divisibility &&
    input.request.divisibility === record.divisibility &&
    input.expiry === record.authorizationExpiresAtUnixSeconds
  )
}

function sourceAmountMatchesRecord(
  input: PersistedCtfRangeOrderPreparation,
  recordAmount: number,
): boolean {
  return input.request.amountSubunits === recordAmount
}

function requestMatches(
  actual: CtfRangeOrderRequest,
  expected: CtfRangeOrderRequest | undefined,
): boolean {
  if (expected === undefined) return true
  return sameBytes(
    encodeCtfRangeOrderPreparationArtifact(actual),
    encodeCtfRangeOrderPreparationArtifact(expected),
  )
}

function decodeActiveKeyset(
  value: unknown,
  mintUrl: string,
): ActiveCtfRangeMintKeyset | CtfRangeConditionalMintKeyset {
  const candidate = requireRecord(value, 'range preparation keyset')
  const keyset = exactRecord(
    value,
    hasAnyConditionalMetadata(candidate) ? CONDITIONAL_KEYSET_FIELDS : ACTIVE_KEYSET_FIELDS,
    'range preparation keyset',
  )
  const canonicalMintUrl = decodeCanonicalMintOrigin(keyset.canonicalMintUrl)
  if (
    keyset.active !== true ||
    keyset.unit !== 'msat' ||
    canonicalMintUrl !== mintUrl ||
    (keyset.finalExpiry !== null &&
      (!Number.isSafeInteger(keyset.finalExpiry) || (keyset.finalExpiry as number) <= 0))
  ) {
    throw new Error('range preparation keyset is invalid')
  }
  const keys = decodeKeysetKeys(keyset.keys)
  const id = requireText(keyset.id, 'range preparation keyset id')
  assertCanonicalNut02V2KeysetId(id, 'range preparation keyset id')
  const base = {
    canonicalMintUrl,
    id,
    unit: 'msat' as const,
    keys,
    inputFeePpk: requirePositiveSafeInteger(
      keyset.inputFeePpk,
      'range preparation keyset input fee',
    ),
    finalExpiry: keyset.finalExpiry as number | null,
    active: true as const,
  }
  if (hasAnyConditionalMetadata(keyset) && !hasConditionalMetadata(keyset)) {
    throw new Error('range preparation keyset conditional authority is incomplete')
  }
  if (!hasConditionalMetadata(keyset)) return base
  return {
    ...base,
    conditionId: keyset.conditionId,
    outcomeCollection: keyset.outcomeCollection,
    outcomeCollectionId: keyset.outcomeCollectionId,
    registeredAt: requireNonnegativeSafeInteger(
      keyset.registeredAt,
      'range preparation keyset registration',
    ),
  }
}

function decodeExpiryObservation(
  value: unknown,
  mintUrl: string,
  conditionId: string,
): DurableCtfRangeExpiryObservation {
  const observation = exactRecord(
    value,
    EXPIRY_OBSERVATION_FIELDS,
    'range preparation expiry observation',
  )
  const canonicalMintUrl = decodeCanonicalMintOrigin(observation.canonicalMintUrl)
  if (canonicalMintUrl !== mintUrl || observation.freshness !== 'fresh') {
    throw new Error('range preparation expiry observation is invalid')
  }
  const conditionKeysetIds = requireTextArray(
    observation.conditionKeysetIds,
    'range preparation condition keyset ids',
  )
  conditionKeysetIds.forEach((keysetId) =>
    assertCanonicalNut02V2KeysetId(keysetId, 'range preparation condition keyset id'),
  )
  const conditionalKeysets = requireArray(
    observation.conditionalKeysets,
    'range preparation conditional keysets',
  ).map((keyset) => decodeObservedConditionalKeyset(keyset, conditionId))
  if (conditionKeysetIds.length === 0 || conditionalKeysets.length === 0) {
    throw new Error('range preparation expiry observation is invalid')
  }
  return {
    canonicalMintUrl,
    freshness: 'fresh',
    observedAt: requireNonnegativeSafeInteger(
      observation.observedAt,
      'range preparation observation time',
    ),
    maxExpirySeconds: requirePositiveSafeInteger(
      observation.maxExpirySeconds,
      'range preparation maximum expiry',
    ),
    conditionKeysetIds,
    conditionalKeysets,
  }
}

function decodeObservedConditionalKeyset(
  value: unknown,
  conditionId: string,
): DurableCtfRangeExpiryObservation['conditionalKeysets'][number] {
  const candidate = requireRecord(value, 'range preparation observed conditional keyset')
  const hasFinalExpiry = candidate.finalExpiry !== undefined
  const keyset = exactRecord(
    value,
    hasFinalExpiry
      ? [...OBSERVED_CONDITIONAL_KEYSET_FIELDS, 'finalExpiry']
      : OBSERVED_CONDITIONAL_KEYSET_FIELDS,
    'range preparation observed conditional keyset',
  )
  const observedConditionId = requireText(
    keyset.conditionId,
    'range preparation observed condition id',
  )
  if (observedConditionId !== conditionId || keyset.unit !== 'msat') {
    throw new Error('range preparation expiry observation is invalid')
  }
  const finalExpiry =
    keyset.finalExpiry === undefined || keyset.finalExpiry === null
      ? undefined
      : requirePositiveSafeInteger(keyset.finalExpiry, 'range preparation observed final expiry')
  const keysetId = requireText(keyset.keysetId, 'range preparation observed keyset id')
  assertCanonicalNut02V2KeysetId(keysetId, 'range preparation observed keyset id')
  return {
    keysetId,
    conditionId: observedConditionId,
    unit: 'msat',
    inputFeePpk: requirePositiveSafeInteger(
      keyset.inputFeePpk,
      'range preparation observed input fee',
    ),
    ...(finalExpiry === undefined ? {} : { finalExpiry }),
    outcomeCollectionId: requireText(
      keyset.outcomeCollectionId,
      'range preparation observed collection id',
    ),
    outcomeCollection: requireText(
      keyset.outcomeCollection,
      'range preparation observed collection',
    ),
    registeredAt: requireNonnegativeSafeInteger(
      keyset.registeredAt,
      'range preparation observed keyset registration',
    ),
    keys: decodeKeysetKeys(keyset.keys),
  }
}

function decodeKeysetKeys(value: unknown): Record<string, string> {
  const keys = requireRecord(value, 'range preparation keyset keys')
  if (
    Object.keys(keys).length === 0 ||
    Object.entries(keys).some(
      ([amount, publicKey]) => !/^[1-9][0-9]*$/.test(amount) || typeof publicKey !== 'string',
    )
  ) {
    throw new Error('range preparation keyset keys are invalid')
  }
  return { ...(keys as Record<string, string>) }
}

function assertPreparationConsistency(input: PersistedCtfRangeOrderPreparation): void {
  const offerIsConditional = hasConditionalMetadata(input.offerKeyset)
  const receiveIsConditional = hasConditionalMetadata(input.receiveKeyset)
  const conditional = offerIsConditional
    ? input.offerKeyset
    : receiveIsConditional
      ? input.receiveKeyset
      : null
  const complement = input.complementKeyset
  if (
    input.conditionId !== input.request.conditionId ||
    input.mintUrl !== input.request.mintUrl ||
    input.side !== input.request.side ||
    input.priceNumerator !== input.request.price ||
    input.divisibility !== input.request.divisibility ||
    !sourceAmountIsConsistent(input) ||
    input.priceNumerator >= input.divisibility ||
    input.offerKeyset.id === input.receiveKeyset.id ||
    offerIsConditional === receiveIsConditional ||
    conditional === null ||
    conditional.conditionId !== input.conditionId ||
    complement.conditionId !== input.conditionId ||
    complement.id === conditional.id ||
    complement.outcomeCollection === conditional.outcomeCollection ||
    (input.side === 'Buy' && offerIsConditional) ||
    (input.side === 'Sell' && !offerIsConditional) ||
    input.expiry <= input.expiryObservation.observedAt
  ) {
    throw new Error('range preparation authority is inconsistent')
  }
}

function sourceAmountIsConsistent(input: PersistedCtfRangeOrderPreparation): boolean {
  return input.amountSubunits === input.request.amountSubunits
}

function assertOperationMatchesPreparation(
  operation: DurableCtfRangeOperation,
  preparation: PersistedCtfRangeOrderPreparation,
): void {
  const request = preparation.request
  const expectedPolicy = planPersistedCtfRangeOrderAuthorization(preparation).policy
  if (
    operation.operationId !== preparation.operationId ||
    operation.sourceOperationId !== preparation.sourceOperationId ||
    operation.authorizationId !== preparation.authorizationId ||
    operation.conditionId !== request.conditionId ||
    operation.mintUrl !== request.mintUrl ||
    operation.unit !== request.collateralUnit ||
    operation.parentCollectionId !== '0'.repeat(64) ||
    operation.coordinatorPublicKey !== preparation.coordinatorPublicKey ||
    operation.offerKeysetId !== preparation.offerKeyset.id ||
    operation.receiveKeysetId !== preparation.receiveKeyset.id ||
    operation.expiry !== preparation.expiry ||
    operation.policy.rateN !== expectedPolicy.rateN ||
    operation.policy.rateD !== expectedPolicy.rateD ||
    operation.policy.minReceive !== expectedPolicy.minReceive ||
    operation.policy.maxDebit !== expectedPolicy.maxDebit ||
    Object.keys(operation.inputFeePpkByKeyset).length !== 1 ||
    operation.inputFeePpkByKeyset[preparation.offerKeyset.id] !==
      preparation.offerKeyset.inputFeePpk ||
    !operationAssetsMatchPreparation(operation, preparation)
  ) {
    throw new Error('range operation is foreign to its persisted order preparation')
  }
}

function operationAssetsMatchPreparation(
  operation: DurableCtfRangeOperation,
  preparation: PersistedCtfRangeOrderPreparation,
): boolean {
  const conditional =
    preparation.side === 'Buy' ? preparation.receiveKeyset : preparation.offerKeyset
  if (!hasConditionalMetadata(conditional)) return false
  const regularAsset = { kind: 'regular' as const, unit: 'msat' as const }
  const conditionalAsset = {
    kind: 'conditional' as const,
    unit: 'msat' as const,
    conditionId: conditional.conditionId,
    outcomeCollection: conditional.outcomeCollection,
  }
  const expectedOffer = preparation.side === 'Buy' ? regularAsset : conditionalAsset
  const expectedReceive = preparation.side === 'Buy' ? conditionalAsset : regularAsset
  return (
    assetMatches(operation.offerAsset, expectedOffer) &&
    assetMatches(operation.receiveAsset, expectedReceive)
  )
}

function assetMatches(
  actual: DurableCtfRangeOperation['offerAsset'],
  expected:
    | { readonly kind: 'regular'; readonly unit: 'msat' }
    | {
        readonly kind: 'conditional'
        readonly unit: 'msat'
        readonly conditionId: string
        readonly outcomeCollection: string
      },
): boolean {
  return actual.kind === 'regular' && expected.kind === 'regular'
    ? actual.unit === expected.unit
    : actual.kind === 'conditional' && expected.kind === 'conditional'
      ? actual.unit === expected.unit &&
        actual.conditionId === expected.conditionId &&
        actual.outcomeCollection === expected.outcomeCollection
      : false
}

function preparationKeysetMetadata(keyset: ActiveCtfRangeMintKeyset) {
  return {
    keysetId: keyset.id,
    unit: keyset.unit,
    active: keyset.active,
    inputFeePpk: keyset.inputFeePpk,
    ...(keyset.finalExpiry === null ? {} : { finalExpiry: keyset.finalExpiry }),
  }
}

function hasConditionalMetadata(value: unknown): value is ActiveCtfRangeMintKeyset & {
  conditionId: string
  outcomeCollection: string
  outcomeCollectionId: string
  registeredAt: number
} {
  if (value === null || typeof value !== 'object') return false
  const keyset = value as Record<string, unknown>
  return (
    typeof keyset.conditionId === 'string' &&
    keyset.conditionId.length > 0 &&
    typeof keyset.outcomeCollection === 'string' &&
    keyset.outcomeCollection.length > 0 &&
    typeof keyset.outcomeCollectionId === 'string' &&
    keyset.outcomeCollectionId.length > 0 &&
    Number.isSafeInteger(keyset.registeredAt) &&
    (keyset.registeredAt as number) >= 0
  )
}

function hasAnyConditionalMetadata(value: Record<string, unknown>): boolean {
  return (
    'conditionId' in value ||
    'outcomeCollection' in value ||
    'outcomeCollectionId' in value ||
    'registeredAt' in value
  )
}

function durableMintKeyset(keyset: ActiveCtfRangeMintKeyset): DurableCtfRangeMintKeyset {
  const { active: _, ...durable } = keyset
  return durable
}

function decodeCoordinatorPublicKey(value: unknown): string {
  const key = requireText(value, 'coordinator public key').toLowerCase()
  if (!COORDINATOR_PUBLIC_KEY_PATTERN.test(key)) {
    throw new Error('coordinator public key is invalid')
  }
  return key
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = ''
  for (let offset = 0; offset < bytes.length; offset += 32_768) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 32_768))
  }
  return btoa(binary)
}

function requireRecord(value: unknown, label: string): Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is invalid`)
  }
  return value as Record<string, unknown>
}

function exactRecord<const Fields extends readonly string[]>(
  value: unknown,
  fields: Fields,
  label: string,
): Readonly<Record<Fields[number], unknown>> {
  const record = requireRecord(value, label)
  const actual = Object.keys(record).sort()
  const expected = [...fields].sort()
  if (
    actual.length !== expected.length ||
    actual.some((field, index) => field !== expected[index])
  ) {
    throw new Error(`${label} fields are invalid`)
  }
  return record as Readonly<Record<Fields[number], unknown>>
}

function requireArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw new Error(`${label} is invalid`)
  return value
}

function requireTextArray(value: unknown, label: string): string[] {
  const entries = requireArray(value, label)
  if (entries.some((entry) => typeof entry !== 'string' || entry.length === 0)) {
    throw new Error(`${label} is invalid`)
  }
  return [...entries] as string[]
}

function requireText(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new Error(`${label} is invalid`)
  return value
}

function requirePositiveSafeInteger(value: unknown, label: string): number {
  const integer = requireNonnegativeSafeInteger(value, label)
  if (integer === 0) throw new Error(`${label} is invalid`)
  return integer
}

function requireNonnegativeSafeInteger(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} is invalid`)
  }
  return value
}

function requireDivisibility(value: unknown): MarketDivisibility {
  const divisibility = parseMarketDivisibility(value)
  if (divisibility === null) {
    throw new Error('range preparation divisibility is invalid')
  }
  return divisibility
}

function requireClosed<const T extends string>(
  value: unknown,
  accepted: readonly T[],
  label: string,
): T {
  if (typeof value !== 'string' || !accepted.includes(value as T)) {
    throw new Error(`${label} is invalid`)
  }
  return value as T
}

function requireExact<const T>(value: unknown, expected: T, label: string): T {
  if (value !== expected) throw new Error(`${label} is invalid`)
  return expected
}

function sameBytes(left: Uint8Array, right: Uint8Array): boolean {
  if (left.byteLength !== right.byteLength) return false
  return left.every((value, index) => value === right[index])
}

export {
  counterCtfRangePreparationIdentity,
  selectCtfRangePreparationForIntent,
  createCtfRangePreparationIntent,
  deriveCounterCtfRangeIdentity,
  planCounterCtfRangePreparation,
  createCounterCtfRangePreparation,
  encodeCounterCtfRangePreparation,
  decodeCounterCtfRangePreparationBytes,
  reconstructCtfRangePreparation,
  type CtfRangePreparationIntent,
} from './ctfRangeOrderCounterPreparation.ts'

export { decodeCounterCtfRangePreparation }
export type { CounterCtfRangePreparation }
