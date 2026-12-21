import type { Proof } from '@cashu/cashu-ts'
import type { CashuWalletLike } from './walletOps.ts'
import { profileDir } from './dataDir.ts'
import { readSpendableWalletProofsFromDatabase } from './state.ts'
import { createDaemonStateSqliteSession } from './stateSqlite.ts'
import {
  planParticipationScoreTopUp,
  payableParticipationScore,
  type ParticipationScoreLike,
  type ParticipationScoreTopUpPlan,
} from '@bitcaster-market/client-sdk/participationScore'

export class InsufficientParticipationScoreBackingError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'InsufficientParticipationScoreBackingError'
  }
}

async function readScoreCandidates(mintUrl: string): Promise<Proof[]> {
  return createDaemonStateSqliteSession(profileDir()).read((database) =>
    readSpendableWalletProofsFromDatabase(database, mintUrl, {
      kind: 'sats',
      baseAsset: 'sat',
      unit: 'msat',
    }).proofs.map(({ proof }) => proof as Proof),
  )
}

/**
 * The order has set its funds aside. The SDK uses up to a quarter of the
 * remaining payable sats to prepay toward 100 Score, or more for the shortfall.
 */
export async function planDaemonParticipationScoreTopUp(input: {
  readonly score: ParticipationScoreLike
  readonly requiredScore: number
  readonly resumesDelivery: () => Promise<boolean>
  readonly readAvailableMsat: () => Promise<number>
  readonly mintUrl: string
  readonly createWallet: (mintUrl: string) => Pick<CashuWalletLike, 'loadMint' | 'getFeesForProofs'>
  readonly readCandidates?: typeof readScoreCandidates
  readonly quoteSend: (amountMsat: number) => Promise<unknown>
  /** False while another order is prepared: its funds are not set aside yet. */
  readonly buffer?: boolean
}): Promise<ParticipationScoreTopUpPlan> {
  const shortfall = planParticipationScoreTopUp(input.score, input.requiredScore)
  if (shortfall.kind !== 'needs-top-up' || (await input.resumesDelivery())) return shortfall

  const availableMsat = await input.readAvailableMsat()
  const backingError = participationScoreBackingError({
    availableMsat,
    deficitScore: shortfall.deficitScore,
  })
  if (backingError) throw new InsufficientParticipationScoreBackingError(backingError)
  if (input.buffer === false) return shortfall

  // Skip mint I/O if even a zero input fee cannot increase the purchase.
  const upper = planParticipationScoreTopUp(
    input.score,
    input.requiredScore,
    Math.floor(availableMsat / 1_000),
  )
  if (upper.kind !== 'needs-top-up' || upper.topUpScore === shortfall.deficitScore) return shortfall
  const proofs = await (input.readCandidates ?? readScoreCandidates)(input.mintUrl)
  // Any failure of the fee estimate leaves the spare amount unknown: buy only the shortfall.
  let wallet: Pick<CashuWalletLike, 'loadMint' | 'getFeesForProofs'>
  try {
    wallet = input.createWallet(input.mintUrl)
    await wallet.loadMint()
  } catch {
    return shortfall
  }
  const payable = payableParticipationScore(proofs, () => wallet.getFeesForProofs?.(proofs))
  const plan = planParticipationScoreTopUp(input.score, input.requiredScore, payable)
  if (plan.kind !== 'needs-top-up' || plan.topUpScore === plan.deficitScore) return plan
  // Recheck the planned send in case the selectable proofs changed.
  try {
    await input.quoteSend(participationScoreToMsat(plan.topUpScore))
    return plan
  } catch {
    return shortfall
  }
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

function participationScoreBackingError(input: {
  availableMsat: number
  deficitScore: number
}): string | null {
  if (!Number.isSafeInteger(input.availableMsat) || input.availableMsat < 0) {
    throw new Error('Participation Score backing exceeds safe range')
  }
  const requiredMsat = participationScoreToMsat(input.deficitScore)
  if (input.availableMsat >= requiredMsat) return null
  return `insufficient Participation Score backing: have ${input.availableMsat} msat, need ${requiredMsat} msat`
}
