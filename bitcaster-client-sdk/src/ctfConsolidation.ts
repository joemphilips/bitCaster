import {
  splitAmount,
  type CtfConvertRequest,
  type Keys,
  type Proof,
  type SerializedBlindedMessage,
} from '@cashu/cashu-ts'
import { amountToNumber, computeInputFeeSubunitsForProofs } from './proofSelection.ts'
import {
  DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
  DURABLE_CUSTODY_PROOF_GROUP_LIMIT_MAX,
} from './durableCustody.ts'
import { parseOutcomeSetId } from './outcomeSets.ts'
import {
  encodeMintOutcomeCollection,
  decodeMintOutcomeCollection,
  type VerifiedCtfConditionRegistration,
} from './ctfConditionRegistration.ts'

export const COLLATERAL_COLLECTION = '*'

/** One consolidation convert spends at most this many proofs, so its custody record holds it. */
export const CTF_CONSOLIDATION_PAGE_INPUT_LIMIT = 64

export type CtfConsolidationStrategy = 't1' | 't2' | 't3'

/** A convert plan: a consolidation strategy, or a complete-set split. */
export type CtfConversionStrategy = CtfConsolidationStrategy | 'split'

export type CtfConsolidationNoopReason =
  | 'market-not-pending'
  | 'invalid-market'
  | 'no-matching-inputs'
  | 'input-fee-floor-zero'
  | 'insufficient-outcome-floor'
  | 'net-collateral-nonpositive'
  | 'collateral-top-up-mismatch'
  | 'missing-output-keyset'
  | 'unsupported-residual'
  | 'unsupported-parent'

export interface CtfConsolidationOutputFactoryInput {
  collection: string
  amountSubunits: number
  keysetId: string
}

export interface CtfConsolidationParams {
  conditionId: string
  parentCollectionId?: string
  outcomes: string[]
  registration: VerifiedCtfConditionRegistration
  marketStatus: string
  strategy: CtfConsolidationStrategy
  proofsByCollection: Record<string, Proof[]>
  inputFeePpkByKeyset: Record<string, number>
  outputKeysetByCollection: Record<string, string>
  makeOutputs(input: CtfConsolidationOutputFactoryInput): SerializedBlindedMessage[]
}

export interface CtfConsolidationPlan {
  kind: 'plan'
  strategy: CtfConversionStrategy
  feeSubunits: number
  collateralOutputSubunits: number
  inputPayoff: Record<string, number>
  outputPayoff: Record<string, number>
  request: CtfConvertRequest
}

export interface CtfConsolidationAmountPlan extends Omit<CtfConsolidationPlan, 'request'> {
  conditionId: string
  inputs: Record<string, Proof[]>
  outputs: readonly CtfConsolidationOutputFactoryInput[]
}

type AmountParams = Omit<CtfConsolidationParams, 'makeOutputs'>
type AmountResult = CtfConsolidationAmountPlan | CtfConsolidationNoop

export interface CtfConsolidationNoop {
  kind: 'noop'
  strategy: CtfConsolidationStrategy
  reason: CtfConsolidationNoopReason
  feeSubunits?: number
  inputPayoff?: Record<string, number>
}

export type CtfConsolidationResult = CtfConsolidationPlan | CtfConsolidationNoop

interface NormalizedMarket {
  outcomes: string[]
  outcomeSet: Set<string>
  proofsByCollection: Record<string, Proof[]>
}

interface OutputAmount {
  collection: string
  amountSubunits: number
}

interface CandidateOutput {
  collection: string
  vector: number[]
}

export function planCtfConsolidation(params: CtfConsolidationParams): CtfConsolidationResult {
  const plan = planCtfConsolidationAmounts(params)
  return plan.kind === 'noop' ? plan : materializeCtfConsolidationPlan(plan, params.makeOutputs)
}

export function materializeCtfConsolidationPlan(
  plan: CtfConsolidationAmountPlan,
  makeOutputs: CtfConsolidationParams['makeOutputs'],
): CtfConsolidationPlan {
  const outputs: Record<string, SerializedBlindedMessage[]> = {}
  for (const output of plan.outputs) {
    const messages = makeOutputs(output)
    validateOutputMessages(output, output.keysetId, messages)
    outputs[output.collection] = messages
  }
  return {
    kind: 'plan',
    strategy: plan.strategy,
    feeSubunits: plan.feeSubunits,
    collateralOutputSubunits: plan.collateralOutputSubunits,
    inputPayoff: plan.inputPayoff,
    outputPayoff: plan.outputPayoff,
    request: { condition_id: plan.conditionId, inputs: plan.inputs, outputs },
  }
}

export type CtfCompleteSetSplitRefusalReason =
  | 'insufficient-inputs'
  | 'input-fee-floor-zero'
  | 'input-limit'
  | 'output-group-limit'
  | 'output-limit'

/**
 * A split that the plan refuses before any effect. When the inputs are short,
 * `requiredSubunits` is the face amount and the input fee of all the proofs,
 * and `availableSubunits` is the total of all the proofs.
 */
export type CtfCompleteSetSplitRefusal =
  | {
      kind: 'refused'
      reason: 'insufficient-inputs'
      requiredSubunits: number
      availableSubunits: number
    }
  | {
      kind: 'refused'
      reason: Exclude<CtfCompleteSetSplitRefusalReason, 'insufficient-inputs'>
    }

/**
 * Plan a complete-set split as one convert. The regular inputs pay the face
 * amount F to each collection of the root partition and the input fee. The
 * rest returns as regular change. The mint then holds, for each outcome,
 * outputs = inputs - fee, with a fee above zero.
 *
 * The plan takes the largest proofs first. So it uses the fewest inputs, and
 * the input fee is the smallest that the proofs allow.
 */
export function planCtfCompleteSetSplit(params: {
  conditionId: string
  /** The output keyset of each root-partition collection. */
  partitionKeysets: Record<string, string>
  collateralKeysetId: string
  /** The keys of each output keyset by keyset id. They give the number of outputs. */
  outputKeysetKeys: Readonly<Record<string, Keys>>
  /** The regular proofs that custody holds as spendable. */
  proofs: readonly Proof[]
  inputFeePpkByKeyset: Record<string, number>
  amountSubunits: number
}): CtfConsolidationAmountPlan | CtfCompleteSetSplitRefusal {
  const amount = params.amountSubunits
  if (!Number.isSafeInteger(amount) || amount <= 0)
    throw new Error('complete-set split amount must be a positive safe integer')
  const collections = Object.keys(params.partitionKeysets).sort(compareCollections)
  if (collections.length < 2) throw new Error('complete-set split partition is incomplete')
  if (collections.length + 1 > DURABLE_CUSTODY_PROOF_GROUP_LIMIT_MAX)
    return { kind: 'refused', reason: 'output-group-limit' }
  const candidates = [...params.proofs].sort(
    (left, right) =>
      amountToNumber(right.amount) - amountToNumber(left.amount) ||
      compareCollections(left.id, right.id) ||
      compareCollections(left.secret, right.secret),
  )
  const selected: Proof[] = []
  let gross = 0
  let feeSubunits = 0
  for (const proof of candidates) {
    if (gross - feeSubunits >= amount && feeSubunits > 0) break
    if (selected.length === DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX)
      return { kind: 'refused', reason: 'input-limit' }
    selected.push(proof)
    gross += amountToNumber(proof.amount)
    feeSubunits = computeConvertFeeSubunits(selected, params.inputFeePpkByKeyset)
  }
  if (gross - feeSubunits < amount)
    return {
      kind: 'refused',
      reason: 'insufficient-inputs',
      requiredSubunits: amount + feeSubunits,
      availableSubunits: gross,
    }
  // The mint refuses a convert without a fee.
  if (feeSubunits === 0) return { kind: 'refused', reason: 'input-fee-floor-zero' }
  const changeSubunits = gross - feeSubunits - amount
  const outputs: CtfConsolidationOutputFactoryInput[] = collections.map((collection) => ({
    collection,
    amountSubunits: amount,
    keysetId: params.partitionKeysets[collection]!,
  }))
  if (changeSubunits > 0)
    outputs.push({
      collection: COLLATERAL_COLLECTION,
      amountSubunits: changeSubunits,
      keysetId: params.collateralKeysetId,
    })
  // One custody operation holds a limited number of blinded outputs.
  if (
    countSplitOutputs(outputs, params.outputKeysetKeys) > DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX
  )
    return { kind: 'refused', reason: 'output-limit' }
  const outcomes = [...new Set(collections.flatMap((collection) => parseOutcomeSetId(collection)))]
  const inputs = { [COLLATERAL_COLLECTION]: selected }
  const inputPayoff = payoffVector(outcomes, inputs)
  const outputPayoff = payoffVectorFromOutputAmounts(outcomes, outputs)
  assertPayoffConservation(outcomes, outputPayoff, subtractFee(inputPayoff, feeSubunits))
  return {
    kind: 'plan',
    strategy: 'split',
    feeSubunits,
    collateralOutputSubunits: changeSubunits,
    inputPayoff,
    outputPayoff,
    conditionId: params.conditionId,
    inputs,
    outputs,
  }
}

/** The outputs use the denominations of their keyset, as the convert makes them. */
function countSplitOutputs(
  outputs: readonly CtfConsolidationOutputFactoryInput[],
  keysBySetId: Readonly<Record<string, Keys>>,
): number {
  return outputs.reduce((count, output) => {
    const keys = keysBySetId[output.keysetId]
    if (keys === undefined) throw new Error('complete-set split output keyset keys are missing')
    return count + splitAmount(output.amountSubunits, keys).length
  }, 0)
}

/**
 * The position proofs of one page of a large consolidation. Each position gives its smallest proof
 * in turn, so the page holds each position and spends small proofs first. A plan of the page
 * leaves out regular collateral, as the plan of the whole holding does.
 */
export function selectCtfConsolidationPage(
  proofsByCollection: Readonly<Record<string, readonly Proof[]>>,
  limit = CTF_CONSOLIDATION_PAGE_INPUT_LIMIT,
): Record<string, Proof[]> {
  const queues = Object.entries(proofsByCollection)
    .filter(([collection]) => collection !== COLLATERAL_COLLECTION)
    .sort(([left], [right]) => compareCollections(left, right))
    .map(([collection, proofs]) => ({
      collection,
      proofs: [...proofs].sort(
        (left, right) =>
          amountToNumber(left.amount) - amountToNumber(right.amount) ||
          compareCollections(left.secret, right.secret),
      ),
    }))
  const page: Record<string, Proof[]> = {}
  for (let index = 0, taken = 0; taken < limit; index += 1) {
    const round = queues.filter(({ proofs }) => index < proofs.length)
    if (round.length === 0) break
    for (const { collection, proofs } of round.slice(0, limit - taken)) {
      ;(page[collection] ??= []).push(proofs[index]!)
      taken += 1
    }
  }
  return page
}

function compareCollections(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

export function planCtfConsolidationAmounts(params: AmountParams): AmountResult {
  if (params.marketStatus !== 'pending') {
    return noop(params.strategy, 'market-not-pending')
  }
  if (params.parentCollectionId?.trim()) {
    return noop(params.strategy, 'unsupported-parent')
  }

  const registration = params.registration
  if (
    !registration ||
    registration.conditionId !== params.conditionId ||
    registration.unit !== 'msat' ||
    registration.canonicalParentCollectionId !== null ||
    params.outcomes.length !== registration.outcomes.length ||
    params.outcomes.some((outcome) => !registration.outcomes.includes(outcome))
  )
    return noop(params.strategy, 'invalid-market')
  const market = normalizeMarket(registration.outcomes, params.proofsByCollection)
  if (!market || !params.conditionId) {
    return noop(params.strategy, 'invalid-market')
  }

  switch (params.strategy) {
    case 't1':
      return planT1(params, market)
    case 't2':
      return planT2(params, market)
    case 't3':
      return planT3(params, market)
  }
}

export function computeConvertFeeSubunits(
  proofs: readonly Proof[],
  inputFeePpkByKeyset: Record<string, number>,
): number {
  return computeInputFeeSubunitsForProofs(proofs, inputFeePpkByKeyset)
}

export function payoffVector(
  outcomes: readonly string[],
  proofsByCollection: Record<string, readonly Proof[]>,
): Record<string, number> {
  const vector = Object.fromEntries(outcomes.map((outcome) => [outcome, 0]))
  for (const [collection, proofs] of Object.entries(proofsByCollection)) {
    const amount = sumProofs(proofs)
    if (amount === 0) continue
    const support = collection === COLLATERAL_COLLECTION ? outcomes : parseOutcomeSetId(collection)
    for (const outcome of support) {
      if (outcome in vector) vector[outcome] += amount
    }
  }
  return vector
}

function planT1(params: AmountParams, market: NormalizedMarket): AmountResult {
  // In a binary market the complement of one outcome is the other singleton.
  // A merge would give back the same position for a fee.
  if (market.outcomes.length < 3) return noop(params.strategy, 'no-matching-inputs')
  const singletonCollections = market.outcomes.filter(
    (outcome) => sumProofs(market.proofsByCollection[outcome] ?? []) > 0,
  )
  if (singletonCollections.length !== market.outcomes.length - 1) {
    return noop(params.strategy, 'no-matching-inputs')
  }

  const singletonAmount = sumProofs(market.proofsByCollection[singletonCollections[0]] ?? [])
  if (
    singletonAmount <= 0 ||
    singletonCollections.some(
      (collection) => sumProofs(market.proofsByCollection[collection] ?? []) !== singletonAmount,
    )
  ) {
    return noop(params.strategy, 'no-matching-inputs')
  }

  const availableCollateralProofs = market.proofsByCollection[COLLATERAL_COLLECTION] ?? []
  if (availableCollateralProofs.length === 0) {
    return noop(params.strategy, 'no-matching-inputs')
  }

  const inputProofsByCollection = Object.fromEntries(
    singletonCollections.map((collection) => [
      collection,
      market.proofsByCollection[collection] ?? [],
    ]),
  )
  const collateralProofs = selectCollateralTopUp(
    flattenProofs(inputProofsByCollection),
    availableCollateralProofs,
    params.inputFeePpkByKeyset,
  )
  if (!collateralProofs) {
    return noop(params.strategy, 'collateral-top-up-mismatch')
  }
  inputProofsByCollection[COLLATERAL_COLLECTION] = collateralProofs

  const selectedProofs = flattenProofs(inputProofsByCollection)
  const feeSubunits = computeConvertFeeSubunits(selectedProofs, params.inputFeePpkByKeyset)
  if (feeSubunits === 0) return noop(params.strategy, 'input-fee-floor-zero')

  const inputPayoff = payoffVector(market.outcomes, inputProofsByCollection)
  if (!hasOutcomeFloor(inputPayoff, feeSubunits)) {
    return noop(params.strategy, 'insufficient-outcome-floor', {
      feeSubunits,
      inputPayoff,
    })
  }

  const missingOutcome = market.outcomes.find((outcome) => !singletonCollections.includes(outcome))
  if (!missingOutcome) return noop(params.strategy, 'no-matching-inputs')

  const complementCollection = encodeMintOutcomeCollection(
    market.outcomes,
    market.outcomes.filter((outcome) => outcome !== missingOutcome),
  )
  return buildPlan(params, market, inputProofsByCollection, feeSubunits, [
    { collection: complementCollection, amountSubunits: singletonAmount },
  ])
}

function planT2(params: AmountParams, market: NormalizedMarket): AmountResult {
  const complementCollections = Object.keys(market.proofsByCollection).filter(
    (collection) =>
      collection !== COLLATERAL_COLLECTION &&
      parseOutcomeSetId(collection).length === market.outcomes.length - 1 &&
      sumProofs(market.proofsByCollection[collection] ?? []) > 0,
  )
  if (complementCollections.length < 2) {
    return noop(params.strategy, 'no-matching-inputs')
  }

  const inputProofsByCollection = Object.fromEntries(
    complementCollections.map((collection) => [
      collection,
      market.proofsByCollection[collection] ?? [],
    ]),
  )
  return planCollateralExtraction(params, market, inputProofsByCollection)
}

function planT3(params: AmountParams, market: NormalizedMarket): AmountResult {
  // Regular collateral adds the same amount to each outcome. It releases no
  // collateral, adds input fees, and would hide a position that has no gain.
  const positions = Object.fromEntries(
    Object.entries(market.proofsByCollection).filter(
      ([collection]) => collection !== COLLATERAL_COLLECTION,
    ),
  )
  if (flattenProofs(positions).length === 0) {
    return noop(params.strategy, 'no-matching-inputs')
  }
  return planCollateralExtraction(params, market, positions)
}

function planCollateralExtraction(
  params: AmountParams,
  market: NormalizedMarket,
  inputProofsByCollection: Record<string, Proof[]>,
): AmountResult {
  const selectedProofs = flattenProofs(inputProofsByCollection)
  const feeSubunits = computeConvertFeeSubunits(selectedProofs, params.inputFeePpkByKeyset)
  if (feeSubunits === 0) return noop(params.strategy, 'input-fee-floor-zero')

  const inputPayoff = payoffVector(market.outcomes, inputProofsByCollection)
  if (!hasOutcomeFloor(inputPayoff, feeSubunits)) {
    return noop(params.strategy, 'insufficient-outcome-floor', {
      feeSubunits,
      inputPayoff,
    })
  }

  const outputVector = subtractFee(inputPayoff, feeSubunits)
  const collateralOutputSubunits = Math.min(
    ...market.outcomes.map((outcome) => outputVector[outcome] ?? 0),
  )
  if (collateralOutputSubunits <= 0) {
    return noop(params.strategy, 'net-collateral-nonpositive', {
      feeSubunits,
      inputPayoff,
    })
  }

  const residual = Object.fromEntries(
    market.outcomes.map((outcome) => [
      outcome,
      (outputVector[outcome] ?? 0) - collateralOutputSubunits,
    ]),
  )
  const residualOutputs = decomposeResidual(market.outcomes, residual)
  if (!residualOutputs) {
    return noop(params.strategy, 'unsupported-residual', {
      feeSubunits,
      inputPayoff,
    })
  }

  return buildPlan(params, market, inputProofsByCollection, feeSubunits, [
    {
      collection: COLLATERAL_COLLECTION,
      amountSubunits: collateralOutputSubunits,
    },
    ...residualOutputs,
  ])
}

function buildPlan(
  params: AmountParams,
  market: NormalizedMarket,
  inputProofsByCollection: Record<string, Proof[]>,
  feeSubunits: number,
  outputs: OutputAmount[],
): AmountResult {
  const plannedOutputs: CtfConsolidationOutputFactoryInput[] = []
  for (const output of outputs) {
    if (output.amountSubunits <= 0) continue
    const keysetId = params.outputKeysetByCollection[output.collection]
    if (!keysetId) {
      return noop(params.strategy, 'missing-output-keyset', {
        feeSubunits,
        inputPayoff: payoffVector(market.outcomes, inputProofsByCollection),
      })
    }
    plannedOutputs.push({
      collection: output.collection,
      amountSubunits: output.amountSubunits,
      keysetId,
    })
  }

  const inputPayoff = payoffVector(market.outcomes, inputProofsByCollection)
  const outputPayoff = payoffVectorFromOutputAmounts(market.outcomes, outputs)
  const expectedOutputPayoff = subtractFee(inputPayoff, feeSubunits)
  assertPayoffConservation(market.outcomes, outputPayoff, expectedOutputPayoff)

  return {
    kind: 'plan',
    strategy: params.strategy,
    feeSubunits,
    collateralOutputSubunits: sumOutputAmount(outputs, COLLATERAL_COLLECTION),
    inputPayoff,
    outputPayoff,
    conditionId: params.conditionId,
    inputs: inputProofsByCollection,
    outputs: plannedOutputs,
  }
}

function decomposeResidual(
  outcomes: readonly string[],
  residual: Record<string, number>,
): OutputAmount[] | null {
  const target = outcomes.map((outcome) => residual[outcome] ?? 0)
  if (target.every((amount) => amount === 0)) return []

  const candidates = residualCandidates(outcomes)
  for (let size = 1; size <= outcomes.length; size += 1) {
    for (const subset of combinations(candidates, size)) {
      const solution = solveIndependentSubset(subset, target)
      if (!solution) continue
      return subset.map((candidate, index) => ({
        collection: candidate.collection,
        amountSubunits: solution[index],
      }))
    }
  }

  return null
}

function selectCollateralTopUp(
  fixedProofs: readonly Proof[],
  collateralProofs: readonly Proof[],
  inputFeePpkByKeyset: Record<string, number>,
): Proof[] | null {
  const maxFeeSubunits = computeConvertFeeSubunits(
    [...fixedProofs, ...collateralProofs],
    inputFeePpkByKeyset,
  )
  for (let target = 1; target <= maxFeeSubunits; target += 1) {
    const subset = findProofSubsetByAmount(collateralProofs, target)
    if (!subset) continue
    const feeSubunits = computeConvertFeeSubunits([...fixedProofs, ...subset], inputFeePpkByKeyset)
    if (feeSubunits === target) return subset
  }
  return null
}

function findProofSubsetByAmount(proofs: readonly Proof[], target: number): Proof[] | null {
  const byAmount = new Map<number, Proof[]>()
  byAmount.set(0, [])
  for (const proof of proofs) {
    const amount = amountToNumber(proof.amount)
    if (amount <= 0 || amount > target) continue
    for (const [sum, selected] of [...byAmount.entries()]) {
      const next = sum + amount
      if (next > target || byAmount.has(next)) continue
      const nextSelected = [...selected, proof]
      if (next === target) return nextSelected
      byAmount.set(next, nextSelected)
    }
  }
  return byAmount.get(target) ?? null
}

function residualCandidates(outcomes: readonly string[]): CandidateOutput[] {
  const singletons = outcomes.map((outcome, index) => ({
    collection: outcome,
    vector: outcomes.map((_, candidateIndex) => (candidateIndex === index ? 1 : 0)),
  }))
  const complements = outcomes.map((_, index) => ({
    collection: encodeMintOutcomeCollection(
      outcomes,
      outcomes.filter((_, candidateIndex) => candidateIndex !== index),
    ),
    vector: outcomes.map((_, candidateIndex) => (candidateIndex === index ? 0 : 1)),
  }))
  return [...singletons, ...complements]
}

function solveIndependentSubset(
  candidates: readonly CandidateOutput[],
  target: readonly number[],
): number[] | null {
  const matrix = target.map((_, rowIndex) =>
    candidates.map((candidate) => candidate.vector[rowIndex]),
  )
  const solution = solveFullColumnRank(matrix, target)
  if (!solution) return null
  if (solution.some((amount) => amount <= 0)) return null
  if (solution.some((amount) => !Number.isSafeInteger(amount))) return null
  return solution
}

function solveFullColumnRank(matrix: number[][], target: readonly number[]): number[] | null {
  const rowCount = matrix.length
  const columnCount = matrix[0]?.length ?? 0
  if (columnCount === 0) return target.every((amount) => amount === 0) ? [] : null
  if (columnCount > rowCount) return null

  const augmented = matrix.map((row, rowIndex) => [
    ...row.map((value) => Number(value)),
    target[rowIndex],
  ])
  const pivotRows: number[] = []
  let pivotColumn = 0

  for (let row = 0; row < rowCount && pivotColumn < columnCount; row += 1) {
    let pivot = row
    while (pivot < rowCount && Math.abs(augmented[pivot][pivotColumn] ?? 0) < 1e-9) {
      pivot += 1
    }
    if (pivot === rowCount) return null
    ;[augmented[row], augmented[pivot]] = [augmented[pivot], augmented[row]]

    const divisor = augmented[row][pivotColumn]
    for (let column = pivotColumn; column <= columnCount; column += 1) {
      augmented[row][column] /= divisor
    }
    for (let other = 0; other < rowCount; other += 1) {
      if (other === row) continue
      const factor = augmented[other][pivotColumn]
      if (Math.abs(factor) < 1e-9) continue
      for (let column = pivotColumn; column <= columnCount; column += 1) {
        augmented[other][column] -= factor * augmented[row][column]
      }
    }

    pivotRows.push(row)
    pivotColumn += 1
  }

  if (pivotRows.length !== columnCount) return null

  const solution = pivotRows.map((row) => {
    const rounded = Math.round(augmented[row][columnCount])
    return Math.abs(augmented[row][columnCount] - rounded) < 1e-9 ? rounded : Number.NaN
  })
  if (solution.some((amount) => !Number.isFinite(amount))) return null

  for (let row = 0; row < rowCount; row += 1) {
    const projected = solution.reduce(
      (sum, amount, column) => sum + amount * matrix[row][column],
      0,
    )
    if (projected !== target[row]) return null
  }

  return solution
}

function* combinations<T>(
  items: readonly T[],
  size: number,
  start = 0,
  prefix: T[] = [],
): Generator<T[]> {
  if (prefix.length === size) {
    yield [...prefix]
    return
  }
  for (let index = start; index <= items.length - (size - prefix.length); index += 1) {
    prefix.push(items[index])
    yield* combinations(items, size, index + 1, prefix)
    prefix.pop()
  }
}

function normalizeMarket(
  rawOutcomes: readonly string[],
  rawProofsByCollection: Record<string, Proof[]>,
): NormalizedMarket | null {
  const outcomes = [...rawOutcomes]
  if (outcomes.length < 2 || outcomes.length > 8) return null

  const outcomeSet = new Set(outcomes)
  const proofsByCollection: Record<string, Proof[]> = {}
  for (const [rawCollection, proofs] of Object.entries(rawProofsByCollection)) {
    const collection =
      rawCollection === COLLATERAL_COLLECTION
        ? COLLATERAL_COLLECTION
        : decodeMintOutcomeCollection(outcomes, rawCollection).join('|')
    if (!collection || proofs.length === 0) continue
    if (
      collection !== COLLATERAL_COLLECTION &&
      parseOutcomeSetId(collection).some((outcome) => !outcomeSet.has(outcome))
    ) {
      return null
    }
    proofsByCollection[collection] = [...(proofsByCollection[collection] ?? []), ...proofs]
  }

  return { outcomes, outcomeSet, proofsByCollection }
}

function hasOutcomeFloor(vector: Record<string, number>, feeSubunits: number): boolean {
  return Object.values(vector).every((amount) => amount >= feeSubunits)
}

function subtractFee(vector: Record<string, number>, feeSubunits: number): Record<string, number> {
  return Object.fromEntries(
    Object.entries(vector).map(([outcome, amount]) => [outcome, amount - feeSubunits]),
  )
}

function payoffVectorFromOutputAmounts(
  outcomes: readonly string[],
  outputs: readonly OutputAmount[],
): Record<string, number> {
  const proofsByCollection = Object.fromEntries(
    outputs.map((output) => [
      output.collection,
      [
        {
          id: '',
          amount: output.amountSubunits,
          secret: '',
          C: '',
        } as unknown as Proof,
      ],
    ]),
  )
  return payoffVector(outcomes, proofsByCollection)
}

function assertPayoffConservation(
  outcomes: readonly string[],
  actual: Record<string, number>,
  expected: Record<string, number>,
): void {
  for (const outcome of outcomes) {
    if (actual[outcome] !== expected[outcome]) {
      throw new Error(
        `CTF consolidation payoff mismatch for ${outcome}: output ${actual[outcome]}, expected ${expected[outcome]}`,
      )
    }
  }
}

function validateOutputMessages(
  output: OutputAmount,
  keysetId: string,
  messages: readonly SerializedBlindedMessage[],
): void {
  if (messages.length === 0) {
    throw new Error(`No blinded outputs generated for collection ${output.collection}`)
  }
  const amount = messages.reduce((sum, message) => sum + amountToNumber(message.amount), 0)
  if (amount !== output.amountSubunits) {
    throw new Error(
      `Blinded outputs for ${output.collection} total ${amount}, expected ${output.amountSubunits}`,
    )
  }
  if (messages.some((message) => message.id !== keysetId)) {
    throw new Error(`Blinded outputs for ${output.collection} must use keyset ${keysetId}`)
  }
}

function flattenProofs(proofsByCollection: Record<string, readonly Proof[]>): Proof[] {
  return Object.values(proofsByCollection).flatMap((proofs) => [...proofs])
}

function sumProofs(proofs: readonly Proof[]): number {
  return proofs.reduce((sum, proof) => sum + amountToNumber(proof.amount), 0)
}

function sumOutputAmount(outputs: readonly OutputAmount[], collection: string): number {
  return outputs
    .filter((output) => output.collection === collection)
    .reduce((sum, output) => sum + output.amountSubunits, 0)
}

function noop(
  strategy: CtfConsolidationStrategy,
  reason: CtfConsolidationNoopReason,
  extra?: Pick<CtfConsolidationNoop, 'feeSubunits' | 'inputPayoff'>,
): CtfConsolidationNoop {
  return { kind: 'noop', strategy, reason, ...extra }
}
