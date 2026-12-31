import { requireSupportedCashuKeysetId } from './cashuProofAdmission.ts'
import type { DurableCustodyMintKeysetAuthority } from './durableCustodyMintResult.ts'
import {
  prepareCtfVerifiedLosingAuthority,
  requireCtfVerifiedLosingAuthority,
  requireVerifiedConditionOracleEvidence,
  type ConditionOracleResolutionContext,
  type CtfVerifiedLosingAuthority,
} from './conditionOracleEvidence.ts'
import {
  Amount,
  Keyset,
  MintOperationError,
  OutputData,
  splitAmount,
  type CounterSource,
  type MintKeys,
  type Mint,
  type MintKeyset,
  type OutputDataLike,
  type Proof,
  type ProofState,
} from '@cashu/cashu-ts'
import {
  createCtfProofOperationCompletion,
  deserializeOutputGroups,
  normalizeProofArray,
  prepareBoundedCtfProofOperation,
  restoreOutputGroups as defaultRestoreOutputGroups,
  serializeOutputDataArray,
  type CtfProofOperationRecord,
  type CtfProofOperationStore,
  type CtfCommittedProofOperationStore,
} from './ctfSplit.ts'
import {
  DURABLE_CUSTODY_COMPOSITE_ID_LIMIT_MAX,
  DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
} from './durableCustody.ts'
import { amountToNumber, computeInputFeeSubunitsForProofs, sumProofs } from './proofSelection.ts'
import {
  canonicalProofOperationMintIdentity,
  proofAuthority,
  proofOperationAuthorityDigest,
  requireProofArray,
  requireSameOperationAuthority,
} from './ctfProofOperationAuthority.ts'
import { isCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import type { SeedCounterRestoreClient } from './seedCounterGapScan.ts'
import { ctfNumericPayout, type CtfNumericResult } from './ctfNumericPayout.ts'
import { classifyExactInputStates } from './exactInputStates.ts'
import {
  reserveAndConstructDurableSeedDerivedOutputs,
  reconstructDurableSeedDerivedOutputs,
  type DurableSeedDerivedOutputPlan,
} from './durableSeedDerivedOutputs.ts'
import {
  decodeDurableCustodyProofOperationInput,
  serializeDurableCustodyOutput,
  serializeDurableCustodyProofInput,
  type DurableCustodyProofOperationInput,
} from './durableCustodyProofOperation.ts'

export { canonicalProofOperationMintIdentity } from './ctfProofOperationAuthority.ts'

/** Authenticated refusal is history. Exact verified oracle evidence establishes losing authority. */
export const ORACLE_NOT_ATTESTED_OUTCOME_CODE = 13015

const authenticatedCtfRedeemTerminalEvidence = new WeakSet<object>()

export interface AuthenticatedCtfRedeemTerminalEvidence {
  readonly transportProvenance: 'authenticated-mint-transport'
  readonly operationId: string
  readonly normalizedMint: string
  readonly rejectionBody: { readonly code: typeof ORACLE_NOT_ATTESTED_OUTCOME_CODE }
  readonly losingAuthority?: CtfVerifiedLosingAuthority
}

export function readAuthenticatedCtfRedeemTerminalEvidence(
  evidence: AuthenticatedCtfRedeemTerminalEvidence,
): {
  transportProvenance: 'authenticated-mint-transport'
  operationId: string
  normalizedMint: string
  rejectionBody: { code: typeof ORACLE_NOT_ATTESTED_OUTCOME_CODE }
  losingAuthority?: CtfVerifiedLosingAuthority
} {
  if (
    !authenticatedCtfRedeemTerminalEvidence.has(evidence) ||
    evidence.transportProvenance !== 'authenticated-mint-transport' ||
    typeof evidence.operationId !== 'string' ||
    evidence.operationId.length === 0 ||
    evidence.normalizedMint !== canonicalProofOperationMintIdentity(evidence.normalizedMint) ||
    evidence.rejectionBody?.code !== ORACLE_NOT_ATTESTED_OUTCOME_CODE ||
    Object.keys(evidence).length !== (evidence.losingAuthority === undefined ? 4 : 5) ||
    Object.keys(evidence.rejectionBody).length !== 1
  ) {
    throw new Error('authenticated CTF redeem terminal evidence is invalid')
  }
  return {
    transportProvenance: evidence.transportProvenance,
    operationId: evidence.operationId,
    normalizedMint: evidence.normalizedMint,
    rejectionBody: { code: evidence.rejectionBody.code },
    ...(evidence.losingAuthority === undefined
      ? {}
      : { losingAuthority: requireCtfVerifiedLosingAuthority(evidence.losingAuthority) }),
  }
}

export async function readVerifiedCtfLosingOutcomeEvidence(input: {
  store: CtfCommittedProofOperationStore
  operationId: string
  proof: Pick<Proof, 'id' | 'secret'>
}): Promise<AuthenticatedCtfRedeemTerminalEvidence> {
  if (!input.store || typeof input.store.withCommittedProofOperation !== 'function') {
    throw new Error('committed CTF proof operation store is invalid')
  }
  let callbackOpen = true
  let callbackCalls = 0
  let issued: AuthenticatedCtfRedeemTerminalEvidence | undefined
  let returned: unknown
  try {
    returned = await input.store.withCommittedProofOperation(input.operationId, (operation) => {
      if (!callbackOpen || callbackCalls++ !== 0) {
        throw new Error('committed CTF operation callback is invalid')
      }
      if (
        operation.operationId !== input.operationId ||
        operation.kind !== 'ctf-redeem' ||
        operation.state !== 'Failed' ||
        operation.failureCode !== ORACLE_NOT_ATTESTED_OUTCOME_CODE ||
        operation.inputs.filter(
          (proof) => proof.id === input.proof.id && proof.secret === input.proof.secret,
        ).length !== 1
      ) {
        throw new Error('CTF losing outcome evidence is invalid')
      }
      const losingAuthority = losingAuthorityForOperation(operation)
      if (losingAuthority === undefined)
        throw new Error('CTF refusal has no verified losing authority')
      issued = issueAuthenticatedCtfRedeemTerminalEvidence(
        operation.operationId,
        operation.mintUrl,
        losingAuthority,
      )
      return issued
    })
  } finally {
    callbackOpen = false
  }
  if (issued === undefined || returned !== issued || callbackCalls !== 1) {
    throw new Error('committed CTF operation read must be synchronous and exact')
  }
  return issued
}

export interface RedeemWallet {
  loadMint(): Promise<void>
  mint?: {
    getKeySets(): Promise<{ keysets: MintKeyset[] }>
    getKeys(keysetId?: string): Promise<{ keysets: MintKeys[] }>
    getCtfCondition?: Mint['getCtfCondition']
    restore?: SeedCounterRestoreClient['restore']
  }
  redeemOutcomeProofs(options: { inputs: Proof[]; outputs: OutputDataLike[] }): Promise<Proof[]>
  checkProofsStates?(proofs: Array<Pick<Proof, 'id' | 'secret'>>): Promise<ProofState[]>
}

export interface RedeemOutcomeLegResult {
  proofs: Proof[]
  losing: boolean
  refused?: boolean
}

export interface CtfRedeemInputKeysetAuthority {
  readonly id: string
  readonly unit: string
  readonly input_fee_ppk?: number
}

export interface PrepareDurableCtfRedeemInput {
  readonly operationId: string
  readonly mintUrl: string
  readonly conditionId: string
  readonly outcomeCollection: string
  readonly inputKeyset: CtfRedeemInputKeysetAuthority
  readonly regularKeyset: MintKeys
  readonly inputs: readonly Proof[]
  readonly oracleWitness: string
  readonly oracleResolutionContext?: ConditionOracleResolutionContext
  readonly oracleInputKeysets?: readonly DurableCustodyMintKeysetAuthority[]
  /** The verified result of a numeric condition. Then the mint pays the ratio of the side. */
  readonly numericResult?: CtfNumericResult
  readonly seed: Uint8Array
  readonly counterSource: CounterSource
}

export interface PreparedDurableCtfRedeem {
  readonly operation: DurableCustodyProofOperationInput
  readonly outputPlan: DurableSeedDerivedOutputPlan
  readonly outputData: readonly OutputData[]
}

export async function prepareDurableCtfRedeemOperation(
  input: PrepareDurableCtfRedeemInput,
): Promise<PreparedDurableCtfRedeem> {
  const mintUrl = canonicalProofOperationMintIdentity(input.mintUrl)
  const witness = requireBoundedOracleWitness(input.oracleWitness)
  if (!/^[0-9a-f]{64}$/.test(input.conditionId) || !input.outcomeCollection) {
    throw new Error('CTF redeem condition authority is invalid')
  }
  if (
    input.inputKeyset.unit !== 'msat' ||
    input.regularKeyset.unit !== 'msat' ||
    input.regularKeyset.active === false ||
    input.regularKeyset.conditional !== undefined ||
    !isCanonicalNut02V2KeysetId(input.inputKeyset.id) ||
    !isCanonicalNut02V2KeysetId(input.regularKeyset.id)
  ) {
    throw new Error('CTF redeem keyset authority is invalid')
  }
  if (input.inputs.length === 0 || input.inputs.length > DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX) {
    throw new Error('CTF redeem input proof count is invalid')
  }
  const inputs = normalizeProofArray([...input.inputs])
  if (inputs.some(({ id }) => id !== input.inputKeyset.id)) {
    throw new Error('CTF redeem inputs must share the exact conditional keyset')
  }
  const expectedOperationId = buildKeysetRedeemOperationId({
    mintUrl,
    unit: 'msat',
    conditionId: input.conditionId,
    keysetId: input.inputKeyset.id,
    proofs: inputs,
  })
  if (input.operationId !== expectedOperationId) {
    throw new Error('CTF redeem operation identity does not match exact inputs')
  }
  const grossInputSubunits = sumProofs(inputs)
  const outcomeInputFeePpk = requireInputFeePpk(input.inputKeyset, 'CTF redeem outcome keyset')
  const inputFeeSubunits = computeInputFeeSubunitsForProofs(inputs, {
    [input.inputKeyset.id]: outcomeInputFeePpk,
  })
  if (!Number.isSafeInteger(grossInputSubunits) || grossInputSubunits <= 0) {
    throw new Error('CTF redeem input total is invalid')
  }
  const payoutSubunits = redeemPayoutSubunits(
    input.outcomeCollection,
    grossInputSubunits,
    input.numericResult,
  )
  const netOutputSubunits = payoutSubunits - inputFeeSubunits
  if (netOutputSubunits <= 0) {
    throw new UneconomicCtfRedeemError(grossInputSubunits, inputFeeSubunits, payoutSubunits)
  }
  const amounts = splitAmount(BigInt(netOutputSubunits), { ...input.regularKeyset.keys }).map(
    amountToNumber,
  )
  if (amounts.length === 0 || amounts.length > DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX) {
    throw new Error('CTF redeem output count is invalid')
  }
  const planned = await reserveAndConstructDurableSeedDerivedOutputs({
    seed: input.seed,
    counterSource: input.counterSource,
    keyset: input.regularKeyset,
    amounts,
  })
  return {
    operation: {
      operationId: expectedOperationId,
      kind: 'ctf-redeem',
      mintUrl,
      inputs: inputs.map((proof) => ({
        ...serializeDurableCustodyProofInput(proof),
        conditionId: input.conditionId,
        outcomeCollection: input.outcomeCollection,
      })),
      outputs: { regular: planned.outputData.map(serializeDurableCustodyOutput) },
      metadata: {
        unit: 'msat',
        conditionId: input.conditionId,
        outcomeCollection: input.outcomeCollection,
        outcomeKeysetId: input.inputKeyset.id,
        regularKeysetId: input.regularKeyset.id,
        grossInputSubunits,
        inputFeeSubunits,
        netOutputSubunits,
        outcomeInputFeePpk,
        oracleWitness: witness,
        ...(input.oracleResolutionContext === undefined
          ? {}
          : { oracleResolutionContext: input.oracleResolutionContext }),
        ...(input.oracleInputKeysets === undefined
          ? {}
          : { oracleInputKeysets: input.oracleInputKeysets }),
        ...(input.numericResult === undefined ? {} : { numericResult: input.numericResult }),
        seedOutputPlan: planned.plan,
      },
    },
    outputPlan: planned.plan,
    outputData: planned.outputData,
  }
}

export function readPreparedDurableCtfRedeemRequest(input: {
  readonly operation: DurableCustodyProofOperationInput
  readonly seed: Uint8Array
  readonly regularKeyset: MintKeys
}): {
  readonly inputs: Proof[]
  readonly outputs: readonly OutputData[]
  readonly oracleWitness: string
} {
  const operation = decodeDurableCustodyProofOperationInput(input.operation)
  const metadata = operation.metadata
  if (
    operation.kind !== 'ctf-redeem' ||
    metadata?.unit !== 'msat' ||
    metadata.regularKeysetId !== input.regularKeyset.id ||
    input.regularKeyset.unit !== 'msat' ||
    Object.keys(operation.outputs).length !== 1 ||
    !Array.isArray(operation.outputs.regular) ||
    operation.outputs.regular.length === 0
  ) {
    throw new Error('prepared CTF redeem authority is invalid')
  }
  const inputs = requirePreparedDurableCtfRedeemInputs(operation)
  const outputs = reconstructDurableSeedDerivedOutputs({
    seed: input.seed,
    keyset: input.regularKeyset,
    amounts: operation.outputs.regular.map(({ blindedMessage }) =>
      amountToNumber(blindedMessage.amount),
    ),
    plan: metadata.seedOutputPlan,
  }).outputData
  if (
    outputs.length !== operation.outputs.regular.length ||
    outputs.some((output, index) => {
      const expected = serializeDurableCustodyOutput(output)
      const persisted = operation.outputs.regular[index]!
      return (
        amountToNumber(expected.blindedMessage.amount) !==
          amountToNumber(persisted.blindedMessage.amount) ||
        expected.blindedMessage.id !== persisted.blindedMessage.id ||
        expected.blindedMessage.B_ !== persisted.blindedMessage.B_ ||
        expected.blindingFactor !== persisted.blindingFactor ||
        expected.secret !== persisted.secret ||
        (expected.ephemeralE ?? null) !== (persisted.ephemeralE ?? null)
      )
    })
  ) {
    throw new Error('prepared CTF redeem outputs conflict with seed authority')
  }
  const oracleWitness = requireBoundedOracleWitness(metadata.oracleWitness)
  return { inputs, outputs, oracleWitness }
}

function requirePreparedDurableCtfRedeemInputs(
  operation: DurableCustodyProofOperationInput,
): Proof[] {
  const metadata = operation.metadata
  if (
    operation.kind !== 'ctf-redeem' ||
    metadata?.unit !== 'msat' ||
    typeof metadata.conditionId !== 'string' ||
    !/^[0-9a-f]{64}$/.test(metadata.conditionId) ||
    typeof metadata.outcomeCollection !== 'string' ||
    metadata.outcomeCollection.length === 0 ||
    typeof metadata.outcomeKeysetId !== 'string' ||
    !isCanonicalNut02V2KeysetId(metadata.outcomeKeysetId) ||
    operation.inputs.length === 0 ||
    operation.inputs.length > DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX ||
    operation.inputs.some(
      (proof) =>
        proof.id !== metadata.outcomeKeysetId ||
        proof.conditionId !== metadata.conditionId ||
        proof.outcomeCollection !== metadata.outcomeCollection,
    )
  ) {
    throw new Error('prepared CTF redeem inputs conflict with operation authority')
  }
  const inputs = normalizeProofArray(operation.inputs as Proof[])
  if (
    operation.operationId !==
    buildKeysetRedeemOperationId({
      mintUrl: operation.mintUrl,
      unit: 'msat',
      conditionId: metadata.conditionId,
      keysetId: metadata.outcomeKeysetId,
      proofs: inputs,
    })
  ) {
    throw new Error('prepared CTF redeem identity conflicts with exact inputs')
  }
  const feePpk = metadata.outcomeInputFeePpk
  if (typeof feePpk !== 'number' || !Number.isSafeInteger(feePpk) || feePpk < 0) {
    throw new Error('prepared CTF redeem input fee authority is invalid')
  }
  const gross = sumProofs(inputs)
  const fee = computeInputFeeSubunitsForProofs(inputs, { [metadata.outcomeKeysetId]: feePpk })
  const net = redeemPayoutSubunits(metadata.outcomeCollection, gross, metadata.numericResult) - fee
  const outputAmount = operation.outputs.regular?.reduce(
    (sum, output) => sum + amountToNumber(output.blindedMessage.amount),
    0,
  )
  if (
    !Number.isSafeInteger(gross) ||
    gross <= 0 ||
    net <= 0 ||
    metadata.grossInputSubunits !== gross ||
    metadata.inputFeeSubunits !== fee ||
    metadata.netOutputSubunits !== net ||
    outputAmount !== net
  ) {
    throw new Error('prepared CTF redeem amounts conflict with exact inputs')
  }
  return inputs
}

export async function executePreparedDurableCtfRedeem(input: {
  readonly operation: DurableCustodyProofOperationInput
  readonly seed: Uint8Array
  readonly regularKeyset: MintKeys
  readonly wallet: RedeemWallet
}): Promise<
  | { readonly kind: 'redeemed'; readonly proofs: Proof[] }
  | { readonly kind: 'losing'; readonly evidence: AuthenticatedCtfRedeemTerminalEvidence }
  | { readonly kind: 'refused'; readonly evidence: AuthenticatedCtfRedeemTerminalEvidence }
> {
  const request = readPreparedDurableCtfRedeemRequest(input)
  await input.wallet.loadMint()
  try {
    return {
      kind: 'redeemed',
      proofs: await input.wallet.redeemOutcomeProofs({
        inputs: withOracleWitness(
          request.inputs,
          verifiedWitness(input.operation, request.oracleWitness),
        ),
        outputs: [...request.outputs],
      }),
    }
  } catch (error) {
    if (!isLosingLegError(error)) throw error
    const losingAuthority = losingAuthorityForOperation(input.operation)
    return {
      kind: losingAuthority === undefined ? 'refused' : 'losing',
      evidence: captureAuthenticatedCtfRedeemTerminalEvidence(
        error,
        input.operation.operationId,
        input.operation.mintUrl,
        losingAuthority,
      ),
    }
  }
}

export async function classifyPreparedDurableCtfRedeemInputs(input: {
  readonly operation: DurableCustodyProofOperationInput
  readonly wallet: RedeemWallet
}): Promise<'spent' | 'unspent' | 'pending'> {
  const operation = decodeDurableCustodyProofOperationInput(input.operation)
  const inputs = requirePreparedDurableCtfRedeemInputs(operation)
  if (!input.wallet.checkProofsStates) {
    throw new Error('Cashu wallet adapter does not support proof-state recovery checks')
  }
  for (const { id } of inputs) requireSupportedCashuKeysetId(id)
  await input.wallet.loadMint()
  const states = await input.wallet.checkProofsStates(
    inputs.map(({ id, secret }) => ({ id, secret })),
  )
  const classification = classifyExactInputStates(inputs, states)
  switch (classification.kind) {
    case 'spent':
    case 'unspent':
      return classification.kind
    case 'mixed':
    case 'pending':
    case 'unknown-state':
    case 'mismatch':
      return 'pending'
  }
}

export async function restorePreparedDurableCtfRedeemOutputs(input: {
  readonly operation: DurableCustodyProofOperationInput
  readonly seed: Uint8Array
  readonly regularKeyset: MintKeys
  readonly restoreOutputGroups: RestoreOutputGroups
}): Promise<Proof[]> {
  const request = readPreparedDurableCtfRedeemRequest(input)
  const restored = await input.restoreOutputGroups(input.operation.mintUrl, {
    regular: serializeOutputDataArray([...request.outputs]),
  })
  return requireExactCtfRedeemProofs(
    restored.regular,
    request.outputs,
    `restored CTF redeem ${input.operation.operationId}`,
  )
}

interface RedeemOutcomeLegWithOperationParams {
  mintUrl: string
  operationId: string
  wallet: RedeemWallet
  proofOperationStore: CtfProofOperationStore
  conditionId: string
  outcome: string
  outcomeSetId?: string
  outcomeKeysetId?: string
  unit: string
  oracleWitness: string
  oracleResolutionContext?: ConditionOracleResolutionContext
  oracleInputKeysets?: readonly DurableCustodyMintKeysetAuthority[]
  /** The verified result of a numeric condition. `outcomeSetId` is then the side. */
  numericResult?: CtfNumericResult
  proofs: Proof[]
  outcomeKeyset?: CtfRedeemInputKeysetAuthority
  regularKeyset?: MintKeys
  deterministicPreparation?: { readonly seed: Uint8Array; readonly counterSource: CounterSource }
  restoreOutputGroups?: RestoreOutputGroups
  onLosingLeg?: (inputs: Proof[]) => Promise<void>
}

/**
 * The mint cannot redeem this request: its payout is not larger than its input
 * fee. Nothing is saved, and the proofs stay with their owner.
 */
export class UneconomicCtfRedeemError extends Error {
  readonly code = 'CTF_REDEEM_UNECONOMIC' as const
  readonly grossInputSubunits: number
  readonly inputFeeSubunits: number
  /** The payout before the input fee. For a numeric side it can be below the inputs. */
  readonly payoutSubunits: number

  constructor(
    grossInputSubunits: number,
    inputFeeSubunits: number,
    payoutSubunits = grossInputSubunits,
  ) {
    super(
      payoutSubunits === grossInputSubunits
        ? 'CTF redeem input fee consumes the selected proof page'
        : 'CTF redeem payout of the selected proof page is not larger than its input fee',
    )
    this.name = 'UneconomicCtfRedeemError'
    this.grossInputSubunits = grossInputSubunits
    this.inputFeeSubunits = inputFeeSubunits
    this.payoutSubunits = payoutSubunits
  }
}

/**
 * The payout of a redeem request before the input fee. Without a numeric
 * result the mint pays the inputs in full or refuses them (13015). A record
 * of release 10 has no numeric result.
 */
function redeemPayoutSubunits(side: unknown, gross: number, numericResult: unknown): number {
  if (numericResult === undefined) return gross
  return Number(ctfNumericPayout(side as string, BigInt(gross), numericResult as CtfNumericResult))
}

export type RestoreOutputGroups = (
  mintUrl: string,
  outputs: CtfProofOperationRecord['outputs'],
) => Promise<Record<string, Proof[]>>

export async function redeemOutcomeLegWithOperation(
  params: RedeemOutcomeLegWithOperationParams,
): Promise<RedeemOutcomeLegResult> {
  if (params.proofs.length === 0) return { proofs: [], losing: false }
  requireBoundedOracleWitness(params.oracleWitness)
  if (params.proofs.length > DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX) {
    throw new Error('CTF redeem input proof limit exceeded')
  }
  const inputs = normalizeProofArray(params.proofs)
  const grossInputSubunits = sumProofs(inputs)
  if (!Number.isSafeInteger(grossInputSubunits) || grossInputSubunits <= 0) {
    throw new Error('CTF redeem inputs must have a positive safe-integer total')
  }

  const existing = await params.proofOperationStore.getProofOperation(params.operationId)
  if (existing) {
    return resumeExistingCtfRedeem(params, existing, inputs, grossInputSubunits)
  }

  return prepareAndExecuteCtfRedeem(params, inputs, grossInputSubunits)
}

async function resumeExistingCtfRedeem(
  params: RedeemOutcomeLegWithOperationParams,
  existing: CtfProofOperationRecord,
  inputs: Proof[],
  grossInputSubunits: number,
): Promise<RedeemOutcomeLegResult> {
  const persistedOracleWitness = requireMatchingCtfRedeemOperation(existing, {
    operationId: params.operationId,
    mintUrl: params.mintUrl,
    conditionId: params.conditionId,
    outcome: params.outcome,
    outcomeSetId: params.outcomeSetId,
    outcomeKeysetId: params.outcomeKeysetId,
    outcomeInputFeePpk: params.outcomeKeyset?.input_fee_ppk,
    regularKeysetId: params.regularKeyset?.id,
    unit: params.unit,
    grossInputSubunits,
    inputs,
    oracleWitness: params.oracleWitness,
    numericResult: params.numericResult,
  })
  return resumeCtfRedeem({
    mintUrl: params.mintUrl,
    wallet: params.wallet,
    proofOperationStore: params.proofOperationStore,
    oracleWitness: persistedOracleWitness,
    onLosingLeg: params.onLosingLeg,
    entry: existing,
    restoreOutputGroups: params.restoreOutputGroups ?? defaultRestoreOutputGroups,
  })
}

async function prepareAndExecuteCtfRedeem(
  params: RedeemOutcomeLegWithOperationParams,
  inputs: Proof[],
  grossInputSubunits: number,
): Promise<RedeemOutcomeLegResult> {
  await params.wallet.loadMint()
  const outcomeKeyset =
    params.outcomeKeyset ??
    (await getExactKeyset(params.wallet, params.outcomeKeysetId ?? inputs[0]!.id, params.unit))
  const regularKeyset =
    params.regularKeyset ?? (await getActiveRegularKeyset(params.wallet, params.unit))
  const outcomeInputFeePpk = requireInputFeePpk(outcomeKeyset, 'CTF redeem outcome keyset')
  if (
    outcomeKeyset.id !== (params.outcomeKeysetId ?? inputs[0]!.id) ||
    outcomeKeyset.unit !== params.unit ||
    inputs.some(({ id }) => id !== outcomeKeyset.id)
  ) {
    throw new Error('CTF redeem outcome keyset authority is foreign')
  }
  const inputFeeSubunits = computeInputFeeSubunitsForProofs(inputs, {
    [outcomeKeyset.id]: outcomeInputFeePpk,
  })
  const payoutSubunits = redeemPayoutSubunits(
    params.outcomeSetId,
    grossInputSubunits,
    params.numericResult,
  )
  const netOutputSubunits = payoutSubunits - inputFeeSubunits
  if (netOutputSubunits <= 0) {
    throw new UneconomicCtfRedeemError(grossInputSubunits, inputFeeSubunits, payoutSubunits)
  }
  const outputData =
    params.deterministicPreparation === undefined
      ? OutputData.createRandomData(Amount.from(netOutputSubunits), regularKeyset)
      : [
          ...(
            await reserveAndConstructDurableSeedDerivedOutputs({
              seed: params.deterministicPreparation.seed,
              counterSource: params.deterministicPreparation.counterSource,
              keyset: regularKeyset,
              amounts: splitAmount(BigInt(netOutputSubunits), { ...regularKeyset.keys }).map(
                amountToNumber,
              ),
            })
          ).outputData,
        ]

  await prepareBoundedCtfProofOperation(params.proofOperationStore, {
    operationId: params.operationId,
    kind: 'ctf-redeem',
    mintUrl: params.mintUrl,
    inputs,
    outputs: { regular: serializeOutputDataArray(outputData) },
    metadata: {
      conditionId: params.conditionId,
      outcome: params.outcome,
      ...(params.outcomeSetId === undefined ? {} : { outcomeSetId: params.outcomeSetId }),
      grossInputSubunits,
      inputFeeSubunits,
      netOutputSubunits,
      outcomeInputFeePpk,
      outcomeKeysetId: params.outcomeKeysetId ?? inputs[0]!.id,
      regularKeysetId: regularKeyset.id,
      unit: params.unit,
      oracleWitness: params.oracleWitness,
      ...(params.oracleResolutionContext === undefined
        ? {}
        : { oracleResolutionContext: params.oracleResolutionContext }),
      ...(params.oracleInputKeysets === undefined
        ? {}
        : { oracleInputKeysets: params.oracleInputKeysets }),
      ...(params.numericResult === undefined ? {} : { numericResult: params.numericResult }),
    },
  })

  return executeCtfRedeem({
    mintUrl: params.mintUrl,
    wallet: params.wallet,
    proofOperationStore: params.proofOperationStore,
    operationId: params.operationId,
    inputs,
    outputData,
    oracleWitness: params.oracleWitness,
    onLosingLeg: params.onLosingLeg,
  })
}

async function getExactKeyset(
  wallet: Pick<RedeemWallet, 'mint'>,
  keysetId: string,
  unit: string,
): Promise<MintKeys> {
  if (!wallet.mint?.getKeys) {
    throw new Error('Cashu wallet adapter does not expose mint keyset lookup')
  }
  const response = await wallet.mint.getKeys(keysetId)
  const keyset = response.keysets.find((candidate) => candidate.id === keysetId)
  if (!keyset || keyset.unit !== unit) {
    throw new Error(`Mint did not return exact ${unit} keyset ${keysetId}`)
  }
  return keyset
}

export function buildKeysetRedeemOperationId(params: {
  mintUrl: string
  unit: string
  conditionId: string
  keysetId: string
  proofs: readonly string[] | readonly Pick<Proof, 'secret'>[]
}): string {
  const secrets = params.proofs
    .map((value) => (typeof value === 'string' ? value : value.secret))
    .sort()
  const digest = proofOperationAuthorityDigest({
    domain: 'bitcaster:ctf-redeem-operation-id:v1',
    mintUrl: canonicalProofOperationMintIdentity(params.mintUrl),
    unit: params.unit,
    conditionId: params.conditionId.toLowerCase(),
    keysetId: params.keysetId,
    secrets,
  })
  return `ctf-redeem:${digest}`
}

export async function getActiveRegularKeyset(
  wallet: Pick<RedeemWallet, 'mint'>,
  unit: string,
): Promise<MintKeys> {
  return getVerifiedRegularKeyset(wallet, unit)
}

/** With an exact ID, verify historical signatures even after keyset rotation. */
export async function getVerifiedRegularKeyset(
  wallet: Pick<RedeemWallet, 'mint'>,
  unit: string,
  originalId?: string,
): Promise<MintKeys> {
  if (!wallet.mint?.getKeySets || !wallet.mint.getKeys) {
    throw new Error('Cashu wallet adapter does not expose mint keyset lookup')
  }
  const metadataResponse = await wallet.mint.getKeySets()
  const regularMetadata = metadataResponse.keysets.find(
    (candidate) =>
      candidate.unit === unit &&
      (originalId === undefined ? candidate.active === true : candidate.id === originalId) &&
      candidate.conditional === undefined &&
      isCanonicalNut02V2KeysetId(candidate.id),
  )
  if (!regularMetadata) {
    if (originalId !== undefined) throw new Error('Missing original regular keyset')
    const nonCanonical = metadataResponse.keysets.find(
      (candidate) =>
        candidate.unit === unit && candidate.active === true && candidate.conditional === undefined,
    )
    if (nonCanonical) {
      throw new Error('Mint did not return a canonical NUT-02 V2 active regular keyset')
    }
    throw new Error(`Mint did not return an active regular ${unit} keyset`)
  }

  const response = await wallet.mint.getKeys(regularMetadata.id)
  const keyset = response.keysets.find((candidate) => candidate.id === regularMetadata.id)
  const metadataFee = regularMetadata.input_fee_ppk ?? 0
  const metadataExpiry = regularMetadata.final_expiry ?? null
  if (
    !keyset ||
    keyset.id !== regularMetadata.id ||
    keyset.unit !== unit ||
    (originalId === undefined && keyset.active === false) ||
    keyset.conditional !== undefined ||
    !isCanonicalNut02V2KeysetId(keyset.id) ||
    (keyset.input_fee_ppk !== undefined && keyset.input_fee_ppk !== metadataFee) ||
    (keyset.final_expiry !== undefined && keyset.final_expiry !== metadataExpiry)
  ) {
    throw new Error(`Mint did not return exact active regular ${unit} keyset ${regularMetadata.id}`)
  }
  const authoritative = {
    ...keyset,
    input_fee_ppk: metadataFee,
    ...(metadataExpiry === null ? {} : { final_expiry: metadataExpiry }),
  }
  if (!Keyset.verifyKeysetId(authoritative)) {
    throw new Error(`Mint returned invalid regular ${unit} keyset material`)
  }
  return authoritative
}

function requireMatchingCtfRedeemOperation(
  entry: CtfProofOperationRecord,
  request: {
    operationId: string
    mintUrl: string
    conditionId: string
    outcome: string
    outcomeSetId?: string
    outcomeKeysetId?: string
    outcomeInputFeePpk?: number
    regularKeysetId?: string
    unit: string
    grossInputSubunits: number
    inputs: Proof[]
    oracleWitness: string
    numericResult?: CtfNumericResult
  },
): string {
  if (entry.kind !== 'ctf-redeem') {
    throw new Error(`proof operation ${entry.operationId} is not a CTF redeem`)
  }
  const metadata = entry.metadata
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) {
    throw new Error(`proof operation ${entry.operationId} has invalid CTF redeem metadata`)
  }
  const storedConditionId = requireText(
    metadata.conditionId,
    'stored CTF redeem conditionId',
  ).toLowerCase()
  const storedOutcomeKeysetId = requireText(
    metadata.outcomeKeysetId,
    'stored CTF redeem outcome keyset',
  )
  const storedRegularKeysetId =
    typeof metadata.regularKeysetId === 'string' ? metadata.regularKeysetId : null
  const storedOracleWitness = requireBoundedOracleWitness(metadata.oracleWitness)
  const storedGross = requirePositiveSafeInteger(
    metadata.grossInputSubunits,
    'stored CTF redeem gross input',
  )
  const storedFeePpk = requireNonnegativeSafeInteger(
    metadata.outcomeInputFeePpk,
    'stored CTF redeem input fee ppk',
  )
  const storedFee = requireNonnegativeSafeInteger(
    metadata.inputFeeSubunits,
    'stored CTF redeem input fee',
  )
  const storedNet = requirePositiveSafeInteger(
    metadata.netOutputSubunits,
    'stored CTF redeem net output',
  )
  if (
    storedFee !==
    computeInputFeeSubunitsForProofs(entry.inputs, { [storedOutcomeKeysetId]: storedFeePpk })
  ) {
    throw new Error(`proof operation ${entry.operationId} has invalid persisted CTF redeem fee`)
  }
  const storedPayout = redeemPayoutSubunits(
    metadata.outcomeSetId,
    storedGross,
    metadata.numericResult,
  )
  if (storedNet !== storedPayout - storedFee) {
    throw new Error(
      `proof operation ${entry.operationId} has invalid persisted CTF redeem net output`,
    )
  }
  const storedAuthority = {
    operationId: entry.operationId,
    kind: entry.kind,
    mintUrl: canonicalProofOperationMintIdentity(entry.mintUrl),
    conditionId: storedConditionId,
    outcome: requireText(metadata.outcome, 'stored CTF redeem outcome'),
    outcomeSetId: optionalText(metadata.outcomeSetId, 'stored CTF redeem outcome set'),
    outcomeKeysetId: storedOutcomeKeysetId,
    regularKeysetId: requireText(storedRegularKeysetId, 'stored CTF redeem regular keyset'),
    unit: requireText(metadata.unit, 'stored CTF redeem unit'),
    grossInputSubunits: storedGross,
    inputFeeSubunits: storedFee,
    netOutputSubunits: storedNet,
    outcomeInputFeePpk: storedFeePpk,
    oracleWitness: storedOracleWitness,
    numericResult: metadata.numericResult ?? null,
    inputs: canonicalRedeemInputAuthority(entry.inputs),
  }
  const requestAuthority = {
    operationId: request.operationId,
    kind: 'ctf-redeem',
    mintUrl: canonicalProofOperationMintIdentity(request.mintUrl),
    conditionId: request.conditionId.toLowerCase(),
    outcome: request.outcome,
    outcomeSetId: request.outcomeSetId ?? storedAuthority.outcomeSetId,
    outcomeKeysetId: request.outcomeKeysetId ?? request.inputs[0]!.id,
    regularKeysetId: request.regularKeysetId ?? storedRegularKeysetId,
    unit: request.unit,
    grossInputSubunits: request.grossInputSubunits,
    inputFeeSubunits: storedFee,
    netOutputSubunits: storedNet,
    outcomeInputFeePpk: request.outcomeInputFeePpk ?? storedFeePpk,
    oracleWitness: request.oracleWitness,
    numericResult: request.numericResult ?? null,
    inputs: canonicalRedeemInputAuthority(request.inputs),
  }
  requireSameOperationAuthority(storedAuthority, requestAuthority, entry.operationId)
  return storedOracleWitness
}

function optionalText(value: unknown, context: string): string | null {
  if (value === undefined) return null
  return requireText(value, context)
}

function requireNonnegativeSafeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${context} must be a non-negative safe integer`)
  }
  return value as number
}

function requireInputFeePpk(keyset: CtfRedeemInputKeysetAuthority, context: string): number {
  return requireNonnegativeSafeInteger(keyset.input_fee_ppk ?? 0, `${context} input_fee_ppk`)
}

function canonicalRedeemInputAuthority(proofs: readonly Proof[]): Record<string, unknown>[] {
  return requireProofArray(proofs, 'CTF redeem inputs')
    .sort(
      (left, right) =>
        left.secret.localeCompare(right.secret) ||
        left.id.localeCompare(right.id) ||
        amountToNumber(left.amount) - amountToNumber(right.amount),
    )
    .map(proofAuthority)
}

function requireText(value: unknown, context: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`${context} must be a non-empty string`)
  }
  return value
}

function requirePositiveSafeInteger(value: unknown, context: string): number {
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error(`${context} must be a positive safe integer`)
  }
  return value as number
}

function requireBoundedOracleWitness(value: unknown): string {
  if (value === '') return ''
  const witness = requireText(value, 'CTF redeem oracle witness')
  if (new TextEncoder().encode(witness).length > DURABLE_CUSTODY_COMPOSITE_ID_LIMIT_MAX) {
    throw new Error('CTF redeem oracle witness record byte limit exceeded')
  }
  return witness
}

export function isLosingLegError(error: unknown): boolean {
  return error instanceof MintOperationError && error.code === ORACLE_NOT_ATTESTED_OUTCOME_CODE
}

async function resumeCtfRedeem(params: {
  mintUrl: string
  entry: CtfProofOperationRecord
  wallet: RedeemWallet
  proofOperationStore: CtfProofOperationStore
  oracleWitness: string
  restoreOutputGroups: RestoreOutputGroups
  onLosingLeg?: (inputs: Proof[]) => Promise<void>
}): Promise<RedeemOutcomeLegResult> {
  const { entry } = params
  if (entry.kind !== 'ctf-redeem') {
    throw new Error(`proof operation ${entry.operationId} is not a CTF redeem`)
  }
  if (entry.state === 'completed') {
    return {
      proofs: requireCompletedCtfRedeemProofs(entry),
      losing: false,
    }
  }
  if (entry.state === 'Failed') {
    if (entry.failureCode !== ORACLE_NOT_ATTESTED_OUTCOME_CODE) {
      throw new Error(`CTF redeem ${entry.operationId} has a non-refusal failure`)
    }
    const losingAuthority = losingAuthorityForOperation(entry)
    if (losingAuthority !== undefined) return { proofs: [], losing: true }
    // Historical code-only failures still need exact input/output recovery.
  }
  for (const { id } of entry.inputs) requireSupportedCashuKeysetId(id)
  await params.wallet.loadMint()
  if (!params.wallet.checkProofsStates) {
    throw new Error('Cashu wallet adapter does not support proof-state recovery checks')
  }

  const states = await params.wallet.checkProofsStates(
    entry.inputs.map(({ id, secret }) => ({ id, secret })),
  )
  const classification = classifyExactInputStates(entry.inputs, states).kind
  if (classification === 'spent') {
    const restored = await params.restoreOutputGroups(params.mintUrl, entry.outputs)
    const final = requireExactCtfRedeemProofs(
      restored.regular,
      redeemOutputs(entry),
      `restored CTF redeem ${entry.operationId}`,
    )
    await params.proofOperationStore.markProofOperationCompleted(
      entry.operationId,
      createCtfProofOperationCompletion('ctf-redeem', { regular: final }),
    )
    return { proofs: final, losing: false }
  }
  if (classification === 'unspent') {
    const outputData = deserializeOutputGroups(entry.outputs).regular ?? []
    if (outputData.length === 0) {
      throw new Error(`proof operation ${entry.operationId} has no redeem outputs`)
    }
    return executeCtfRedeem({
      mintUrl: params.mintUrl,
      wallet: params.wallet,
      proofOperationStore: params.proofOperationStore,
      operationId: entry.operationId,
      inputs: normalizeProofArray(entry.inputs),
      outputData,
      oracleWitness: params.oracleWitness,
      onLosingLeg: params.onLosingLeg,
    })
  }

  throw new Error(`Proof operation ${entry.operationId} is still pending at the mint`)
}

function requireCompletedCtfRedeemProofs(entry: CtfProofOperationRecord): Proof[] {
  const resultProofs = entry.resultProofs
  if (
    resultProofs === undefined ||
    !Array.isArray(resultProofs.regular) ||
    resultProofs.regular.length === 0 ||
    Object.keys(resultProofs).length !== 1
  ) {
    throw new Error(`completed CTF redeem ${entry.operationId} has invalid regular proofs`)
  }
  return requireExactCtfRedeemProofs(
    resultProofs.regular,
    redeemOutputs(entry),
    `completed CTF redeem ${entry.operationId}`,
  )
}

function redeemOutputs(entry: CtfProofOperationRecord): OutputDataLike[] {
  const groups = deserializeOutputGroups(entry.outputs)
  if (
    Object.keys(groups).length !== 1 ||
    !Array.isArray(groups.regular) ||
    groups.regular.length === 0
  ) {
    throw new Error(`CTF redeem ${entry.operationId} has invalid regular outputs`)
  }
  return groups.regular
}

function requireExactCtfRedeemProofs(
  value: unknown,
  outputs: readonly OutputDataLike[],
  context: string,
): Proof[] {
  const proofs = requireNonemptyCtfRedeemProofs(value, context)
  const keysetIds = new Set(outputs.map(({ blindedMessage }) => blindedMessage.id))
  const outputAmount = outputs.reduce(
    (sum, { blindedMessage }) => sum + amountToNumber(blindedMessage.amount),
    0,
  )
  if (proofs.some(({ id }) => !keysetIds.has(id)) || sumProofs(proofs) !== outputAmount) {
    throw new Error(`${context} does not match persisted output authority`)
  }
  return proofs
}

function requireNonemptyCtfRedeemProofs(value: unknown, context: string): Proof[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new Error(`${context} has invalid regular proofs`)
  }
  return normalizeProofArray(value)
}

async function executeCtfRedeem(params: {
  mintUrl: string
  wallet: RedeemWallet
  proofOperationStore: CtfProofOperationStore
  operationId: string
  inputs: Proof[]
  outputData: OutputDataLike[]
  oracleWitness: string
  onLosingLeg?: (inputs: Proof[]) => Promise<void>
}): Promise<RedeemOutcomeLegResult> {
  const operation = await params.proofOperationStore.getProofOperation(params.operationId)
  if (operation === null || operation === undefined)
    throw new Error('CTF redeem authority is absent')
  let settled: Proof[]
  try {
    settled = await params.wallet.redeemOutcomeProofs({
      inputs: withOracleWitness(params.inputs, verifiedWitness(operation, params.oracleWitness)),
      outputs: params.outputData,
    })
  } catch (error) {
    if (isLosingLegError(error)) {
      if (!params.proofOperationStore.markProofOperationFailed) {
        throw new Error('proof operation store does not support terminal redeem failures')
      }
      const losingAuthority = losingAuthorityForOperation(operation)
      if (losingAuthority !== undefined) await params.onLosingLeg?.(params.inputs)
      if (losingAuthority !== undefined)
        await params.proofOperationStore.markProofOperationFailed(
          params.operationId,
          'losing leg: mint returned OracleNotAttestedOutcome (13015)',
          captureAuthenticatedCtfRedeemTerminalEvidence(
            error,
            params.operationId,
            params.mintUrl,
            losingAuthority,
          ),
        )
      return {
        proofs: [],
        losing: losingAuthority !== undefined,
        ...(losingAuthority === undefined ? { refused: true } : {}),
      }
    }
    throw error
  }
  const final = requireExactCtfRedeemProofs(
    settled,
    params.outputData,
    `mint result for CTF redeem ${params.operationId}`,
  )
  await params.proofOperationStore.markProofOperationCompleted(
    params.operationId,
    createCtfProofOperationCompletion('ctf-redeem', { regular: final }),
  )
  return { proofs: final, losing: false }
}

function captureAuthenticatedCtfRedeemTerminalEvidence(
  error: unknown,
  operationId: string,
  mintUrl: string,
  losingAuthority?: CtfVerifiedLosingAuthority,
): AuthenticatedCtfRedeemTerminalEvidence {
  if (!isLosingLegError(error)) {
    throw new Error('CTF redeem error is not an authenticated terminal rejection')
  }
  return issueAuthenticatedCtfRedeemTerminalEvidence(operationId, mintUrl, losingAuthority)
}

function issueAuthenticatedCtfRedeemTerminalEvidence(
  operationId: string,
  mintUrl: string,
  losingAuthority?: CtfVerifiedLosingAuthority,
): AuthenticatedCtfRedeemTerminalEvidence {
  const evidence = Object.freeze({
    transportProvenance: 'authenticated-mint-transport' as const,
    operationId,
    normalizedMint: canonicalProofOperationMintIdentity(mintUrl),
    rejectionBody: Object.freeze({ code: ORACLE_NOT_ATTESTED_OUTCOME_CODE }),
    ...(losingAuthority === undefined
      ? {}
      : { losingAuthority: requireCtfVerifiedLosingAuthority(losingAuthority) }),
  })
  authenticatedCtfRedeemTerminalEvidence.add(evidence)
  return evidence
}

function withOracleWitness(proofs: Proof[], witnessJson: string): Proof[] {
  return proofs.map(({ witness: _oldWitness, ...proof }) =>
    witnessJson === '' ? proof : { ...proof, witness: witnessJson },
  )
}

function verifiedWitness(
  operation: { mintUrl: string; metadata?: Record<string, unknown> },
  witness: string,
): string {
  try {
    const metadata = operation.metadata
    const context = metadata?.oracleResolutionContext as
      | ConditionOracleResolutionContext
      | undefined
    if (context === undefined) return ''
    const verified = requireVerifiedConditionOracleEvidence(context)
    if (
      verified.context.registered.normalizedMint !==
        canonicalProofOperationMintIdentity(operation.mintUrl) ||
      verified.context.registered.conditionId !== metadata?.conditionId ||
      verified.context.registered.unit !== metadata?.unit
    )
      return ''
    return verified.canonicalOracleWitness === witness ? witness : ''
  } catch {
    return ''
  }
}

function losingAuthorityForOperation(operation: {
  operationId: string
  mintUrl: string
  inputs: readonly unknown[]
  metadata?: Record<string, unknown>
}): CtfVerifiedLosingAuthority | undefined {
  try {
    const metadata = operation.metadata
    if (metadata?.oracleResolutionContext === undefined) return undefined
    return prepareCtfVerifiedLosingAuthority({
      resolution: metadata.oracleResolutionContext as ConditionOracleResolutionContext,
      operationId: operation.operationId,
      mintUrl: operation.mintUrl,
      conditionId: metadata.conditionId as string,
      outcomeCollection: (metadata.outcomeCollection ??
        metadata.outcomeSetId ??
        metadata.outcome) as string,
      inputs: operation.inputs as Proof[],
      inputKeysets: metadata.oracleInputKeysets as readonly DurableCustodyMintKeysetAuthority[],
    })
  } catch {
    return undefined
  }
}
