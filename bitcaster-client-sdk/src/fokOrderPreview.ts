import type { components } from './generated/api.ts'
import { NUMERIC_MARKET_DIVISIBILITY } from './marketUnits.ts'

export type PreviewFokOrderRequest = components['schemas']['PreviewFokOrderRequest']
export type PreviewFokOrderResponse = components['schemas']['PreviewFokOrderResponse']
export type FokPreviewReason = components['schemas']['FokPreviewReason']
export type PreviewFokOrderCapacityRequest = components['schemas']['PreviewFokOrderCapacityRequest']
export type PreviewFokOrderCapacityResponse =
  components['schemas']['PreviewFokOrderCapacityResponse']
export type FokCapacityPreviewStatus = components['schemas']['FokCapacityPreviewStatus']
export type PreviewNumericOrderResponse = components['schemas']['PreviewNumericOrderResponse']
export type NumericOrderPreviewRefusal = NonNullable<
  PreviewNumericOrderResponse['numeric']['refusal']
>

export const FOK_PREVIEW_RESPONSE_BYTES_MAX = 16 * 1_024

export function discoveryLimitPrice(
  side: PreviewFokOrderRequest['side'],
  divisibility: number,
): number {
  switch (side) {
    case 'Buy':
      return divisibility - 1
    case 'Sell':
      return 1
    default:
      return assertNever(side)
  }
}

/**
 * Use previews for the same market, side, token and identity. Capacity proves
 * only its exact size. Smaller sizes can have gaps due to maker minimums.
 */
export function fokMinimumHintShares(
  request: Pick<PreviewFokOrderRequest, 'faceAmountSubunits' | 'price'>,
  preview: PreviewFokOrderResponse,
  capacity: PreviewFokOrderCapacityResponse | null,
): number | null {
  const { priceDenominator, previewRevision } = preview
  if (
    preview.fullFillAvailable ||
    preview.reason !== 'insufficient_liquidity' ||
    previewRevision === null ||
    priceDenominator === null ||
    capacity?.status !== 'ready' ||
    capacity.previewRevision !== previewRevision ||
    capacity.priceDenominator !== priceDenominator ||
    capacity.effectiveLimitPrice !== request.price
  )
    return null

  const amount = capacity.maxFaceAmountSubunits
  return amount !== null && amount > request.faceAmountSubunits && amount % priceDenominator === 0
    ? amount / priceDenominator
    : null
}

const FOK_PREVIEW_REASONS = [
  'fillable',
  'insufficient_liquidity',
  'price_limit',
  'request_too_large',
  'market_unavailable',
  'temporarily_unavailable',
] as const satisfies readonly FokPreviewReason[]
const FOK_CAPACITY_PREVIEW_STATUSES = [
  'ready',
  'market_unavailable',
  'temporarily_unavailable',
] as const satisfies readonly FokCapacityPreviewStatus[]

/**
 * Build the public preview body from the generated request shape.
 * This prevents caller-owned fields from crossing the public boundary.
 */
export function canonicalizePreviewFokOrderRequest(
  request: PreviewFokOrderRequest,
): PreviewFokOrderRequest {
  validateRequest(request, null)
  return {
    marketId: request.marketId,
    side: request.side,
    tokenSide: request.tokenSide,
    price: request.price,
    faceAmountSubunits: request.faceAmountSubunits,
  }
}

/** Build the public fields only. Omitted price means Auto; null is invalid. */
export function canonicalizePreviewFokOrderCapacityRequest(
  request: PreviewFokOrderCapacityRequest,
): PreviewFokOrderCapacityRequest {
  validateCapacityRequest(request, null)
  return {
    marketId: request.marketId,
    side: request.side,
    tokenSide: request.tokenSide,
    ...(request.price === undefined ? {} : { price: request.price }),
  }
}

export function decodePreviewFokOrderCapacityResponse(
  value: unknown,
  request: PreviewFokOrderCapacityRequest,
): PreviewFokOrderCapacityResponse {
  const record = exactCapacityPreviewRecord(value)
  const status = record.status
  if (!isCapacityPreviewStatus(status)) {
    throw new Error('capacity preview status is invalid')
  }

  const response: PreviewFokOrderCapacityResponse = {
    status,
    referencePrice: nullablePrice(record.referencePrice, 'capacity preview reference price'),
    effectiveLimitPrice: nullablePrice(
      record.effectiveLimitPrice,
      'capacity preview effective limit price',
    ),
    maxFaceAmountSubunits: nullableMonetary(
      record.maxFaceAmountSubunits,
      'capacity preview maximum face amount',
    ),
    quotePaymentSubunits: nullableMonetary(
      record.quotePaymentSubunits,
      'capacity preview quote payment',
    ),
    worstPrice: nullablePrice(record.worstPrice, 'capacity preview worst price'),
    priceDenominator: nullablePriceDenominator(record.priceDenominator),
    previewRevision: nullableBoundedString(record.previewRevision, 'capacity preview revision'),
  }
  validateCapacityPreviewResponse(response, request)
  return response
}

export function decodePreviewFokOrderResponse(
  value: unknown,
  request: PreviewFokOrderRequest,
): PreviewFokOrderResponse {
  const record = exactPreviewRecord(value)
  const fullFillAvailable = record.fullFillAvailable
  if (typeof fullFillAvailable !== 'boolean') throw new Error('preview fill flag is invalid')

  const reason = record.reason
  if (!isFokPreviewReason(reason)) throw new Error('preview reason is invalid')

  const previewRevision = nullableBoundedString(record.previewRevision, 'preview revision')
  const quotePaymentSubunits = nullableMonetary(
    record.quotePaymentSubunits,
    'preview quote payment',
  )
  const averagePrice = nullableFiniteNonnegative(record.averagePrice, 'preview average price')
  const worstPrice = nullablePrice(record.worstPrice, 'preview worst price')
  const currentLatestTradePrice = nullablePrice(
    record.currentLatestTradePrice,
    'preview current latest trade price',
  )
  const projectedFinalPrice = nullablePrice(
    record.projectedFinalPrice,
    'preview projected final price',
  )
  const priceDenominator = nullablePriceDenominator(record.priceDenominator)
  const subsidyMayHelp = record.subsidyMayHelp
  if (typeof subsidyMayHelp !== 'boolean') throw new Error('preview subsidy hint is invalid')

  validateRequest(request, priceDenominator)
  if (fullFillAvailable !== (reason === 'fillable')) {
    throw new Error('preview fill flag does not match reason')
  }
  const executionEstimate = [quotePaymentSubunits, averagePrice, worstPrice, projectedFinalPrice]
  if (fullFillAvailable) {
    if (executionEstimate.some((field) => field === null)) {
      throw new Error('preview execution estimate nullability is invalid')
    }
  } else if (executionEstimate.some((field) => field !== null)) {
    throw new Error('preview execution estimate nullability is invalid')
  }
  if ((previewRevision === null) !== (priceDenominator === null)) {
    throw new Error('preview snapshot metadata is invalid')
  }
  if (priceDenominator === null && currentLatestTradePrice !== null) {
    throw new Error('preview current latest trade price is invalid')
  }
  if (fullFillAvailable && (previewRevision === null || priceDenominator === null)) {
    throw new Error('preview fillable snapshot metadata is invalid')
  }
  if (averagePrice !== null && priceDenominator !== null && averagePrice >= priceDenominator) {
    throw new Error('preview average price is invalid')
  }
  if (priceDenominator !== null && request.faceAmountSubunits % priceDenominator !== 0) {
    throw new Error('preview face amount is invalid')
  }
  if (subsidyMayHelp && reason !== 'insufficient_liquidity') {
    throw new Error('preview subsidy hint is invalid')
  }
  if (priceDenominator !== null) {
    for (const [name, price] of [
      ['preview request price', request.price],
      ['preview worst price', worstPrice],
      ['preview current latest trade price', currentLatestTradePrice],
      ['preview projected final price', projectedFinalPrice],
    ] as const) {
      if (price !== null && price >= priceDenominator) {
        throw new Error(`${name} is invalid`)
      }
    }
  }
  if (fullFillAvailable && averagePrice !== null && worstPrice !== null) {
    if (request.side === 'Buy' && (worstPrice > request.price || averagePrice > worstPrice)) {
      throw new Error('preview buy price limit is invalid')
    }
    if (request.side === 'Sell' && (worstPrice < request.price || averagePrice < worstPrice)) {
      throw new Error('preview sell price limit is invalid')
    }
  }
  if (fullFillAvailable && projectedFinalPrice !== null && priceDenominator !== null) {
    const selectedFinalPrice =
      request.tokenSide === 'Complement'
        ? priceDenominator - projectedFinalPrice
        : projectedFinalPrice
    const finalSatisfiesLimit =
      request.side === 'Buy'
        ? selectedFinalPrice <= request.price
        : selectedFinalPrice >= request.price
    if (!finalSatisfiesLimit) {
      throw new Error('preview final price limit is invalid')
    }
  }

  return {
    fullFillAvailable,
    reason,
    previewRevision,
    quotePaymentSubunits,
    averagePrice,
    worstPrice,
    currentLatestTradePrice,
    projectedFinalPrice,
    priceDenominator,
    subsidyMayHelp,
  }
}

/** The `reason` that goes with each refusal of a numeric preview. */
const NUMERIC_PREVIEW_REFUSAL_REASONS: Readonly<
  Record<NumericOrderPreviewRefusal, FokPreviewReason>
> = {
  'numeric-position-limit': 'insufficient_liquidity',
  'numeric-flow-limit': 'insufficient_liquidity',
  'numeric-near-bound': 'market_unavailable',
  'numeric-market-ended': 'market_unavailable',
  'order-price-unavailable': 'temporarily_unavailable',
}

/**
 * Read the preview answer of a numeric market. It has the object `numeric`,
 * which the answer of each other market does not have, so each of the two
 * readers refuses the answer of the other one.
 *
 * An answer has a refusal, or it has one price for each share. With a price,
 * the payment is the number of shares times the price, and the largest size
 * is not below the requested size.
 */
export function decodePreviewNumericOrderResponse(
  value: unknown,
  request: PreviewFokOrderRequest,
): PreviewNumericOrderResponse {
  const record = exactPreviewRecord(value, NUMERIC_PREVIEW_FIELDS)
  const numeric = exactPreviewRecord(record.numeric, NUMERIC_PREVIEW_FACT_FIELDS)
  validateRequest(request, NUMERIC_MARKET_DIVISIBILITY)
  if (
    request.tokenSide !== 'Outcome' ||
    request.faceAmountSubunits % NUMERIC_MARKET_DIVISIBILITY !== 0
  ) {
    throw new Error('numeric preview request is invalid')
  }
  if (
    record.priceDenominator !== NUMERIC_MARKET_DIVISIBILITY ||
    record.currentLatestTradePrice !== null ||
    record.subsidyMayHelp !== false
  ) {
    throw new Error('numeric preview market facts are invalid')
  }
  const previewRevision = nullableBoundedString(record.previewRevision, 'preview revision')
  const price = nullablePrice(record.worstPrice, 'preview worst price')
  const quotePaymentSubunits = nullableMonetary(
    record.quotePaymentSubunits,
    'preview quote payment',
  )
  if (record.averagePrice !== price || record.projectedFinalPrice !== price) {
    throw new Error('numeric preview prices differ')
  }
  const readingNumber = nullableSafeCount(numeric.readingNumber, 'numeric preview reading number')
  const readingTime = nullableSafeCount(numeric.readingTime, 'numeric preview reading time')
  const readingIndex = nullableSafeCount(numeric.readingIndex, 'numeric preview index')
  const parameterRevision = nullableSafeCount(numeric.parameterRevision, 'numeric preview revision')
  const carryRatePpm = numeric.carryRatePpm
  if (
    [readingTime, readingIndex, parameterRevision, carryRatePpm].some(
      (value) => (value === null) !== (readingNumber === null),
    ) ||
    readingIndex === 0 ||
    (parameterRevision !== null &&
      (parameterRevision === 0 || parameterRevision > 2_147_483_647)) ||
    (carryRatePpm !== null &&
      (typeof carryRatePpm !== 'number' ||
        !Number.isInteger(carryRatePpm) ||
        Math.abs(carryRatePpm) > 200_000))
  ) {
    throw new Error('numeric preview reading is invalid')
  }
  const maxFaceAmountSubunits = nullableMonetary(
    numeric.maxFaceAmountSubunits,
    'numeric preview maximum face amount',
  )
  if (maxFaceAmountSubunits !== null && maxFaceAmountSubunits % NUMERIC_MARKET_DIVISIBILITY !== 0) {
    throw new Error('numeric preview maximum face amount is not a whole-share multiple')
  }
  const refusal = numeric.refusal
  if (refusal !== null && !isNumericPreviewRefusal(refusal)) {
    throw new Error('numeric preview refusal is invalid')
  }
  let fullFillAvailable = false
  let reason: FokPreviewReason
  if (refusal === null) {
    if (
      price === null ||
      quotePaymentSubunits !== (request.faceAmountSubunits / NUMERIC_MARKET_DIVISIBILITY) * price ||
      readingNumber === null ||
      maxFaceAmountSubunits === null ||
      maxFaceAmountSubunits < request.faceAmountSubunits
    ) {
      throw new Error('numeric preview price facts are inconsistent')
    }
    fullFillAvailable = request.side === 'Buy' ? price <= request.price : price >= request.price
    reason = fullFillAvailable ? 'fillable' : 'price_limit'
  } else {
    if (price !== null || quotePaymentSubunits !== null) {
      throw new Error('refused numeric preview has a price')
    }
    reason = NUMERIC_PREVIEW_REFUSAL_REASONS[refusal]
  }
  if (record.fullFillAvailable !== fullFillAvailable || record.reason !== reason) {
    throw new Error('numeric preview result does not match its facts')
  }
  return {
    fullFillAvailable,
    reason,
    previewRevision,
    quotePaymentSubunits,
    averagePrice: price,
    worstPrice: price,
    currentLatestTradePrice: null,
    projectedFinalPrice: price,
    priceDenominator: NUMERIC_MARKET_DIVISIBILITY,
    subsidyMayHelp: false,
    numeric: {
      readingNumber,
      readingTime,
      readingIndex,
      carryRatePpm,
      parameterRevision,
      maxFaceAmountSubunits,
      refusal,
    },
  }
}

function isNumericPreviewRefusal(value: unknown): value is NumericOrderPreviewRefusal {
  return typeof value === 'string' && Object.hasOwn(NUMERIC_PREVIEW_REFUSAL_REASONS, value)
}

const PREVIEW_FIELDS = [
  'fullFillAvailable',
  'reason',
  'previewRevision',
  'quotePaymentSubunits',
  'averagePrice',
  'worstPrice',
  'currentLatestTradePrice',
  'projectedFinalPrice',
  'priceDenominator',
  'subsidyMayHelp',
] as const
const NUMERIC_PREVIEW_FIELDS = [...PREVIEW_FIELDS, 'numeric'] as const
const NUMERIC_PREVIEW_FACT_FIELDS = [
  'readingNumber',
  'readingTime',
  'readingIndex',
  'carryRatePpm',
  'parameterRevision',
  'maxFaceAmountSubunits',
  'refusal',
] as const

function exactPreviewRecord(
  value: unknown,
  required: readonly string[] = PREVIEW_FIELDS,
): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('preview response object is invalid')
  }
  const record = value as Record<string, unknown>
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    Object.keys(record).some((key) => !required.includes(key))
  ) {
    throw new Error('preview response fields are invalid')
  }
  return record
}

function exactCapacityPreviewRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error('capacity preview response object is invalid')
  }
  const record = value as Record<string, unknown>
  const required = [
    'status',
    'referencePrice',
    'effectiveLimitPrice',
    'maxFaceAmountSubunits',
    'quotePaymentSubunits',
    'worstPrice',
    'priceDenominator',
    'previewRevision',
  ] as const
  if (
    required.some((key) => !Object.hasOwn(record, key)) ||
    Object.keys(record).some((key) => !required.includes(key as (typeof required)[number]))
  ) {
    throw new Error('capacity preview response fields are invalid')
  }
  return record
}

function validateCapacityPreviewResponse(
  response: PreviewFokOrderCapacityResponse,
  request: PreviewFokOrderCapacityRequest,
): void {
  validateCapacityRequest(request, null)
  switch (response.status) {
    case 'market_unavailable':
    case 'temporarily_unavailable':
      if (
        response.referencePrice !== null ||
        response.effectiveLimitPrice !== null ||
        response.maxFaceAmountSubunits !== null ||
        response.quotePaymentSubunits !== null ||
        response.worstPrice !== null ||
        response.priceDenominator !== null ||
        response.previewRevision !== null
      ) {
        throw new Error('unavailable capacity preview facts must be null')
      }
      return
    case 'ready':
      validateReadyCapacityPreview(response, request)
      return
    default:
      return assertNever(response.status)
  }
}

function validateReadyCapacityPreview(
  response: PreviewFokOrderCapacityResponse,
  request: PreviewFokOrderCapacityRequest,
): void {
  const {
    referencePrice,
    effectiveLimitPrice,
    maxFaceAmountSubunits,
    quotePaymentSubunits,
    worstPrice,
    priceDenominator,
    previewRevision,
  } = response
  if (
    priceDenominator === null ||
    previewRevision === null ||
    maxFaceAmountSubunits === null ||
    quotePaymentSubunits === null
  ) {
    throw new Error('ready capacity preview facts are incomplete')
  }
  validateCapacityRequest(request, priceDenominator)
  if (referencePrice !== null && referencePrice >= priceDenominator) {
    throw new Error('capacity preview reference price is invalid')
  }
  if (effectiveLimitPrice !== null && effectiveLimitPrice >= priceDenominator) {
    throw new Error('capacity preview effective limit price is invalid')
  }
  if (worstPrice !== null && worstPrice >= priceDenominator) {
    throw new Error('capacity preview worst price is invalid')
  }
  if (maxFaceAmountSubunits % priceDenominator !== 0) {
    throw new Error('capacity preview face amount is not a whole-share multiple')
  }

  if (referencePrice === null) {
    if (maxFaceAmountSubunits !== 0 || quotePaymentSubunits !== 0 || worstPrice !== null) {
      throw new Error('capacity preview without a reference must be empty')
    }
    if (request.price === undefined) {
      if (effectiveLimitPrice !== null) {
        throw new Error('automatic capacity limit requires a reference price')
      }
    } else if (effectiveLimitPrice !== request.price) {
      throw new Error('custom capacity limit does not match the request')
    }
    return
  }

  if (effectiveLimitPrice === null) {
    throw new Error('capacity preview reference requires an effective limit')
  }
  if (request.price === undefined) {
    // Check approved arithmetic only. The server owns the book price source.
    const expectedLimit = automaticCapacityLimit(request.side, priceDenominator, referencePrice)
    if (effectiveLimitPrice !== expectedLimit) {
      throw new Error('automatic capacity limit is inconsistent with its reference')
    }
  } else if (effectiveLimitPrice !== request.price) {
    throw new Error('custom capacity limit does not match the request')
  }

  if (maxFaceAmountSubunits === 0) {
    if (quotePaymentSubunits !== 0 || worstPrice !== null) {
      throw new Error('zero capacity preview facts are inconsistent')
    }
    return
  }
  if (
    quotePaymentSubunits === 0 ||
    quotePaymentSubunits >= maxFaceAmountSubunits ||
    worstPrice === null ||
    !capacityPriceIsWithinBounds(request.side, referencePrice, worstPrice, effectiveLimitPrice)
  ) {
    throw new Error('positive capacity preview price facts are inconsistent')
  }
}

function automaticCapacityLimit(
  side: PreviewFokOrderCapacityRequest['side'],
  priceDenominator: number,
  referencePrice: number,
): number {
  const allowance = Math.floor((priceDenominator * 20) / 100)
  const rawLimit = (() => {
    switch (side) {
      case 'Buy':
        return referencePrice + allowance
      case 'Sell':
        return referencePrice - allowance
      default:
        return assertNever(side)
    }
  })()
  return Math.max(1, Math.min(priceDenominator - 1, rawLimit))
}

function capacityPriceIsWithinBounds(
  side: PreviewFokOrderCapacityRequest['side'],
  referencePrice: number,
  worstPrice: number,
  effectiveLimitPrice: number,
): boolean {
  switch (side) {
    case 'Buy':
      return worstPrice >= referencePrice && worstPrice <= effectiveLimitPrice
    case 'Sell':
      return worstPrice <= referencePrice && worstPrice >= effectiveLimitPrice
    default:
      return assertNever(side)
  }
}

function isFokPreviewReason(value: unknown): value is FokPreviewReason {
  return typeof value === 'string' && (FOK_PREVIEW_REASONS as readonly string[]).includes(value)
}

function isCapacityPreviewStatus(value: unknown): value is FokCapacityPreviewStatus {
  return (
    typeof value === 'string' &&
    (FOK_CAPACITY_PREVIEW_STATUSES as readonly string[]).includes(value)
  )
}

function nullableBoundedString(value: unknown, name: string): string | null {
  if (value === null) return null
  if (typeof value !== 'string' || value.length < 1 || value.length > 256) {
    throw new Error(`${name} is invalid`)
  }
  return value
}

function nullableMonetary(value: unknown, name: string): number | null {
  if (value === null) return null
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > 100_000_000_000_000
  ) {
    throw new Error(`${name} is invalid`)
  }
  return value
}

function nullableSafeCount(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} is invalid`)
  }
  return value
}

function nullableFiniteNonnegative(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`${name} is invalid`)
  }
  return value
}

function nullablePrice(value: unknown, name: string): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > 999_999) {
    throw new Error(`${name} is invalid`)
  }
  return value
}

function nullablePriceDenominator(value: unknown): number | null {
  if (value === null) return null
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 2 || value > 1_000_000) {
    throw new Error('preview price denominator is invalid')
  }
  return value
}

function validateRequest(request: PreviewFokOrderRequest, priceDenominator: number | null): void {
  validatePreviewRouteFields(request.marketId, request.side, request.tokenSide)
  if (!Number.isSafeInteger(request.price) || request.price < 1 || request.price > 999_999) {
    throw new Error('preview request price is invalid')
  }
  if (
    !Number.isSafeInteger(request.faceAmountSubunits) ||
    request.faceAmountSubunits < 1 ||
    request.faceAmountSubunits > 100_000_000_000_000
  ) {
    throw new Error('preview face amount is invalid')
  }
  if (priceDenominator !== null && request.price >= priceDenominator) {
    throw new Error('preview request price is invalid')
  }
}

function validateCapacityRequest(
  request: PreviewFokOrderCapacityRequest,
  priceDenominator: number | null,
): void {
  if (typeof request !== 'object' || request === null || Array.isArray(request)) {
    throw new Error('capacity preview request is invalid')
  }
  validatePreviewRouteFields(request.marketId, request.side, request.tokenSide)
  if (
    request.price !== undefined &&
    (typeof request.price !== 'number' ||
      !Number.isSafeInteger(request.price) ||
      request.price < 1 ||
      request.price > 999_999)
  ) {
    throw new Error('capacity preview custom price is invalid')
  }
  if (
    priceDenominator !== null &&
    request.price !== undefined &&
    request.price >= priceDenominator
  ) {
    throw new Error('capacity preview custom price is invalid')
  }
}

function validatePreviewRouteFields(marketId: unknown, side: unknown, tokenSide: unknown): void {
  if (
    typeof marketId !== 'string' ||
    marketId.length < 3 ||
    marketId.length > 256 ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]*-[a-zA-Z0-9]+$/.test(marketId)
  ) {
    throw new Error('preview market id is invalid')
  }
  if (side !== 'Buy' && side !== 'Sell') {
    throw new Error('preview side is invalid')
  }
  if (tokenSide !== 'Outcome' && tokenSide !== 'Complement') {
    throw new Error('preview token side is invalid')
  }
}

function assertNever(value: never): never {
  throw new Error(`unexpected capacity preview value: ${String(value)}`)
}
