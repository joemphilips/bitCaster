import { schnorr } from '@noble/curves/secp256k1.js'
import { hexToBytes } from '@noble/hashes/utils.js'
import { ctfNumericConditionId, NUMERIC_OUTCOMES } from './ctfNumericCondition.ts'
import { taggedHash } from './dlcTlv.ts'
import type { components } from './generated/api.ts'
import { NUMERIC_MARKET_DIVISIBILITY as D } from './marketUnits.ts'

type Wire = components['schemas']
type Status = Wire['NumericMarketStatusChanged']
type Tick = Wire['NumericMarketTick']
type Facts = Wire['NumericMarketFacts']
type Receipt = Wire['NumericOrderReceipt']
type Order = Wire['PreviewFokOrderRequest']
const integer = (n: unknown): n is number => Number.isSafeInteger(n)
const int32 = (n: unknown): n is number => integer(n) && (n | 0) === n
export const isNumericPage = (n: unknown): n is number => int32(n) && n > 0
const nullable = (n: unknown) => n === null || integer(n)
const id = (s: unknown) => typeof s === 'string' && /^[0-9a-f]{64}$/.test(s)
const date = (s: unknown): s is string =>
  typeof s === 'string' && s.length >= 20 && Number.isFinite(Date.parse(s))

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function decodeIndexHistory(
  value: unknown,
  conditionId: string,
): Wire['NumericIndexHistoryResponse'] {
  if (
    !record(value) ||
    !id(value.conditionId) ||
    value.conditionId !== conditionId ||
    typeof value.feed !== 'string' ||
    !/^[a-z]{1,16}[1-9][0-9]{0,3}$/.test(value.feed) ||
    !Array.isArray(value.points) ||
    value.points.length > 500
  )
    throw new Error('Invalid index history')
  let interval = -1
  for (const point of value.points) {
    if (
      !record(point) ||
      !integer(point.time) ||
      !integer(point.index) ||
      Math.floor(point.time / 300000) <= interval
    )
      throw new Error('Invalid index sample')
    interval = Math.floor(point.time / 300000)
  }
  return value as Wire['NumericIndexHistoryResponse']
}

function facts(value: unknown): value is Facts {
  if (!record(value)) return false
  const { feed, slot, unit, oracleEventId, lower, upper, generation } = value
  return (
    [feed, slot, unit, oracleEventId].every((s) => typeof s === 'string' && s.length > 0) &&
    int32(generation) &&
    generation >= 1 &&
    integer(lower) &&
    lower >= 0 &&
    integer(upper) &&
    upper > lower &&
    int32(value.precision) &&
    date(value.endsAt) &&
    id(value.oraclePubkey)
  )
}

export function readNumericMarketStatusChanged(value: unknown): Status | null {
  if (!record(value) || !id(value.conditionId) || !record(value.numericStatus)) return null
  const { end, resultValue, currentConditionId, index } = value.numericStatus
  if (!nullable(resultValue) || !(currentConditionId === null || id(currentConditionId)))
    return null
  if (index !== null && !(record(index) && integer(index.value) && integer(index.readingTime)))
    return null
  if (end !== null) {
    if (!record(end) || !date(end.endedAt) || !record(end.print)) return null
    const { number, time, index } = end.print
    if (![number, time, index].every(integer)) return null
    if (end.reason !== 'knock-out' && end.reason !== 'end-date' && end.reason !== 'outage')
      return null
  }
  return { conditionId: value.conditionId, numericStatus: value.numericStatus } as Status
}

export function readNumericMarketEntry(value: unknown): (Status & { numeric: Facts }) | null {
  const status = readNumericMarketStatusChanged(value)
  if (!status || !record(value) || !facts(value.numeric)) return null
  const { end, resultValue } = status.numericStatus
  const { outcomes, closedAt } = value
  if (
    value.state !== (end === null && resultValue === null ? 'open' : 'closed') ||
    value.finalOutcome != null ||
    (closedAt !== undefined &&
      (end
        ? !date(closedAt) || Date.parse(closedAt) !== Date.parse(end.endedAt)
        : closedAt !== null)) ||
    !Array.isArray(value.latestConfirmedTrades) ||
    value.latestConfirmedTrades.length !== 0 ||
    value.divisibility !== D ||
    !Array.isArray(outcomes) ||
    outcomes.length !== 2 ||
    !NUMERIC_OUTCOMES.every((name, i) => outcomes[i] === name)
  )
    return null
  return { ...status, numeric: value.numeric }
}

export function readNumericMarketTick(value: unknown): Tick | null {
  if (!record(value)) return null
  const { conditionId, readingNumber, readingTime, index, hiBuy, hiSell, loBuy, loSell } = value
  if (
    !id(conditionId) ||
    !integer(readingNumber) ||
    !integer(readingTime) ||
    !nullable(index) ||
    ![hiBuy, hiSell, loBuy, loSell].every((n) => n === null || int32(n))
  )
    return null
  return { conditionId, readingNumber, readingTime, index, hiBuy, hiSell, loBuy, loSell } as Tick
}

type Snapshot = { conditionId: string; numericStatus?: Status['numericStatus']; tick?: Tick }

export function mergeNumericMarket(
  previous: Snapshot | undefined,
  message: Status | Tick,
): Snapshot {
  const current =
    previous?.conditionId === message.conditionId ? previous : { conditionId: message.conditionId }
  if (!('numericStatus' in message))
    return current.tick && message.readingNumber < current.tick.readingNumber
      ? current
      : { ...current, tick: message }
  const { numericStatus: next } = message
  const end = current.numericStatus?.end ?? next.end
  const resultValue = current.numericStatus?.resultValue ?? next.resultValue
  return { ...current, numericStatus: { ...next, end, resultValue } }
}

type Reason = Wire['NumericSkippedReading']['reason']
const reasons: Reason[] = ['missing', 'invalid', 'clock', 'range', 'late', 'no-move']

/** Decode the unsigned metadata separately from checking the signed reading. */
export function validReceiptMetadata(receipt: Receipt) {
  return (
    int32(receipt.ruleVersion) &&
    int32(receipt.parameterRevision) &&
    Array.isArray(receipt.skippedReadings) &&
    receipt.skippedReadings.every(
      (item) => item && integer(item.number) && reasons.includes(item.reason),
    )
  )
}

/** Check the signed reading and payment at the stated price. The receipt cannot
 * establish the price itself, the arrival time or the reasons for skipping readings. */
export function verifyNumericReceipt(
  receipt: Receipt,
  registration: Facts,
  order: Pick<Order, 'marketId' | 'side' | 'tokenSide' | 'faceAmountSubunits'>,
  streamKey: string,
): true {
  if (!facts(registration)) throw new Error('invalid-registration')
  const { oraclePubkey, oracleEventId, lower, upper, precision, feed } = registration
  const condition = ctfNumericConditionId(
    { oraclePublicKey: oraclePubkey, eventId: oracleEventId },
    { loBound: lower, hiBound: upper, precision },
  )
  if (!receipt || receipt.marketId !== order.marketId) throw new Error('wrong-market')
  if (!NUMERIC_OUTCOMES.some((name) => order.marketId === condition + '-' + name))
    throw new Error('wrong-condition')
  if (!validReceiptMetadata(receipt)) throw new Error('invalid-receipt-metadata')
  if (order.tokenSide !== 'Outcome') throw new Error('wrong-token')
  const { side, faceAmountSubunits: size, price, receivedAt, waitMs } = receipt
  const { message, signature, reading } = receipt
  if (side !== order.side || !(side === 'Buy' || side === 'Sell')) throw new Error('wrong-side')
  if (size !== order.faceAmountSubunits || !integer(size) || size < D || size % D !== 0)
    throw new Error('wrong-size')
  if (!id(streamKey)) throw new Error('invalid-stream-key')
  if (typeof message !== 'string') throw new Error('invalid-message')
  const hash = taggedHash('bitcaster/oracle/stream/v1', new TextEncoder().encode(message))
  if (
    typeof signature !== 'string' ||
    !/^[0-9a-f]{128}$/.test(signature) ||
    !schnorr.verify(hexToBytes(signature), hash, hexToBytes(streamKey))
  )
    throw new Error('invalid-signature')
  let signed
  try {
    signed = JSON.parse(message)
  } catch {
    throw new Error('invalid-message')
  }
  if (signed?.type !== 'reading') throw new Error('invalid-message')
  if (signed.feed !== feed) throw new Error('wrong-feed')
  if (
    !reading ||
    ![reading.number, reading.time, reading.index, reading.move].every(integer) ||
    !nullable(reading.delay)
  )
    throw new Error('invalid-reading')
  for (const key of ['number', 'time', 'index', 'move', 'delay'] as const)
    if (signed[key] !== reading[key]) throw new Error('reading-mismatch-' + key)
  if (reading.number !== Math.floor(reading.time / 200)) throw new Error('reading-number')
  if (!integer(receivedAt) || !int32(waitMs) || waitMs < 0 || reading.time < receivedAt + waitMs)
    throw new Error('invalid-wait')
  if (
    !int32(receipt.maximumDelayMs) ||
    (registration.slot.startsWith('n') &&
      reading.delay !== null &&
      reading.delay > receipt.maximumDelayMs)
  )
    throw new Error('invalid-delay')
  if (!integer(price) || price < 1 || price >= D) throw new Error('invalid-price')
  if (receipt.quotePaymentSubunits !== (size / D) * price) throw new Error('wrong-payment')
  return true
}
