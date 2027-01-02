import { NUMERIC_MARKET_DIVISIBILITY } from './marketUnits.ts'

export interface ParticipationScoreLike {
  enabled: boolean
  balance: number
}

export const SETTLEMENT_CAPABILITY_V1_TARIFF_RULE_ID = 'settlement-capability-v1'
export const SETTLEMENT_CAPABILITY_V2_TARIFF_RULE_ID = 'settlement-capability-v2'

export type SettlementCapabilityTariffRuleId =
  | typeof SETTLEMENT_CAPABILITY_V1_TARIFF_RULE_ID
  | typeof SETTLEMENT_CAPABILITY_V2_TARIFF_RULE_ID

/**
 * The rule that the engine applies to a new capability admission. The engine
 * keeps each earlier rule for the charges that it recorded under that rule.
 */
export const CURRENT_SETTLEMENT_CAPABILITY_TARIFF_RULE_ID: SettlementCapabilityTariffRuleId =
  SETTLEMENT_CAPABILITY_V2_TARIFF_RULE_ID

/**
 * The v2 tariff is the v1 work sum divided by this value, rounded up. The
 * operator owns this value. Change it here, then the test values.
 */
export const SETTLEMENT_CAPABILITY_V2_TARIFF_DIVISOR = 10

/** Enough for about 10 orders. An order with a deposit keeps this above the requirement. */
export const PARTICIPATION_SCORE_TARGET_BALANCE = 20

/**
 * The Score that an order loses when its own wallet stops its settlement. The
 * balance must cover it. An order of a numeric market: 0.25% of its face, and
 * at least 100.
 */
export function orderScoreDeposit(order: {
  readonly divisibility: number
  readonly amountSubunits: number
}): number {
  if (order.divisibility !== NUMERIC_MARKET_DIVISIBILITY) return 0
  return Math.max(100, Math.ceil(order.amountSubunits / 400_000))
}

export interface SettlementCapabilityScoreWorkFacts {
  inputCount: number
  manifestCount: number
  artifactByteCount: number
}

const MAX_INPUT_COUNT = 64
const MAX_MANIFEST_COUNT = 128
const MAX_ARTIFACT_BYTE_COUNT = 262_144

export type ParticipationScoreTopUpPlan =
  | { kind: 'disabled' }
  | { kind: 'sufficient'; requiredScore: number }
  | { kind: 'needs-top-up'; requiredScore: number; deficitScore: number; topUpScore: number }

/**
 * Plan the Score purchase before capability admission. `deficitScore` is the
 * shortfall for this trade. `topUpScore` is the amount to buy.
 */
export function planParticipationScoreTopUp(
  score: ParticipationScoreLike,
  tariff: number,
  deposit = 0,
): ParticipationScoreTopUpPlan {
  if (!score.enabled) return { kind: 'disabled' }

  validateRequiredScore(tariff)
  const requiredScore = tariff + deposit
  if (score.balance >= requiredScore) {
    return { kind: 'sufficient', requiredScore }
  }

  const deficitScore = requiredScore - score.balance
  return {
    kind: 'needs-top-up',
    requiredScore,
    deficitScore,
    topUpScore: deposit
      ? deficitScore + PARTICIPATION_SCORE_TARGET_BALANCE
      : Math.max(deficitScore, PARTICIPATION_SCORE_TARGET_BALANCE - score.balance),
  }
}

export class ParticipationScoreConsentChangedError extends Error {
  constructor() {
    super('The Participation Score shortfall exceeds the reviewed purchase.')
    this.name = 'ParticipationScoreConsentChangedError'
  }
}

/** A fresh confirmation caps the purchase. Recovery has no reviewed amount. */
export function bindParticipationScoreTopUp(
  plan: ParticipationScoreTopUpPlan,
  reviewedPurchaseScore?: number,
): ParticipationScoreTopUpPlan {
  if (plan.kind !== 'needs-top-up') return plan
  const limit = reviewedPurchaseScore ?? plan.deficitScore
  if (!Number.isSafeInteger(limit) || limit < plan.deficitScore) {
    throw new ParticipationScoreConsentChangedError()
  }
  return { ...plan, topUpScore: Math.min(plan.topUpScore, limit) }
}

/**
 * Plan an exact purchase: the shortfall only, not the target, and never more
 * than `maxTopUpScore`. Market chat uses it with the shortfall that its 402
 * refusal reported, so Score spent after the refusal is not bought again.
 */
export function planExactParticipationScoreTopUp(
  score: ParticipationScoreLike,
  requiredScore: number,
  maxTopUpScore: number,
): ParticipationScoreTopUpPlan {
  if (!Number.isSafeInteger(maxTopUpScore) || maxTopUpScore <= 0) {
    throw new Error('Participation Score purchase maximum is invalid.')
  }
  const plan = planParticipationScoreTopUp(score, requiredScore)
  if (plan.kind !== 'needs-top-up') return plan
  return { ...plan, topUpScore: Math.min(plan.deficitScore, maxTopUpScore) }
}

/** Mirror the engine tariff of one rule. Use the rule ID that the charge recorded. */
export function calculateSettlementCapabilityTariff(
  ruleId: SettlementCapabilityTariffRuleId,
  facts: SettlementCapabilityScoreWorkFacts,
): number {
  switch (ruleId) {
    case SETTLEMENT_CAPABILITY_V1_TARIFF_RULE_ID:
      return calculateSettlementCapabilityV1Tariff(facts)
    case SETTLEMENT_CAPABILITY_V2_TARIFF_RULE_ID:
      return calculateSettlementCapabilityV2Tariff(facts)
    default:
      throw new Error(`Settlement capability tariff rule is unsupported: ${String(ruleId)}`)
  }
}

export function calculateSettlementCapabilityV1Tariff(
  facts: SettlementCapabilityScoreWorkFacts,
): number {
  validateCount(facts.inputCount, 1, MAX_INPUT_COUNT, 'input count')
  validateCount(facts.manifestCount, 0, MAX_MANIFEST_COUNT, 'manifest count')
  validateCount(facts.artifactByteCount, 1, MAX_ARTIFACT_BYTE_COUNT, 'artifact byte count')
  return (
    1 +
    facts.inputCount +
    Math.ceil(facts.manifestCount / 16) +
    Math.ceil(facts.artifactByteCount / 4_096)
  )
}

/** The v1 tariff divided by the v2 divisor, rounded up, and never less than 1. */
export function calculateSettlementCapabilityV2Tariff(
  facts: SettlementCapabilityScoreWorkFacts,
): number {
  return Math.max(
    1,
    Math.ceil(
      calculateSettlementCapabilityV1Tariff(facts) / SETTLEMENT_CAPABILITY_V2_TARIFF_DIVISOR,
    ),
  )
}

function validateRequiredScore(value: number): void {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error('Settlement capability tariff is invalid.')
  }
}

function validateCount(value: number, minimum: number, maximum: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new Error(`Settlement capability ${label} is invalid.`)
  }
}
