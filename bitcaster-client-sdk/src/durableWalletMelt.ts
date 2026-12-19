import {
  Amount,
  isMintOperationError,
  type MeltPreview,
  type MeltQuoteBaseResponse,
  type MeltQuoteResponse,
  type OutputDataLike,
  type Proof,
  type ProofState,
  type SerializedBlindedSignature,
} from '@cashu/cashu-ts'
import { deserializeDurableCustodyOutput } from './durableCustodyProofOperation.ts'
import {
  decodeDurableWalletOperation,
  hydrateDurableWalletProof,
  type DurableWalletMeltOperation,
} from './durableWalletOperation.ts'
import { classifyExactInputStates } from './exactInputStates.ts'
import { isMintAmountOutsideLimitError } from './mintPaymentLimits.ts'

export type DurableWalletMeltResultState = 'none' | 'verified-staged' | 'applied'

export interface DurableWalletMeltOperationStore {
  /** Return the exact change already applied by custody. */
  readAppliedResult(): Promise<readonly Proof[]>
  /** Finish custody admission for the exact staged result, then return its saved change. */
  applyStagedResult(): Promise<readonly Proof[]>
  /** Verify, stage, and admit change returned by an authenticated paid response. */
  stageAndApplyPaidChange(
    change: readonly Proof[],
    outpoint?: string | null,
  ): Promise<readonly Proof[]>
  /**
   * Release the exact reservation after an explicit unpaid response or a
   * limit refusal. In the same commit, retire `spentInputs`: these inputs
   * read SPENT in NUT-07, so selection must not offer them again.
   */
  releaseUnpaidReservation(spentInputs: readonly Proof[]): Promise<void>
  /**
   * Durably save the final mint failure answer to the saved request, then
   * resolve. The runner calls it after the answer and before any other read
   * or the release. Read the saved answer back as `failureAnswer`.
   */
  recordFailureAnswer(reason: DurableWalletMeltUnpaidReason): Promise<void>
}

/** The saved melt request options. Pass them to cashu-ts `completeMelt` unchanged. */
export type DurableWalletMeltRequestOptions =
  DurableWalletMeltOperation['preview']['requestOptions']

export interface DurableWalletMeltTransport {
  ensureOperableKeysets?(ids: string[]): Promise<void>
  completeMelt(
    preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
    options: DurableWalletMeltRequestOptions,
  ): Promise<{
    readonly quote: { readonly quote: string; readonly state: string; readonly outpoint?: unknown }
    readonly change?: readonly Proof[]
  }>
  checkMeltQuote(
    method: string,
    quote: string,
  ): Promise<
    Pick<MeltQuoteBaseResponse, 'quote' | 'state'> & {
      readonly state: string
      readonly change?: readonly SerializedBlindedSignature[]
      /** NUT-30 `txid:vout` of an on-chain payment. */
      readonly outpoint?: unknown
    }
  >
  createMeltChangeProofs(
    outputData: OutputDataLike[],
    changeSigs: SerializedBlindedSignature[],
  ): readonly Proof[]
  /** NUT-07 states of the inputs. */
  checkProofsStates(proofs: Array<Pick<Proof, 'id' | 'secret'>>): Promise<readonly ProofState[]>
}

/**
 * Status reads while a payment request stays open. A mint can hold the
 * request until its Lightning payment ends, but it can learn that end only
 * when a client reads the quote status (NUT-05). The reads change no custody.
 */
export interface DurableWalletMeltStatusWatch {
  /** Delay before each status read. */
  readonly intervalMs?: number
  /** Resolve after `ms`, or at once when `signal` aborts. */
  readonly wait?: (ms: number, signal: AbortSignal) => Promise<void>
  /** Called when a status read finds the open payment pending. */
  readonly onPending?: () => void
}

export const DURABLE_WALLET_MELT_STATUS_INTERVAL_MS = 3_000

export interface DurableWalletMeltExecutionInput {
  readonly mode: 'execute' | 'recover'
  readonly operation: DurableWalletMeltOperation
  readonly resultState: DurableWalletMeltResultState
  /**
   * The answer that `recordFailureAnswer` saved, or null. A record without
   * the fact reads null. After the answer, the saved request does not go out
   * again: an unpaid quote releases the reservation.
   */
  readonly failureAnswer: DurableWalletMeltUnpaidReason | null
  readonly transport: DurableWalletMeltTransport
  readonly store: DurableWalletMeltOperationStore
  readonly statusWatch?: DurableWalletMeltStatusWatch
}

export interface DurableWalletOnchainMeltOperationStore extends DurableWalletMeltOperationStore {
  /**
   * Durably save that the mint answered PENDING for this operation, then
   * resolve. The runner calls it before it returns a pending result while
   * `pendingSeen` is false, so it must be idempotent. Read the saved fact
   * back as `pendingSeen`.
   */
  recordPendingSeen(outpoint?: string | null): Promise<void>
}

export interface DurableWalletOnchainMeltExecutionInput extends DurableWalletMeltExecutionInput {
  readonly store: DurableWalletOnchainMeltOperationStore
  /** True after `recordPendingSeen` was saved. A record without the fact reads false. */
  readonly pendingSeen: boolean
}

/**
 * The payment was submitted, but no final quote state is known. The
 * reservation stays, and recovery reads the quote again. `cause` holds the
 * submission failure when there was one.
 */
export class DurableWalletMeltUnsettledError extends Error {
  constructor(message: string, options?: { readonly cause?: unknown }) {
    super(message, options)
    this.name = 'DurableWalletMeltUnsettledError'
  }
}

/**
 * The mint answered with the status of another quote. This is a corrupt
 * answer, not a refusal of the payment: the reservation stays, and recovery
 * reads the exact quote again.
 */
export class DurableWalletMeltForeignQuoteError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'DurableWalletMeltForeignQuoteError'
  }
}

const MELT_PENDING_MESSAGE = 'wallet melt remains pending'

/**
 * Why a melt ended as unpaid. `mint-limit`: the mint refused it for its payment
 * limit (11006). `payment-failed`: the mint answered that the quote is unpaid,
 * or that the payment failed (20004) and the quote then read unpaid.
 * `mint-refused`: the mint refused the request before the payment with a
 * definite code, and the quote then read unpaid.
 */
export type DurableWalletMeltUnpaidReason = 'mint-limit' | 'payment-failed' | 'mint-refused'

const UNPAID_REASONS: Readonly<Record<DurableWalletMeltUnpaidReason, true>> = {
  'mint-limit': true,
  'payment-failed': true,
  'mint-refused': true,
}

/** Decode a saved failure answer: null or one known reason. Any other value is refused. */
export function decodeDurableWalletMeltFailureAnswer(
  value: unknown,
): DurableWalletMeltUnpaidReason | null {
  if (value === null) return null
  if (typeof value === 'string' && Object.hasOwn(UNPAID_REASONS, value)) {
    return value as DurableWalletMeltUnpaidReason
  }
  throw new Error('durable wallet melt failure answer is invalid')
}

export type DurableWalletMeltExecutionResult =
  | { readonly state: 'paid'; readonly proofs: readonly Proof[] }
  | {
      readonly state: 'unpaid'
      readonly unpaidReason: DurableWalletMeltUnpaidReason
      readonly proofs: readonly []
    }

/**
 * The mint accepted an on-chain payment and waits for its confirmations. This
 * is a normal state that can last hours: the reservation stays, and recovery
 * reads the quote again without a new request. `outpoint` is `txid:vout` once
 * the mint broadcasts the transaction.
 */
export type DurableWalletOnchainMeltExecutionResult =
  | DurableWalletMeltExecutionResult
  | { readonly state: 'pending'; readonly outpoint: string | null; readonly proofs: readonly [] }

/** Internal result. `cause` keeps the submission failure that a BOLT11 melt reports. */
type MeltOutcome =
  | DurableWalletMeltExecutionResult
  | {
      readonly state: 'pending'
      readonly outpoint: string | null
      readonly proofs: readonly []
      readonly cause?: unknown
    }

/**
 * Execute or recover one persisted BOLT11 melt without changing its quote or
 * output authority. A pending payment is not over, and it throws
 * `DurableWalletMeltUnsettledError`.
 */
export async function runDurableWalletMeltOperation(
  input: DurableWalletMeltExecutionInput,
): Promise<DurableWalletMeltExecutionResult> {
  const outcome = await runMelt(input, 'bolt11')
  if (outcome.state !== 'pending') return outcome
  throw outcome.cause === undefined
    ? new DurableWalletMeltUnsettledError(MELT_PENDING_MESSAGE)
    : unsettled(outcome.cause)
}

/**
 * Execute or recover one persisted NUT-30 on-chain melt with its saved
 * `fee_index`. A PENDING quote returns the pending state.
 */
export async function runDurableWalletOnchainMeltOperation(
  input: DurableWalletOnchainMeltExecutionInput,
): Promise<DurableWalletOnchainMeltExecutionResult> {
  if (typeof input.pendingSeen !== 'boolean') {
    throw new Error('durable wallet melt pending fact is invalid')
  }
  // After PENDING, the saved request must not go out again. A caller that asks
  // to execute gets the recovery, which reads the quote first.
  const run =
    input.pendingSeen && input.mode === 'execute' ? { ...input, mode: 'recover' as const } : input
  const outcome = await runMelt(run, 'onchain', input.pendingSeen)
  if (outcome.state !== 'pending') return outcome
  if (!input.pendingSeen) {
    try {
      await input.store.recordPendingSeen(outcome.outpoint)
    } catch {
      // The payment is still pending. Without the fact, the next recovery
      // sends the exact saved request again on an unpaid quote.
    }
  }
  return { state: 'pending', outpoint: outcome.outpoint, proofs: [] }
}

async function runMelt(
  input: DurableWalletMeltExecutionInput,
  method: DurableWalletMeltOperation['preview']['method'],
  pendingSeen = false,
): Promise<MeltOutcome> {
  if (input.mode !== 'execute' && input.mode !== 'recover') {
    throw new Error('durable wallet melt mode is invalid')
  }
  const operation = requireMeltOperation(input.operation)
  if (operation.preview.method !== method) {
    throw new Error(`durable wallet melt runner requires ${method}`)
  }
  const failureAnswer = decodeDurableWalletMeltFailureAnswer(input.failureAnswer)

  switch (input.resultState) {
    case 'applied':
      return { state: 'paid', proofs: await paidOrUnsettled(() => input.store.readAppliedResult()) }
    case 'verified-staged':
      return { state: 'paid', proofs: await paidOrUnsettled(() => input.store.applyStagedResult()) }
    case 'none':
      break
    default:
      throw new Error('durable wallet melt result state is invalid')
  }

  const preview = hydrateDurableWalletMeltPreview(operation)
  // After a final failure answer, the saved request must not go out again.
  if (input.mode === 'execute' && failureAnswer === null) {
    return submitMelt(input, operation, preview)
  }
  return recoverMelt(input, operation, preview, failureAnswer, pendingSeen)
}

/** Rebuild the exact saved NUT-08 request. */
export function hydrateDurableWalletMeltPreview(
  value: DurableWalletMeltOperation,
): MeltPreview<Pick<MeltQuoteResponse, 'quote'>> {
  const operation = requireMeltOperation(value)
  return {
    method: operation.preview.method,
    inputs: operation.preview.inputs.map(hydrateDurableWalletProof),
    outputData: operation.preview.outputData.map(({ ephemeralE, ...output }) =>
      deserializeDurableCustodyOutput({
        ...output,
        ...(ephemeralE === null ? {} : { ephemeralE }),
      }),
    ),
    keysetId: operation.preview.keysetId,
    quote: { quote: operation.preview.quote.quote },
  }
}

async function submitMelt(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
): Promise<MeltOutcome> {
  let response: Awaited<ReturnType<DurableWalletMeltTransport['completeMelt']>>
  try {
    response = await completeWithStatusWatch(input, operation, preview)
  } catch (error) {
    return settleFailedSubmission(input, operation, preview, error)
  }
  if (response.quote.quote !== operation.preview.quote.quote) {
    throw new DurableWalletMeltForeignQuoteError('wallet melt response quote is foreign')
  }
  switch (response.quote.state) {
    case 'PAID':
      return applyPaidChange(input, response.change ?? [], response.quote.outpoint)
    case 'UNPAID':
      return releaseAfterAnswer(input, preview, 'payment-failed')
    default:
      return pendingOrUnsettled(response.quote)
  }
}

/** Send the saved request, and read the quote status while the request stays open. */
async function completeWithStatusWatch(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
): Promise<Awaited<ReturnType<DurableWalletMeltTransport['completeMelt']>>> {
  const stop = new AbortController()
  void watchOpenPayment(input, operation, stop.signal)
  try {
    return await input.transport.completeMelt(preview, operation.preview.requestOptions)
  } finally {
    stop.abort()
  }
}

async function watchOpenPayment(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
  signal: AbortSignal,
): Promise<void> {
  const watch = input.statusWatch ?? {}
  const wait = watch.wait ?? waitOrAbort
  const intervalMs = watch.intervalMs ?? DURABLE_WALLET_MELT_STATUS_INTERVAL_MS
  const quote = operation.preview.quote.quote
  try {
    while (true) {
      await wait(intervalMs, signal)
      if (signal.aborted) return
      const status = await input.transport
        .checkMeltQuote(operation.preview.method, quote)
        .catch(() => null)
      if (signal.aborted) return
      // The open request carries the result. A read only reports progress.
      if (status?.quote === quote && status.state === 'PENDING') watch.onPending?.()
    }
  } catch {
    // The watch only reports progress. The payment request carries the result.
  }
}

function waitOrAbort(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    signal.addEventListener('abort', done, { once: true })
    function done() {
      clearTimeout(timer)
      signal.removeEventListener('abort', done)
      resolve()
    }
  })
}

/**
 * Recovery sends the saved request again only while the quote reads unpaid and
 * no final answer to the request is saved. That happens after a reload or a
 * crash while the request was open, after a request that ended without a mint
 * answer, and after a final answer that was not saved. The mint answers the
 * repeated request: a final failure answer releases the reservation, so
 * recovery sends at most one more payment attempt for each such interruption.
 *
 * A saved final failure answer (`failureAnswer`) ends the request. An unpaid
 * quote is then a failed payment: recovery releases the reservation and sends
 * nothing. The runner saves the answer before any other read, so a stop after
 * the answer cannot cause a second payment attempt.
 *
 * `pendingSeen` does the same for an on-chain melt. The mint answered PENDING,
 * so it held the inputs. CDK moves a quote from PENDING back to UNPAID only in
 * the rollback that also frees those inputs.
 */
async function recoverMelt(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
  failureAnswer: DurableWalletMeltUnpaidReason | null,
  pendingSeen: boolean,
): Promise<MeltOutcome> {
  let status: Awaited<ReturnType<typeof checkExactQuote>>
  try {
    status = await checkExactQuote(input, operation)
  } catch (error) {
    // The saved request can already be paid. Without a reading it stays unsettled.
    if (error instanceof DurableWalletMeltForeignQuoteError) throw error
    throw unsettled(error)
  }
  if (status.state === 'PAID') {
    return recoverPaidChange(input, preview, status.change ?? [], status.outpoint)
  }
  if (status.state !== 'UNPAID') return pendingOrUnsettled(status)
  if (failureAnswer !== null) return releaseUnpaid(input, preview, failureAnswer)
  if (pendingSeen) return releaseUnpaid(input, preview, 'payment-failed')

  let response: Awaited<ReturnType<DurableWalletMeltTransport['completeMelt']>>
  try {
    response = await completeWithStatusWatch(input, operation, preview)
  } catch (error) {
    return settleFailedSubmission(input, operation, preview, error)
  }
  if (response.quote.quote !== operation.preview.quote.quote) {
    throw new DurableWalletMeltForeignQuoteError('wallet melt response quote is foreign')
  }
  if (response.quote.state === 'PAID') {
    return applyPaidChange(input, response.change ?? [], response.quote.outpoint)
  }
  if (response.quote.state === 'UNPAID') {
    return releaseAfterAnswer(input, preview, 'payment-failed')
  }
  return pendingOrUnsettled(response.quote)
}

const OUTPOINT = /^[0-9a-f]{64}:\d{1,10}$/

function readOutpoint(value: unknown): string | null {
  return typeof value === 'string' && OUTPOINT.test(value) ? value : null
}

/**
 * A PENDING quote is a normal state: the mint is paying it. Every other state
 * that is not final leaves the payment unsettled. Both keep the reservation.
 */
function pendingOrUnsettled(
  quote: { readonly state: string; readonly outpoint?: unknown },
  cause?: unknown,
): MeltOutcome {
  if (quote.state !== 'PENDING') {
    throw cause === undefined
      ? new DurableWalletMeltUnsettledError(MELT_PENDING_MESSAGE)
      : unsettled(cause)
  }
  // The outpoint is shown to the user only. A malformed value is dropped.
  const outpoint = readOutpoint(quote.outpoint)
  return { state: 'pending', outpoint, proofs: [], ...(cause === undefined ? {} : { cause }) }
}

/**
 * Settle a submission without a payment response from a fresh quote status.
 *
 * A limit refusal (11006) or another definite refusal says that the mint did
 * not start this payment. A payment failure (20004) says that the mint tried
 * the payment and it failed. These are final mint answers to this request, so
 * the request is no longer in progress: the answer is saved first, and a fresh
 * unpaid status releases the reservation. After every other failure the
 * request can still be in progress, and an unpaid status releases nothing.
 */
async function settleFailedSubmission(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
  failure: unknown,
): Promise<MeltOutcome> {
  const reason = finalUnpaidReason(failure)
  if (reason !== null) await saveFailureAnswer(input, reason, failure)
  let status: Awaited<ReturnType<typeof checkExactQuote>>
  try {
    status = await checkExactQuote(input, operation)
  } catch (error) {
    if (error instanceof DurableWalletMeltForeignQuoteError) throw error
    throw unsettled(failure)
  }
  if (status.state === 'PAID') {
    return recoverPaidChange(input, preview, status.change ?? [], status.outpoint)
  }
  if (status.state === 'UNPAID' && reason !== null) {
    return releaseUnpaid(input, preview, reason, failure)
  }
  return pendingOrUnsettled(status, failure)
}

/**
 * Save a final failure answer. A save that fails keeps the reservation, and
 * the error names `failure` when there was one.
 */
async function saveFailureAnswer(
  input: DurableWalletMeltExecutionInput,
  reason: DurableWalletMeltUnpaidReason,
  failure?: unknown,
): Promise<void> {
  try {
    await input.store.recordFailureAnswer(reason)
  } catch (error) {
    throw unsettled(failure ?? error)
  }
}

/** Save an UNPAID melt response as the final answer, then release. */
async function releaseAfterAnswer(
  input: DurableWalletMeltExecutionInput,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
  reason: DurableWalletMeltUnpaidReason,
): Promise<DurableWalletMeltExecutionResult> {
  await saveFailureAnswer(input, reason)
  return releaseUnpaid(input, preview, reason)
}

/** NUT error 20004: the mint tried the Lightning payment and it failed. */
const MINT_PAYMENT_FAILED_ERROR_CODE = 20004

/**
 * NUT error codes that the CDK melt handler returns only when it refuses the
 * request before it dispatches the payment. The mint then rolls back the input
 * reservation. A few of these codes can also come after a confirmed payment,
 * but such a quote never reads unpaid, and only an unpaid reading releases.
 * Codes that can mean that a request still holds the inputs or the quote
 * (11002, 11004, 20005) and mint-internal codes (50000) are not listed.
 */
const DEFINITE_MELT_REFUSAL_CODES: ReadonlySet<number> = new Set([
  10001, // token not verified
  11001, // token already spent
  11005, // transaction unbalanced
  11007, // duplicate inputs
  11008, // duplicate outputs
  11009, // multiple units
  11010, // unit mismatch
  11014, // too many inputs
  11015, // too many outputs
  12001, // keyset not found
  12002, // keyset inactive
  12003, // keyset expired
  13017, // outputs must use a regular keyset
  20006, // invoice already paid
  20008, // witness missing or invalid
])

function finalUnpaidReason(failure: unknown): DurableWalletMeltUnpaidReason | null {
  if (isMintAmountOutsideLimitError(failure)) return 'mint-limit'
  // cashu-ts wraps a keyset refusal (12000 to 12999) of the mint in StaleKeysetError.
  if (failure instanceof Error && failure.name === 'StaleKeysetError') {
    const refusal = failure.cause
    return isMintOperationError(refusal) && DEFINITE_MELT_REFUSAL_CODES.has(refusal.code)
      ? 'mint-refused'
      : null
  }
  if (!isMintOperationError(failure)) return null
  if (failure.code === MINT_PAYMENT_FAILED_ERROR_CODE) return 'payment-failed'
  return DEFINITE_MELT_REFUSAL_CODES.has(failure.code) ? 'mint-refused' : null
}

function unsettled(failure: unknown): DurableWalletMeltUnsettledError {
  return new DurableWalletMeltUnsettledError(
    failure instanceof Error ? failure.message : MELT_PENDING_MESSAGE,
    { cause: failure },
  )
}

async function checkExactQuote(
  input: DurableWalletMeltExecutionInput,
  operation: DurableWalletMeltOperation,
) {
  const status = await input.transport.checkMeltQuote(
    operation.preview.method,
    operation.preview.quote.quote,
  )
  if (status.quote !== operation.preview.quote.quote) {
    throw new DurableWalletMeltForeignQuoteError('wallet melt status quote is foreign')
  }
  return status
}

async function recoverPaidChange(
  input: DurableWalletMeltExecutionInput,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
  signatures: readonly SerializedBlindedSignature[],
  outpoint: unknown,
): Promise<DurableWalletMeltExecutionResult> {
  return {
    state: 'paid',
    proofs: await paidOrUnsettled(async () => {
      const ids = signatures.filter((s) => !Amount.from(s.amount).isZero()).map((s) => s.id)
      if (ids.length) await input.transport.ensureOperableKeysets?.(ids)
      return input.store.stageAndApplyPaidChange(
        input.transport.createMeltChangeProofs(preview.outputData, [...signatures]),
        readOutpoint(outpoint),
      )
    }),
  }
}

async function applyPaidChange(
  input: DurableWalletMeltExecutionInput,
  change: readonly Proof[],
  outpoint: unknown,
): Promise<DurableWalletMeltExecutionResult> {
  return {
    state: 'paid',
    proofs: await paidOrUnsettled(() =>
      input.store.stageAndApplyPaidChange(change, readOutpoint(outpoint)),
    ),
  }
}

/**
 * The quote is paid. A failure to admit its change is not a failed payment:
 * the reservation stays, and recovery reads the paid quote again.
 */
async function paidOrUnsettled(admit: () => Promise<readonly Proof[]>): Promise<readonly Proof[]> {
  try {
    return await admit()
  } catch (error) {
    throw unsettled(error)
  }
}

/**
 * Release the reservation of an unpaid melt. First read the input states
 * (NUT-07): an input can be spent elsewhere, also when the mint refused this
 * request for another reason. The release retires the SPENT inputs. A
 * reading without one exact SPENT or UNSPENT state for each input keeps the
 * reservation, and the error names `failure` when there was one.
 */
async function releaseUnpaid(
  input: DurableWalletMeltExecutionInput,
  preview: MeltPreview<Pick<MeltQuoteResponse, 'quote'>>,
  unpaidReason: DurableWalletMeltUnpaidReason,
  failure?: unknown,
): Promise<DurableWalletMeltExecutionResult> {
  let states: ReturnType<typeof classifyExactInputStates>
  try {
    states = classifyExactInputStates(
      preview.inputs,
      await input.transport.checkProofsStates(preview.inputs),
    )
  } catch (error) {
    throw unsettled(failure ?? error)
  }
  let spentInputs: readonly Proof[]
  switch (states.kind) {
    case 'spent':
      spentInputs = preview.inputs
      break
    case 'unspent':
      spentInputs = []
      break
    case 'mixed':
      spentInputs = preview.inputs.filter((_, index) => states.states[index] === 'SPENT')
      break
    default:
      throw unsettled(failure)
  }
  try {
    await input.store.releaseUnpaidReservation(spentInputs)
  } catch (error) {
    // The reservation stays. Recovery reads the quote again, so this payment
    // is not over.
    throw unsettled(error)
  }
  return { state: 'unpaid', unpaidReason, proofs: [] }
}

function requireMeltOperation(value: DurableWalletMeltOperation): DurableWalletMeltOperation {
  const operation = decodeDurableWalletOperation(value)
  if (operation.kind !== 'wallet-melt') {
    throw new Error('durable wallet melt operation is foreign')
  }
  return operation
}
