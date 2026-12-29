import {
  planParticipationScoreTopUp,
  bindParticipationScoreTopUp,
  type ParticipationScoreLike,
  type ParticipationScoreTopUpPlan,
} from '@bitcaster-market/client-sdk/participationScore'

export class InsufficientParticipationScoreBackingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InsufficientParticipationScoreBackingError'
  }
}

/** The order has set its funds aside. The remaining sats must pay the purchase. */
export async function planDaemonParticipationScoreTopUp(input: {
  readonly score: ParticipationScoreLike
  readonly requiredScore: number
  readonly numeric?: boolean
  readonly purchaseScore?: number
  readonly resumesDelivery: () => Promise<boolean>
  readonly readAvailableMsat: () => Promise<number>
}): Promise<ParticipationScoreTopUpPlan> {
  const proposed = planParticipationScoreTopUp(input.score, input.requiredScore, input.numeric)
  const plan = input.numeric
    ? bindParticipationScoreTopUp(proposed, input.purchaseScore ?? 0)
    : proposed
  if (plan.kind !== 'needs-top-up' || (await input.resumesDelivery())) return plan

  const availableMsat = await input.readAvailableMsat()
  if (!Number.isSafeInteger(availableMsat) || availableMsat < 0) {
    throw new Error('Participation Score backing exceeds safe range')
  }
  const requiredMsat = participationScoreToMsat(plan.topUpScore)
  if (availableMsat < requiredMsat) {
    throw new InsufficientParticipationScoreBackingError(
      `insufficient Participation Score backing: have ${availableMsat} msat, need ${requiredMsat} msat`,
    )
  }
  return plan
}

export function participationScoreToMsat(score: number): number {
  if (!Number.isSafeInteger(score) || score <= 0) {
    throw new Error('Participation Score amount is invalid')
  }
  const amountMsat = score * 1_000
  if (!Number.isSafeInteger(amountMsat)) {
    throw new Error('Participation Score amount exceeds safe range')
  }
  return amountMsat
}
