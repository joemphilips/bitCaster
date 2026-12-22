import {
  Amount,
  OutputData,
  pointFromHex,
  splitAmount,
  verifyDLEQProof,
  type MintKeys,
  type Proof,
  type SerializedBlindedMessage,
} from '@cashu/cashu-ts'
import { hexToBytes } from '@noble/hashes/utils.js'
import { requireValidCashuProofs } from './cashuProofAdmission.ts'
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
  readonly walletId: WalletId
  readonly accountSubject: string
  readonly mintUrl: string
  readonly conditionId: string
}

type Completion =
  | { state: 'paid'; operationId: string; proofs: readonly Proof[] }
  | { state: 'paid-elsewhere' | 'not-payable' }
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
   * its derivation range, and close every attempt. Never return counters. A not-payable
   * close allows a later user action once the market is final.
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
    restore(payload: { outputs: SerializedBlindedMessage[] }): Promise<{
      outputs: readonly Pick<SerializedBlindedMessage, 'B_'>[]
    }>
  }
  /** Bound to accountSubject. Report uncertain transport failures as EngineFetchError. */
  readonly engine: Pick<BitcasterEngineClient, 'requestFunderSharePayment'>
}

/** One explicit user action. No background dispatch, including during recovery. */
export async function cashOutFunderShare(
  input: FunderShareCashOutInput,
): Promise<FunderShareCashOutResult> {
  const { mintUrl, conditionId, accountSubject, amountMsat, store, mint, engine } = input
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
  const scope = { walletId, mintUrl, accountSubject, conditionId }
  const snapshot = await store.load(scope)
  if (snapshot.state === 'paid' || snapshot.state === 'paid-elsewhere') return snapshot.state
  const plans: DurableFunderShareOperation[] = []
  const verifiedKeys = new Map<string, MintKeys>()
  const owners = new Map<string, DurableFunderShareOperation>()
  function remember(op: DurableFunderShareOperation) {
    for (const { blindedMessage } of op.preview.plan.outputs) {
      const { B_ } = blindedMessage
      if (owners.has(B_)) throw new Error('Overlapping funder share plans')
      owners.set(B_, op)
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
      op.preview.amountMsat !== amountMsat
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

  async function append() {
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
      plan,
    })
    const previousId = plans.at(-1)?.operationId ?? null
    remember(op)
    await store.append(scope, previousId, op, transcript.changes()[0], keyset)
    return op
  }

  let current = plans.at(-1) ?? (await append())
  for (let attempt = 0; ; attempt++) {
    const outputs = current.preview.plan.outputs.map(({ blindedMessage: { id, B_, amount } }) => ({
      amount: Number(amount),
      id,
      B_,
    }))
    let result: FunderSharePaymentResult
    try {
      result = await engine.requestFunderSharePayment(conditionId, { outputs })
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
      if (error.status !== 409) throw error
      switch (error.code) {
        case 'funder-share-new-outputs-required':
          if (attempt > 0) return 'pending'
          current = await append()
          continue
        case 'funder-share-not-final':
        case 'funder-share-nothing-payable':
          // This answer is wrong when the mint paid a plan, for example after a
          // change of the engine. A plan closes only when the mint denies it.
          if ((await signedPlan(mint, plans)) !== false) return 'pending'
          await store.close(scope, plans, { state: 'not-payable' })
          return 'not-payable'
        default:
          throw error
      }
    }
    if (result.state === 'pending') return 'pending'
    if (result.state !== 'paid') throw new Error('Unexpected funder share payment result')
    const response = result.response
    assertFunderSharePayment(response, conditionId)
    if (response.amountMsat !== amountMsat) throw new Error('Wrong funder share payment amount')
    const completion = await verifyPayment(
      response,
      owners,
      async (id) => verifiedKeys.get(id) ?? getVerifiedRegularKeyset({ mint }, 'msat', id),
    )
    await store.close(scope, plans, completion)
    return completion.state
  }
}

/** The mint signs all outputs of one swap or none. Null means that the mint gave no answer. */
async function signedPlan(
  mint: FunderShareCashOutInput['mint'],
  plans: readonly DurableFunderShareOperation[],
): Promise<boolean | null> {
  const messages = plans.map(({ preview }) =>
    preview.plan.outputs.map((output) => OutputData.deserialize(output).blindedMessage),
  )
  try {
    const { outputs } = await mint.restore({ outputs: messages.flat() })
    const signed = new Set(outputs.map(({ B_ }) => B_))
    return messages.some((plan) => plan.every(({ B_ }) => signed.has(B_)))
  } catch {
    return null
  }
}

async function verifyPayment(
  { outputs }: FunderSharePaymentResponse,
  owners: ReadonlyMap<string, DurableFunderShareOperation>,
  resolveKeys: (id: string) => Promise<MintKeys>,
): Promise<Completion> {
  const winner = owners.get(outputs[0].B_)
  if (outputs.some((o) => owners.get(o.B_) !== winner))
    throw new Error('Mixed funder share outputs')
  if (!winner) {
    const keys = await resolveKeys(outputs[0].id)
    // Foreign outputs have no local blinding factors. Verify their blind signatures
    // before accepting the payment as terminal without credit.
    for (const { amount, B_, C_, dleq } of outputs) {
      const proof = { e: hexToBytes(dleq.e), s: hexToBytes(dleq.s) }
      if (
        !verifyDLEQProof(proof, pointFromHex(B_), pointFromHex(C_), pointFromHex(keys.keys[amount]))
      )
        throw new Error('Invalid foreign funder share DLEQ')
    }
    return { state: 'paid-elsewhere' }
  }
  const { plan } = winner.preview
  if (outputs.length !== plan.outputs.length || plan.keysetId !== outputs[0].id)
    throw new Error('Funder share payment does not match its plan')
  const keys = await resolveKeys(plan.keysetId)
  const proofs = outputs.map((signature, i) => {
    const output = OutputData.deserialize(plan.outputs[i])
    if (output.blindedMessage.B_ !== signature.B_)
      throw new Error('Funder share output order changed')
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
