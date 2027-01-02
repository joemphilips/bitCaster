import { isNumericPage } from './numericMarket.ts'
import { deserializeCashuOutput } from './cashuProofAdmission.ts'
// Exact persisted wallet-operation contract re-authored from 7e1385c with
// wallet-scope and fail-closed authority corrections from f1cb65b/b683120.
import {
  Amount,
  StaleKeysetError,
  hashToCurve,
  type Wallet,
  type OutputDataLike,
  OutputData,
  type MintPreview,
  type MintQuoteBolt11Response,
  type MeltPreview,
  type MeltQuoteBaseResponse,
  type Proof,
  type ProofState,
  type SwapPreview,
  type ConditionalSwapPreview,
} from '@cashu/cashu-ts'
import {
  DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
  DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX,
  DURABLE_CUSTODY_ARTIFACT_BYTES_MAX,
  deriveDurableCustodyArtifactFingerprint,
  decodeCanonicalMintOrigin,
  decodeDurableCustodyWalletId,
  type WalletId,
  encodeBoundedDurableArtifact,
} from './durableCustody.ts'
import {
  deserializeDurableCustodyOutput,
  serializeDurableCustodyOutput,
  type DurableCustodyProofOperationInput,
} from './durableCustodyProofOperation.ts'
import { assertCanonicalNut02V2KeysetId } from './durableSeedDerivedPolicy.ts'
import {
  decodeDurableSeedDerivedOutputPlan,
  type DurableSeedDerivedOutputPlan,
} from './durableSeedDerivedOutputs.ts'
import { classifyCashuMintFailure } from './mintRefusal.ts'
import { classifyExactInputStates } from './exactInputStates.ts'
import {
  addDurableWalletProofTransitionMetadata,
  createDurableWalletProofTransition,
} from './durableWalletProofTransition.ts'

export const DURABLE_WALLET_OPERATION_SCHEMA_VERSION = 1 as const
export const DURABLE_WALLET_OPERATION_ARRAY_LENGTH_MAX = DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX
export const DURABLE_WALLET_OPERATION_METADATA_KEY = 'durableWalletOperation'
const DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX = DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX

export type DurableWalletOperationKind =
  | 'funder-share'
  | 'wallet-mint'
  | 'wallet-receive'
  | 'wallet-send'
  | 'wallet-melt'

export interface DurableWalletProof {
  id: string
  amount: string
  secret: string
  C: string
  dleq: null | { e: string; s: string; r: string | null }
  p2pkE: string | null
  witness: DurableWalletProofWitness | null
}
type DurableWalletProofWitness =
  | string
  | { signatures?: string[] }
  | { preimage: string; signatures?: string[] }
export interface DurableWalletOutputData {
  blindedMessage: { amount: string; id: string; B_: string }
  blindingFactor: string
  secret: string
  ephemeralE: string | null
}
interface DurableWalletCommon {
  schemaVersion: 1
  operationId: string
  kind: DurableWalletOperationKind
  mintUrl: string
  unit: string
}
interface DurableWalletSwapPreview {
  amount: string
  fees: string
  keysetId: string
  inputs: DurableWalletProof[]
  sendOutputs: DurableWalletOutputData[]
  keepOutputs: DurableWalletOutputData[]
  unselectedProofs: DurableWalletProof[]
}
export type DurableWalletMintOperation = DurableWalletCommon & {
  kind: 'wallet-mint'
  preview: {
    method: string
    quoteExpiryUnixSeconds: number | null
    payload: {
      quote: string
      outputs: Array<{ amount: string; id: string; B_: string }>
      signature: string | null
    }
    outputData: DurableWalletOutputData[]
    keysetId: string
  }
}
export type DurableFunderShareOperation = DurableWalletCommon & {
  kind: 'funder-share'
  unit: 'msat'
  preview: {
    walletId: WalletId
    accountSubject: string
    page?: number
    conditionId: string
    amountMsat: number
    plan: DurableSeedDerivedOutputPlan
  }
}
export type DurableWalletReceiveOperation = DurableWalletCommon & {
  kind: 'wallet-receive'
  asset: 'regular' | 'conditional'
  preview: DurableWalletSwapPreview
  derivationRange: {
    keysetId: string
    counterStart: number
    counterCount: number
  } | null
}
export type DurableWalletSendOperation = DurableWalletCommon & {
  kind: 'wallet-send'
  preview: DurableWalletSwapPreview
}
export type DurableWalletMeltOperation = DurableWalletCommon & {
  kind: 'wallet-melt'
  preview: {
    method: 'bolt11' | 'onchain'
    inputs: DurableWalletProof[]
    outputData: DurableWalletOutputData[]
    keysetId: string
    quote: { quote: string; amount: string }
    requestOptions: {
      preferAsync: boolean
      extraPayload: Readonly<Record<string, DurableWalletJsonValue>>
    }
  }
}
export type DurableWalletOperation =
  | DurableFunderShareOperation
  | DurableWalletMintOperation
  | DurableWalletReceiveOperation
  | DurableWalletSendOperation
  | DurableWalletMeltOperation
export type DurableWalletJsonValue =
  | null
  | boolean
  | number
  | string
  | DurableWalletJsonValue[]
  | { [key: string]: DurableWalletJsonValue }
export interface DurableWalletOperationAuthority {
  requestFingerprint: string
  outputPlanFingerprint: string
}

export interface DurableWalletReceiveOperationSnapshot {
  readonly operation: DurableWalletReceiveOperation
  readonly state: 'prepared' | 'completed' | 'external-applied'
  /** A terminal result was verified against the persisted operation and mint keys. */
  readonly result: { readonly receive: readonly Proof[] } | null
}

export interface DurableWalletReceiveOperationStore {
  loadOperation(operationId: string): Promise<DurableWalletReceiveOperationSnapshot | null>
  /** Verify and persist this exact result before this function returns. */
  persistCompletedResult(input: {
    readonly operation: DurableWalletReceiveOperation
    readonly result: { readonly receive: readonly Proof[] }
  }): Promise<'completed' | 'external-applied'>
}

export interface DurableWalletMintOperationSnapshot {
  readonly operation: DurableWalletMintOperation
  readonly state: 'prepared' | 'completed' | 'external-applied'
  /** A terminal result was verified against the persisted operation and mint keys. */
  readonly result: { readonly receive: readonly Proof[] } | null
}

export interface DurableWalletMintOperationStore {
  loadOperation(operationId: string): Promise<DurableWalletMintOperationSnapshot | null>
  /** Admit the verified proofs before recording this exact operation as terminal. */
  persistCompletedResult(input: {
    readonly operation: DurableWalletMintOperation
    readonly result: { readonly receive: readonly Proof[] }
  }): Promise<'completed' | 'external-applied'>
}

export interface DurableWalletSendOperationSnapshot {
  readonly operation: DurableWalletSendOperation
  readonly state: 'prepared' | 'completed' | 'external-applied'
  /** A terminal result was verified against the persisted operation and mint keys. */
  readonly result: { readonly keep: readonly Proof[]; readonly send: readonly Proof[] } | null
}

export interface DurableWalletSendOperationStore {
  loadOperation(operationId: string): Promise<DurableWalletSendOperationSnapshot | null>
  /** Admit the verified keep and send proofs before this function returns. */
  persistCompletedResult(input: {
    readonly operation: DurableWalletSendOperation
    readonly result: { readonly keep: readonly Proof[]; readonly send: readonly Proof[] }
  }): Promise<'completed' | 'external-applied'>
}

export interface DurableWalletReceiveExecutionInput {
  readonly mode: 'execute' | 'recover'
  /** Ordinary imports can end when one spent input rules out the swap. Reclaims keep the rest. */
  readonly settle?: 'receive' | 'reclaim'
  readonly operationId: string
  readonly store: DurableWalletReceiveOperationStore
  readonly wallet: {
    checkProofsStates(proofs: Array<Pick<Proof, 'id' | 'secret'>>): Promise<readonly ProofState[]>
    completeSwap(preview: SwapPreview): Promise<{ readonly keep: Proof[]; readonly send: Proof[] }>
    completeConditionalSwap?(preview: ConditionalSwapPreview): Promise<Record<string, Proof[]>>
  }
  /** Restore and verify only the supplied output plan. */
  readonly restoreExactOutputs: (input: {
    readonly mintUrl: string
    readonly outputs: readonly DurableWalletOutputData[]
  }) => Promise<Readonly<Record<string, readonly Proof[]>>>
  readonly currentPreview?: SwapPreview
}

interface DurableWalletMintExecutionInput {
  readonly mode: 'execute' | 'recover'
  readonly operationId: string
  readonly store: DurableWalletMintOperationStore
  readonly wallet: {
    readonly mint: { readonly mintUrl: string }
    checkMintQuote(quoteId: string): Promise<Pick<MintQuoteBolt11Response, 'quote' | 'state'>>
    completeMint(preview: MintPreview<{ quote: string; expiry?: number | null }>): Promise<Proof[]>
  }
  /** Restore and verify only the persisted blinded-output plan. */
  readonly restoreExactOutputs: (input: {
    readonly mintUrl: string
    readonly unit: string
    readonly outputs: readonly DurableWalletOutputData[]
  }) => Promise<readonly Proof[]>
  readonly currentPreview?: MintPreview<
    Pick<{ quote: string; expiry?: number | null }, 'quote' | 'expiry'>
  >
}

export interface DurableWalletSendExecutionInput {
  readonly mode: 'execute' | 'recover'
  readonly operationId: string
  readonly store: DurableWalletSendOperationStore
  readonly wallet: {
    checkProofsStates(proofs: Array<Pick<Proof, 'id' | 'secret'>>): Promise<readonly ProofState[]>
    completeSwap(preview: SwapPreview): Promise<{ readonly keep: Proof[]; readonly send: Proof[] }>
  }
  /** Restore and verify only the supplied output plan. */
  readonly restoreExactOutputs: (input: {
    readonly mintUrl: string
    readonly unit: string
    readonly outputs: Readonly<Record<'keep' | 'send', readonly DurableWalletOutputData[]>>
  }) => Promise<Readonly<Record<'keep' | 'send', readonly Proof[]>>>
  readonly currentPreview?: SwapPreview
}

export type DurableWalletSendExecutionResult =
  | {
      readonly state: 'completed' | 'external-applied'
      readonly keep: readonly Proof[]
      readonly send: readonly Proof[]
    }
  | { readonly state: 'nonterminal'; readonly keep: readonly []; readonly send: readonly [] }

/** `keyset-changed`: the mint can never accept the saved swap, for example after a new keyset. */
export type ReceiveAbortReason = 'recipient-spent' | 'partly-spent' | 'keyset-changed'

/** Refusals that no later submission of the same swap can change while its inputs are unspent. */
const FINAL_RECEIVE_REFUSAL_CODES: ReadonlySet<number> = new Set([
  10001, // token not verified
  11005, // transaction unbalanced: the mint changed its fee
  11014, // too many inputs
  11015, // too many outputs
  12002, // keyset inactive
  12003, // keyset expired
  20008, // witness missing or invalid
])

export type DurableWalletReceiveExecutionResult =
  | { readonly state: 'completed' | 'external-applied'; readonly proofs: Proof[] }
  | { readonly state: 'recipient-spent'; readonly proofs: readonly []; readonly cause?: unknown }
  | { readonly state: 'keyset-changed'; readonly proofs: readonly []; readonly cause?: unknown }
  | {
      readonly state: 'partly-spent'
      readonly proofs: readonly []
      readonly cause?: unknown
      readonly unspent?: readonly DurableWalletProof[]
    }
  | { readonly state: 'nonterminal'; readonly proofs: readonly [] }

export function isReceiveAbort(result: DurableWalletReceiveExecutionResult) {
  return (
    result.state === 'recipient-spent' ||
    result.state === 'partly-spent' ||
    result.state === 'keyset-changed'
  )
}

export type DurableWalletMintExecutionResult =
  | { readonly state: 'completed' | 'external-applied'; readonly proofs: Proof[] }
  | { readonly state: 'nonterminal'; readonly proofs: readonly [] }

export function decodeDurableWalletOperation(value: unknown): DurableWalletOperation {
  if (!isRecord(value)) throw new Error('durable wallet operation is invalid')
  const operation =
    value.kind === 'wallet-receive' && !Object.hasOwn(value, 'derivationRange')
      ? { ...value, derivationRange: null }
      : value
  exactKeys(operation, [
    'schemaVersion',
    'operationId',
    'kind',
    'mintUrl',
    'unit',
    'preview',
    ...(operation.kind === 'wallet-receive' ? ['asset', 'derivationRange'] : []),
  ])
  if (operation.schemaVersion !== DURABLE_WALLET_OPERATION_SCHEMA_VERSION) {
    throw new Error('durable wallet operation schema is unsupported')
  }
  requireText(operation.operationId, 'operation id')
  try {
    decodeCanonicalMintOrigin(operation.mintUrl)
  } catch {
    throw new Error('durable wallet mint URL is not normalized')
  }
  requireText(operation.unit, 'unit')
  if (!isRecord(operation.preview)) {
    throw new Error('durable wallet operation preview is invalid')
  }
  switch (operation.kind) {
    case 'wallet-send':
      decodeSwapPreview(operation.preview)
      break
    case 'wallet-receive':
      if (operation.asset !== 'regular' && operation.asset !== 'conditional') {
        throw new Error('durable wallet receive asset is invalid')
      }
      decodeSwapPreview(operation.preview, DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX)
      requireReceivePreview(operation.preview)
      decodeReceiveDerivationRange(operation.derivationRange, operation.preview)
      if (operation.asset === 'conditional') {
        requireConditionalReceiveOperation(operation)
      }
      break
    case 'funder-share':
      return decodeFunderShareOperation(operation, operation.preview)
    case 'wallet-mint':
      decodeMintPreview(operation.preview)
      break
    case 'wallet-melt':
      decodeMeltPreview(operation.preview)
      break
    default:
      throw new Error('durable wallet operation kind is invalid')
  }
  return structuredClone(operation) as unknown as DurableWalletOperation
}

function funderShareOperationId(mintUrl: unknown, preview: unknown): string {
  return 'funder-share:' + deriveDurableCustodyArtifactFingerprint({ mintUrl, preview })
}

export function serializeDurableFunderShareOperation(
  mintUrl: string,
  preview: DurableFunderShareOperation['preview'],
): DurableFunderShareOperation {
  const operation = decodeDurableWalletOperation({
    schemaVersion: DURABLE_WALLET_OPERATION_SCHEMA_VERSION,
    kind: 'funder-share',
    unit: 'msat',
    mintUrl,
    preview,
    operationId: funderShareOperationId(mintUrl, preview),
  })
  if (operation.kind !== 'funder-share') throw new Error('Expected a funder share')
  return operation
}

function decodeFunderShareOperation(
  operation: Record<string, unknown>,
  preview: Record<string, unknown>,
): DurableFunderShareOperation {
  const fields = ['walletId', 'accountSubject', 'conditionId', 'amountMsat', 'plan']
  if (isNumericPage(preview.page)) fields.push('page')
  exactKeys(preview, fields)
  decodeDurableCustodyWalletId(preview.walletId)
  const { accountSubject, conditionId, amountMsat } = preview
  const plan = decodeDurableSeedDerivedOutputPlan(preview.plan)
  const points = new Set<string>()
  const secrets = new Set<string>()
  let total = 0
  for (const {
    blindedMessage: { amount, id, B_ },
    secret,
    ephemeralE,
  } of plan.outputs) {
    if (
      id !== plan.keysetId ||
      !/^0[23][0-9a-f]{64}$/.test(B_) ||
      !/^[1-9][0-9]*$/.test(amount) ||
      ephemeralE !== undefined ||
      // OutputData.serialize hex-encodes the UTF-8 bytes of the seed-derived hex secret.
      !/^(?:3[0-9]|6[1-6]){64}$/.test(secret) ||
      points.has(B_) ||
      secrets.has(secret)
    )
      throw new Error('Invalid funder share output')
    points.add(B_)
    secrets.add(secret)
    total += Number(amount)
  }
  if (
    operation.unit !== 'msat' ||
    typeof accountSubject !== 'string' ||
    !/^[0-9a-f]{64}$/.test(accountSubject) ||
    typeof conditionId !== 'string' ||
    !/^[0-9a-f]{1,128}$/.test(conditionId) ||
    (preview.page !== undefined && conditionId.length !== 64) ||
    !Number.isSafeInteger(amountMsat) ||
    amountMsat !== total ||
    operation.operationId !== funderShareOperationId(operation.mintUrl, preview)
  )
    throw new Error('Invalid durable funder share operation')
  return structuredClone(operation) as unknown as DurableFunderShareOperation
}

export function toDurableCustodyProofOperationInput(
  input: DurableWalletOperation,
): DurableCustodyProofOperationInput {
  const operation = decodeDurableWalletOperation(input)
  const metadataBase = {
    unit: operation.unit,
    [DURABLE_WALLET_OPERATION_METADATA_KEY]: structuredClone(operation),
  }
  switch (operation.kind) {
    case 'wallet-receive': {
      const outputGroups = {
        receive: operation.preview.keepOutputs.map(toCustodyOutput),
      }
      const policy = createDurableWalletProofTransition({
        inputSource: 'external',
        plannedOutputLabels: ['receive'],
        resultGroups: {
          receive: { kind: 'wallet', asset: operation.asset, reservedBy: null },
        },
      })
      return {
        operationId: operation.operationId,
        kind: operation.kind,
        mintUrl: operation.mintUrl,
        inputs: operation.preview.inputs.map(toCustodyProof),
        outputs: outputGroups,
        metadata: addDurableWalletProofTransitionMetadata(metadataBase, policy),
      }
    }
    case 'wallet-send': {
      const outputGroups = {
        send: operation.preview.sendOutputs.map(toCustodyOutput),
        keep: operation.preview.keepOutputs.map(toCustodyOutput),
      }
      const policy = createDurableWalletProofTransition({
        inputSource: 'wallet',
        plannedOutputLabels: Object.keys(outputGroups),
        resultGroups: {
          send: { kind: 'operation' },
          keep: { kind: 'wallet', asset: 'regular', reservedBy: null },
        },
        passthroughResultGroups: {
          keep: operation.preview.unselectedProofs.map(toCustodyProof),
        },
      })
      return {
        operationId: operation.operationId,
        kind: operation.kind,
        mintUrl: operation.mintUrl,
        inputs: operation.preview.inputs.map(toCustodyProof),
        outputs: outputGroups,
        metadata: addDurableWalletProofTransitionMetadata(metadataBase, policy),
      }
    }
    case 'funder-share':
    case 'wallet-mint': {
      const receive =
        operation.kind === 'funder-share'
          ? operation.preview.plan.outputs.map((o) =>
              toCustodyOutput(serializeOutput(deserializeCashuOutput(o))),
            )
          : operation.preview.outputData.map(toCustodyOutput)
      const outputs = { receive }
      const policy = createDurableWalletProofTransition({
        inputSource: 'external',
        plannedOutputLabels: ['receive'],
        resultGroups: {
          receive: { kind: 'wallet', asset: 'regular', reservedBy: null },
        },
      })
      return {
        operationId: operation.operationId,
        kind: operation.kind,
        mintUrl: operation.mintUrl,
        inputs: [],
        outputs,
        metadata: addDurableWalletProofTransitionMetadata(metadataBase, policy),
      }
    }
    case 'wallet-melt': {
      const outputs = { change: operation.preview.outputData.map(toCustodyOutput) }
      const policy = createDurableWalletProofTransition({
        inputSource: 'wallet',
        plannedOutputLabels: ['change'],
        resultGroups: {
          change: { kind: 'wallet', asset: 'regular', reservedBy: null },
        },
        resultCardinality: { change: 'prefix' },
      })
      return {
        operationId: operation.operationId,
        kind: operation.kind,
        mintUrl: operation.mintUrl,
        inputs: operation.preview.inputs.map(toCustodyProof),
        outputs,
        metadata: addDurableWalletProofTransitionMetadata(metadataBase, policy),
      }
    }
  }
}

export function requireDurableWalletOperationFromCustody(
  input: DurableCustodyProofOperationInput,
): DurableWalletOperation {
  const embedded = input.metadata?.[DURABLE_WALLET_OPERATION_METADATA_KEY]
  const operation = decodeDurableWalletOperation(embedded)
  const exact = toDurableCustodyProofOperationInput(operation)
  if (
    deriveDurableCustodyArtifactFingerprint(exact) !==
    deriveDurableCustodyArtifactFingerprint(input)
  ) {
    throw new Error('custody operation does not contain the exact persisted operation')
  }
  return operation
}

/** Validate the browser journal fields that bind a mint to its persisted SDK authority. */
export function requireDurableWalletMintJournal(input: {
  readonly operationId: string
  readonly kind: string
  readonly mintUrl: string
  readonly unit: unknown
  readonly outputs: DurableCustodyProofOperationInput['outputs']
  readonly metadata: Readonly<Record<string, unknown>>
}): DurableWalletMintOperation {
  const operation = requireMintOperation(
    decodeDurableWalletOperation(input.metadata[DURABLE_WALLET_OPERATION_METADATA_KEY]),
  )
  if (
    input.kind !== operation.kind ||
    input.operationId !== operation.operationId ||
    input.mintUrl !== operation.mintUrl ||
    input.unit !== operation.unit
  ) {
    throw new Error('durable wallet mint journal identity is foreign')
  }
  const expected = toDurableCustodyProofOperationInput(operation)
  if (
    deriveDurableCustodyArtifactFingerprint(input.outputs) !==
    deriveDurableCustodyArtifactFingerprint(expected.outputs)
  ) {
    throw new Error('durable wallet mint journal outputs conflict with persisted authority')
  }
  return operation
}

export function deriveDurableWalletOperationAuthority(
  input: DurableWalletOperation,
): DurableWalletOperationAuthority {
  const operation = decodeDurableWalletOperation(input)
  const custody = toDurableCustodyProofOperationInput(operation)
  return {
    requestFingerprint: deriveDurableCustodyArtifactFingerprint(operation),
    outputPlanFingerprint: deriveDurableCustodyArtifactFingerprint(custody.outputs),
  }
}

type DurableWalletReceiveOperationInputBase = {
  readonly operationId: string
  readonly mintUrl: string
  readonly unit: string
  readonly derivationRange?: {
    readonly keysetId: string
    readonly counterStart: number
    readonly counterCount: number
  } | null
}

export type DurableWalletReceiveOperationInput = DurableWalletReceiveOperationInputBase &
  (
    | { readonly asset?: 'regular'; readonly preview: SwapPreview }
    | {
        readonly asset: 'conditional'
        readonly preview: ConditionalSwapPreview
        readonly inputFeePpk: number
      }
  )

export function serializeDurableWalletReceiveOperation(
  input: DurableWalletReceiveOperationInput,
): DurableWalletReceiveOperation {
  const preview =
    input.asset === 'conditional'
      ? serializeConditionalReceivePreview(input.preview, input.inputFeePpk)
      : serializeReceivePreview(input.preview)
  return requireReceiveOperation(
    decodeDurableWalletOperation({
      schemaVersion: DURABLE_WALLET_OPERATION_SCHEMA_VERSION,
      operationId: input.operationId,
      kind: 'wallet-receive',
      asset: input.asset ?? 'regular',
      mintUrl: input.mintUrl,
      unit: input.unit,
      preview,
      derivationRange: input.derivationRange ?? null,
    }),
  )
}

/** Persist one exact wallet-send plan before the mint swap starts. */
export function serializeDurableWalletSendOperation(input: {
  readonly operationId: string
  readonly mintUrl: string
  readonly unit: string
  readonly preview: SwapPreview
}): DurableWalletSendOperation {
  const operation = decodeDurableWalletOperation({
    schemaVersion: DURABLE_WALLET_OPERATION_SCHEMA_VERSION,
    operationId: input.operationId,
    kind: 'wallet-send',
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: serializeSendPreview(input.preview),
  })
  if (operation.kind !== 'wallet-send') throw new Error('durable wallet operation is not a send')
  return operation
}

/**
 * Persist one exact msat wallet-melt plan before the mint request starts. A
 * BOLT11 melt has no request payload. An on-chain melt stores its NUT-30
 * `fee_index` in the request payload, so recovery sends the same option.
 */
export function serializeDurableWalletMeltOperation(input: {
  readonly operationId: string
  readonly mintUrl: string
  readonly unit: string
  readonly preview: MeltPreview<Pick<MeltQuoteBaseResponse, 'quote' | 'amount'>>
  readonly feeIndex?: number
}): DurableWalletMeltOperation {
  if (input.unit !== 'msat') {
    throw new Error('durable wallet melt requires msat')
  }
  const { method } = input.preview
  if (method !== 'bolt11' && method !== 'onchain') {
    throw new Error('durable wallet melt requires bolt11 or onchain')
  }
  if ((method === 'onchain') !== (input.feeIndex !== undefined)) {
    throw new Error('durable wallet melt fee index is required only for onchain')
  }
  const extraPayload = input.feeIndex === undefined ? {} : { fee_index: input.feeIndex }
  const operation = decodeDurableWalletOperation({
    schemaVersion: DURABLE_WALLET_OPERATION_SCHEMA_VERSION,
    operationId: input.operationId,
    kind: 'wallet-melt',
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: {
      method: input.preview.method,
      inputs: input.preview.inputs.map(serializeDurableWalletProof),
      outputData: input.preview.outputData.map(serializeMeltOutput),
      keysetId: input.preview.keysetId,
      quote: {
        quote: input.preview.quote.quote,
        amount: Amount.from(input.preview.quote.amount).toString(),
      },
      requestOptions: { preferAsync: false, extraPayload },
    },
  })
  if (operation.kind !== 'wallet-melt') {
    throw new Error('durable wallet operation is not a melt')
  }
  return operation
}

/** Rebuild the exact cashu-ts swap preview from persisted wallet-send authority. */
export function hydrateDurableWalletSendPreview(input: DurableWalletSendOperation): SwapPreview {
  const operation = requireSendOperation(decodeDurableWalletOperation(input))
  return {
    amount: Amount.from(operation.preview.amount),
    fees: Amount.from(operation.preview.fees),
    keysetId: operation.preview.keysetId,
    inputs: operation.preview.inputs.map(hydrateDurableWalletProof),
    sendOutputs: operation.preview.sendOutputs.map(hydrateOutput),
    keepOutputs: operation.preview.keepOutputs.map(hydrateOutput),
    unselectedProofs: operation.preview.unselectedProofs.map(hydrateDurableWalletProof),
  }
}

export function serializeDurableWalletMintOperation(input: {
  readonly operationId: string
  readonly mintUrl: string
  readonly unit: string
  readonly preview: MintPreview<Pick<{ quote: string; expiry?: number | null }, 'quote' | 'expiry'>>
}): DurableWalletMintOperation {
  const expiry = input.preview.quote.expiry
  const operation = decodeDurableWalletOperation({
    schemaVersion: DURABLE_WALLET_OPERATION_SCHEMA_VERSION,
    operationId: input.operationId,
    kind: 'wallet-mint',
    mintUrl: input.mintUrl,
    unit: input.unit,
    preview: {
      method: input.preview.method,
      quoteExpiryUnixSeconds: expiry === undefined ? null : expiry,
      payload: {
        quote: input.preview.payload.quote,
        outputs: input.preview.outputData.map((output) => ({
          amount: Amount.from(output.blindedMessage.amount).toString(),
          id: output.blindedMessage.id,
          B_: output.blindedMessage.B_,
        })),
        signature: input.preview.payload.signature ?? null,
      },
      outputData: input.preview.outputData.map(serializeOutput),
      keysetId: input.preview.keysetId,
    },
  })
  if (operation.kind !== 'wallet-mint') throw new Error('durable wallet operation is not a mint')
  return operation
}

/** Rebuild the exact cashu-ts mint preview from persisted SDK authority. */
export function hydrateDurableWalletMintPreview(
  input: DurableWalletMintOperation,
): MintPreview<{ quote: string; expiry?: number | null }> {
  const operation = decodeDurableWalletOperation(input)
  if (operation.kind !== 'wallet-mint') throw new Error('durable wallet operation is not a mint')
  const outputData = operation.preview.outputData.map(hydrateOutput)
  return {
    method: operation.preview.method,
    payload: {
      quote: operation.preview.payload.quote,
      outputs: outputData.map((output) => output.blindedMessage),
      ...(operation.preview.payload.signature === null
        ? {}
        : { signature: operation.preview.payload.signature }),
    },
    outputData,
    keysetId: operation.preview.keysetId,
    quote: {
      quote: operation.preview.payload.quote,
      ...(operation.preview.quoteExpiryUnixSeconds === null
        ? {}
        : { expiry: operation.preview.quoteExpiryUnixSeconds }),
    },
  }
}

export async function confirmedRestore(
  mint: Wallet['mint'],
  payload: Parameters<typeof mint.restore>[0],
) {
  const call = mint.requestWithStatus
  const result = await mint.restore(payload, call.request)
  if (call.status !== 200) throw new Error('Unconfirmed restore response')
  return result
}

/* NUT-09 can return any subset, including signatures for another denomination. */
export async function restoreSignedOnchainMintOutputs(
  wallet: Wallet,
  input: Parameters<DurableWalletMintExecutionInput['restoreExactOutputs']>[0],
): Promise<Proof[]> {
  if (wallet.mint.mintUrl !== input.mintUrl) throw new Error('Foreign restore wallet')
  return restoreSignedMintOutputs(wallet, input.unit, input.outputs.map(hydrateOutput))
}

export async function restoreSignedMintOutputs(
  wallet: Wallet,
  unit: string,
  outputs: OutputDataLike[],
) {
  const id = outputs[0]?.blindedMessage.id
  const requested = new Map(outputs.map((o) => [o.blindedMessage.B_, o]))
  if (!id || requested.size !== outputs.length || outputs.some((o) => o.blindedMessage.id !== id))
    throw new Error('Invalid restore request')
  const { outputs: answers, signatures } = await confirmedRestore(wallet.mint, {
    outputs: outputs.map((o) => o.blindedMessage),
  })
  if (!Array.isArray(answers) || !Array.isArray(signatures)) throw new Error('Bad restore')
  if (answers.length !== signatures.length) throw new Error('Invalid restore response')
  if (!answers.length) return []
  await wallet.ensureOperableKeysets([id])
  const keyset = wallet.getKeyset(id)
  if (keyset.unit !== unit || !keyset.verify()) throw new Error('Invalid restore keyset')
  const proofs = new Map<string, Proof>()
  for (const [i, answer] of answers.entries()) {
    const output = requested.get(answer.B_)
    requested.delete(answer.B_)
    const signature = signatures[i]!
    if (
      !output ||
      answer.id !== id ||
      (!answer.amount.equals(output.blindedMessage.amount) &&
        !answer.amount.equals(signature.amount))
    )
      throw new Error('Foreign restore output')
    // CDK echoes the requested amount. Verify the actual signature for conflict
    // evidence. The exact plan check excludes a different denomination from credit.
    const signed = signature.amount.equals(output.blindedMessage.amount)
      ? output
      : new OutputData(
          { ...answer, amount: signature.amount },
          output.blindingFactor,
          output.secret,
          output.ephemeralE,
        )
    proofs.set(answer.B_, signed.toProof(signature, keyset))
  }
  return outputs.flatMap((o) => proofs.get(o.blindedMessage.B_) ?? [])
}

/** Execute or recover a persisted mint without selecting fresh outputs. */
export async function runDurableWalletMintOperation(
  input: DurableWalletMintExecutionInput,
): Promise<DurableWalletMintExecutionResult> {
  if (input.mode !== 'execute' && input.mode !== 'recover') {
    throw new Error('durable wallet mint mode is invalid')
  }
  const snapshot = await loadExactMintSnapshot(input)
  const terminal = terminalMintResult(snapshot)
  if (terminal !== null) return terminal
  try {
    const proofs = await input.wallet.completeMint(
      hydrateDurableWalletMintPreview(snapshot.operation),
    )
    return persistExactMintResult(input.store, snapshot.operation, proofs)
  } catch (error) {
    if (
      input.mode !== 'recover' ||
      !(error instanceof StaleKeysetError || isDurableWalletMintDuplicateOutputsError(error))
    )
      throw error
    const quote = await readExactIssuedMintQuote(input.wallet, snapshot.operation)
    if (quote === null) return { state: 'nonterminal', proofs: [] }
    const proofs = await input.restoreExactOutputs({
      mintUrl: snapshot.operation.mintUrl,
      unit: snapshot.operation.unit,
      outputs: snapshot.operation.preview.outputData.map((output) => structuredClone(output)),
    })
    return persistExactMintResult(input.store, snapshot.operation, proofs)
  }
}

async function readExactIssuedMintQuote(
  wallet: DurableWalletMintExecutionInput['wallet'],
  operation: DurableWalletMintOperation,
): Promise<Pick<MintQuoteBolt11Response, 'quote' | 'state'> | null> {
  let mintUrl: string
  try {
    mintUrl = decodeCanonicalMintOrigin(wallet.mint.mintUrl)
  } catch {
    return null
  }
  if (mintUrl !== operation.mintUrl) return null
  try {
    const response = await wallet.checkMintQuote(operation.preview.payload.quote)
    if (
      !isRecord(response) ||
      response.quote !== operation.preview.payload.quote ||
      response.state !== 'ISSUED'
    ) {
      return null
    }
    return response as Pick<MintQuoteBolt11Response, 'quote' | 'state'>
  } catch {
    return null
  }
}

/** Match only the CDK response which proves our exact output plan is already signed. */
export function isDurableWalletMintDuplicateOutputsError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const candidate = error as { message?: unknown; name?: unknown; status?: unknown; code?: unknown }
  const message = typeof candidate.message === 'string' ? candidate.message : ''
  if (
    !message.includes('Invoice already paid or pending') &&
    !message.includes('Blinded message already signed or pending')
  ) {
    return false
  }
  return (
    candidate.name === 'MintOperationError' ||
    candidate.status === 400 ||
    typeof candidate.code === 'number'
  )
}

function loadExactMintSnapshot(
  input: DurableWalletMintExecutionInput,
): Promise<DurableWalletMintOperationSnapshot> {
  return input.store.loadOperation(input.operationId).then((snapshot) => {
    if (snapshot === null) throw new Error('durable wallet mint operation is absent')
    const operation = requireMintOperation(decodeDurableWalletOperation(snapshot.operation))
    if (operation.operationId !== input.operationId) {
      throw new Error('durable wallet mint operation identity is foreign')
    }
    assertCurrentMintAuthority(operation, input.currentPreview)
    return validateMintSnapshot({ ...snapshot, operation })
  })
}

function assertCurrentMintAuthority(
  persisted: DurableWalletMintOperation,
  currentPreview: DurableWalletMintExecutionInput['currentPreview'],
): void {
  if (
    currentPreview !== undefined &&
    deriveDurableCustodyArtifactFingerprint(
      serializeDurableWalletMintOperation({
        operationId: persisted.operationId,
        mintUrl: persisted.mintUrl,
        unit: persisted.unit,
        preview: currentPreview,
      }).preview,
    ) !== deriveDurableCustodyArtifactFingerprint(persisted.preview)
  ) {
    throw new Error('current wallet mint request conflicts with persisted authority')
  }
}

function validateMintSnapshot(
  snapshot: DurableWalletMintOperationSnapshot,
): DurableWalletMintOperationSnapshot {
  switch (snapshot.state) {
    case 'prepared':
      if (snapshot.result !== null) throw new Error('prepared wallet mint has a result')
      break
    case 'completed':
    case 'external-applied':
      if (snapshot.result === null) throw new Error('terminal wallet mint result is absent')
      break
    default:
      throw new Error('durable wallet mint state is invalid')
  }
  return snapshot
}

function terminalMintResult(
  snapshot: DurableWalletMintOperationSnapshot,
): DurableWalletMintExecutionResult | null {
  if (snapshot.state === 'prepared') return null
  return {
    state: snapshot.state,
    proofs: requireExactMintResult(snapshot.operation, snapshot.result!.receive),
  }
}

async function persistExactMintResult(
  store: DurableWalletMintOperationStore,
  operation: DurableWalletMintOperation,
  result: readonly Proof[],
): Promise<DurableWalletMintExecutionResult> {
  const receive = requireExactMintResult(operation, result)
  const state = await store.persistCompletedResult({ operation, result: { receive } })
  if (state !== 'completed' && state !== 'external-applied') {
    throw new Error('persisted wallet mint result was not completed')
  }
  return { state, proofs: receive }
}

/** Verify proofs from a mint or an exact restore against one persisted wallet-mint plan. */
export function verifyDurableWalletMintResult(
  operation: DurableWalletMintOperation,
  result: readonly Proof[],
): Proof[] {
  return requireExactMintResult(
    requireMintOperation(decodeDurableWalletOperation(operation)),
    result,
  )
}

function requireExactMintResult(
  operation: DurableWalletMintOperation,
  result: readonly Proof[],
): Proof[] {
  if (
    result.length === 0 ||
    result.length > DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX ||
    result.length !== operation.preview.outputData.length
  ) {
    throw new Error('durable wallet mint result does not match its exact output plan')
  }
  const bySecret = new Map(
    result.map((proof) => [proof.secret, serializeDurableWalletProof(proof)]),
  )
  if (bySecret.size !== result.length) {
    throw new Error('durable wallet mint result contains duplicate proofs')
  }
  return operation.preview.outputData.map((output) =>
    requirePlannedReceiveProof(output, bySecret.get(output.secret)),
  )
}

function serializeReceivePreview(preview: SwapPreview): DurableWalletSwapPreview {
  requireReceivePreviewCounts(preview.inputs, preview.sendOutputs, preview.keepOutputs)
  if ((preview.unselectedProofs?.length ?? 0) !== 0) {
    throw new Error('durable wallet receive cannot contain unselected proofs')
  }
  return {
    amount: Amount.from(preview.amount).toString(),
    fees: Amount.from(preview.fees).toString(),
    keysetId: preview.keysetId,
    inputs: preview.inputs.map(serializeDurableWalletProof),
    sendOutputs: [],
    keepOutputs: (preview.keepOutputs ?? []).map(serializeOutput),
    unselectedProofs: [],
  }
}

function serializeConditionalReceivePreview(
  preview: ConditionalSwapPreview,
  inputFeePpk: number,
): DurableWalletSwapPreview {
  if (!Number.isSafeInteger(inputFeePpk) || inputFeePpk < 0) {
    throw new Error('durable conditional receive keyset fee is invalid')
  }
  const groups = Object.keys(preview.outputDataByLabel)
  const outputs = preview.outputDataByLabel.receive
  if (
    groups.length !== 1 ||
    groups[0] !== 'receive' ||
    outputs === undefined ||
    outputs.length === 0
  ) {
    throw new Error('durable conditional receive preview has foreign output groups')
  }
  const inputTotal = Amount.sum(preview.inputs.map(({ amount }) => amount))
  const fees = Amount.from((BigInt(preview.inputs.length) * BigInt(inputFeePpk) + 999n) / 1000n)
  if (fees.greaterThanOrEqual(inputTotal)) {
    throw new Error('durable conditional receive fee consumes the input value')
  }
  const outputTotal = Amount.sum(outputs.map(({ blindedMessage }) => blindedMessage.amount))
  if (!outputTotal.equals(inputTotal.subtract(fees))) {
    throw new Error('durable conditional receive outputs do not conserve value after fees')
  }
  if (
    preview.inputs.some(({ id }) => id !== preview.keysetId) ||
    outputs.some(({ blindedMessage }) => blindedMessage.id !== preview.keysetId)
  ) {
    throw new Error('durable conditional receive keyset does not match its preview')
  }
  return {
    amount: inputTotal.toString(),
    fees: fees.toString(),
    keysetId: preview.keysetId,
    inputs: preview.inputs.map(serializeDurableWalletProof),
    sendOutputs: [],
    keepOutputs: outputs.map(serializeOutput),
    unselectedProofs: [],
  }
}

function serializeSendPreview(preview: SwapPreview): DurableWalletSwapPreview {
  const serialized: DurableWalletSwapPreview = {
    amount: Amount.from(preview.amount).toString(),
    fees: Amount.from(preview.fees).toString(),
    keysetId: preview.keysetId,
    inputs: preview.inputs.map(serializeDurableWalletProof),
    sendOutputs: (preview.sendOutputs ?? []).map(serializeOutput),
    keepOutputs: (preview.keepOutputs ?? []).map(serializeOutput),
    unselectedProofs: (preview.unselectedProofs ?? []).map(serializeDurableWalletProof),
  }
  decodeSwapPreview(serialized as unknown as Record<string, unknown>)
  if (serialized.sendOutputs.length === 0) {
    throw new Error('durable wallet send has no send outputs')
  }
  return serialized
}

function hydrateDurableWalletReceivePreview(input: DurableWalletReceiveOperation): SwapPreview {
  const operation = requireReceiveOperation(decodeDurableWalletOperation(input))
  return {
    amount: Amount.from(operation.preview.amount),
    fees: Amount.from(operation.preview.fees),
    keysetId: operation.preview.keysetId,
    inputs: operation.preview.inputs.map(hydrateDurableWalletProof),
    sendOutputs: [],
    keepOutputs: operation.preview.keepOutputs.map(hydrateOutput),
    unselectedProofs: [],
  }
}

function hydrateDurableConditionalReceivePreview(
  input: DurableWalletReceiveOperation,
): ConditionalSwapPreview {
  const operation = requireReceiveOperation(decodeDurableWalletOperation(input))
  if (operation.asset !== 'conditional') {
    throw new Error('durable wallet receive asset is not conditional')
  }
  return {
    keysetId: operation.preview.keysetId,
    inputs: operation.preview.inputs.map(hydrateDurableWalletProof),
    outputDataByLabel: {
      receive: operation.preview.keepOutputs.map(hydrateOutput),
    },
  }
}

/** Execute or recover a persisted send without selecting inputs or outputs again. */
export async function runDurableWalletSendOperation(
  input: DurableWalletSendExecutionInput,
): Promise<DurableWalletSendExecutionResult> {
  if (input.mode !== 'execute' && input.mode !== 'recover') {
    throw new Error('durable wallet send mode is invalid')
  }
  const snapshot = await loadExactSendSnapshot(input)
  const terminal = terminalSendResult(snapshot)
  if (terminal !== null) return terminal
  if (input.mode === 'execute') return submitPersistedSend(input, snapshot.operation)
  const inputs = snapshot.operation.preview.inputs
  const states = await input.wallet.checkProofsStates(
    inputs.map(({ id, secret }) => ({ id, secret })),
  )
  const classification = classifyExactInputStates(inputs, states)
  switch (classification.kind) {
    case 'spent':
      return restorePersistedSend(input, snapshot.operation)
    case 'unspent':
      return submitPersistedSend(input, snapshot.operation)
    case 'mismatch':
      throw new Error('durable wallet send proof-state response is foreign or incomplete')
    case 'mixed':
    case 'pending':
    case 'unknown-state':
      return { state: 'nonterminal', keep: [], send: [] }
  }
}

async function loadExactSendSnapshot(
  input: DurableWalletSendExecutionInput,
): Promise<DurableWalletSendOperationSnapshot> {
  const snapshot = await input.store.loadOperation(input.operationId)
  if (snapshot === null) throw new Error('durable wallet send operation is absent')
  const operation = requireSendOperation(decodeDurableWalletOperation(snapshot.operation))
  if (operation.operationId !== input.operationId) {
    throw new Error('durable wallet send operation identity is foreign')
  }
  assertCurrentSendAuthority(operation, input.currentPreview)
  return validateSendSnapshot({ ...snapshot, operation })
}

function assertCurrentSendAuthority(
  persisted: DurableWalletSendOperation,
  currentPreview: SwapPreview | undefined,
): void {
  if (
    currentPreview !== undefined &&
    deriveDurableCustodyArtifactFingerprint(serializeSendPreview(currentPreview)) !==
      deriveDurableCustodyArtifactFingerprint(persisted.preview)
  ) {
    throw new Error('current wallet send request conflicts with persisted authority')
  }
}

function validateSendSnapshot(
  snapshot: DurableWalletSendOperationSnapshot,
): DurableWalletSendOperationSnapshot {
  switch (snapshot.state) {
    case 'prepared':
      if (snapshot.result !== null) throw new Error('prepared wallet send has a result')
      break
    case 'completed':
    case 'external-applied':
      if (snapshot.result === null) throw new Error('terminal wallet send result is absent')
      break
    default:
      throw new Error('durable wallet send state is invalid')
  }
  return snapshot
}

function terminalSendResult(
  snapshot: DurableWalletSendOperationSnapshot,
): DurableWalletSendExecutionResult | null {
  if (snapshot.state === 'prepared') return null
  const result = verifyDurableWalletSendResult(snapshot.operation, snapshot.result!)
  return { state: snapshot.state, ...result }
}

async function submitPersistedSend(
  input: DurableWalletSendExecutionInput,
  operation: DurableWalletSendOperation,
): Promise<DurableWalletSendExecutionResult> {
  const result = await input.wallet.completeSwap(hydrateDurableWalletSendPreview(operation))
  return persistExactSendResult(input.store, operation, result)
}

async function restorePersistedSend(
  input: DurableWalletSendExecutionInput,
  operation: DurableWalletSendOperation,
): Promise<DurableWalletSendExecutionResult> {
  const restored = await input.restoreExactOutputs({
    mintUrl: operation.mintUrl,
    unit: operation.unit,
    outputs: {
      keep: operation.preview.keepOutputs.map((output) => structuredClone(output)),
      send: operation.preview.sendOutputs.map((output) => structuredClone(output)),
    },
  })
  return persistExactSendResult(input.store, operation, {
    keep: [...restored.keep, ...operation.preview.unselectedProofs.map(hydrateDurableWalletProof)],
    send: restored.send,
  })
}

async function persistExactSendResult(
  store: DurableWalletSendOperationStore,
  operation: DurableWalletSendOperation,
  result: Readonly<Record<'keep' | 'send', readonly Proof[]>>,
): Promise<DurableWalletSendExecutionResult> {
  const exact = verifyDurableWalletSendResult(operation, result)
  const state = await store.persistCompletedResult({ operation, result: exact })
  if (state !== 'completed' && state !== 'external-applied') {
    throw new Error('persisted wallet send result was not completed')
  }
  return { state, ...exact }
}

/** Verify exact keep and send proofs against one persisted wallet-send plan. */
export function verifyDurableWalletSendResult(
  operation: DurableWalletSendOperation,
  result: Readonly<Record<'keep' | 'send', readonly Proof[]>>,
): { keep: Proof[]; send: Proof[] } {
  if (!Array.isArray(result.keep) || !Array.isArray(result.send)) {
    throw new Error('durable wallet send result group is invalid')
  }
  const expectedKeep = [...operation.preview.keepOutputs, ...operation.preview.unselectedProofs]
  if (
    result.keep.length !== expectedKeep.length ||
    result.send.length !== operation.preview.sendOutputs.length ||
    // Count only the proofs that the mint signed. An earlier version also saved unselected proofs.
    operation.preview.keepOutputs.length + operation.preview.sendOutputs.length >
      DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX
  ) {
    throw new Error('durable wallet send result does not match its exact output plan')
  }
  const seen = new Set<string>()
  const exactGroup = (
    expected: readonly (DurableWalletOutputData | DurableWalletProof)[],
    proofs: readonly Proof[],
  ) => {
    const bySecret = new Map(
      proofs.map((proof) => [proof.secret, serializeDurableWalletProof(proof)]),
    )
    if (bySecret.size !== proofs.length)
      throw new Error('durable wallet send result contains duplicate proofs')
    return expected.map((entry) => {
      const proof = bySecret.get(entry.secret)
      if (proof === undefined || seen.has(proof.secret)) {
        throw new Error('durable wallet send result does not match its exact output plan')
      }
      seen.add(proof.secret)
      if ('blindedMessage' in entry) return requirePlannedReceiveProof(entry, proof)
      if (
        deriveDurableCustodyArtifactFingerprint(entry) !==
        deriveDurableCustodyArtifactFingerprint(proof)
      ) {
        throw new Error('durable wallet send result does not match its exact output plan')
      }
      return hydrateDurableWalletProof(proof)
    })
  }
  return {
    keep: exactGroup(expectedKeep, result.keep),
    send: exactGroup(operation.preview.sendOutputs, result.send),
  }
}

export async function runDurableWalletReceiveOperation(
  input: DurableWalletReceiveExecutionInput,
): Promise<DurableWalletReceiveExecutionResult> {
  if (input.mode !== 'execute' && input.mode !== 'recover') {
    throw new Error('durable wallet receive mode is invalid')
  }
  const snapshot = await loadExactReceiveSnapshot(input)
  const terminal = terminalReceiveResult(snapshot)
  if (terminal !== null) return terminal
  if (input.mode === 'execute') return submitPersistedReceive(input, snapshot.operation)
  return checkReceive(input, snapshot.operation)
}

async function checkReceive(
  input: DurableWalletReceiveExecutionInput,
  operation: DurableWalletReceiveOperation,
  refusalCode?: number,
): Promise<DurableWalletReceiveExecutionResult> {
  const inputs = operation.preview.inputs
  let states: readonly ProofState[]
  try {
    states = await input.wallet.checkProofsStates(inputs.map(({ id, secret }) => ({ id, secret })))
  } catch (error) {
    if (refusalCode === undefined) throw error
    return { state: 'nonterminal', proofs: [] }
  }
  const classification = classifyExactInputStates(inputs, states)
  switch (classification.kind) {
    case 'spent':
      return recoverSpentReceive(input, operation, 'recipient-spent')
    case 'unspent':
      if (refusalCode === undefined) return submitPersistedReceive(input, operation)
      if (FINAL_RECEIVE_REFUSAL_CODES.has(refusalCode))
        return recoverSpentReceive(input, operation, 'keyset-changed')
      return { state: 'nonterminal', proofs: [] }
    case 'mismatch':
      throw new Error('durable wallet receive proof-state response is foreign or incomplete')
    case 'mixed':
    case 'pending':
      if (classification.kind === 'mixed' && input.settle === 'reclaim') {
        const result = await recoverSpentReceive(input, operation, 'partly-spent')
        return result.state === 'partly-spent'
          ? { ...result, unspent: inputs.filter((_, i) => classification.states[i] === 'UNSPENT') }
          : result
      }

      if (input.settle === 'receive' && states.some(({ state }) => state === 'SPENT'))
        return recoverSpentReceive(input, operation, 'partly-spent')
      return { state: 'nonterminal', proofs: [] }
    case 'unknown-state':
      return { state: 'nonterminal', proofs: [] }
  }
}

/** An atomic swap cannot succeed after even one input was spent elsewhere. */
async function recoverSpentReceive(
  input: DurableWalletReceiveExecutionInput,
  operation: DurableWalletReceiveOperation,
  emptyState: ReceiveAbortReason,
): Promise<DurableWalletReceiveExecutionResult> {
  let restored: Readonly<Record<string, readonly Proof[]>>
  let receive: Proof[]
  try {
    restored = await input.restoreExactOutputs({
      mintUrl: operation.mintUrl,
      outputs: operation.preview.keepOutputs.map((output) => structuredClone(output)),
    })
    if (isExactEmptyReceiveResult(restored)) return { state: emptyState, proofs: [] }
    // Signed outputs conflict with a partial spend. Wait for a consistent reading.
    if (emptyState !== 'recipient-spent') return { state: 'nonterminal', proofs: [] }
    receive = verifyDurableWalletReceiveResult(operation, restored)
  } catch {
    // Transport, malformed, and partial restore evidence retain the operation for retry.
    return { state: 'nonterminal', proofs: [] }
  }
  return persistVerifiedReceiveResult(input.store, operation, receive)
}

function isExactEmptyReceiveResult(
  result: Readonly<Record<string, readonly Proof[]>>,
): result is Readonly<Record<'receive', readonly []>> {
  return (
    Object.keys(result).length === 1 && Array.isArray(result.receive) && result.receive.length === 0
  )
}

async function loadExactReceiveSnapshot(
  input: DurableWalletReceiveExecutionInput,
): Promise<DurableWalletReceiveOperationSnapshot> {
  const snapshot = await input.store.loadOperation(input.operationId)
  if (snapshot === null) throw new Error('durable wallet receive operation is absent')
  const operation = requireReceiveOperation(decodeDurableWalletOperation(snapshot.operation))
  if (operation.operationId !== input.operationId) {
    throw new Error('durable wallet receive operation identity is foreign')
  }
  assertCurrentReceiveAuthority(operation, input.currentPreview)
  return validateReceiveSnapshot({ ...snapshot, operation })
}

function assertCurrentReceiveAuthority(
  persisted: DurableWalletReceiveOperation,
  currentPreview: SwapPreview | undefined,
): void {
  if (
    currentPreview !== undefined &&
    deriveDurableCustodyArtifactFingerprint(serializeReceivePreview(currentPreview)) !==
      deriveDurableCustodyArtifactFingerprint(persisted.preview)
  ) {
    throw new Error('current wallet receive request conflicts with persisted authority')
  }
}

function validateReceiveSnapshot(
  snapshot: DurableWalletReceiveOperationSnapshot,
): DurableWalletReceiveOperationSnapshot {
  switch (snapshot.state) {
    case 'prepared':
      if (snapshot.result !== null) throw new Error('prepared wallet receive has a result')
      break
    case 'completed':
    case 'external-applied':
      if (snapshot.result === null) throw new Error('terminal wallet receive result is absent')
      break
    default:
      throw new Error('durable wallet receive state is invalid')
  }
  return snapshot
}

function terminalReceiveResult(
  snapshot: DurableWalletReceiveOperationSnapshot,
): DurableWalletReceiveExecutionResult | null {
  if (snapshot.state === 'prepared') return null
  return {
    state: snapshot.state,
    proofs: verifyDurableWalletReceiveResult(snapshot.operation, snapshot.result!),
  }
}

async function submitPersistedReceive(
  input: DurableWalletReceiveExecutionInput,
  operation: DurableWalletReceiveOperation,
): Promise<DurableWalletReceiveExecutionResult> {
  try {
    const result = await swapReceive(input, operation)
    return persistExactReceiveResult(input.store, operation, result)
  } catch (cause) {
    const failure = classifyCashuMintFailure(cause)
    if (!input.settle || failure.kind !== 'refusal') throw cause
    const checked = await checkReceive(input, operation, failure.code)
    if (checked.state === 'nonterminal') throw cause
    return isReceiveAbort(checked) ? { ...checked, cause } : checked
  }
}

async function swapReceive(
  input: DurableWalletReceiveExecutionInput,
  operation: DurableWalletReceiveOperation,
) {
  if (operation.asset === 'conditional') {
    if (input.wallet.completeConditionalSwap === undefined) {
      throw new Error('durable conditional wallet receive is unavailable')
    }
    const result = await input.wallet.completeConditionalSwap(
      hydrateDurableConditionalReceivePreview(operation),
    )
    if (Object.keys(result).length !== 1 || !Array.isArray(result.receive)) {
      throw new Error('durable conditional wallet receive result has foreign groups')
    }
    return result
  }
  const result = await input.wallet.completeSwap(hydrateDurableWalletReceivePreview(operation))
  if (result.send.length !== 0) {
    throw new Error('durable wallet receive mint result contains a foreign send group')
  }
  return { receive: result.keep }
}

async function persistExactReceiveResult(
  store: DurableWalletReceiveOperationStore,
  operation: DurableWalletReceiveOperation,
  result: Readonly<Record<string, readonly Proof[]>>,
): Promise<DurableWalletReceiveExecutionResult> {
  const receive = verifyDurableWalletReceiveResult(operation, result)
  return persistVerifiedReceiveResult(store, operation, receive)
}

async function persistVerifiedReceiveResult(
  store: DurableWalletReceiveOperationStore,
  operation: DurableWalletReceiveOperation,
  receive: Proof[],
): Promise<DurableWalletReceiveExecutionResult> {
  const state = await store.persistCompletedResult({ operation, result: { receive } })
  if (state !== 'completed' && state !== 'external-applied') {
    throw new Error('persisted wallet receive result was not completed')
  }
  return { state, proofs: receive }
}

/** Verify successor proofs against one persisted wallet-receive output plan. */
export function verifyDurableWalletReceiveResult(
  operation: DurableWalletReceiveOperation,
  result: Readonly<Record<string, readonly Proof[]>>,
): Proof[] {
  if (Object.keys(result).length !== 1 || !Array.isArray(result.receive)) {
    throw new Error('durable wallet receive result group is invalid')
  }
  if (result.receive.length > DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX) {
    throw new Error('durable wallet receive result proof limit exceeded')
  }
  if (result.receive.length !== operation.preview.keepOutputs.length) {
    throw new Error('durable wallet receive result does not match its exact output plan')
  }
  const bySecret = new Map(
    result.receive.map((proof) => [proof.secret, serializeDurableWalletProof(proof)]),
  )
  if (bySecret.size !== result.receive.length) {
    throw new Error('durable wallet receive result contains duplicate proofs')
  }
  return operation.preview.keepOutputs.map((output) =>
    requirePlannedReceiveProof(output, bySecret.get(output.secret)),
  )
}

function requirePlannedReceiveProof(
  output: DurableWalletOutputData,
  proof: DurableWalletProof | undefined,
): Proof {
  if (
    proof === undefined ||
    proof.id !== output.blindedMessage.id ||
    proof.amount !== output.blindedMessage.amount
  ) {
    throw new Error('durable wallet receive result does not match its exact output plan')
  }
  return hydrateDurableWalletProof(proof)
}

function decodeSwapPreview(
  value: Record<string, unknown>,
  maximumProofs = DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX,
): void {
  const receiveBounded = maximumProofs === DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX
  exactKeys(value, [
    'amount',
    'fees',
    'keysetId',
    'inputs',
    'sendOutputs',
    'keepOutputs',
    'unselectedProofs',
  ])
  requireAmount(value.amount, 'amount', false)
  requireAmount(value.fees, 'fees', true)
  assertCanonicalNut02V2KeysetId(value.keysetId, 'durable wallet swap keyset id')
  decodeArray(value.inputs, decodeProof, 'inputs', maximumProofs)
  decodeArray(
    value.sendOutputs,
    decodeOutput,
    'send outputs',
    receiveBounded ? maximumProofs : DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX,
  )
  decodeArray(
    value.keepOutputs,
    decodeOutput,
    'keep outputs',
    receiveBounded ? maximumProofs : DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX,
  )
  decodeArray(
    value.unselectedProofs,
    decodeProof,
    'unselected proofs',
    receiveBounded ? maximumProofs : DURABLE_CUSTODY_RESULT_PROOF_LIMIT_MAX,
  )
  if ((value.inputs as unknown[]).length === 0) {
    throw new Error('durable wallet swap inputs are empty')
  }
  assertOutputKeyset(
    [
      ...(value.sendOutputs as Record<string, unknown>[]),
      ...(value.keepOutputs as Record<string, unknown>[]),
    ],
    value.keysetId,
  )
  assertDistinctOutputs([
    ...(value.sendOutputs as Record<string, unknown>[]),
    ...(value.keepOutputs as Record<string, unknown>[]),
  ])
  assertDistinctProofs([
    ...(value.inputs as Record<string, unknown>[]),
    ...(value.unselectedProofs as Record<string, unknown>[]),
  ])
}

function requireReceivePreview(value: Record<string, unknown>): void {
  const keepOutputs = value.keepOutputs as Record<string, unknown>[]
  if (
    (value.sendOutputs as unknown[]).length !== 0 ||
    (value.unselectedProofs as unknown[]).length !== 0 ||
    keepOutputs.length === 0
  ) {
    throw new Error('durable wallet receive preview has foreign output groups')
  }
  if (
    keepOutputs.some(
      (output) =>
        typeof output.blindingFactor !== 'string' ||
        !/^(0|[1-9][0-9]*)$/.test(output.blindingFactor),
    )
  ) {
    throw new Error('durable wallet receive blinding factor is invalid')
  }
}

function requireConditionalReceiveOperation(operation: Record<string, unknown>): void {
  if (operation.unit !== 'msat') {
    throw new Error('durable conditional wallet receive requires msat')
  }
  const preview = operation.preview as DurableWalletSwapPreview
  const range = operation.derivationRange as DurableWalletReceiveOperation['derivationRange']
  if (range === null || range.keysetId !== preview.keysetId) {
    throw new Error('durable conditional wallet receive derivation range is missing')
  }
  if (preview.inputs.some(({ id }) => id !== preview.keysetId)) {
    throw new Error('durable conditional wallet receive inputs use a foreign keyset')
  }
  const inputTotal = Amount.sum(preview.inputs.map(({ amount }) => amount))
  const outputTotal = Amount.sum(
    preview.keepOutputs.map(({ blindedMessage }) => blindedMessage.amount),
  )
  const fees = Amount.from(preview.fees)
  if (fees.greaterThanOrEqual(inputTotal) || !outputTotal.equals(inputTotal.subtract(fees))) {
    throw new Error('durable conditional wallet receive preview does not conserve value')
  }
}

function decodeReceiveDerivationRange(value: unknown, preview: Record<string, unknown>): void {
  if (value === null) return
  if (!isRecord(value)) throw new Error('durable wallet receive derivation range is invalid')
  exactKeys(value, ['keysetId', 'counterStart', 'counterCount'])
  assertCanonicalNut02V2KeysetId(value.keysetId, 'durable wallet receive derivation keyset id')
  if (
    value.keysetId !== preview.keysetId ||
    !Number.isSafeInteger(value.counterStart) ||
    (value.counterStart as number) < 0 ||
    !Number.isSafeInteger(value.counterCount) ||
    (value.counterCount as number) <= 0 ||
    value.counterCount !== (preview.keepOutputs as unknown[]).length
  ) {
    throw new Error('durable wallet receive derivation range does not match its output plan')
  }
}

function decodeMintPreview(value: Record<string, unknown>): void {
  exactKeys(value, ['method', 'quoteExpiryUnixSeconds', 'payload', 'outputData', 'keysetId'])
  requireText(value.method, 'mint method')
  if (
    value.quoteExpiryUnixSeconds !== null &&
    (!Number.isSafeInteger(value.quoteExpiryUnixSeconds) ||
      (value.quoteExpiryUnixSeconds as number) < 0)
  ) {
    throw new Error('durable wallet quote expiry is invalid')
  }
  assertCanonicalNut02V2KeysetId(value.keysetId, 'durable wallet mint keyset id')
  if (!isRecord(value.payload)) throw new Error('durable wallet mint payload is invalid')
  exactKeys(value.payload, ['quote', 'outputs', 'signature'])
  requireText(value.payload.quote, 'quote')
  if (value.payload.signature !== null) {
    requireText(value.payload.signature, 'mint signature')
  }
  decodeArray(
    value.payload.outputs,
    decodeBlindedMessage,
    'mint outputs',
    DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  )
  decodeArray(
    value.outputData,
    decodeOutput,
    'mint output data',
    DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  )
  assertOutputKeyset(value.outputData as Record<string, unknown>[], value.keysetId)
  assertDistinctOutputs(value.outputData as Record<string, unknown>[])
  const payloadOutputs = value.payload.outputs as Record<string, unknown>[]
  const outputData = value.outputData as Array<{ blindedMessage: Record<string, unknown> }>
  if (
    payloadOutputs.length !== outputData.length ||
    payloadOutputs.some(
      (output, index) =>
        JSON.stringify(output) !== JSON.stringify(outputData[index]?.blindedMessage),
    )
  ) {
    throw new Error('durable wallet mint payload conflicts with output authority')
  }
}

function decodeMeltPreview(value: Record<string, unknown>): void {
  exactKeys(value, ['method', 'inputs', 'outputData', 'keysetId', 'quote', 'requestOptions'])
  requireText(value.method, 'melt method')
  assertCanonicalNut02V2KeysetId(value.keysetId, 'durable wallet melt keyset id')
  decodeArray(value.inputs, decodeProof, 'melt inputs', DURABLE_CUSTODY_INPUT_PROOF_LIMIT_MAX)
  decodeArray(
    value.outputData,
    // NUT-08 represents melt change with zero-valued blank outputs.
    (output) => decodeOutput(output, true),
    'melt output data',
    DURABLE_CUSTODY_BLINDED_OUTPUT_LIMIT_MAX,
  )
  if ((value.inputs as unknown[]).length === 0) {
    throw new Error('durable wallet melt inputs are empty')
  }
  assertOutputKeyset(value.outputData as Record<string, unknown>[], value.keysetId)
  assertDistinctOutputs(value.outputData as Record<string, unknown>[])
  if (!isRecord(value.quote)) throw new Error('durable wallet melt quote is invalid')
  exactKeys(value.quote, ['quote', 'amount'])
  requireText(value.quote.quote, 'quote')
  requireAmount(value.quote.amount, 'quote amount', false)
  if (!isRecord(value.requestOptions)) {
    throw new Error('durable wallet melt options are invalid')
  }
  exactKeys(value.requestOptions, ['preferAsync', 'extraPayload'])
  const { preferAsync, extraPayload } = value.requestOptions
  if (preferAsync !== false || !isRecord(extraPayload)) {
    throw new Error('durable wallet melt options are invalid')
  }
  switch (value.method) {
    case 'bolt11':
      exactKeys(extraPayload, [])
      return
    case 'onchain':
      // NUT-30 `fee_index`. The mint reads it as an unsigned 32-bit integer.
      exactKeys(extraPayload, ['fee_index'])
      if (
        !Number.isSafeInteger(extraPayload.fee_index) ||
        (extraPayload.fee_index as number) < 0 ||
        (extraPayload.fee_index as number) > 0xffff_ffff
      ) {
        throw new Error('durable wallet melt fee index is invalid')
      }
      return
    default:
      throw new Error('durable wallet melt method is unsupported')
  }
}

function decodeProof(value: unknown): void {
  if (!isRecord(value)) throw new Error('durable wallet proof is invalid')
  exactKeys(value, ['id', 'amount', 'secret', 'C', 'dleq', 'p2pkE', 'witness'])
  assertCanonicalNut02V2KeysetId(value.id, 'durable wallet proof keyset id')
  requireAmount(value.amount, 'proof amount', false)
  requireText(value.secret, 'proof secret')
  requireText(value.C, 'proof signature')
  if (value.dleq !== null) {
    if (!isRecord(value.dleq)) throw new Error('durable wallet proof DLEQ is invalid')
    exactKeys(value.dleq, ['e', 's', 'r'])
    requireText(value.dleq.e, 'DLEQ e')
    requireText(value.dleq.s, 'DLEQ s')
    if (value.dleq.r !== null) requireText(value.dleq.r, 'DLEQ r')
  }
  if (value.p2pkE !== null) requireText(value.p2pkE, 'proof p2pk value')
  if (value.witness !== null) decodeProofWitness(value.witness)
}

function decodeProofWitness(value: unknown): asserts value is DurableWalletProofWitness {
  if (typeof value === 'string') {
    requireText(value, 'proof witness')
    return
  }
  if (!isRecord(value)) throw new Error('durable wallet proof witness is invalid')
  const allowed = new Set(['preimage', 'signatures'])
  if (Object.keys(value).some((key) => !allowed.has(key))) {
    throw new Error('durable wallet proof witness contains foreign fields')
  }
  if ('preimage' in value) requireText(value.preimage, 'proof witness preimage')
  if ('signatures' in value) {
    decodeArray(
      value.signatures,
      (signature) => requireText(signature, 'proof witness signature'),
      'proof witness signatures',
      DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX,
    )
  }
  encodeBoundedDurableArtifact(value, DURABLE_CUSTODY_ARTIFACT_BYTES_MAX)
}

function decodeOutput(value: unknown, allowZeroBlindedAmount = false): void {
  if (!isRecord(value)) throw new Error('durable wallet output is invalid')
  exactKeys(value, ['blindedMessage', 'blindingFactor', 'secret', 'ephemeralE'])
  decodeBlindedMessage(value.blindedMessage, allowZeroBlindedAmount)
  requireText(value.blindingFactor, 'blinding factor')
  requireText(value.secret, 'output secret')
  if (value.ephemeralE !== null) requireText(value.ephemeralE, 'output ephemeral value')
}

function decodeBlindedMessage(value: unknown, allowZeroAmount = false): void {
  if (!isRecord(value)) throw new Error('durable wallet blinded message is invalid')
  exactKeys(value, ['amount', 'id', 'B_'])
  requireAmount(value.amount, 'blinded amount', allowZeroAmount)
  assertCanonicalNut02V2KeysetId(value.id, 'durable wallet blinded keyset id')
  requireText(value.B_, 'blinded message')
}

export function serializeDurableWalletProof(proof: Proof): DurableWalletProof {
  const serialized: DurableWalletProof = {
    id: proof.id,
    amount: Amount.from(proof.amount).toString(),
    secret: proof.secret,
    C: proof.C,
    dleq: proof.dleq == null ? null : { e: proof.dleq.e, s: proof.dleq.s, r: proof.dleq.r ?? null },
    p2pkE: proof.p2pk_e ?? null,
    witness:
      proof.witness === undefined
        ? null
        : (structuredClone(proof.witness) as DurableWalletProofWitness),
  }
  decodeProof(serialized)
  return serialized
}

/** Decode one persisted proof with the same strict codec used by wallet operations. */
export function decodeDurableWalletProof(value: unknown): DurableWalletProof {
  decodeProof(value)
  return structuredClone(value) as DurableWalletProof
}

export function hydrateDurableWalletProof(proof: DurableWalletProof): Proof {
  return {
    id: proof.id,
    amount: Amount.from(proof.amount),
    secret: proof.secret,
    C: proof.C,
    ...(proof.dleq === null
      ? {}
      : {
          dleq: {
            e: proof.dleq.e,
            s: proof.dleq.s,
            ...(proof.dleq.r === null ? {} : { r: proof.dleq.r }),
          },
        }),
    ...(proof.p2pkE === null ? {} : { p2pk_e: proof.p2pkE }),
    ...(proof.witness === null
      ? {}
      : { witness: structuredClone(proof.witness) as Proof['witness'] }),
  }
}

function serializeOutput(output: OutputDataLike): DurableWalletOutputData {
  return serializeOutputWithZeroPolicy(output, false)
}

function serializeMeltOutput(output: OutputDataLike): DurableWalletOutputData {
  return serializeOutputWithZeroPolicy(output, true)
}

function serializeOutputWithZeroPolicy(
  output: OutputDataLike,
  allowZeroAmount: boolean,
): DurableWalletOutputData {
  const serialized = serializeDurableCustodyOutput(output)
  const durable: DurableWalletOutputData = {
    blindedMessage: {
      amount: Amount.from(output.blindedMessage.amount).toString(),
      id: serialized.blindedMessage.id,
      B_: serialized.blindedMessage.B_,
    },
    blindingFactor: serialized.blindingFactor,
    secret: serialized.secret,
    ephemeralE: serialized.ephemeralE ?? null,
  }
  decodeOutput(durable, allowZeroAmount)
  return durable
}

function hydrateOutput(output: DurableWalletOutputData): OutputData {
  return deserializeDurableCustodyOutput({
    blindedMessage: { ...output.blindedMessage },
    blindingFactor: output.blindingFactor,
    secret: output.secret,
    ...(output.ephemeralE === null ? {} : { ephemeralE: output.ephemeralE }),
  })
}

function requireReceivePreviewCounts(
  inputs: readonly Proof[],
  sendOutputs: readonly OutputDataLike[] | undefined,
  keepOutputs: readonly OutputDataLike[] | undefined,
): void {
  if (
    inputs.length === 0 ||
    inputs.length > DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX ||
    (sendOutputs?.length ?? 0) !== 0 ||
    (keepOutputs?.length ?? 0) === 0 ||
    (keepOutputs?.length ?? 0) > DURABLE_WALLET_RECEIVE_PROOF_LIMIT_MAX
  ) {
    throw new Error('durable wallet receive preview exceeds its 512-proof limit')
  }
}

function requireReceiveOperation(operation: DurableWalletOperation): DurableWalletReceiveOperation {
  if (operation.kind !== 'wallet-receive') {
    throw new Error('durable wallet operation is not a receive')
  }
  return operation
}

function requireSendOperation(operation: DurableWalletOperation): DurableWalletSendOperation {
  if (operation.kind !== 'wallet-send') {
    throw new Error('durable wallet operation is not a send')
  }
  return operation
}

function requireMintOperation(operation: DurableWalletOperation): DurableWalletMintOperation {
  if (operation.kind !== 'wallet-mint') {
    throw new Error('durable wallet operation is not a mint')
  }
  return operation
}

export function deriveDurableWalletProofY(proof: DurableWalletProof): string {
  assertCanonicalNut02V2KeysetId(proof.id, 'durable wallet proof keyset id')
  const secret = new TextEncoder().encode(proof.secret)
  return hashToCurve(secret).toHex(true)
}

function toCustodyProof(proof: DurableWalletProof) {
  return {
    id: proof.id,
    amount: Number(proof.amount),
    secret: proof.secret,
    C: proof.C,
    ...(proof.dleq === null ? {} : { dleq: structuredClone(proof.dleq) }),
    ...(proof.p2pkE === null ? {} : { p2pk_e: proof.p2pkE }),
    ...(proof.witness === null ? {} : { witness: proof.witness }),
  }
}

function toCustodyOutput(output: DurableWalletOutputData) {
  return {
    blindedMessage: {
      amount: Number(output.blindedMessage.amount),
      id: output.blindedMessage.id,
      B_: output.blindedMessage.B_,
    },
    blindingFactor: output.blindingFactor,
    secret: output.secret,
    ...(output.ephemeralE === null ? {} : { ephemeralE: output.ephemeralE }),
  }
}

function decodeArray(
  value: unknown,
  decode: (item: unknown) => void,
  label: string,
  maximumLength: number,
): void {
  if (!Array.isArray(value) || value.length > maximumLength) {
    throw new Error(`durable wallet ${label} are invalid`)
  }
  value.forEach((item) => decode(item))
}

function assertDistinctProofs(proofs: readonly Record<string, unknown>[]): void {
  const ids = proofs.map((proof) => `${String(proof.id)}:${String(proof.secret)}`)
  if (new Set(ids).size !== ids.length) {
    throw new Error('durable wallet operation contains duplicate proofs')
  }
}

function assertOutputKeyset(outputs: readonly Record<string, unknown>[], expected: unknown): void {
  if (
    outputs.some(
      (output) => !isRecord(output.blindedMessage) || output.blindedMessage.id !== expected,
    )
  ) {
    throw new Error('durable wallet output keyset is invalid')
  }
}

function assertDistinctOutputs(outputs: readonly Record<string, unknown>[]): void {
  const ids = outputs.map((output) => {
    if (!isRecord(output.blindedMessage)) return ''
    return `${String(output.secret)}:${String(output.blindedMessage.B_)}`
  })
  if (new Set(ids).size !== ids.length) {
    throw new Error('durable wallet operation contains duplicate outputs')
  }
}

function requireAmount(value: unknown, label: string, allowZero: boolean): void {
  if (
    typeof value !== 'string' ||
    !/^(0|[1-9][0-9]*)$/.test(value) ||
    (!allowZero && value === '0')
  ) {
    throw new Error(`durable wallet ${label} is invalid`)
  }
}

function requireText(value: unknown, label: string): asserts value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 16 * 1_024) {
    throw new Error(`durable wallet ${label} is invalid`)
  }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const allowed = new Set(keys)
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !allowed.has(key))
  ) {
    throw new Error('durable wallet operation contains foreign fields')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
  )
}
