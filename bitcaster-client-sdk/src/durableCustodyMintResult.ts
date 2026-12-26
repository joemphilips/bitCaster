import { requireValidCashuProofs, requireSupportedCashuKeysetId } from './cashuProofAdmission.ts'
import { proofOperationAuthorityDigest } from './ctfProofOperationAuthority.ts'
import { requireCtfVerifiedLosingAuthority } from './conditionOracleEvidence.ts'
import { Keyset, type Proof } from '@cashu/cashu-ts'
import {
  assertDurableCustodyArtifactMatchesReference,
  assertDurableCustodyImmutableAuthorityMatches,
  canonicalDurableCustodyKeysetIdentity,
  deriveDurableCustodyProofId,
  createDurableProofOperationFacts,
  prepareDurableCustodyExactArtifact,
  readPreparedDurableCustodyArtifactBytes,
  DURABLE_CUSTODY_ARTIFACT_BYTES_MAX,
  type DurableCustodyExactArtifact,
  type DurableCustodyAuthenticatedTerminalMintRejectionAuthority,
  type DurableCustodyOwnerAuthorization,
  type DurableCustodyRecord,
  type DurableCustodyTransaction,
  type DurableProofOperationFacts,
} from './durableCustody.ts'
import {
  ORACLE_NOT_ATTESTED_OUTCOME_CODE,
  readAuthenticatedCtfRedeemTerminalEvidence,
  type AuthenticatedCtfRedeemTerminalEvidence,
} from './ctfRedeem.ts'
import {
  createDurableCustodyProofMaterialRecord,
  deserializeDurableCustodyProofArtifact,
  serializeDurableCustodyProofArtifact,
  type DurableCustodyProofMaterialRecord,
} from './durableCustodyProofMaterial.ts'
import {
  decodeDurableCustodyProofOperationInput,
  durableCustodyProofOperationStage,
  isOutputOnlyWalletOperation,
  type DurableCustodyProofOperationInput,
} from './durableCustodyProofOperation.ts'
import { amountToNumber, computeInputFeeSubunitsForProofs, sumProofs } from './proofSelection.ts'
import {
  assertDurableWalletProofResultMatchesPlan,
  requireDurableWalletProofTransition,
} from './durableWalletProofTransition.ts'

export interface DurableCustodyMintKeysetAuthority {
  readonly canonicalMintUrl: string
  readonly id: string
  readonly unit: string
  readonly keys: Readonly<Record<string, string>>
  readonly inputFeePpk: number
  readonly finalExpiry: number | null
  readonly identity:
    | { readonly kind: 'regular' }
    | {
        readonly kind: 'conditional'
        readonly conditionId: string
        readonly outcomeCollection: string
        readonly outcomeCollectionId: string
      }
}

export interface DurableCustodyMintOperationAuthority {
  readonly schemaVersion: 1
  readonly operation: DurableCustodyProofOperationInput
  readonly keysets: readonly DurableCustodyMintKeysetAuthority[]
  readonly transportRequest: {
    readonly encoding: 'canonical-json'
    readonly fingerprint: string
    readonly byteLength: number
  }
  readonly applicationAuthority: unknown | null
}

export interface DurableCustodyVerifiedMintProof {
  readonly group: string
  readonly proof: Proof
  readonly material: DurableCustodyProofMaterialRecord
  readonly keysetFingerprint: string
  readonly dleqState: 'not-present' | 'verified'
}

/**
 * A paid melt returned less change than its approved debit leaves. Only an
 * overcharging mint causes this. The verifier refuses the result, so the
 * melt stays unsettled, its inputs stay reserved, and its record keeps the
 * evidence: the inputs, the approval and the blank outputs. Recovery reads the
 * paid quote and its change from the mint again. Amounts are in the unit of
 * the melt.
 */
export class DurableCustodyMeltUnderpaymentError extends Error {
  readonly inputAmount: number
  /** The quote amount, the fee reserve and the input fee. */
  readonly approvedDebit: number
  readonly returnedChange: number

  constructor(inputAmount: number, approvedDebit: number, returnedChange: number) {
    super(
      `custody melt change ${returnedChange} is less than the ${inputAmount - approvedDebit} that the approved debit leaves`,
    )
    this.name = 'DurableCustodyMeltUnderpaymentError'
    this.inputAmount = inputAmount
    this.approvedDebit = approvedDebit
    this.returnedChange = returnedChange
  }
}

const verifiedMintResultBrand: unique symbol = Symbol('verified custody mint result')
const authenticatedTerminalMintRejectionBrand: unique symbol = Symbol(
  'authenticated terminal custody mint rejection',
)

export interface DurableCustodyVerifiedMintResult {
  readonly [verifiedMintResultBrand]: true
  readonly exactResult: DurableCustodyExactArtifact
  readonly resultFingerprint: string
  readonly selectedSuccessorProofIds: readonly string[]
  readonly proofs: readonly DurableCustodyVerifiedMintProof[]
}

export interface DurableCustodyPreparedAuthenticatedTerminalMintRejection {
  readonly [authenticatedTerminalMintRejectionBrand]: true
  readonly authority: DurableCustodyAuthenticatedTerminalMintRejectionAuthority
  readonly exactRejection: DurableCustodyExactArtifact
  readonly rejectionFingerprint: string
  readonly code: typeof ORACLE_NOT_ATTESTED_OUTCOME_CODE
}

export function prepareDurableCustodyMintOperationAuthority(input: {
  readonly operation: DurableCustodyProofOperationInput
  readonly keysets: readonly DurableCustodyMintKeysetAuthority[]
  readonly exactTransportRequest?: DurableCustodyExactArtifact
  readonly applicationAuthority?: unknown
}): {
  readonly authority: DurableCustodyMintOperationAuthority
  readonly exactAuthority: DurableCustodyExactArtifact
  readonly exactRequest: DurableCustodyExactArtifact
  readonly exactOutput: DurableCustodyExactArtifact
  readonly facts: DurableProofOperationFacts
} {
  const operation = canonicalMintOperation(decodeDurableCustodyProofOperationInput(input.operation))
  const exactRequest = input.exactTransportRequest ?? prepareDurableCustodyExactArtifact(operation)
  const authority = decodeDurableCustodyMintOperationAuthority({
    schemaVersion: 1,
    operation,
    keysets: input.keysets,
    transportRequest: {
      encoding: exactRequest.encoding,
      fingerprint: exactRequest.fingerprint,
      byteLength: readPreparedDurableCustodyArtifactBytes(exactRequest).length,
    },
    applicationAuthority: input.applicationAuthority ?? null,
  })
  return {
    authority,
    exactAuthority: prepareDurableCustodyExactArtifact(authority),
    exactRequest,
    exactOutput: prepareDurableCustodyExactArtifact(authority.operation.outputs),
    facts: factsForAuthority(authority),
  }
}

export function prepareDurableCustodyVerifiedMintResult(input: {
  readonly record: DurableCustodyRecord
  readonly exactAuthority: DurableCustodyExactArtifact
  readonly result: Readonly<Record<string, readonly Proof[]>>
}): DurableCustodyVerifiedMintResult {
  return verifiedMintResult(input, false)
}

function verifiedMintResult(
  input: {
    readonly record: DurableCustodyRecord
    readonly exactAuthority: DurableCustodyExactArtifact
    readonly result: Readonly<Record<string, readonly Proof[]>>
  },
  staged: boolean,
): DurableCustodyVerifiedMintResult {
  const authority = assertDurableCustodyMintOperationAuthority(input.record, input.exactAuthority)
  const proofs = verifyAndMapMintProofs(input.record, authority, input.result, staged)
  const exactResult = prepareDurableCustodyExactArtifact(canonicalResult(input.result))
  return {
    [verifiedMintResultBrand]: true,
    exactResult,
    resultFingerprint: exactResult.fingerprint,
    selectedSuccessorProofIds: proofs.map(({ material }) => material.proofId),
    proofs,
  }
}

/**
 * Prepare exact terminal authority from an authenticated mint response.
 * Transport errors and every code except the CTF losing-leg code remain
 * uncertain and must not pass through this boundary.
 */
export function prepareDurableCustodyAuthenticatedTerminalMintRejection(input: {
  readonly record: DurableCustodyRecord
  readonly exactAuthority: DurableCustodyExactArtifact
  readonly evidence: AuthenticatedCtfRedeemTerminalEvidence
}): DurableCustodyPreparedAuthenticatedTerminalMintRejection {
  const mintAuthority = assertDurableCustodyMintOperationAuthority(
    input.record,
    input.exactAuthority,
  )
  const operation = mintAuthority.operation
  if (operation.kind !== 'ctf-redeem' || input.record.operation.semanticKind !== 'ctf-redeem') {
    throw new Error('custody terminal mint rejection is only valid for CTF redeem')
  }
  const evidence = readAuthenticatedCtfRedeemTerminalEvidence(input.evidence)
  if (
    evidence.operationId !== operation.operationId ||
    evidence.normalizedMint !== input.record.operation.custodyContext.normalizedMint
  ) {
    throw new Error('custody terminal mint rejection transport authority is foreign')
  }
  if (evidence.losingAuthority === undefined)
    throw new Error('CTF refusal has no verified losing authority')
  const losingAuthority = assertDurableCustodyVerifiedLosingAuthority(
    input.record,
    input.exactAuthority,
    evidence.losingAuthority,
  )
  const authority: DurableCustodyAuthenticatedTerminalMintRejectionAuthority = {
    schemaVersion: 1,
    kind: 'authenticated-terminal-mint-rejection',
    operationId: input.record.operation.operationId,
    semanticKind: 'ctf-redeem',
    normalizedMint: input.record.operation.custodyContext.normalizedMint,
    requestFingerprint: input.record.operation.exactRequest.requestFingerprint,
    code: ORACLE_NOT_ATTESTED_OUTCOME_CODE,
    transportProvenance: evidence.transportProvenance,
    transportOperationId: evidence.operationId,
    rejectionBody: evidence.rejectionBody,
    predecessorDisposition: 'retain',
    selectedSuccessorProofIds: [],
    losingAuthority,
  }
  const exactRejection = prepareDurableCustodyExactArtifact(authority)
  return {
    [authenticatedTerminalMintRejectionBrand]: true,
    authority,
    exactRejection,
    rejectionFingerprint: exactRejection.fingerprint,
    code: ORACLE_NOT_ATTESTED_OUTCOME_CODE,
  }
}

export function reconcileDurableCustodyAuthenticatedTerminalMintRejection(input: {
  readonly transaction: DurableCustodyTransaction
  readonly record: DurableCustodyRecord
  readonly prepared: DurableCustodyPreparedAuthenticatedTerminalMintRejection
  readonly authorization: DurableCustodyOwnerAuthorization
}): void {
  assertPreparedTerminalMintRejection(input.prepared)
  const operationId = input.record.operation.operationId
  if (input.prepared.authority.operationId !== operationId) {
    throw new Error('custody terminal mint rejection operation is foreign')
  }
  const current = input.transaction.getOperation(operationId)
  if (current === null) throw new Error('custody terminal mint rejection operation is absent')
  assertDurableCustodyImmutableAuthorityMatches(current, input.record)
  const existing = current.operation.terminalMintRejection
  if (existing !== null) {
    if (
      existing.code !== input.prepared.code ||
      existing.rejectionFingerprint !== input.prepared.rejectionFingerprint ||
      existing.selectedSuccessorProofIds.length !== 0
    ) {
      throw new Error('custody terminal mint rejection retry conflicts with persisted authority')
    }
    assertDurableCustodyArtifactMatchesReference(
      existing.exactRejection,
      input.prepared.exactRejection,
    )
    return
  }
  if (current.revision !== input.record.revision) {
    throw new Error('custody terminal mint rejection operation revision is stale')
  }
  const reconcile = input.transaction.reconcileAuthenticatedTerminalMintRejection
  if (reconcile === undefined) {
    throw new Error('custody adapter does not support terminal mint rejection')
  }
  reconcile({
    operationId,
    expectedRevision: current.revision,
    authorization: input.authorization,
    rejectionHandle: `mint-terminal-rejection:${input.prepared.rejectionFingerprint}`,
    rejectionFingerprint: input.prepared.rejectionFingerprint,
    exactRejection: input.prepared.exactRejection,
    code: input.prepared.code,
    predecessorDisposition: 'retain',
  })
}

export function readDurableCustodyAuthenticatedTerminalMintRejection(input: {
  readonly record: DurableCustodyRecord
  readonly exactRejection: DurableCustodyExactArtifact
}): DurableCustodyAuthenticatedTerminalMintRejectionAuthority {
  const persisted = input.record.operation.terminalMintRejection
  if (persisted === null) throw new Error('custody terminal mint rejection authority is absent')
  assertDurableCustodyArtifactMatchesReference(persisted.exactRejection, input.exactRejection)
  const authority = decodeAuthenticatedTerminalMintRejection(input.exactRejection.artifact)
  if (
    authority.operationId !== input.record.operation.operationId ||
    authority.transportOperationId !== input.record.operation.retainedOperationKey ||
    authority.normalizedMint !== input.record.operation.custodyContext.normalizedMint ||
    authority.requestFingerprint !== input.record.operation.exactRequest.requestFingerprint ||
    authority.code !== persisted.code
  ) {
    throw new Error('custody terminal mint rejection authority is foreign')
  }
  return authority
}

export function readDurableCustodyVerifiedLosingMintRejection(input: {
  readonly record: DurableCustodyRecord
  readonly exactAuthority: DurableCustodyExactArtifact
  readonly exactRejection: DurableCustodyExactArtifact
}): DurableCustodyAuthenticatedTerminalMintRejectionAuthority & {
  losingAuthority: import('./conditionOracleEvidence.ts').CtfVerifiedLosingAuthority
} {
  const authority = readDurableCustodyAuthenticatedTerminalMintRejection(input)
  if (authority.losingAuthority === undefined)
    throw new Error('CTF refusal has no verified losing authority')
  const losingAuthority = assertDurableCustodyVerifiedLosingAuthority(
    input.record,
    input.exactAuthority,
    authority.losingAuthority,
  )
  const inputIds = losingAuthority.inputs
    .map((proof) =>
      deriveDurableCustodyProofId({
        scopeId: input.record.scope.scopeId,
        normalizedMint: losingAuthority.normalizedMint,
        unit: losingAuthority.resolution.registered.unit,
        keysetId: proof.id as string,
        secret: proof.secret as string,
      }),
    )
    .sort()
  if (
    JSON.stringify(inputIds) !==
      JSON.stringify([...input.record.operation.exactRequest.inputProofIds].sort()) ||
    losingAuthority.resolution.registered.unit !== input.record.operation.custodyContext.unit ||
    losingAuthority.operationId !== authority.transportOperationId ||
    losingAuthority.normalizedMint !== authority.normalizedMint
  )
    throw new Error('verified losing rejection binding is foreign')
  return { ...authority, losingAuthority }
}

export function assertDurableCustodyVerifiedLosingAuthority(
  record: DurableCustodyRecord,
  exactAuthority: DurableCustodyExactArtifact,
  losing: import('./conditionOracleEvidence.ts').CtfVerifiedLosingAuthority,
): import('./conditionOracleEvidence.ts').CtfVerifiedLosingAuthority {
  const mintAuthority = assertDurableCustodyMintOperationAuthority(record, exactAuthority)
  const operation = mintAuthority.operation
  if (operation.kind !== 'ctf-redeem')
    throw new Error('verified losing authority requires CTF redeem')
  const bound = requireCtfVerifiedLosingAuthority(losing, {
    operationId: operation.operationId,
    mintUrl: operation.mintUrl,
    conditionId: operation.metadata?.conditionId as string,
    outcomeCollection: (operation.metadata?.outcomeCollection ??
      operation.metadata?.outcomeSetId ??
      operation.metadata?.outcome) as string,
    inputs: operation.inputs as Proof[],
    inputKeysets: mintAuthority.keysets.filter((keyset) =>
      operation.inputs.some((proof) => proof.id === keyset.id),
    ),
  })
  if (
    operation.metadata?.oracleResolutionContext === undefined ||
    proofOperationAuthorityDigest(bound.resolution) !==
      proofOperationAuthorityDigest(operation.metadata.oracleResolutionContext) ||
    bound.resolution.registered.unit !== record.operation.custodyContext.unit
  )
    throw new Error('verified losing resolution differs from frozen intended registration')
  return bound
}

export function assertDurableCustodyMintOperationAuthority(
  record: DurableCustodyRecord,
  exactAuthority: DurableCustodyExactArtifact,
): DurableCustodyMintOperationAuthority {
  assertDurableCustodyArtifactMatchesReference(
    record.operation.privateMaterial.exactPrivateMaterial,
    exactAuthority,
  )
  const authority = decodeDurableCustodyMintOperationAuthority(exactAuthority.artifact)
  assertMintOperationRecord(record, authority)
  return authority
}

export function stageDurableCustodyPreparedMintResult(input: {
  readonly transaction: DurableCustodyTransaction
  readonly record: DurableCustodyRecord
  readonly prepared: DurableCustodyVerifiedMintResult
  readonly authorization: DurableCustodyOwnerAuthorization
}): void {
  if (
    input.prepared[verifiedMintResultBrand] !== true ||
    input.prepared.exactResult.fingerprint !== input.prepared.resultFingerprint ||
    input.prepared.selectedSuccessorProofIds.length !== input.prepared.proofs.length
  ) {
    throw new Error('custody mint prepared result is inconsistent')
  }
  input.transaction.stageVerifiedResult({
    operationId: input.record.operation.operationId,
    expectedRevision: input.record.revision,
    authorization: input.authorization,
    outputPlanFingerprint: input.record.operation.outputPlan.outputPlanFingerprint,
    resultHandle: `mint-result:${input.prepared.resultFingerprint}`,
    resultFingerprint: input.prepared.resultFingerprint,
    exactResult: input.prepared.exactResult,
    selectedSuccessorProofIds: input.prepared.selectedSuccessorProofIds,
  })
}

export function readDurableCustodyVerifiedMintResult(input: {
  readonly record: DurableCustodyRecord
  readonly exactAuthority: DurableCustodyExactArtifact
  readonly exactResult: DurableCustodyExactArtifact
}): DurableCustodyVerifiedMintResult {
  const reference = input.record.operation.result.exactResult
  if (reference === null) throw new Error('custody mint result authority is absent')
  assertDurableCustodyArtifactMatchesReference(reference, input.exactResult)
  const result = decodeResult(input.exactResult.artifact)
  const prepared = verifiedMintResult(
    { record: input.record, exactAuthority: input.exactAuthority, result },
    true,
  )
  const selected = input.record.operation.proofStorage.lineage.selectedSuccessorProofIds
  if (
    input.record.operation.result.resultFingerprint !== prepared.resultFingerprint ||
    selected === null ||
    JSON.stringify(selected) !== JSON.stringify(prepared.selectedSuccessorProofIds)
  ) {
    throw new Error('custody mint staged result authority is foreign')
  }
  return prepared
}

export function decodeDurableCustodyMintOperationAuthority(
  value: unknown,
): DurableCustodyMintOperationAuthority {
  if (!isRecord(value) || value.schemaVersion !== 1 || !Array.isArray(value.keysets)) {
    throw new Error('custody mint operation authority is invalid')
  }
  exactKeys(value, [
    'schemaVersion',
    'operation',
    'keysets',
    'transportRequest',
    'applicationAuthority',
  ])
  const operation = canonicalMintOperation(decodeDurableCustodyProofOperationInput(value.operation))
  assertSupportedOperation(operation)
  const keysets = value.keysets.map(decodeKeyset)
  assertExactKeysetAuthority(operation, keysets)
  const transportRequest = decodeTransportRequestAuthority(value.transportRequest)
  if (value.applicationAuthority === undefined) {
    throw new Error('custody mint application authority is invalid')
  }
  return {
    schemaVersion: 1,
    operation,
    keysets,
    transportRequest,
    applicationAuthority: structuredClone(value.applicationAuthority),
  }
}

function verifyAndMapMintProofs(
  record: DurableCustodyRecord,
  authority: DurableCustodyMintOperationAuthority,
  result: Readonly<Record<string, readonly Proof[]>>,
  staged: boolean,
): DurableCustodyVerifiedMintProof[] {
  assertExactGroups(authority.operation.outputs, result)
  const walletMeltTransition =
    authority.operation.kind === 'wallet-melt'
      ? requireDurableWalletProofTransition(
          authority.operation.metadata ?? {},
          Object.keys(authority.operation.outputs),
        )
      : null
  if (walletMeltTransition !== null) {
    assertDurableWalletProofResultMatchesPlan(
      walletMeltTransition,
      authority.operation.outputs,
      result,
      { allowDynamicAmounts: true },
    )
  }
  const keysets = new Map(authority.keysets.map((keyset) => [keyset.id, keyset]))
  const mapped = Object.entries(authority.operation.outputs).flatMap(([group, outputs]) => {
    const proofs = result[group]!
    if (walletMeltTransition === null && proofs.length !== outputs.length) {
      throw new Error('custody mint proof count is invalid')
    }
    if (walletMeltTransition !== null && proofs.length > outputs.length) {
      throw new Error('custody wallet melt proof count exceeds its output plan')
    }
    return proofs.map((proof, index) =>
      mapMintProof(record, authority, group, outputs[index]!, proof, keysets),
    )
  })
  requireValidCashuProofs(
    mapped.map(({ proof }) => proof),
    (id) => keysets.get(id)!,
  )
  const change = mapped.map(({ proof }) => proof)
  // A staged result passed the change rule of the version that staged it.
  // Earlier versions refused only empty change, so a staged result keeps that
  // rule, and its recovery can finish.
  if (walletMeltTransition !== null && (!staged || change.length === 0)) {
    assertMeltChangeCoversApprovedDebit(record, authority, change, staged)
  }
  const byId = new Map(mapped.map((proof) => [proof.material.proofId, proof]))
  if (byId.size !== mapped.length) throw new Error('custody mint result proof set is duplicated')
  const selectedProofs =
    authority.operation.kind === 'wallet-melt'
      ? mapped
      : record.operation.proofStorage.lineage.successorProofIds.map((proofId) => {
          const proof = byId.get(proofId)
          if (proof === undefined) throw new Error('custody mint result proof set is incomplete')
          return proof
        })
  return selectedProofs
}

/**
 * The approved debit is the quote amount, the fee reserve and the input fee.
 * Verified change for planned blank outputs must return the rest of the input
 * value. A new melt with no planned blank outputs gets the same check. A melt
 * saved before its approval was recorded keeps the earlier rule: it refuses
 * only empty change. A staged melt with no planned blank outputs keeps the
 * earlier exemption.
 */
function assertMeltChangeCoversApprovedDebit(
  record: DurableCustodyRecord,
  authority: DurableCustodyMintOperationAuthority,
  change: readonly Proof[],
  staged: boolean,
): void {
  const { hasOutputs } = record.operation.verification
  const approval = authority.applicationAuthority
  if (!isRecord(approval)) {
    if (hasOutputs && change.length === 0) throw new Error('custody melt fee reserve is missing')
    return
  }
  if (staged && !hasOutputs) return
  const { inputs } = authority.operation
  const fees = Object.fromEntries(authority.keysets.map(({ id, inputFeePpk }) => [id, inputFeePpk]))
  const approvedDebit =
    safeInteger(approval.quoteAmountMsat, 'melt amount') +
    safeInteger(approval.feeReserveMsat, 'melt fee reserve') +
    computeInputFeeSubunitsForProofs(inputs, fees)
  const inputAmount = sumProofs(inputs)
  const returnedChange = sumProofs(change)
  if (returnedChange < inputAmount - approvedDebit) {
    throw new DurableCustodyMeltUnderpaymentError(inputAmount, approvedDebit, returnedChange)
  }
}

function mapMintProof(
  record: DurableCustodyRecord,
  authority: DurableCustodyMintOperationAuthority,
  group: string,
  output: DurableCustodyProofOperationInput['outputs'][string][number],
  proofValue: Proof,
  keysets: ReadonlyMap<string, DurableCustodyMintKeysetAuthority>,
): DurableCustodyVerifiedMintProof {
  const proof = deserializeDurableCustodyProofArtifact(
    serializeDurableCustodyProofArtifact(proofValue),
  )
  assertExactMintOutputProof(output, proof, authority.operation.kind === 'wallet-melt')
  const material = createDurableCustodyProofMaterialRecord({
    scopeId: record.scope.scopeId,
    normalizedMint: authority.operation.mintUrl,
    unit: operationUnit(authority.operation),
    proof: {
      id: proof.id,
      amount: proof.amount,
      secret: proof.secret,
      C: proof.C,
      dleq: proof.dleq ?? null,
      p2pkE: proof.p2pk_e ?? null,
      witness: proof.witness ?? null,
    },
  })
  const keyset = keysets.get(proof.id)
  const binding = record.operation.verification.keysetBindings.find(
    ({ keysetId }) => canonicalDurableCustodyKeysetIdentity(keysetId) === material.keysetId,
  )
  if (keyset === undefined || binding === undefined || binding.curve !== material.curve) {
    throw new Error('custody mint result keyset authority is absent')
  }
  return {
    group,
    proof,
    material,
    keysetFingerprint: binding.keysetFingerprint,
    dleqState: material.dleqPresence === 'present' ? 'verified' : 'not-present',
  }
}

function factsForAuthority(
  authority: DurableCustodyMintOperationAuthority,
): DurableProofOperationFacts {
  const operation = authority.operation
  const inputIds = new Set(operation.inputs.map(({ id }) => id!))
  const outputIds = new Set(
    Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  )
  return createDurableProofOperationFacts({
    unit: operationUnit(operation),
    binding: {
      kind: 'wallet',
      activityId: operation.operationId,
      stage: durableCustodyProofOperationStage(operation.kind),
    },
    horizon: { notBeforeMs: null, notAfterMs: null, safetyMarginMs: 0 },
    hasOutputs: outputIds.size > 0,
    inputKeysetRequirement: isOutputOnlyWalletOperation(operation.kind) ? 'none' : 'required',
    keysets: authority.keysets.map((keyset) => {
      requireSupportedCashuKeysetId(keyset.id)
      return {
        keysetId: keyset.id,
        unit: keyset.unit,
        curve: 'secp256k1',
        publicKeys: keyset.keys,
        keysetExpiryMs: expiryMilliseconds(keyset.finalExpiry),
        requireDleq: true,
        usedByInputs: inputIds.has(keyset.id),
        usedByOutputs: outputIds.has(keyset.id),
      }
    }),
  })
}

function decodeKeyset(value: unknown): DurableCustodyMintKeysetAuthority {
  if (!isRecord(value) || !isRecord(value.keys)) throw new Error('custody mint keyset is invalid')
  exactKeys(value, [
    'canonicalMintUrl',
    'id',
    'unit',
    'keys',
    'inputFeePpk',
    'finalExpiry',
    'identity',
  ])
  const identity = decodeKeysetIdentity(value.identity)
  const keyset = {
    canonicalMintUrl: text(value.canonicalMintUrl, 'mint URL'),
    id: text(value.id, 'keyset id'),
    unit: text(value.unit, 'keyset unit'),
    keys: Object.fromEntries(
      Object.entries(value.keys).map(([amount, key]) => [amount, text(key, 'mint key')]),
    ),
    inputFeePpk: safeInteger(value.inputFeePpk, 'input fee'),
    finalExpiry: value.finalExpiry === null ? null : safeInteger(value.finalExpiry, 'final expiry'),
    identity,
  }
  const mintKeys = {
    id: keyset.id,
    unit: keyset.unit,
    keys: keyset.keys,
    input_fee_ppk: keyset.inputFeePpk,
    ...(keyset.finalExpiry === null ? {} : { final_expiry: keyset.finalExpiry }),
  }
  const verified =
    identity.kind === 'regular'
      ? Keyset.verifyKeysetId(mintKeys)
      : Keyset.verifyConditionalKeysetId(mintKeys, {
          conditionId: identity.conditionId,
          outcomeCollection: identity.outcomeCollection,
          outcomeCollectionId: identity.outcomeCollectionId,
        })
  if (!verified) throw new Error('custody mint keyset identity is invalid')
  return keyset
}

function decodeKeysetIdentity(value: unknown): DurableCustodyMintKeysetAuthority['identity'] {
  if (!isRecord(value)) throw new Error('custody mint keyset identity is invalid')
  if (value.kind === 'regular') {
    exactKeys(value, ['kind'])
    return { kind: 'regular' }
  }
  if (value.kind !== 'conditional') {
    throw new Error('custody mint keyset identity is invalid')
  }
  exactKeys(value, ['kind', 'conditionId', 'outcomeCollection', 'outcomeCollectionId'])
  return {
    kind: 'conditional',
    conditionId: text(value.conditionId, 'condition id'),
    outcomeCollection: text(value.outcomeCollection, 'outcome collection'),
    outcomeCollectionId: text(value.outcomeCollectionId, 'outcome collection id'),
  }
}

function assertExactKeysetAuthority(
  operation: DurableCustodyProofOperationInput,
  keysets: readonly DurableCustodyMintKeysetAuthority[],
): void {
  const used = new Set([
    ...operation.inputs.map(({ id }) => id!),
    ...Object.values(operation.outputs).flatMap((outputs) =>
      outputs.map(({ blindedMessage }) => blindedMessage.id),
    ),
  ])
  const byId = new Map(keysets.map((keyset) => [keyset.id, keyset]))
  if (used.size !== keysets.length || byId.size !== keysets.length) {
    throw new Error('custody mint keyset authority is incomplete')
  }
  for (const id of used) {
    const keyset = byId.get(id)
    if (keyset === undefined || keyset.canonicalMintUrl !== operation.mintUrl) {
      throw new Error('custody mint keyset authority is foreign')
    }
  }
}

function assertMintOperationRecord(
  record: DurableCustodyRecord,
  authority: DurableCustodyMintOperationAuthority,
): void {
  const facts = factsForAuthority(authority)
  const expectedOutput = prepareDurableCustodyExactArtifact(authority.operation.outputs)
  const { outputPlanFingerprint: _, ...verification } = record.operation.verification
  if (
    record.operation.retainedOperationKey !== authority.operation.operationId ||
    JSON.stringify(record.operation.binding) !== JSON.stringify(facts.binding) ||
    record.operation.exactRequest.body.encoding !== authority.transportRequest.encoding ||
    record.operation.exactRequest.body.fingerprint !== authority.transportRequest.fingerprint ||
    record.operation.exactRequest.body.byteLength !== authority.transportRequest.byteLength ||
    record.operation.outputPlan.exactOutput.fingerprint !== expectedOutput.fingerprint ||
    JSON.stringify(verification) !== JSON.stringify(facts.verification)
  ) {
    throw new Error('custody mint operation record authority is foreign')
  }
}

function decodeTransportRequestAuthority(
  value: unknown,
): DurableCustodyMintOperationAuthority['transportRequest'] {
  if (!isRecord(value)) throw new Error('custody mint transport request authority is invalid')
  exactKeys(value, ['encoding', 'fingerprint', 'byteLength'])
  if (
    value.encoding !== 'canonical-json' ||
    typeof value.fingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.fingerprint) ||
    !Number.isSafeInteger(value.byteLength) ||
    (value.byteLength as number) < 1 ||
    (value.byteLength as number) > DURABLE_CUSTODY_ARTIFACT_BYTES_MAX
  ) {
    throw new Error('custody mint transport request authority is invalid')
  }
  return {
    encoding: 'canonical-json',
    fingerprint: value.fingerprint,
    byteLength: value.byteLength as number,
  }
}

function assertPreparedTerminalMintRejection(
  prepared: DurableCustodyPreparedAuthenticatedTerminalMintRejection,
): void {
  if (
    prepared[authenticatedTerminalMintRejectionBrand] !== true ||
    prepared.code !== ORACLE_NOT_ATTESTED_OUTCOME_CODE ||
    prepared.exactRejection.fingerprint !== prepared.rejectionFingerprint
  ) {
    throw new Error('custody prepared terminal mint rejection is inconsistent')
  }
  const authority = decodeAuthenticatedTerminalMintRejection(prepared.exactRejection.artifact)
  if (authority.losingAuthority === undefined)
    throw new Error('CTF refusal has no verified losing authority')
  requireCtfVerifiedLosingAuthority(authority.losingAuthority)
  if (JSON.stringify(authority) !== JSON.stringify(prepared.authority)) {
    throw new Error('custody prepared terminal mint rejection authority is foreign')
  }
}

function decodeAuthenticatedTerminalMintRejection(
  value: unknown,
): DurableCustodyAuthenticatedTerminalMintRejectionAuthority {
  if (!isRecord(value)) throw new Error('custody terminal mint rejection is invalid')
  exactKeys(value, [
    'schemaVersion',
    'kind',
    'operationId',
    'semanticKind',
    'normalizedMint',
    'requestFingerprint',
    'code',
    'transportProvenance',
    'transportOperationId',
    'rejectionBody',
    'predecessorDisposition',
    'selectedSuccessorProofIds',
    ...(value.losingAuthority === undefined ? [] : ['losingAuthority']),
  ])
  if (
    value.schemaVersion !== 1 ||
    value.kind !== 'authenticated-terminal-mint-rejection' ||
    value.semanticKind !== 'ctf-redeem' ||
    value.code !== ORACLE_NOT_ATTESTED_OUTCOME_CODE ||
    value.transportProvenance !== 'authenticated-mint-transport' ||
    typeof value.transportOperationId !== 'string' ||
    value.transportOperationId.length === 0 ||
    !isRecord(value.rejectionBody) ||
    value.rejectionBody.code !== ORACLE_NOT_ATTESTED_OUTCOME_CODE ||
    Object.keys(value.rejectionBody).length !== 1 ||
    value.predecessorDisposition !== 'retain' ||
    typeof value.operationId !== 'string' ||
    value.operationId.length === 0 ||
    typeof value.normalizedMint !== 'string' ||
    value.normalizedMint.length === 0 ||
    typeof value.requestFingerprint !== 'string' ||
    !/^[0-9a-f]{64}$/.test(value.requestFingerprint) ||
    !Array.isArray(value.selectedSuccessorProofIds) ||
    value.selectedSuccessorProofIds.length !== 0
  ) {
    throw new Error('custody terminal mint rejection is invalid')
  }
  return structuredClone(
    value,
  ) as unknown as DurableCustodyAuthenticatedTerminalMintRejectionAuthority
}

function canonicalResult(result: Readonly<Record<string, readonly Proof[]>>) {
  return Object.fromEntries(
    Object.entries(result).map(([group, proofs]) => [
      group,
      proofs.map(serializeDurableCustodyProofArtifact),
    ]),
  )
}

function decodeResult(value: unknown): Record<string, Proof[]> {
  if (!isRecord(value)) throw new Error('custody mint result is invalid')
  return Object.fromEntries(
    Object.entries(value).map(([group, proofs]) => {
      if (!Array.isArray(proofs)) throw new Error('custody mint result group is invalid')
      return [group, proofs.map(deserializeDurableCustodyProofArtifact)]
    }),
  )
}

function assertExactGroups(
  expected: Readonly<Record<string, readonly unknown[]>>,
  actual: Readonly<Record<string, readonly unknown[]>>,
): void {
  if (JSON.stringify(Object.keys(expected).sort()) !== JSON.stringify(Object.keys(actual).sort())) {
    throw new Error('custody mint result groups are foreign')
  }
}

function assertSupportedOperation(operation: DurableCustodyProofOperationInput): void {
  if (
    (operation.kind !== 'wallet-send' &&
      !isOutputOnlyWalletOperation(operation.kind) &&
      operation.kind !== 'wallet-melt' &&
      operation.kind !== 'wallet-receive' &&
      operation.kind !== 'conditional-keyset-swap' &&
      operation.kind !== 'ctf-split' &&
      operation.kind !== 'ctf-range-regular-source' &&
      operation.kind !== 'ctf-range-conditional-source' &&
      operation.kind !== 'ctf-range-collateral-convert' &&
      operation.kind !== 'ctf-consolidation' &&
      operation.kind !== 'proof-consolidation' &&
      operation.kind !== 'ctf-redeem' &&
      operation.kind !== 'ctf-range-refund') ||
    (isOutputOnlyWalletOperation(operation.kind)
      ? operation.inputs.length !== 0
      : operation.inputs.length === 0) ||
    (operation.kind !== 'wallet-melt' &&
      Object.values(operation.outputs).every((outputs) => outputs.length === 0))
  ) {
    throw new Error('custody mint result operation kind is unsupported')
  }
}

function canonicalMintOperation(
  operation: DurableCustodyProofOperationInput,
): DurableCustodyProofOperationInput {
  return {
    ...operation,
    inputs: operation.inputs.map((proof) =>
      omitUndefined({
        id: proof.id,
        amount: amountToNumber(proof.amount),
        secret: proof.secret,
        C: proof.C,
        dleq: structuredClone(proof.dleq),
        p2pk_e: proof.p2pk_e,
        witness: structuredClone(proof.witness),
        conditionId: proof.conditionId,
        outcomeCollection: proof.outcomeCollection,
      }),
    ) as unknown as DurableCustodyProofOperationInput['inputs'],
    outputs: Object.fromEntries(
      Object.entries(operation.outputs).map(([group, outputs]) => [
        group,
        outputs.map((output) => ({
          ...output,
          blindedMessage: {
            ...output.blindedMessage,
            amount: amountToNumber(output.blindedMessage.amount),
          },
        })),
      ]),
    ),
  }
}

function operationUnit(operation: DurableCustodyProofOperationInput): 'sat' | 'msat' {
  const unit = operation.metadata?.unit
  if (unit !== 'sat' && unit !== 'msat') throw new Error('custody mint operation unit is invalid')
  return unit
}

function expiryMilliseconds(value: number | null): number | null {
  if (value === null) return null
  const milliseconds = value * 1_000
  if (!Number.isSafeInteger(milliseconds)) throw new Error('custody keyset expiry is invalid')
  return milliseconds
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function text(value: unknown, label: string): string {
  if (typeof value !== 'string' || value.length === 0) {
    throw new Error(`custody ${label} is invalid`)
  }
  return value
}

function safeInteger(value: unknown, label: string): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`custody ${label} is invalid`)
  }
  return value as number
}

function scalarHex(value: string): string {
  let scalar: bigint
  try {
    scalar = BigInt(value)
  } catch {
    throw new Error('custody mint output blinding factor is invalid')
  }
  if (scalar < 0n || scalar >= 1n << 256n) {
    throw new Error('custody mint output blinding factor is invalid')
  }
  return scalar.toString(16).padStart(64, '0')
}

function exactKeys(value: Record<string, unknown>, expected: readonly string[]): void {
  if (JSON.stringify(Object.keys(value).sort()) !== JSON.stringify([...expected].sort())) {
    throw new Error('custody mint authority fields are invalid')
  }
}

function omitUndefined(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== undefined))
}

/** Validate received proofs against an existing exact output owner and canonical keysets. */
export function verifyDurableCustodyExactMintProofResult(input: {
  readonly outputs: DurableCustodyProofOperationInput['outputs']
  readonly result: Readonly<Record<string, readonly Proof[]>>
  readonly keysets: readonly DurableCustodyMintKeysetAuthority[]
}): void {
  assertExactGroups(input.outputs, input.result)
  const keysets = new Map(
    input.keysets.map((value) => {
      const keyset = decodeKeyset(value)
      return [keyset.id, keyset] as const
    }),
  )
  const seen = new Set<string>()
  const proofs = Object.entries(input.outputs).flatMap(([group, outputs]) => {
    const result = input.result[group]!
    if (result.length !== outputs.length) throw new Error('custody mint proof count is invalid')
    return result.map((value, index) => {
      const proof = deserializeDurableCustodyProofArtifact(
        serializeDurableCustodyProofArtifact(value),
      )
      assertExactMintOutputProof(outputs[index]!, proof, false)
      if (!keysets.has(proof.id) || seen.has(proof.secret))
        throw new Error('custody mint result proof set is foreign or duplicated')
      seen.add(proof.secret)
      return proof
    })
  })
  requireValidCashuProofs(proofs, (id) => keysets.get(id)!)
}

function assertExactMintOutputProof(
  output: DurableCustodyProofOperationInput['outputs'][string][number],
  proof: Proof,
  allowDynamicAmount: boolean,
): void {
  const expectedAmount = amountToNumber(output.blindedMessage.amount)
  const expectedR = scalarHex(output.blindingFactor)
  if (
    proof.id !== output.blindedMessage.id ||
    ((!allowDynamicAmount || expectedAmount !== 0) &&
      amountToNumber(proof.amount) !== expectedAmount) ||
    proof.secret !== output.secret ||
    (proof.p2pk_e ?? null) !== (output.ephemeralE ?? null) ||
    proof.witness !== undefined ||
    proof.dleq?.r !== expectedR
  ) {
    throw new Error('custody mint proof differs from its persisted output')
  }
}
