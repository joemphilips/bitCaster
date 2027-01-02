import { schnorr } from '@noble/curves/secp256k1.js'
import { bytesToHex, concatBytes, hexToBytes } from '@noble/hashes/utils.js'
import { taggedHash, verifyDlcAnnouncement } from './dlcTlv.ts'
import { NUMERIC_MARKET_DIVISIBILITY } from './marketUnits.ts'
import { parseOrderRouteId } from './orderRoute.ts'
import { canonicalizeTokenImportMintUrl } from './tokenImportValidation.ts'

const utf8 = new TextEncoder()
/** Each value of so many binary digits is exact in a JavaScript number. */
const MAX_DIGITS = 32

export const NUMERIC_OUTCOMES = Object.freeze(['HI', 'LO'] as const)
export type NumericOutcome = (typeof NUMERIC_OUTCOMES)[number]

export interface VerifiedCtfNumericAnnouncement {
  readonly eventId: string
  /** The unit of the value, for example `msats/USD`. */
  readonly valueUnit: string
  readonly precision: number
  readonly oraclePublicKey: string
  /** One point for each binary digit, the most significant digit first. */
  readonly noncePoints: readonly string[]
  readonly announcementIdentity: string
  readonly eventMaturityEpoch: number
}

export interface VerifiedCtfNumericCondition extends VerifiedCtfNumericAnnouncement {
  readonly normalizedMint: string
  readonly conditionId: string
  readonly unit: 'msat'
  readonly loBound: number
  readonly hiBound: number
}

/** The parameters that `POST /v1/conditions` needs in addition to the announcement. */
export interface CtfNumericRange {
  readonly loBound: number
  readonly hiBound: number
  readonly precision: number
}

/** Verify the announcement of an unsigned value in binary digits. */
export function verifyCtfNumericAnnouncement(raw: unknown): VerifiedCtfNumericAnnouncement {
  const announcement = verifyDlcAnnouncement(raw, 55306, (descriptor) => {
    const base = descriptor.uint(2)
    const signed = descriptor.uint(1)
    const valueUnit = descriptor.text(191)
    const precision = descriptor.uint(4) | 0
    const digits = descriptor.uint(2)
    if (base !== 2 || signed !== 0 || !valueUnit || digits < 1 || digits > MAX_DIGITS)
      throw new Error('CTF numeric descriptor is unsupported')
    return { valueUnit, precision, digits }
  })
  if (announcement.noncePoints.length !== announcement.descriptor.digits)
    throw new Error('CTF numeric announcement requires one nonce for each digit')
  return Object.freeze({
    eventId: announcement.eventId,
    valueUnit: announcement.descriptor.valueUnit,
    precision: announcement.descriptor.precision,
    oraclePublicKey: announcement.oraclePublicKey,
    noncePoints: announcement.noncePoints,
    announcementIdentity: announcement.announcementIdentity,
    eventMaturityEpoch: announcement.eventMaturityEpoch,
  })
}

/** The condition ID of NUT-CTF-numeric for one oracle. */
export function ctfNumericConditionId(
  announcement: Pick<VerifiedCtfNumericAnnouncement, 'oraclePublicKey' | 'eventId'>,
  range: CtfNumericRange,
): string {
  requireRange(range)
  const parameters = new DataView(new ArrayBuffer(22))
  parameters.setUint8(0, NUMERIC_OUTCOMES.length)
  parameters.setUint8(1, 1)
  parameters.setBigInt64(2, BigInt(range.loBound))
  parameters.setBigInt64(10, BigInt(range.hiBound))
  parameters.setInt32(18, range.precision)
  return bytesToHex(
    taggedHash(
      'Cashu_condition_id',
      concatBytes(
        hexToBytes(announcement.oraclePublicKey),
        utf8.encode(announcement.eventId),
        new Uint8Array(parameters.buffer),
      ),
    ),
  )
}

/** Verify the mint's record of a numeric root condition with one oracle. */
export function verifyCtfNumericCondition(input: {
  readonly condition: unknown
  readonly mintUrl: string
  readonly conditionId: string
  readonly allowInsecureLoopbackHttp: boolean
}): VerifiedCtfNumericCondition {
  const normalizedMint = canonicalizeTokenImportMintUrl(
    input.mintUrl,
    input.allowInsecureLoopbackHttp,
  )
  if (
    typeof input.condition !== 'object' ||
    input.condition === null ||
    Array.isArray(input.condition)
  )
    throw new Error('CTF numeric condition is invalid')
  const condition = input.condition as Record<string, unknown>
  const parent = condition.parent_collection_id
  if (
    condition.condition_type !== 'numeric' ||
    condition.condition_id !== input.conditionId ||
    condition.collateral !== 'msat' ||
    condition.threshold !== 1 ||
    !Array.isArray(condition.announcements) ||
    condition.announcements.length !== 1 ||
    (parent !== undefined && parent !== null && parent !== '0'.repeat(64))
  )
    throw new Error('CTF numeric condition binding is invalid')
  const announcement = verifyCtfNumericAnnouncement(condition.announcements[0])
  const range = {
    loBound: condition.lo_bound as number,
    hiBound: condition.hi_bound as number,
    precision: condition.precision as number,
  }
  requireNumericRange(announcement, range)
  if (ctfNumericConditionId(announcement, range) !== input.conditionId)
    throw new Error('CTF numeric announcement condition is foreign')
  return Object.freeze({
    ...announcement,
    normalizedMint,
    conditionId: input.conditionId,
    unit: 'msat',
    loBound: range.loBound,
    hiBound: range.hiBound,
  })
}

/** The kind of a market. Its registration decides, never the names of its outcomes. */
export function isNumericRegistration(registration: unknown): boolean {
  return isRecord(registration) && registration.numeric != null
}

/**
 * Whether a route belongs to a numeric market. A numeric market always has the
 * outcomes HI and LO, so a route of another name needs no read.
 */
export async function isNumericMarketRoute(
  marketId: string,
  readRegistration: (conditionId: string) => Promise<unknown>,
): Promise<boolean> {
  const route = parseOrderRouteId(marketId)
  if (route === null || !NUMERIC_OUTCOMES.some((outcome) => outcome === route.outcomeId))
    return false
  return isNumericRegistration(await readRegistration(route.conditionId))
}

/**
 * Refuse a registration of the engine that differs from the record that the
 * wallet verified at the mint. Call it for each new order, also when the mint
 * record comes from a cache: the mint record cannot change, the answer of the
 * engine can.
 */
export function requireNumericRegistrationOfMint(
  registration: unknown,
  condition: VerifiedCtfNumericCondition,
): void {
  const market = isRecord(registration) ? registration : {}
  const facts = isRecord(market.numeric) ? market.numeric : {}
  if (
    market.conditionId !== condition.conditionId ||
    market.divisibility !== NUMERIC_MARKET_DIVISIBILITY ||
    facts.lower !== condition.loBound ||
    facts.upper !== condition.hiBound ||
    facts.precision !== condition.precision ||
    facts.oraclePubkey !== condition.oraclePublicKey ||
    facts.oracleEventId !== condition.eventId ||
    !condition.eventId.startsWith(`${facts.feed}-${facts.slot}-`) ||
    facts.unit !== condition.valueUnit ||
    typeof facts.endsAt !== 'string' ||
    Date.parse(facts.endsAt) !== condition.eventMaturityEpoch * 1_000
  )
    throw new Error('engine numeric market disagrees with the mint condition')
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/**
 * The oracle must be able to sign each value of the range. The mint does not
 * compare the bounds with the digits of the announcement.
 */
export function requireNumericRange(
  announcement: Pick<VerifiedCtfNumericAnnouncement, 'noncePoints' | 'precision'>,
  range: CtfNumericRange,
): void {
  requireRange(range)
  if (
    range.precision !== announcement.precision ||
    range.hiBound >= 2 ** announcement.noncePoints.length
  )
    throw new Error('CTF numeric range does not match the announcement')
}

/**
 * Read the value that the oracle signed, from the `oracle_sigs` of the mint's
 * attestation. The value can be outside the range. The payout then uses the
 * nearest bound.
 */
export function verifyCtfNumericAttestation(
  condition: Pick<VerifiedCtfNumericCondition, 'oraclePublicKey' | 'noncePoints'>,
  oracleSigs: unknown,
): number {
  const entry: unknown = Array.isArray(oracleSigs) && oracleSigs.length === 1 ? oracleSigs[0] : null
  if (typeof entry !== 'object' || entry === null)
    throw new Error('CTF numeric attestation requires one oracle')
  const { oracle_pubkey: publicKey, digit_sigs: signatures } = entry as Record<string, unknown>
  const { outcome, oracle_sig: enumSignature } = entry as Record<string, unknown>
  if (
    publicKey !== condition.oraclePublicKey ||
    (outcome ?? enumSignature) != null ||
    !Array.isArray(signatures) ||
    signatures.length !== condition.noncePoints.length
  )
    throw new Error('CTF numeric attestation is foreign')
  const key = hexToBytes(condition.oraclePublicKey)
  return condition.noncePoints.reduce((value, noncePoint, index) => {
    const signature: unknown = signatures[index]
    if (
      typeof signature !== 'string' ||
      !/^[0-9a-f]{128}$/.test(signature) ||
      !signature.startsWith(noncePoint)
    )
      throw new Error('CTF numeric attestation signature is invalid')
    const bytes = hexToBytes(signature)
    const digit = ['0', '1'].findIndex((outcome) =>
      schnorr.verify(bytes, taggedHash('DLC/oracle/attestation/v0', utf8.encode(outcome)), key),
    )
    if (digit < 0) throw new Error('CTF numeric attestation signature is invalid')
    return value * 2 + digit
  }, 0)
}

function requireRange(range: CtfNumericRange): void {
  if (
    !Number.isSafeInteger(range.loBound) ||
    !Number.isSafeInteger(range.hiBound) ||
    range.loBound < 0 ||
    range.loBound >= range.hiBound ||
    !Number.isInteger(range.precision) ||
    (range.precision | 0) !== range.precision
  )
    throw new Error('CTF numeric range is invalid')
}
