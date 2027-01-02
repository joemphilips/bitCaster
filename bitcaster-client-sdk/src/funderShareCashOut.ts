import {
  Amount,
  OutputData,
  pointFromHex,
  splitAmount,
  verifyDLEQProof,
  type MintKeys,
  type Proof,
} from '@cashu/cashu-ts'
import { hexToBytes } from '@noble/hashes/utils.js'
import { checked, exactKey, remember } from './cashuVerificationCache.ts'
import { deserializeCashuOutput, requireValidCashuProofs } from './cashuProofAdmission.ts'
import { getActiveRegularKeyset, getVerifiedRegularKeyset, type RedeemWallet } from './ctfRedeem.ts'
import {
  decodeCanonicalMintOrigin,
  deriveDurableCustodyWalletId,
  type WalletId,
} from './durableCustody.ts'
import {
  matchDurableSeedDerivedProofsToPlan,
  reserveDurableSeedDerivedOutputs,
} from './durableSeedDerivedOutputs.ts'
import {
  decodeDurableWalletOperation,
  serializeDurableFunderShareOperation,
  type DurableFunderShareOperation,
} from './durableWalletOperation.ts'
import {
  assertFunderSharePayment,
  EngineClientError,
  EngineFetchError,
  type BitcasterEngineClient,
  type FunderSharePaymentResponse,
  type FunderSharePaymentResult,
} from './engineClient.ts'
import { amountToNumber } from './proofSelection.ts'
import {
  createSpeculativeCounterTranscript,
  type SpeculativeCounterChange,
} from './speculativeCounterTranscript.ts'

export interface FunderShareScope {
  readonly page?: number
  readonly walletId: WalletId
  readonly accountSubject: string
  readonly mintUrl: string
  readonly conditionId: string
}

type Completion =
  | { state: 'paid'; operationId: string; proofs: readonly Proof[] }
  | { state: 'paid-elsewhere' }
export type FunderShareCashOutResult = Completion['state'] | 'pending'

export interface FunderShareStore {
  /** Oldest first. Retain the paid outcome for replay after a committed close. */
  load(
    scope: FunderShareScope,
  ): Promise<
    | { state: 'open'; plans: readonly DurableFunderShareOperation[] }
    | { state: 'paid' }
    | { state: 'paid-elsewhere' }
  >
  /** Shared wallet/mint/keyset cursor, after counter recovery. Null means no row. */
  readCounter(scope: FunderShareScope, keysetId: string): Promise<number | null>
  /** Atomically check unpaid status, open tail and cursor, then advance and save the attempt. */
  append(
    scope: FunderShareScope,
    previousId: string | null,
    operation: DurableFunderShareOperation,
    change: SpeculativeCounterChange,
    keyset: MintKeys,
  ): Promise<void>
  /**
   * In one transaction check the exact open set, import only the winner's proofs with
   * its derivation range, and close every attempt. Never return counters.
   */
  close(
    scope: FunderShareScope,
    plans: readonly DurableFunderShareOperation[],
    result: Completion,
  ): Promise<void>
}

export interface FunderShareCashOutInput {
  readonly seed: Uint8Array
  readonly mintUrl: string
  readonly conditionId: string
  readonly accountSubject: string
  readonly amountMsat: number
  readonly store: FunderShareStore
  readonly mint: NonNullable<RedeemWallet['mint']> & {
    readonly mintUrl: string
  }
  /** Bound to accountSubject. Report uncertain transport failures as EngineFetchError. */
  readonly engine: Pick<BitcasterEngineClient, 'requestFunderSharePayment'>
}

type NumericPageInput = Omit<FunderShareCashOutInput, 'engine'> & {
  page: number
  plans: readonly DurableFunderShareOperation[]
  engine: Pick<BitcasterEngineClient, 'getNumericAllocation' | 'returnNumericAllocation'>
}

export function shareOutputs({ preview }: DurableFunderShareOperation) {
  return preview.plan.outputs.map(({ blindedMessage: { id, B_, amount } }) => ({
    amount: Number(amount),
    id,
    B_,
  }))
}

/** One explicit user action. No background dispatch, including during recovery. */
export function cashOutFunderShare(
  input: FunderShareCashOutInput,
): Promise<FunderShareCashOutResult>
export function cashOutFunderShare(
  input: NumericPageInput,
): Promise<number | 'paid-elsewhere' | 'pending'>
export async function cashOutFunderShare(
  input: FunderShareCashOutInput | NumericPageInput,
): Promise<FunderShareCashOutResult | number> {
  const { mintUrl, conditionId, accountSubject, amountMsat, store, mint } = input
  const numeric = 'page' in input ? { page: input.page } : {}
  if (
    !(input.seed instanceof Uint8Array) ||
    input.seed.length !== 64 ||
    decodeCanonicalMintOrigin(mintUrl) !== mint.mintUrl ||
    !Number.isSafeInteger(amountMsat) ||
    amountMsat <= 0
  )
    throw new Error('Invalid funder share wallet or amount')
  const seed = new Uint8Array(input.seed)
  const walletId = deriveDurableCustodyWalletId(seed)
  const scope = { walletId, mintUrl, accountSubject, conditionId, ...numeric }
  const snapshot =
    'page' in input ? { state: 'open' as const, plans: input.plans } : await store.load(scope)
  if (snapshot.state === 'paid' || snapshot.state === 'paid-elsewhere') return snapshot.state
  const plans: DurableFunderShareOperation[] = []
  const verifiedKeys = new Map<string, MintKeys>()
  const points = new Set<string>()
  function remember(op: DurableFunderShareOperation) {
    for (const { blindedMessage } of op.preview.plan.outputs) {
      const { B_ } = blindedMessage
      if (points.has(B_)) throw new Error('Overlapping funder share plans')
      points.add(B_)
    }
    plans.push(op)
  }
  for (const stored of snapshot.plans) {
    const op = decodeDurableWalletOperation(stored)
    if (
      op.kind !== 'funder-share' ||
      op.mintUrl !== mintUrl ||
      op.preview.accountSubject !== accountSubject ||
      op.preview.walletId !== walletId ||
      op.preview.conditionId !== conditionId ||
      op.preview.page !== numeric.page ||
      (numeric.page === undefined && op.preview.amountMsat !== amountMsat)
    )
      throw new Error('Funder share scope or amount changed')
    const { outputs, counterStart, keysetId } = op.preview.plan
    for (const [i, { blindedMessage }] of outputs.entries()) {
      const derived = OutputData.createSingleDeterministicData(
        blindedMessage.amount,
        seed,
        counterStart + i,
        keysetId,
      )
      if (derived.blindedMessage.B_ !== blindedMessage.B_)
        throw new Error('Foreign funder share derivation')
    }
    remember(op)
  }

  async function append(amountMsat: number) {
    const keyset = await getActiveRegularKeyset({ mint }, 'msat')
    verifiedKeys.set(keyset.id, keyset)
    const amounts = splitAmount(amountMsat, keyset.keys).map(amountToNumber)
    const nextCounter = await store.readCounter(scope, keyset.id)
    const transcript = createSpeculativeCounterTranscript([{ keysetId: keyset.id, nextCounter }])
    const plan = await reserveDurableSeedDerivedOutputs({
      seed,
      counterSource: transcript.counterSource,
      keyset,
      amounts,
    })
    const op = serializeDurableFunderShareOperation(mintUrl, {
      walletId,
      conditionId,
      accountSubject,
      amountMsat,
      ...numeric,
      plan,
    })
    const previousId = plans.at(-1)?.operationId ?? null
    remember(op)
    await store.append(scope, previousId, op, transcript.changes()[0], keyset)
    return op
  }

  let current = plans.at(-1) ?? (await append(amountMsat))
  let retriedPage = false
  for (let attempt = 0; ; attempt++) {
    const outputs = shareOutputs(current)
    let result: FunderSharePaymentResult
    try {
      if ('page' in input) {
        const { engine, page } = input
        const answer = await engine.returnNumericAllocation(conditionId, { page, outputs })
        if (answer.state === 'allocation') return 'pending'
        if (answer.state === 'conflict') {
          if (answer.code === 'allocation-wrong-page' && !retriedPage) {
            retriedPage = true
            continue
          }
          if (answer.code !== 'allocation-new-outputs-required' || attempt > 0) return 'pending'
          const next = await engine.getNumericAllocation(conditionId)
          if (next?.state !== 'returning' || next.page !== page || !next.amountMsat)
            return 'pending'
          current = await append(next.amountMsat)
          continue
        }
        result = answer
      } else result = await input.engine.requestFunderSharePayment(conditionId, { outputs })
    } catch (error) {
      if (
        error instanceof EngineFetchError ||
        error instanceof TypeError ||
        (error instanceof DOMException &&
          (error.name === 'AbortError' || error.name === 'TimeoutError'))
      )
        return 'pending'
      if (!(error instanceof EngineClientError)) throw error
      // A gateway error can hide a payment that the engine made.
      if (error.status >= 500 || error.status === 429) return 'pending'
      if (error.status !== 409 || numeric.page !== undefined) throw error
      switch (error.code) {
        case 'funder-share-new-outputs-required':
          if (attempt > 0) return 'pending'
          current = await append(amountMsat)
          continue
        case 'funder-share-not-final':
        case 'funder-share-nothing-payable':
          // The engine can answer from an old read while a request is on its way to the
          // mint. Then the mint shows no signature either. Only a payment closes a plan.
          return 'pending'
        default:
          throw error
      }
    }
    if (result.state === 'pending') return 'pending'
    if (result.state !== 'paid') throw new Error('Unexpected funder share payment result')
    const response = result.response
    assertFunderSharePayment(response, conditionId, numeric.page)
    const completion = await verifyPayment(
      response,
      plans,
      async (id) => verifiedKeys.get(id) ?? getVerifiedRegularKeyset({ mint }, 'msat', id),
    )
    await store.close(scope, plans, completion)
    return 'page' in input && completion.state === 'paid' ? response.amountMsat : completion.state
  }
}

/** Only a payment of exactly one stored plan gives a credit. */
async function verifyPayment(
  { outputs }: FunderSharePaymentResponse,
  plans: readonly DurableFunderShareOperation[],
  resolveKeys: (id: string) => Promise<MintKeys>,
): Promise<Completion> {
  const [{ id }] = outputs
  const keys = await resolveKeys(id)
  const paid = new Map(outputs.map((output) => [output.B_, output]))
  const winner = plans.find(
    ({ preview: { plan } }) =>
      plan.keysetId === id &&
      plan.outputs.length === outputs.length &&
      plan.outputs.every(
        ({ blindedMessage: { B_, amount } }) => paid.get(B_)?.amount === Number(amount),
      ),
  )
  if (!winner) {
    // Another client of this seed can share some of the blinded messages with a stored plan.
    // The engine pays an account once, so valid signatures end the plans without a credit.
    for (const { amount, B_, C_, dleq } of outputs) {
      const { e, s } = dleq
      const mint = keys.keys[amount]
      const key = exactKey('blind', id, String(amount), B_, C_, e, s, mint)
      if (checked.has(key)) continue
      const proof = { e: hexToBytes(e), s: hexToBytes(s) }
      if (!verifyDLEQProof(proof, pointFromHex(B_), pointFromHex(C_), pointFromHex(mint)))
        throw new Error('Invalid foreign funder share DLEQ')
      remember(key, true)
    }
    return { state: 'paid-elsewhere' }
  }
  const { plan } = winner.preview
  const proofs = plan.outputs.map((stored) => {
    const output = deserializeCashuOutput(stored)
    const signature = paid.get(output.blindedMessage.B_)!
    // toProof verifies the required DLEQ and binds both denomination and keyset.
    return output.toProof({ ...signature, amount: Amount.from(signature.amount) }, keys)
  })
  requireValidCashuProofs(proofs, () => keys)
  return {
    state: 'paid',
    operationId: winner.operationId,
    proofs: matchDurableSeedDerivedProofsToPlan({ plan, proofs }),
  }
}
