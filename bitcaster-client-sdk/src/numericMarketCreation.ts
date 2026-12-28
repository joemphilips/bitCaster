import {
  ctfNumericConditionId,
  NUMERIC_OUTCOMES,
  requireNumericRange,
  requireNumericRegistrationOfMint,
  verifyCtfNumericAnnouncement,
  verifyCtfNumericCondition,
  type VerifiedCtfNumericCondition,
} from './ctfNumericCondition.ts'
import { isCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import { assertMintRegistrationMatches } from './marketCreationCoordinator.ts'
import { assertMarketCreationMetadataSize, marketCreationMintTags } from './marketCreationInput.ts'
import { NUMERIC_MARKET_DIVISIBILITY } from './marketUnits.ts'
import type { components } from './generated/api.ts'

export interface NumericMarketCreationInput {
  announcementHex: string
  oraclePubkey: string
  eventId: string
  unit: string
  maturityEpoch: number
  lower: number
  upper: number
}

function eventName(feed: string, slot: string, generation: number) {
  if (
    typeof feed !== 'string' ||
    !feed ||
    typeof slot !== 'string' ||
    !/^(n10|n20|w\d{12})$/.test(slot) ||
    !Number.isSafeInteger(generation) ||
    generation < 1 ||
    generation > 0x7fff_ffff
  )
    throw new Error('Invalid numeric event')
  return `${feed}-${slot}-${String(generation).padStart(6, '0')}`
}

export function prepareNumericMarket(input: NumericMarketCreationInput) {
  const { announcementHex, oraclePubkey, eventId, unit, maturityEpoch, lower, upper } = input
  const verified = verifyCtfNumericAnnouncement(announcementHex)
  const numericRange = { loBound: lower, hiBound: upper, precision: verified.precision }
  requireNumericRange(verified, numericRange)
  const match = /^(.+)-([^-]+)-(\d+)$/.exec(verified.eventId)
  if (
    eventId !== verified.eventId ||
    oraclePubkey !== verified.oraclePublicKey ||
    unit !== verified.valueUnit ||
    maturityEpoch !== verified.eventMaturityEpoch ||
    !match ||
    eventName(match[1], match[2], Number(match[3])) !== verified.eventId
  )
    throw new Error('Numeric event differs from its announcement')
  const conditionId = ctfNumericConditionId(verified, numericRange)
  const metadata = {
    title: eventId,
    description: `${lower} to ${upper} in ${unit} (precision ${verified.precision})`,
    categoryTags: [],
    outcomes: NUMERIC_OUTCOMES.map((name) => ({ name })),
    outcomeType: 'numeric' as const,
    baseAsset: 'sat' as const,
    oracleAnnouncementHex: announcementHex,
  }
  assertMarketCreationMetadataSize(metadata)
  return {
    conditionId,
    metadata,
    numericRange,
    tags: marketCreationMintTags(metadata),
    announcementHex,
  }
}

export function verifyNumericCreationMint(
  market: ReturnType<typeof prepareNumericMarket>,
  mintUrl: string,
  condition: unknown,
) {
  const { conditionId, announcementHex, metadata } = market
  const verified = verifyCtfNumericCondition({
    conditionId,
    condition,
    mintUrl,
    allowInsecureLoopbackHttp: true,
  })
  assertMintRegistrationMatches(condition, {
    metadata,
    announcement: { conditionId, announcementTlvHex: announcementHex },
    registration: {},
  })
  const { keysets } = condition as { keysets?: Record<string, string> }
  if (
    !keysets ||
    Object.keys(keysets).length !== 2 ||
    keysets.HI === keysets.LO ||
    !NUMERIC_OUTCOMES.every((name) => isCanonicalNut02V2KeysetId(keysets[name]))
  )
    throw new Error('Invalid numeric condition keysets')
  return verified
}

type Registration = components['schemas']['MarketRegistrationResponse']

export function requireNumericMarketRegistration(
  value: unknown,
  conditionId: string,
  condition?: VerifiedCtfNumericCondition,
) {
  const market = value as Registration
  const facts = market?.numeric
  if (
    !facts ||
    market.conditionId !== conditionId ||
    market.baseAsset !== 'sat' ||
    market.divisibility !== NUMERIC_MARKET_DIVISIBILITY ||
    !Array.isArray(market.outcomes) ||
    market.outcomes.length !== 2 ||
    !NUMERIC_OUTCOMES.every((name, i) => market.outcomes[i] === name) ||
    typeof facts.unit !== 'string' ||
    !facts.unit ||
    typeof facts.endsAt !== 'string' ||
    !Number.isFinite(Date.parse(facts.endsAt)) ||
    facts.oracleEventId !== eventName(facts.feed, facts.slot, facts.generation) ||
    !/^[a-f0-9]{64}$/.test(facts.oraclePubkey) ||
    ctfNumericConditionId(
      { eventId: facts.oracleEventId, oraclePublicKey: facts.oraclePubkey },
      { loBound: facts.lower, hiBound: facts.upper, precision: facts.precision },
    ) !== conditionId
  )
    throw new Error('Invalid numeric registration')
  if (condition) requireNumericRegistrationOfMint(market, condition)
}
