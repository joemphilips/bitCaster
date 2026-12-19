import {
  isMintOperationError,
  type MintPreview,
  type MintQuoteOnchainResponse,
  type Proof,
} from '@cashu/cashu-ts'
import { decodeCanonicalMintOrigin } from './durableCustody.ts'
import {
  createDurableOnchainMintQuote,
  decodeDurableOnchainMintQuote,
  deriveDurableOnchainMintOperationId,
  deriveDurableOnchainMintQuoteRecordId,
  durableOnchainMintQuoteMintableMsat,
  isReusableDurableOnchainMintQuote,
  markDurableOnchainMintQuoteUnknown,
  observeDurableOnchainMintQuote,
  ONCHAIN_MINT_SPLIT_PARTS_MAX,
  settleDurableOnchainMintQuoteOperation,
  splitOnchainMintAmount,
  verifyDurableOnchainMintQuoteOperation,
  type DurableOnchainMintQuote,
  type DurableOnchainMintQuoteOperation,
} from './durableOnchainMintQuote.ts'
import {
  runDurableWalletMintOperation,
  verifyDurableWalletMintResult,
  type DurableWalletMintOperation,
  type DurableWalletMintOperationStore,
  type DurableWalletOutputData,
} from './durableWalletOperation.ts'
import type { MintPaymentLimits } from './mintPaymentLimits.ts'
import {
  createNut20QuoteKeyDeriver,
  deriveNut20QuoteKey,
  NUT20_QUOTE_KEY_COUNTER_MAX,
  requireNut20QuoteKeyCounter,
} from './nut20QuoteKey.ts'

/** cashu-ts sends at most 100 quotes in one NUT-29 batch check. */
export const ONCHAIN_QUOTE_CHECK_BATCH_SIZE_MAX = 100
/** Recovery by quote ID scans one window of NUT-20 key counters. */
export const ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX = 1_000
// cdk answers an unknown quote ID with the generic code 50000 and this detail.
const UNKNOWN_QUOTE_CODE = 50_000
const UNKNOWN_QUOTE_DETAIL = 'Unknown quote'

/** The cashu-ts wallet calls of one msat wallet at one mint. */
export interface OnchainDepositWallet {
  readonly mint: { readonly mintUrl: string }
  createMintQuoteOnchain(pubkey: string): Promise<MintQuoteOnchainResponse>
  checkMintQuoteOnchain(quoteId: string): Promise<unknown>
  checkMintQuoteBatchOnchain(quoteIds: string[]): Promise<readonly unknown[]>
  completeMint(preview: MintPreview<{ quote: string; expiry?: number | null }>): Promise<Proof[]>
}

export interface OnchainDepositMintPreparation {
  readonly quote: DurableOnchainMintQuote
  readonly operationId: string
  readonly amountMsat: number
  /** The NUT-20 private key that signs the mint request. Never persist or log it. */
  readonly quoteSigningKey: string
}

export interface OnchainDepositStore extends DurableWalletMintOperationStore {
  /** Reserve the next NUT-20 quote key counter durably. Do not give the same counter twice. */
  reserveQuoteKeyCounter(): Promise<number>
  insertQuote(quote: DurableOnchainMintQuote): Promise<void>
  loadQuote(quoteRecordId: string): Promise<DurableOnchainMintQuote | null>
  /** Replace the record only when the stored revision is `expectedRevision`. */
  updateQuote(input: {
    readonly expectedRevision: number
    readonly quote: DurableOnchainMintQuote
  }): Promise<void>
  /**
   * Prepare deterministic msat outputs with the NUT-20 signature, serialize the wallet-mint
   * operation with `operationId`, bind it with `bindDurableOnchainMintQuoteOperation`, and store
   * the operation and the bound record in one transaction. Return the bound record. Refuse when
   * the stored revision is not `quote.revision`, or when an operation with `operationId` exists.
   */
  prepareMintOperation(input: OnchainDepositMintPreparation): Promise<DurableOnchainMintQuote>
}

export interface OnchainDepositContext {
  readonly seed: Uint8Array
  readonly wallet: OnchainDepositWallet
  readonly store: OnchainDepositStore
  /**
   * Ask the mint to restore exactly these outputs. Return the proofs of the outputs that the mint
   * signed: all, some, or none. Throw only when the mint gives no answer.
   */
  readonly restoreExactOutputs: (input: {
    readonly mintUrl: string
    readonly unit: string
    readonly outputs: readonly DurableWalletOutputData[]
  }) => Promise<readonly Proof[]>
}

// Display only. Never put a payment in the durable quote or use it to authorize issuance.
export interface OnchainPayment {
  readonly outpoint: string
  readonly amountMsat: number
  readonly confirmations: number
  readonly eligible: boolean
}

function detectedPayments(response: unknown): readonly OnchainPayment[] | undefined {
  if (!isRecord(response) || response.unit !== 'msat') return
  const { payments } = response
  if (!Array.isArray(payments) || payments.length > 50) return
  const outpoints = new Set<string>()
  const result: OnchainPayment[] = []
  for (const payment of payments) {
    if (!isRecord(payment)) return
    const { outpoint, amount, confirmations, eligible } = payment
    if (
      typeof outpoint !== 'string' ||
      !/^[0-9a-f]{64}:\d+$/.test(outpoint) ||
      outpoints.has(outpoint) ||
      typeof amount !== 'number' ||
      !Number.isSafeInteger(amount) ||
      amount < 0 ||
      typeof confirmations !== 'number' ||
      !Number.isInteger(confirmations) ||
      confirmations < 0 ||
      confirmations > 0xffff_ffff ||
      typeof eligible !== 'boolean'
    )
      return
    outpoints.add(outpoint)
    result.push({ outpoint, amountMsat: amount, confirmations, eligible })
  }
  return result
}

/** Read display data alongside a saved status. Only send the ID to the mint of that record. */
export async function readOnchainPayments(mintUrl: string, quoteId: string, quoteRecordId: string) {
  const id = deriveDurableOnchainMintQuoteRecordId({
    mintUrl,
    quoteId,
    unit: 'msat',
    paymentMethod: 'onchain',
  })
  if (id !== quoteRecordId || quoteId === '.' || quoteId === '..') return
  const response = await fetch(`${mintUrl}/v1/mint/quote/onchain/${encodeURIComponent(quoteId)}`, {
    redirect: 'error',
    signal: AbortSignal.timeout(5_000),
  })
  if (!response.ok) return
  const quote: unknown = await response.json()
  if (isRecord(quote) && quote.quote === quoteId) return detectedPayments(quote)
}

export type OnchainDepositMintOutcome = {
  readonly quote: DurableOnchainMintQuote
  /** Total issued by this call. */
  readonly mintedMsat: string
  readonly payments?: readonly OnchainPayment[]
} & (
  | { readonly kind: 'settled' }
  /** The active operation is not resolved. A later call sends it again. */
  | { readonly kind: 'pending' }
  /** The mint limits do not let the client mint the rest. */
  | { readonly kind: 'blocked'; readonly reason: 'not-accepted' | 'outside-limits' }
  /** The mint does not know the quote. The start check skips the record after this. */
  | { readonly kind: 'unknown-at-mint' }
)

export type OnchainDepositCheckResult =
  | {
      readonly quoteRecordId: string
      readonly kind: 'checked'
      readonly outcome: OnchainDepositMintOutcome
    }
  | { readonly quoteRecordId: string; readonly kind: 'error'; readonly error: unknown }

export type OnchainDepositRecoveryResult =
  | { readonly kind: 'recovered'; readonly outcome: OnchainDepositMintOutcome }
  /** The mint does not know the quote ID. */
  | { readonly kind: 'unknown-at-mint' }
  /** No scanned counter derives the quote pubkey: another seed, or a counter above the scan. */
  | { readonly kind: 'key-not-found' }

type QuoteRead =
  | { readonly kind: 'found'; readonly response: unknown }
  | { readonly kind: 'unknown' }
  | { readonly kind: 'error'; readonly error: unknown }

/**
 * Give a deposit address. Reuse an unpaid quote of this mint with at least 12 hours left.
 * Otherwise reserve a NUT-20 counter, request a quote locked to its key, and store the record
 * before the address goes to the user.
 */
export async function openOnchainDeposit(input: {
  readonly seed: Uint8Array
  readonly onPayments?: (payments: readonly OnchainPayment[]) => void
  readonly nowUnixSeconds: number
  readonly quotes: readonly DurableOnchainMintQuote[]
  readonly wallet: OnchainDepositWallet
  readonly store: OnchainDepositStore
}): Promise<DurableOnchainMintQuote> {
  const mintUrl = walletMintUrl(input.wallet)
  const reusable = input.quotes.find((quote) => {
    try {
      return (
        decodeDurableOnchainMintQuote(quote).mintUrl === mintUrl &&
        isReusableDurableOnchainMintQuote(quote, input.nowUnixSeconds)
      )
    } catch {
      // A record that does not decode is not reused. It does not stop a new deposit address.
      return false
    }
  })
  if (reusable !== undefined) return reusable
  const quoteKeyCounter = await input.store.reserveQuoteKeyCounter()
  const key = deriveNut20QuoteKey(input.seed, quoteKeyCounter)
  const response = await input.wallet.createMintQuoteOnchain(key.pubkey)
  const quote = createDurableOnchainMintQuote({
    mintUrl,
    quoteKeyCounter,
    quotePubkey: key.pubkey,
    response,
  })
  await input.store.insertQuote(quote)
  const payments = detectedPayments(response)
  if (payments) input.onPayments?.(payments)
  return quote
}

/** Read one quote and mint `amount_paid - amount_issued` in parts inside the mint limits. */
export async function mintOnchainDeposit(
  input: OnchainDepositContext & {
    readonly quoteRecordId: string
    readonly limits: MintPaymentLimits
  },
): Promise<OnchainDepositMintOutcome> {
  const quote = await loadWalletQuote(input, input.quoteRecordId)
  const read = await readQuote(input.wallet, quote.quoteId)
  if (read.kind === 'error') throw read.error
  return mintAfterRead(input, quote, read)
}

/**
 * The start check. Read the known records of this mint in NUT-29 batches. A batch that the mint
 * refuses falls back to single reads, so one unknown record cannot block the others. Then mint
 * each paid deposit. The result has one entry for each listed record, in input order, except the
 * records of other mints and the records that the mint does not know. A record that does not
 * decode or load gets an error entry.
 */
export async function checkOnchainDeposits(
  input: OnchainDepositContext & {
    readonly quotes: readonly DurableOnchainMintQuote[]
    readonly limits: MintPaymentLimits
    /** From `onchainQuoteCheckBatchSize`. `null` reads each quote alone. */
    readonly batchSize: number | null
  },
): Promise<OnchainDepositCheckResult[]> {
  const mintUrl = walletMintUrl(input.wallet)
  const entries = new Map<
    string,
    | { readonly kind: 'record'; readonly quote: DurableOnchainMintQuote }
    | { readonly kind: 'error'; readonly error: unknown }
  >()
  for (const listed of input.quotes) {
    if (entries.has(listed.quoteRecordId)) continue
    try {
      const quote = await input.store.loadQuote(decodeDurableOnchainMintQuote(listed).quoteRecordId)
      if (quote === null) throw new Error('on-chain deposit quote record is absent')
      const stored = decodeDurableOnchainMintQuote(quote)
      if (stored.mintUrl === mintUrl && stored.mintState === 'known') {
        entries.set(listed.quoteRecordId, { kind: 'record', quote })
      }
    } catch (error) {
      entries.set(listed.quoteRecordId, { kind: 'error', error })
    }
  }
  const quoteIds = [...entries.values()].flatMap((entry) =>
    entry.kind === 'record' ? [entry.quote.quoteId] : [],
  )
  const reads = await readQuotes(input.wallet, quoteIds, input.batchSize)
  const results: OnchainDepositCheckResult[] = []
  for (const [quoteRecordId, entry] of entries) {
    try {
      if (entry.kind === 'error') throw entry.error
      const read = reads.get(entry.quote.quoteId)!
      if (read.kind === 'error') throw read.error
      results.push({
        quoteRecordId,
        kind: 'checked',
        outcome: await mintAfterRead(input, entry.quote, read),
      })
    } catch (error) {
      results.push({ quoteRecordId, kind: 'error', error })
    }
  }
  return results
}

/**
 * Recover a deposit whose quote record is lost. Read the quote, find the counter whose NUT-20 key
 * matches its `pubkey`, store the record, and mint. A record that the device still has is used.
 */
export async function recoverOnchainDepositByQuoteId(
  input: OnchainDepositContext & {
    readonly quoteId: string
    readonly counterStart?: number
    readonly limits: MintPaymentLimits
  },
): Promise<OnchainDepositRecoveryResult> {
  const mintUrl = walletMintUrl(input.wallet)
  const quoteRecordId = deriveDurableOnchainMintQuoteRecordId({
    mintUrl,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: input.quoteId,
  })
  const read = await readQuote(input.wallet, input.quoteId)
  const stored = await input.store.loadQuote(quoteRecordId)
  switch (read.kind) {
    case 'error':
      throw read.error
    case 'unknown':
      if (stored !== null) {
        await save(input.store, stored, markDurableOnchainMintQuoteUnknown(stored))
      }
      return { kind: 'unknown-at-mint' }
    case 'found':
      break
  }
  if (stored !== null) {
    return { kind: 'recovered', outcome: await mintAfterRead(input, stored, read) }
  }
  const pubkey = isRecord(read.response) ? read.response.pubkey : undefined
  if (typeof pubkey !== 'string' || !/^0[23][0-9a-fA-F]{64}$/.test(pubkey)) {
    throw new Error('on-chain deposit quote response pubkey is invalid')
  }
  const quotePubkey = pubkey.toLowerCase()
  const counter = findNut20QuoteKeyCounter(
    input.seed,
    quotePubkey,
    ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX,
    input.counterStart,
  )
  if (counter === null) return { kind: 'key-not-found' }
  const quote = createDurableOnchainMintQuote({
    mintUrl,
    quoteKeyCounter: counter,
    quotePubkey,
    response: read.response,
  })
  if (quote.quoteRecordId !== quoteRecordId) throw new Error('foreign on-chain recovery quote')
  await input.store.insertQuote(quote)
  return { kind: 'recovered', outcome: await mintAfterRead(input, quote, read) }
}

/** Find the counter in a window of `scanCount` keys whose NUT-20 quote key has this pubkey. */
export function findNut20QuoteKeyCounter(
  seed: Uint8Array,
  pubkey: string,
  scanCount: number,
  start = 0,
): number | null {
  requireNut20QuoteKeyCounter(start)
  if (
    !Number.isSafeInteger(scanCount) ||
    scanCount < 1 ||
    scanCount > ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX
  ) {
    throw new Error('NUT-20 quote key scan count is invalid')
  }
  const derive = createNut20QuoteKeyDeriver(seed)
  const end = Math.min(start + scanCount, NUT20_QUOTE_KEY_COUNTER_MAX + 1)
  for (let counter = start; counter < end; counter += 1) {
    if (derive(counter).pubkey === pubkey) return counter
  }
  return null
}

/** The NUT-29 batch size for on-chain quotes, or `null` when the mint has no batch check. */
export function onchainQuoteCheckBatchSize(info: unknown): number | null {
  const nuts = isRecord(info) ? info.nuts : undefined
  const nut29 = isRecord(nuts) ? nuts['29'] : undefined
  if (!isRecord(nut29)) return null
  if (Array.isArray(nut29.methods) && !nut29.methods.includes('onchain')) return null
  const size = nut29.max_batch_size
  if (size === undefined) return ONCHAIN_QUOTE_CHECK_BATCH_SIZE_MAX
  if (typeof size !== 'number' || !Number.isSafeInteger(size) || size < 1) return null
  return Math.min(size, ONCHAIN_QUOTE_CHECK_BATCH_SIZE_MAX)
}

export function isUnknownMintQuoteError(error: unknown): boolean {
  return (
    isMintOperationError(error) &&
    error.code === UNKNOWN_QUOTE_CODE &&
    error.message === UNKNOWN_QUOTE_DETAIL
  )
}

async function loadWalletQuote(
  input: Pick<OnchainDepositContext, 'wallet' | 'store'>,
  quoteRecordId: string,
): Promise<DurableOnchainMintQuote> {
  const quote = await input.store.loadQuote(quoteRecordId)
  if (quote === null) throw new Error('on-chain deposit quote record is absent')
  if (decodeDurableOnchainMintQuote(quote).mintUrl !== walletMintUrl(input.wallet)) {
    throw new Error('on-chain deposit quote record belongs to another mint')
  }
  return quote
}

/** Apply a quote read, finish an active operation, then mint the rest one part at a time. */
async function mintAfterRead(
  input: OnchainDepositContext & { readonly limits: MintPaymentLimits },
  stored: DurableOnchainMintQuote,
  firstRead: Exclude<QuoteRead, { kind: 'error' }>,
): Promise<OnchainDepositMintOutcome> {
  let quote = stored
  let read: QuoteRead = firstRead
  let minted = 0n
  let abandoned = false
  for (let operations = 0; ; operations += 1) {
    switch (read.kind) {
      case 'error':
        throw read.error
      case 'unknown': {
        const unknown = await save(input.store, quote, markDurableOnchainMintQuoteUnknown(quote))
        return { kind: 'unknown-at-mint', quote: unknown, mintedMsat: minted.toString() }
      }
      case 'found':
        break
    }
    const observed = observeDurableOnchainMintQuote(quote, read.response)
    const payments = detectedPayments(read.response)
    // Keep the issued amount at binding until the operation resolves. Otherwise a retry
    // after a lost reply could mistake an already issued part for an unsigned one.
    if (quote.activeMintOperation === null) {
      quote = await save(input.store, quote, observed)
      const mintable = durableOnchainMintQuoteMintableMsat(quote)
      // The bound stops a mint that keeps a quote mintable. The next check mints the rest.
      if (mintable === 0n || operations === ONCHAIN_MINT_SPLIT_PARTS_MAX) {
        return { kind: 'settled', payments, quote, mintedMsat: minted.toString() }
      }
      const split = splitOnchainMintAmount(mintable, input.limits)
      switch (split.kind) {
        case 'not-accepted':
        case 'outside-limits':
          return {
            kind: 'blocked',
            reason: split.kind,
            payments,
            quote,
            mintedMsat: minted.toString(),
          }
        case 'parts':
          quote = await prepareOperation(input, quote, split.partsMsat[0]!)
      }
    } else if (quote.mintState === 'unknown') {
      quote = await save(input.store, quote, {
        ...quote,
        mintState: 'known',
        revision: quote.revision + 1,
      })
    }
    const active = quote.activeMintOperation
    if (active === null) throw new Error('on-chain deposit mint operation is not bound')
    const finished = await finishOperation(input, quote, active, observed)
    switch (finished.kind) {
      case 'pending':
        return { kind: 'pending', payments, quote, mintedMsat: minted.toString() }
      case 'abandoned':
        // One new part may follow a refusal, for example on a new keyset. A second refusal in one
        // call means that the mint keeps refusing: stop, and report its answer.
        if (abandoned) throw finished.refusal
        abandoned = true
        quote = finished.quote
        break
      case 'minted':
        minted += finished.mintedMsat
        quote = finished.quote
    }
    read = await readQuote(input.wallet, quote.quoteId)
  }
}

async function prepareOperation(
  input: OnchainDepositContext,
  quote: DurableOnchainMintQuote,
  partMsat: bigint,
): Promise<DurableOnchainMintQuote> {
  if (partMsat > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw new Error('on-chain deposit mint part is above the safe integer range')
  }
  const key = deriveNut20QuoteKey(input.seed, quote.quoteKeyCounter)
  if (key.pubkey !== quote.quotePubkey) {
    throw new Error('on-chain deposit quote key does not come from this seed')
  }
  const operationId = deriveDurableOnchainMintOperationId(quote, quote.mintOperationCount)
  const bound = decodeDurableOnchainMintQuote(
    await input.store.prepareMintOperation({
      quote,
      operationId,
      amountMsat: Number(partMsat),
      quoteSigningKey: key.privateKey,
    }),
  )
  if (
    bound.quoteRecordId !== quote.quoteRecordId ||
    bound.mintOperationCount !== quote.mintOperationCount + 1 ||
    bound.activeMintOperation?.operationId !== operationId ||
    bound.activeMintOperation.amount !== partMsat.toString()
  ) {
    throw new Error('on-chain deposit store bound a foreign mint operation')
  }
  return bound
}

/**
 * Send or recover the active operation. `abandoned`: the mint refused it and signed none of its
 * outputs, so the record no longer binds it.
 */
async function finishOperation(
  input: OnchainDepositContext,
  quote: DurableOnchainMintQuote,
  active: DurableOnchainMintQuoteOperation,
  observed: DurableOnchainMintQuote,
): Promise<
  | {
      readonly kind: 'minted'
      readonly quote: DurableOnchainMintQuote
      readonly mintedMsat: bigint
    }
  | {
      readonly kind: 'abandoned'
      readonly quote: DurableOnchainMintQuote
      readonly refusal: unknown
    }
  | { readonly kind: 'pending' }
> {
  const snapshot = await input.store.loadOperation(active.operationId)
  if (snapshot === null) throw new Error('on-chain deposit mint operation is absent')
  verifyDurableOnchainMintQuoteOperation(quote, snapshot.operation)
  let state: 'completed' | 'external-applied' | 'unsigned' | 'nonterminal'
  let refusal: unknown = null
  try {
    const result = await runDurableWalletMintOperation({
      mode: 'execute',
      operationId: active.operationId,
      store: input.store,
      wallet: {
        mint: input.wallet.mint,
        checkMintQuote: () => Promise.reject(new Error('on-chain quotes have no NUT-04 state')),
        completeMint: (preview) => input.wallet.completeMint(preview),
      },
      // Only the recover mode restores. A refusal restores below, with its own result rules.
      restoreExactOutputs: () => Promise.reject(new Error('on-chain deposits restore here')),
    })
    state = result.state
  } catch (error) {
    if (!isMintRefusal(error)) throw error
    refusal = error
    state = await restoreRefusedOperation(
      input,
      snapshot.operation,
      isMintOperationError(error) && error.code === 11003 ? { quote, observed, active } : undefined,
    )
    // A generic error says nothing about an earlier request of this operation that the mint
    // can still complete. Keep the operation and send it again later.
    if (state === 'unsigned' && isGenericMintError(error)) state = 'nonterminal'
  }
  switch (state) {
    case 'nonterminal':
      return { kind: 'pending' }
    case 'unsigned':
      return { kind: 'abandoned', quote: await settle(input.store, quote, active), refusal }
    case 'completed':
    case 'external-applied':
      return {
        kind: 'minted',
        quote: await settle(input.store, quote, active),
        mintedMsat: BigInt(active.amount),
      }
  }
}

async function settle(
  store: OnchainDepositStore,
  quote: DurableOnchainMintQuote,
  active: DurableOnchainMintQuoteOperation,
): Promise<DurableOnchainMintQuote> {
  const settled = settleDurableOnchainMintQuoteOperation(quote, active.operationId)
  await store.updateQuote({ expectedRevision: quote.revision, quote: settled })
  return settled
}

/**
 * After the mint refused the operation, ask it which outputs it signed. All: store the exact
 * proofs of a replay. After 11003, the quote distinguishes this issuance from a seed conflict.
 */
async function restoreRefusedOperation(
  input: OnchainDepositContext,
  operation: DurableWalletMintOperation,
  reuse?: {
    quote: DurableOnchainMintQuote
    observed: DurableOnchainMintQuote
    active: DurableOnchainMintQuoteOperation
  },
): Promise<'completed' | 'external-applied' | 'unsigned' | 'nonterminal'> {
  let proofs: readonly Proof[]
  try {
    proofs = await input.restoreExactOutputs({
      mintUrl: operation.mintUrl,
      unit: operation.unit,
      outputs: operation.preview.outputData.map((output) => structuredClone(output)),
    })
    if (reuse) {
      if (!Array.isArray(proofs)) return 'nonterminal'
      const response = await input.wallet.checkMintQuoteOnchain(reuse.quote.quoteId)
      const current = observeDurableOnchainMintQuote(reuse.observed, response)
      const issued = BigInt(current.amountIssued) - BigInt(reuse.quote.amountIssued)
      const amount = BigInt(reuse.active.amount)
      // CDK commits signatures and quote issuance together. With no increase,
      // any restored signatures belong to another operation with the same seed.
      if (issued === 0n && durableOnchainMintQuoteMintableMsat(current) >= amount) return 'unsigned'
      if (issued < amount || !proofs.length) return 'nonterminal'
    }
  } catch {
    // Missing or inconsistent evidence leaves the exact operation bound.
    return 'nonterminal'
  }
  if (proofs.length === 0) return 'unsigned'
  let receive: Proof[]
  try {
    if (proofs.length < operation.preview.outputData.length) {
      throw new Error('on-chain deposit mint operation is partly signed')
    }
    receive = verifyDurableWalletMintResult(operation, proofs)
  } catch (error) {
    if (reuse) return 'nonterminal'
    throw error
  }
  const state = await input.store.persistCompletedResult({ operation, result: { receive } })
  switch (state) {
    case 'completed':
    case 'external-applied':
      return state
    default:
      throw new Error('on-chain deposit mint result was not completed')
  }
}

/**
 * A definitive answer of the mint to the mint request: a NUT error code, or a keyset refusal that
 * cashu-ts turns into `StaleKeysetError`. A missing answer is not a refusal.
 */
export function isMintRefusal(error: unknown): boolean {
  return (
    isMintOperationError(error) || (error instanceof Error && error.name === 'StaleKeysetError')
  )
}

/** cdk answers a database, payment backend, or internal failure with this NUT error code. */
const GENERIC_MINT_ERROR_CODE = 50000

function isGenericMintError(error: unknown): boolean {
  return isMintOperationError(error) && error.code === GENERIC_MINT_ERROR_CODE
}

async function readQuotes(
  wallet: OnchainDepositWallet,
  quoteIds: readonly string[],
  batchSize: number | null,
): Promise<Map<string, QuoteRead>> {
  if (
    batchSize !== null &&
    (!Number.isSafeInteger(batchSize) ||
      batchSize < 1 ||
      batchSize > ONCHAIN_QUOTE_CHECK_BATCH_SIZE_MAX)
  ) {
    throw new Error('on-chain quote check batch size is invalid')
  }
  const reads = new Map<string, QuoteRead>()
  for (let start = 0; batchSize !== null && start < quoteIds.length; start += batchSize) {
    const batch = quoteIds.slice(start, start + batchSize)
    try {
      const responses = await wallet.checkMintQuoteBatchOnchain([...batch])
      for (const response of responses) {
        if (
          isRecord(response) &&
          typeof response.quote === 'string' &&
          batch.includes(response.quote)
        ) {
          reads.set(response.quote, { kind: 'found', response })
        }
      }
    } catch (error) {
      // An unknown quote makes the mint refuse the whole NUT-29 batch. The single reads below
      // find it. Without an answer from the mint, each quote of the batch gets the error.
      if (!isMintOperationError(error)) {
        for (const quoteId of batch) reads.set(quoteId, { kind: 'error', error })
      }
    }
  }
  for (const quoteId of quoteIds) {
    if (!reads.has(quoteId)) reads.set(quoteId, await readQuote(wallet, quoteId))
  }
  return reads
}

async function readQuote(wallet: OnchainDepositWallet, quoteId: string): Promise<QuoteRead> {
  try {
    return { kind: 'found', response: await wallet.checkMintQuoteOnchain(quoteId) }
  } catch (error) {
    return isUnknownMintQuoteError(error) ? { kind: 'unknown' } : { kind: 'error', error }
  }
}

async function save(
  store: OnchainDepositStore,
  before: DurableOnchainMintQuote,
  after: DurableOnchainMintQuote,
): Promise<DurableOnchainMintQuote> {
  if (after !== before) await store.updateQuote({ expectedRevision: before.revision, quote: after })
  return after
}

function walletMintUrl(wallet: OnchainDepositWallet): string {
  return decodeCanonicalMintOrigin(wallet.mint.mintUrl)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
