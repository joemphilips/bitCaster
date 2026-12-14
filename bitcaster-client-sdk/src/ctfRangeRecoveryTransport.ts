import { requireValidCashuProofs, requireSupportedCashuKeysetId } from './cashuProofAdmission.ts'
import {
  Amount,
  JSONInt,
  Mint as CashuMint,
  hashToCurve,
  type CheckStatePayload,
  type CheckStateResponse,
  type GetKeysResponse,
  type HasKeysetKeys,
  type PostRestorePayload,
  type PostRestoreResponse,
  type Proof,
  type ProofState,
  type RequestFn,
  type RequestOptions,
  type SerializedBlindedMessage,
  type SerializedBlindedSignature,
} from '@cashu/cashu-ts'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  DURABLE_CTF_RANGE_RESULT_BYTES_MAX,
  assertDurableCtfRangeRefundKeysetAuthority,
  assertDurableCtfRangeCustodyAuthority,
  buildDurableCtfRangeRecoveryQuery,
  classifyDurableCtfRangeRecovery,
  decodeDurableCtfRangeOperation,
  decodeDurableCtfRangeResultEnvelope,
  decodeDurableCtfRangeResultEnvelopeBytes,
  type DurableCtfRangeAllManifestRecovery,
  type DurableCtfRangeKeysetResolver,
  type DurableCtfRangeMintKeyset,
  type DurableCtfRangeOperation,
  type DurableCtfRangeRecoveryDecision,
  type DurableCtfRangeRecoveryObservation,
  type DurableCtfRangeResultEnvelope,
} from './durableCtfRangeOperation.ts'
import {
  DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
  assertDurableCustodyArtifactMatchesReference,
  canonicalDurableCustodyKeysetIdentity,
  decodeCanonicalMintOrigin,
  deriveDurableCustodyKeysetFingerprint,
  deriveDurableCustodyArtifactFingerprint,
  prepareDurableCustodyExactArtifact,
  type DurableCustodyArtifactReference,
  type DurableCustodyExactArtifact,
  type DurableCustodyRecord,
} from './durableCustody.ts'
import {
  deserializeDurableCustodyOutput,
  type DurableCustodyPlannedOutput,
} from './durableCustodyProofOperation.ts'
import { readAllocationBoundedJsonResponse } from './boundedJsonResponse.ts'
import type { CtfRangeRefundPlanRestore } from './ctfRangeRefundReplacedPlans.ts'
import type {
  BitcasterEngineClient,
  SettlementCapabilityReference,
  SettlementCapabilityResultResponse,
} from './engineClient.ts'

const OPENAPI_BASE64_ENVELOPE_LENGTH_MAX = 4 * Math.ceil(DURABLE_CTF_RANGE_RESULT_BYTES_MAX / 3)
const NUT07_BATCH_SIZE = 100
const RECOVERY_TEXT_BYTES_MAX = 1_024
const CASHU_REQUEST_TIMEOUT_MS = 10_000
const CTF_RANGE_MINT_CHECK_RESPONSE_BYTES_MAX = 384 * 1_024
const CTF_RANGE_MINT_KEYS_RESPONSE_BYTES_MAX = 128 * 1_024
export const CTF_RANGE_MINT_RESTORE_RESPONSE_BYTES_MAX = 384 * 1_024
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const DIGEST_PATTERN = /^[0-9a-f]{64}$/

export interface CtfRangeEngineResult {
  readonly resultId: string
  readonly reference: SettlementCapabilityReference
  readonly requestDigest: string
  readonly envelopeDigest: string
  readonly envelopeBytes: Uint8Array
  readonly envelope: DurableCtfRangeResultEnvelope
  readonly acknowledgedAt: string | null
  readonly version: number
  readonly settlementGroupId: string
  readonly settlementGroupRevision: number
}

export interface CtfRangeEngineResultClient {
  getSettlementCapabilityResultByOperation(
    operationId: string,
  ): ReturnType<BitcasterEngineClient['getSettlementCapabilityResultByOperation']>
}

export interface CtfRangeEngineResultAcknowledgementClient {
  acknowledgeSettlementCapabilityResult(
    resultId: string,
    request: { readonly expectedVersion: number },
  ): ReturnType<BitcasterEngineClient['acknowledgeSettlementCapabilityResult']>
}

export interface CtfRangeEngineResultAuthority {
  readonly operation: DurableCtfRangeOperation
  readonly reference: SettlementCapabilityReference
  readonly previouslyPersistedRequestDigest?: string
}

export function assertCtfRangeEngineResultMatchesPersistedArtifact(
  result: CtfRangeEngineResult,
  persisted: {
    readonly reference: DurableCustodyArtifactReference
    readonly exactResult: DurableCustodyExactArtifact
  },
): void {
  const exactResult = prepareDurableCustodyExactArtifact(persisted.exactResult.artifact)
  assertDurableCustodyArtifactMatchesReference(persisted.reference, exactResult)
  const artifact = exactResult.artifact
  if (typeof artifact !== 'object' || artifact === null || Array.isArray(artifact)) {
    throw new Error('persisted CTF range engine result is invalid')
  }
  const record = artifact as Record<string, unknown>
  if (record.schemaVersion !== 1 || !Object.hasOwn(record, 'envelope')) {
    throw new Error('persisted CTF range engine result has no transport envelope')
  }
  const envelope = decodeDurableCtfRangeResultEnvelope(record.envelope)
  if (
    envelope.requestDigest !== result.requestDigest ||
    deriveDurableCustodyArtifactFingerprint(envelope) !==
      deriveDurableCustodyArtifactFingerprint(result.envelope)
  ) {
    throw new Error('CTF range engine result differs from the persisted exact result')
  }
}

export interface CtfRangeMintClient extends CtfRangeProofStateClient {
  restore(payload: PostRestorePayload): Promise<PostRestoreResponse>
  getKeys(keysetId?: string): Promise<GetKeysResponse>
}

export interface CtfRangeMintRecoveryObservationContext {
  readonly allManifestRecovery: DurableCtfRangeAllManifestRecovery
  readonly resolveKeyset: DurableCtfRangeKeysetResolver
  readonly observation: DurableCtfRangeRecoveryObservation
}

export interface CtfRangeProofStateClient {
  check(payload: CheckStatePayload, signal?: AbortSignal): Promise<CheckStateResponse>
}

export class CtfRangeRecoveryTransportError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'CtfRangeRecoveryTransportError'
  }
}

export class CtfRangeRecoveryResponseError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause })
    this.name = 'CtfRangeRecoveryResponseError'
  }
}

/** One NUT-09 read of one refund output plan, before unblinding. */
export type CtfRangeRefundPlanSignatures =
  | { readonly kind: 'signed'; readonly signatures: SerializedBlindedSignature[] }
  | { readonly kind: 'unsigned' }
  | { readonly kind: 'incomplete' }

/**
 * Read one refund output plan with one NUT-09 request. Return `unsigned` when
 * the mint holds no signature for any output of the plan. Return `signed`, in
 * plan order, when it signed every output exactly. Return `incomplete` for a
 * valid proper subset, with no signatures or proofs to admit. Throw for a
 * foreign or malformed row, or a transport failure.
 */
export async function restoreCtfRangeRefundPlanSignatures(input: {
  readonly mint: Pick<CtfRangeMintClient, 'restore'>
  readonly outputs: readonly SerializedBlindedMessage[]
}): Promise<CtfRangeRefundPlanSignatures> {
  if (input.outputs.length === 0 || input.outputs.length > 256) {
    throw new Error('CTF range refund restore output limit is invalid')
  }
  let response: PostRestoreResponse
  try {
    response = await input.mint.restore({ outputs: [...input.outputs] })
  } catch (error) {
    throw new CtfRangeRecoveryTransportError('CTF range refund restore transport failed', error)
  }
  try {
    if (!Array.isArray(response.outputs) || !Array.isArray(response.signatures)) {
      throw new Error('CTF range refund restore response is malformed')
    }
    if (response.outputs.length === 0 && response.signatures.length === 0) {
      return { kind: 'unsigned' }
    }
    if (
      response.outputs.length > input.outputs.length ||
      response.signatures.length !== response.outputs.length
    ) {
      throw new Error('CTF range refund restore response size is invalid')
    }
    const expected = new Map(input.outputs.map((output) => [output.B_, output]))
    const restored = new Set<string>()
    const signatures = new Map<string, SerializedBlindedSignature>()
    response.outputs.forEach((output, index) => {
      const signature = response.signatures[index]!
      if (classifyRestoredPair(output, signature, expected, restored) !== 'exact') {
        throw new Error('CTF range refund restore authority is foreign')
      }
      signatures.set(output.B_, signature)
    })
    if (restored.size < input.outputs.length) return { kind: 'incomplete' }
    return {
      kind: 'signed',
      signatures: input.outputs.map((output) => {
        const signature = signatures.get(output.B_)
        if (signature === undefined) {
          throw new Error('CTF range refund restore authority is incomplete')
        }
        return signature
      }),
    }
  } catch (error) {
    throw new CtfRangeRecoveryResponseError('CTF range refund restore response is invalid', error)
  }
}

/**
 * Read one refund output plan on the offer keyset and verify its signatures
 * against the persisted keys (`restoreCtfRangeRefundPlanSignatures`).
 */
export async function restoreDurableCtfRangeRefundOutputs(input: {
  mintUrl: string
  outputs: readonly DurableCustodyPlannedOutput[]
  record: DurableCustodyRecord
  operation: DurableCtfRangeOperation
  keyset: DurableCtfRangeMintKeyset
  mint?: CtfRangeMintClient
}): Promise<CtfRangeRefundPlanRestore<Proof[]>> {
  const operation = decodeDurableCtfRangeOperation(input.operation)
  const mintUrl = decodeCanonicalMintOrigin(input.mintUrl)
  if (mintUrl !== operation.mintUrl) {
    throw new Error('CTF range refund restore mint is foreign')
  }
  assertDurableCtfRangeRefundKeysetAuthority({
    record: input.record,
    operation,
    keyset: input.keyset,
  })
  const outputData = input.outputs.map(deserializeDurableCustodyOutput)
  const restored = await restoreCtfRangeRefundPlanSignatures({
    mint: input.mint ?? createCtfRangeMintClient(mintUrl),
    outputs: outputData.map(({ blindedMessage }) => blindedMessage),
  })
  if (restored.kind !== 'signed') return restored
  try {
    return {
      kind: 'signed',
      proofs: verifyDurableCtfRangeRefundSignatures({
        record: input.record,
        operation: input.operation,
        keyset: input.keyset,
        outputs: input.outputs,
        signatures: restored.signatures,
      }),
    }
  } catch (error) {
    throw new CtfRangeRecoveryResponseError('CTF range refund restore response is invalid', error)
  }
}

export function verifyDurableCtfRangeRefundSignatures(input: {
  record: DurableCustodyRecord
  operation: DurableCtfRangeOperation
  keyset: DurableCtfRangeMintKeyset
  outputs: readonly DurableCustodyPlannedOutput[]
  signatures: readonly SerializedBlindedSignature[]
}): Proof[] {
  const operation = decodeDurableCtfRangeOperation(input.operation)
  const keyset = assertDurableCtfRangeRefundKeysetAuthority({
    record: input.record,
    operation,
    keyset: input.keyset,
  })
  const outputs = input.outputs.map(deserializeDurableCustodyOutput)
  if (
    outputs.length === 0 ||
    outputs.length > 256 ||
    input.signatures.length !== outputs.length ||
    outputs.some(({ blindedMessage }) => blindedMessage.id !== operation.offerKeysetId)
  ) {
    throw new Error('CTF range refund signature authority is incomplete')
  }
  const signatures = outputs.map((output, index) => {
    const signature = input.signatures[index]
    if (
      signature === undefined ||
      signature.id !== output.blindedMessage.id ||
      signature.amount.toString() !== output.blindedMessage.amount.toString()
    ) {
      throw new Error('CTF range refund signature differs from its exact output')
    }
    return signature
  })
  try {
    const proofs = outputs.map((output, index) =>
      output.toProof({ ...signatures[index]!, amount: output.blindedMessage.amount }, keyset),
    )
    requireValidCashuProofs(proofs, (keysetId) => {
      if (keysetId !== keyset.id) throw new Error('CTF range refund proof keyset is foreign')
      return keyset
    })
    return proofs
  } catch (error) {
    throw new Error('CTF range refund proof cryptographic verification failed', { cause: error })
  }
}

export interface CtfRangeInputProofIdentity {
  readonly id: string
  readonly secret: string
}

export async function fetchCtfRangeEngineResultByOperation(
  client: CtfRangeEngineResultClient,
  authority: CtfRangeEngineResultAuthority,
): Promise<CtfRangeEngineResult | null> {
  const operation = decodeDurableCtfRangeOperation(authority.operation)
  const operationId = operation.operationId
  requireBoundedText(operationId)
  let response: SettlementCapabilityResultResponse | null
  try {
    response = await client.getSettlementCapabilityResultByOperation(operationId)
  } catch {
    throw new Error('CTF range engine result request failed')
  }
  return response === null
    ? null
    : decodeCtfRangeEngineResult(response, { ...authority, operation })
}

/**
 * The engine result of an operation whose engine result the wallet already
 * applied. The engine deletes a result only after its owner acknowledges it,
 * and only after its retention time. So an absent result means that the engine
 * holds the acknowledgement, and the operation is complete.
 */
export type AppliedCtfRangeEngineResultRead =
  | { readonly kind: 'available'; readonly result: CtfRangeEngineResult }
  | { readonly kind: 'collected' }

/**
 * Reads the engine result of an operation whose engine result the wallet
 * already applied. A transport failure throws
 * {@link CtfRangeRecoveryTransportError}, so a caller never takes an
 * unreachable engine for a deleted result.
 */
export async function readAppliedCtfRangeEngineResult(
  client: CtfRangeEngineResultClient,
  authority: CtfRangeEngineResultAuthority,
): Promise<AppliedCtfRangeEngineResultRead> {
  const operation = decodeDurableCtfRangeOperation(authority.operation)
  requireBoundedText(operation.operationId)
  let response: SettlementCapabilityResultResponse | null
  try {
    response = await client.getSettlementCapabilityResultByOperation(operation.operationId)
  } catch (error) {
    throw new CtfRangeRecoveryTransportError('CTF range engine result request failed', error)
  }
  return response === null
    ? { kind: 'collected' }
    : {
        kind: 'available',
        result: decodeCtfRangeEngineResult(response, { ...authority, operation }),
      }
}

export async function acknowledgeCtfRangeEngineResult(
  client: CtfRangeEngineResultAcknowledgementClient,
  authority: CtfRangeEngineResultAuthority,
  result: CtfRangeEngineResult,
): Promise<CtfRangeEngineResult> {
  if (result.acknowledgedAt !== null) return result
  let response: SettlementCapabilityResultResponse | null
  try {
    response = await client.acknowledgeSettlementCapabilityResult(result.resultId, {
      expectedVersion: result.version,
    })
  } catch (error) {
    throw new CtfRangeRecoveryTransportError(
      'CTF range engine result acknowledgement failed',
      error,
    )
  }
  if (response === null) throw new Error('CTF range engine result acknowledgement is absent')
  const acknowledged = decodeCtfRangeEngineResult(response, {
    ...authority,
    previouslyPersistedRequestDigest: result.requestDigest,
  })
  if (
    acknowledged.resultId !== result.resultId ||
    acknowledged.version !== result.version + 1 ||
    acknowledged.settlementGroupId !== result.settlementGroupId ||
    acknowledged.settlementGroupRevision !== result.settlementGroupRevision ||
    acknowledged.acknowledgedAt === null
  ) {
    throw new Error('CTF range engine result acknowledgement is foreign')
  }
  return acknowledged
}

export function decodeCtfRangeEngineResult(
  value: SettlementCapabilityResultResponse,
  authority: CtfRangeEngineResultAuthority,
): CtfRangeEngineResult {
  try {
    const { operation, reference } = decodeEngineResultAuthority(value, authority)
    const envelopeBytes = decodeCanonicalBase64Envelope(value.envelope)
    const computedDigest = bytesToHex(sha256(envelopeBytes))
    if (computedDigest !== value.envelopeDigest) {
      throw new Error('engine result digest mismatch')
    }
    const envelope = decodeDurableCtfRangeResultEnvelopeBytes(envelopeBytes)
    if (
      envelope.operationId !== operation.operationId ||
      envelope.authorizationId !== operation.authorizationId ||
      envelope.requestDigest !== value.requestDigest
    ) {
      throw new Error('engine result envelope authority mismatch')
    }
    const settlementGroup = requireConfirmedSettlementGroup(value)
    return {
      resultId: value.resultId,
      reference,
      requestDigest: value.requestDigest,
      envelopeDigest: value.envelopeDigest,
      envelopeBytes,
      envelope,
      acknowledgedAt:
        value.acknowledgedAt === undefined || value.acknowledgedAt === null
          ? null
          : requireIsoDateTime(value.acknowledgedAt),
      version: value.version,
      settlementGroupId: settlementGroup.groupId,
      settlementGroupRevision: settlementGroup.revision,
    }
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'unknown validation error'
    throw new Error(`CTF range engine result is invalid: ${detail}`, { cause: error })
  }
}

function requireConfirmedSettlementGroup(value: SettlementCapabilityResultResponse): {
  groupId: string
  revision: number
} {
  const group = value.settlementGroup
  if (
    typeof group !== 'object' ||
    group === null ||
    !UUID_PATTERN.test(group.groupId) ||
    !Number.isSafeInteger(group.revision) ||
    group.revision <= 0 ||
    group.status !== 'Confirmed'
  ) {
    throw new Error('engine result settlement group is invalid')
  }
  return { groupId: group.groupId, revision: group.revision }
}

function requireIsoDateTime(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < 20 ||
    value.length > 64 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new Error('engine result acknowledgement time is invalid')
  }
  return value
}

function decodeEngineResultAuthority(
  value: SettlementCapabilityResultResponse,
  authority: CtfRangeEngineResultAuthority,
): {
  operation: DurableCtfRangeOperation
  reference: SettlementCapabilityReference
} {
  const operation = decodeDurableCtfRangeOperation(authority.operation)
  requireBoundedText(operation.operationId)
  if (
    typeof value !== 'object' ||
    value === null ||
    !UUID_PATTERN.test(value.resultId) ||
    value.operationId !== operation.operationId ||
    !DIGEST_PATTERN.test(value.requestDigest) ||
    !DIGEST_PATTERN.test(value.envelopeDigest) ||
    !Number.isSafeInteger(value.version) ||
    value.version < 0
  ) {
    throw new Error('invalid engine result authority')
  }
  const reference = decodeCapabilityReference(value.reference)
  const expectedReference = decodeCapabilityReference(authority.reference)
  if (
    reference.artifactId !== expectedReference.artifactId ||
    reference.bindingDigest !== expectedReference.bindingDigest
  ) {
    throw new Error('engine result capability authority mismatch')
  }
  if (
    authority.previouslyPersistedRequestDigest !== undefined &&
    (!DIGEST_PATTERN.test(authority.previouslyPersistedRequestDigest) ||
      value.requestDigest !== authority.previouslyPersistedRequestDigest)
  ) {
    throw new Error('engine result request authority mismatch')
  }
  return { operation, reference }
}

/**
 * Exact NUT-07 input classification is shared by pre-admission validation and
 * uncertain recovery. The durable format admits at most 256 inputs, so mint
 * requests are explicitly split into batches.
 */
export async function checkCtfRangeInputProofStates(
  mint: CtfRangeProofStateClient,
  inputs: readonly CtfRangeInputProofIdentity[],
  signal?: AbortSignal,
): Promise<ProofState[]> {
  if (inputs.length === 0 || inputs.length > DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX) {
    throw new Error('range input proof limit is invalid')
  }
  const Ys = inputs.map(({ id, secret }) => {
    requireBoundedText(id)
    requireBoundedText(secret)
    const bytes = new TextEncoder().encode(secret)
    requireSupportedCashuKeysetId(id)
    return hashToCurve(bytes).toHex(true)
  })
  try {
    const ordered: ProofState[] = []
    for (let offset = 0; offset < Ys.length; offset += NUT07_BATCH_SIZE) {
      signal?.throwIfAborted()
      const batch = Ys.slice(offset, offset + NUT07_BATCH_SIZE)
      let response: CheckStateResponse
      try {
        response = await mint.check({ Ys: batch }, signal)
      } catch (error) {
        throw new CtfRangeRecoveryTransportError('CTF range proof-state transport failed', error)
      }
      if (!Array.isArray(response.states) || response.states.length > batch.length) {
        throw new Error('invalid range proof-state response size')
      }
      const expected = new Set(batch)
      const byY = new Map<string, ProofState>()
      for (const state of response.states) {
        assertProofState(state, expected, byY)
        byY.set(state.Y, state)
      }
      for (const Y of batch) {
        const state = byY.get(Y)
        if (state === undefined) throw new Error('range proof state is missing')
        ordered.push(state)
      }
    }
    return ordered
  } catch (error) {
    if (error instanceof CtfRangeRecoveryTransportError) throw error
    throw new CtfRangeRecoveryResponseError('CTF range proof-state response is invalid', error)
  }
}

export class CtfRangeMintRecoveryAdapter {
  readonly #operation: DurableCtfRangeOperation
  readonly #mint: CtfRangeMintClient

  constructor(
    operation: DurableCtfRangeOperation,
    mint?: CtfRangeMintClient,
    fetchImpl: typeof fetch = fetch,
  ) {
    this.#operation = decodeDurableCtfRangeOperation(operation)
    decodeCanonicalMintOrigin(this.#operation.mintUrl)
    if (this.#operation.unit !== 'msat') {
      throw new Error('CTF range mint authority is invalid')
    }
    this.#mint = mint ?? createCtfRangeMintClient(this.#operation.mintUrl, fetchImpl)
  }

  async classifyUncertainRecovery(input: {
    record: DurableCustodyRecord
    selection: string | null
    now: number
    signal?: AbortSignal
  }): Promise<DurableCtfRangeRecoveryDecision> {
    try {
      const recovery = await this.loadUncertainRecoveryObservation(input)
      return classifyDurableCtfRangeRecovery({
        operation: this.#operation,
        record: input.record,
        observation: recovery.observation,
        resolveKeyset: recovery.resolveKeyset,
      })
    } catch (error) {
      if (error instanceof CtfRangeRecoveryTransportError) {
        throw new CtfRangeRecoveryTransportError('CTF range mint recovery failed', error)
      }
      if (error instanceof CtfRangeRecoveryResponseError) {
        throw new CtfRangeRecoveryResponseError(
          'CTF range mint recovery response is invalid',
          error,
        )
      }
      throw error
    }
  }

  async loadUncertainRecoveryObservation(input: {
    record: DurableCustodyRecord
    selection: string | null
    now: number
    signal?: AbortSignal
  }): Promise<CtfRangeMintRecoveryObservationContext> {
    assertDurableCtfRangeCustodyAuthority(input.record, this.#operation)
    try {
      // Read NUT-09 before NUT-07. The swap spends its inputs and signs its
      // outputs together, so a signature read before an all-UNSPENT check
      // belongs to another operation, and a commit between the two reads
      // shows SPENT inputs. The classifier depends on this order.
      const [allManifestRecovery, resolveKeyset] = await Promise.all([
        this.#restoreExactAllManifest(),
        this.#loadBoundKeysets(input.record),
      ])
      const inputStates = await checkCtfRangeInputProofStates(
        this.#mint,
        this.#operation.inputs,
        input.signal,
      )
      return {
        allManifestRecovery,
        resolveKeyset,
        observation: {
          selection: input.selection,
          inputStates,
          ...allManifestRecovery,
          now: input.now,
        },
      }
    } catch (error) {
      if (error instanceof CtfRangeRecoveryTransportError) {
        throw new CtfRangeRecoveryTransportError(
          'CTF range mint recovery observation failed',
          error,
        )
      }
      if (error instanceof CtfRangeRecoveryResponseError) {
        throw new CtfRangeRecoveryResponseError(
          'CTF range mint recovery observation response is invalid',
          error,
        )
      }
      throw new CtfRangeRecoveryResponseError(
        'CTF range mint recovery observation response is invalid',
        error,
      )
    }
  }

  async #restoreExactAllManifest(): Promise<DurableCtfRangeAllManifestRecovery> {
    const query = buildDurableCtfRangeRecoveryQuery(this.#operation, null)
    const queriedOutputs = query.outputs
    if (queriedOutputs.length === 0) throw new Error('empty range recovery query')
    let response: PostRestoreResponse
    try {
      response = await this.#mint.restore({ outputs: queriedOutputs })
    } catch (error) {
      throw new CtfRangeRecoveryTransportError('CTF range restore transport failed', error)
    }
    if (
      !Array.isArray(response.outputs) ||
      !Array.isArray(response.signatures) ||
      response.outputs.length > queriedOutputs.length ||
      response.signatures.length !== response.outputs.length
    ) {
      throw new Error('invalid range restore response size')
    }

    const expected = new Map(queriedOutputs.map((output) => [output.B_, output]))
    const restored = new Set<string>()
    const restoredOutputs: SerializedBlindedMessage[] = []
    const signatures: SerializedBlindedSignature[] = []
    let mismatched = false
    response.outputs.forEach((output, index) => {
      const signature = response.signatures[index]!
      const pair = classifyRestoredPair(output, signature, expected, restored)
      if (pair === 'mismatched') mismatched = true
      if (pair !== 'exact') return
      restoredOutputs.push(output)
      signatures.push(signature)
    })
    // A reused pair is the output of another operation: this swap requested
    // the blinded message with its manifest keyset and amount, and a mint signs
    // it once. It is never a proof of this operation, and the query stays
    // complete without it. A signature that differs from its own output is not
    // explained, so the restore is incomplete and cannot confirm, and the exact
    // input states decide the result (ADR-037 reused-output exclusion, decision 13).
    return { queriedOutputs, restoredOutputs, signatures, queryCompleted: !mismatched }
  }

  async #loadBoundKeysets(record: DurableCustodyRecord): Promise<DurableCtfRangeKeysetResolver> {
    const authorizedIds = [
      ...new Set(record.operation.verification.outputKeysets.map(({ keysetId }) => keysetId)),
    ]
    for (const id of authorizedIds) requireSupportedCashuKeysetId(id)
    const keysets = new Map<string, HasKeysetKeys>()
    for (const authorizedId of authorizedIds) {
      let response: GetKeysResponse
      try {
        response = await this.#mint.getKeys(authorizedId)
      } catch (error) {
        throw new CtfRangeRecoveryTransportError('CTF range key transport failed', error)
      }
      if (!Array.isArray(response.keysets) || response.keysets.length > 4) {
        throw new Error('invalid range keyset response size')
      }
      const canonicalId = canonicalDurableCustodyKeysetIdentity(authorizedId)
      const matches = response.keysets.filter(
        ({ id }) => canonicalDurableCustodyKeysetIdentity(id) === canonicalId,
      )
      if (matches.length !== 1) throw new Error('bound range keyset is missing')
      const keyset = matches[0]!
      if (keyset.unit !== this.#operation.unit) {
        throw new Error('bound range keyset unit is foreign')
      }
      deriveDurableCustodyKeysetFingerprint({
        keysetId: authorizedId,
        unit: keyset.unit,
        curve: 'secp256k1',
        publicKeys: keyset.keys,
      })
      keysets.set(canonicalId, { id: authorizedId, keys: keyset.keys })
    }
    const mintUrl = this.#operation.mintUrl
    return (canonicalMintUrl, keysetId) => {
      if (canonicalMintUrl !== mintUrl) return undefined
      return keysets.get(canonicalDurableCustodyKeysetIdentity(keysetId))
    }
  }
}

export function createCtfRangeMintClient(
  canonicalMintUrl: string,
  fetchImpl: typeof fetch = fetch,
): CtfRangeMintClient {
  const mint = new CashuMint(canonicalMintUrl)
  const request = createBoundedCashuRequest(canonicalMintUrl, fetchImpl)
  return {
    restore: (payload) => mint.restore(payload, request),
    check: (payload, signal) =>
      mint.check(payload, (options) => request({ ...options, signal: signal ?? options.signal })),
    getKeys: (keysetId) => mint.getKeys(keysetId, undefined, request),
  }
}

function createBoundedCashuRequest(canonicalMintUrl: string, fetchImpl: typeof fetch): RequestFn {
  return async function boundedCashuRequest<T = unknown>(options: RequestOptions): Promise<T> {
    const lifetime = createRequestLifetime(options.signal, options.requestTimeout)
    try {
      const responseBytes = cashuResponseByteLimit(canonicalMintUrl, options)
      const body =
        options.requestBody === undefined ? undefined : JSONInt.stringify(options.requestBody)
      const headers = new Headers(options.headers)
      headers.set('accept', 'application/json')
      if (body !== undefined) headers.set('content-type', 'application/json')
      const response = await fetchImpl(options.endpoint, {
        method: options.method ?? (body === undefined ? 'GET' : 'POST'),
        body,
        headers,
        cache: 'no-store',
        credentials: 'omit',
        referrer: '',
        referrerPolicy: 'no-referrer',
        redirect: 'error',
        signal: lifetime.signal,
      })
      options.onResponseMeta?.({
        endpoint: options.endpoint,
        status: response.status,
        headers: response.headers,
      })
      if (response.redirected || !response.ok) {
        await response.body?.cancel().catch(() => {})
        throw new Error('mint response status is invalid')
      }
      return (await readAllocationBoundedJsonResponse(response, responseBytes, JSONInt.parse)) as T
    } catch {
      throw new Error('CTF range mint request failed')
    } finally {
      lifetime.dispose()
    }
  }
}

function cashuResponseByteLimit(canonicalMintUrl: string, options: RequestOptions): number {
  const endpoint = new URL(options.endpoint)
  if (
    endpoint.origin !== canonicalMintUrl ||
    endpoint.username !== '' ||
    endpoint.password !== '' ||
    endpoint.search !== '' ||
    endpoint.hash !== ''
  ) {
    throw new Error('mint recovery endpoint is foreign')
  }
  const method = options.method ?? (options.requestBody === undefined ? 'GET' : 'POST')
  if (endpoint.pathname === '/v1/restore' && method === 'POST') {
    return CTF_RANGE_MINT_RESTORE_RESPONSE_BYTES_MAX
  }
  if (endpoint.pathname === '/v1/checkstate' && method === 'POST') {
    return CTF_RANGE_MINT_CHECK_RESPONSE_BYTES_MAX
  }
  if (/^\/v1\/keys\/[^/]+$/.test(endpoint.pathname) && method === 'GET') {
    return CTF_RANGE_MINT_KEYS_RESPONSE_BYTES_MAX
  }
  throw new Error('mint recovery endpoint is unsupported')
}

function createRequestLifetime(
  callerSignal: AbortSignal | null | undefined,
  requestedTimeoutMs: number | undefined,
): { signal: AbortSignal; dispose(): void } {
  const timeoutMs =
    requestedTimeoutMs === undefined
      ? CASHU_REQUEST_TIMEOUT_MS
      : Math.min(requestedTimeoutMs, CASHU_REQUEST_TIMEOUT_MS)
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) {
    throw new Error('mint recovery timeout is invalid')
  }
  const controller = new AbortController()
  const forwardAbort = () => controller.abort()
  if (callerSignal?.aborted) controller.abort()
  else callerSignal?.addEventListener('abort', forwardAbort, { once: true })
  const timeout = setTimeout(forwardAbort, timeoutMs)
  return {
    signal: controller.signal,
    dispose() {
      clearTimeout(timeout)
      callerSignal?.removeEventListener('abort', forwardAbort)
    },
  }
}

function decodeCapabilityReference(value: SettlementCapabilityReference) {
  if (
    typeof value !== 'object' ||
    value === null ||
    !UUID_PATTERN.test(value.artifactId) ||
    !DIGEST_PATTERN.test(value.bindingDigest)
  ) {
    throw new Error('engine result capability reference is invalid')
  }
  return { artifactId: value.artifactId, bindingDigest: value.bindingDigest }
}

function decodeCanonicalBase64Envelope(value: string): Uint8Array {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > OPENAPI_BASE64_ENVELOPE_LENGTH_MAX ||
    value.length % 4 !== 0 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)
  ) {
    throw new Error('engine result envelope base64 is invalid')
  }
  assertCanonicalBase64Tail(value)
  const bytes = Uint8Array.from(atob(value), (character) => character.charCodeAt(0))
  if (bytes.byteLength > DURABLE_CTF_RANGE_RESULT_BYTES_MAX) {
    throw new Error('engine result envelope base64 is noncanonical')
  }
  return bytes
}

function assertCanonicalBase64Tail(value: string): void {
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'
  if (value.endsWith('==')) {
    const last = alphabet.indexOf(value.at(-3)!)
    if (last < 0 || (last & 0b1111) !== 0) {
      throw new Error('engine result envelope base64 is noncanonical')
    }
  } else if (value.endsWith('=')) {
    const last = alphabet.indexOf(value.at(-2)!)
    if (last < 0 || (last & 0b11) !== 0) {
      throw new Error('engine result envelope base64 is noncanonical')
    }
  }
}

/**
 * Check one NUT-09 restore row. Throw for an output outside the query, a
 * duplicate, or a malformed row. Return `'foreign'` for a queried output whose
 * keyset id or amount differs: the mint returns the stored signature of the
 * operation that signed that `B_`, so the row is a signature made for another
 * operation (ADR-037 reused-output exclusion, decision 2).
 */
function classifyRestoredPair(
  output: SerializedBlindedMessage,
  signature: SerializedBlindedSignature,
  expected: ReadonlyMap<string, SerializedBlindedMessage>,
  restored: Set<string>,
): 'exact' | 'reused' | 'mismatched' {
  if (typeof output?.B_ !== 'string' || output.B_.length > 192 || restored.has(output.B_)) {
    throw new Error('range restore output is invalid')
  }
  requireSupportedCashuKeysetId(output.id)
  const queried = expected.get(output.B_)
  if (
    queried === undefined ||
    !isBoundedAmount(output.amount) ||
    typeof signature?.C_ !== 'string' ||
    signature.C_.length !== 66 ||
    !/^[0-9a-f]+$/.test(signature.C_) ||
    !isBoundedAmount(signature.amount)
  ) {
    throw new Error('range restore authority is foreign')
  }
  requireSupportedCashuKeysetId(signature.id)
  restored.add(output.B_)
  if (signature.id !== output.id || !boundedAmountEquals(signature.amount, output.amount)) {
    return 'mismatched'
  }
  return output.id === queried.id && boundedAmountEquals(output.amount, queried.amount)
    ? 'exact'
    : 'reused'
}

function assertProofState(
  state: ProofState,
  expected: ReadonlySet<string>,
  observed: ReadonlyMap<string, ProofState>,
): void {
  if (
    typeof state?.Y !== 'string' ||
    !expected.has(state.Y) ||
    observed.has(state.Y) ||
    (state.state !== 'UNSPENT' && state.state !== 'PENDING' && state.state !== 'SPENT') ||
    (state.witness !== null &&
      (typeof state.witness !== 'string' ||
        new TextEncoder().encode(state.witness).byteLength > RECOVERY_TEXT_BYTES_MAX))
  ) {
    throw new Error('range proof state authority is foreign')
  }
}

function isBoundedAmount(value: unknown): boolean {
  const text = String(value)
  return text.length > 0 && text.length <= 20 && /^(0|[1-9][0-9]*)$/.test(text)
}

function boundedAmountEquals(left: unknown, right: unknown): boolean {
  if (!isBoundedAmount(left) || !isBoundedAmount(right)) return false
  return Amount.from(String(left)).equals(Amount.from(String(right)))
}

function requireBoundedText(value: unknown): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    new TextEncoder().encode(value).byteLength > RECOVERY_TEXT_BYTES_MAX
  ) {
    throw new Error('recovery text is invalid')
  }
  return true
}
