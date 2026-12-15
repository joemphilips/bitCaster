import { Amount } from '@cashu/cashu-ts'
import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex, concatBytes, utf8ToBytes } from '@noble/hashes/utils.js'
import {
  decodeCanonicalMintOrigin,
  deriveDurableCustodyArtifactFingerprint,
} from './durableCustody.ts'
import {
  decodeDurableWalletOperation,
  deriveDurableWalletOperationAuthority,
  type DurableWalletMintOperation,
  type DurableWalletOperationAuthority,
} from './durableWalletOperation.ts'
import type { MintPaymentLimits } from './mintPaymentLimits.ts'
import { requireNut20QuoteKeyCounter } from './nut20QuoteKey.ts'

export const DURABLE_ONCHAIN_MINT_QUOTE_SCHEMA_VERSION = 1 as const
/** A client reuses an unpaid quote only when at least this much time is left. */
export const ONCHAIN_MINT_QUOTE_REUSE_MIN_SECONDS = 12 * 60 * 60
/** The largest number of mint operations that one split can ask for. */
export const ONCHAIN_MINT_SPLIT_PARTS_MAX = 1_000
const TEXT_BYTES_MAX = 16 * 1_024
const MSAT_PER_SAT = 1_000n
const RECORD_DOMAIN = 'bitcaster/durable-onchain-mint-quote/v1\0'
const OPERATION_DOMAIN = 'bitcaster/durable-onchain-mint-quote-wallet-mint-operation/v1\0'

/** `unknown`: the mint said that it does not know the quote. The start check skips the record. */
export type DurableOnchainMintQuoteMintState = 'known' | 'unknown'

export interface DurableOnchainMintQuoteOperation {
  readonly operationId: string
  /** The msat total of the bound outputs. */
  readonly amount: string
  readonly authority: DurableWalletOperationAuthority
}

/**
 * A persistence-neutral record of one NUT-30 deposit quote. One quote can take many deposits,
 * so it can bind many mint operations, one at a time, in sequence.
 */
export interface DurableOnchainMintQuote {
  readonly schemaVersion: 1
  readonly quoteRecordId: string
  readonly mintUrl: string
  readonly unit: 'msat'
  readonly paymentMethod: 'onchain'
  readonly quoteId: string
  readonly address: string
  readonly quoteKeyCounter: number
  readonly quotePubkey: string
  readonly expiryUnixSeconds: number | null
  readonly mintState: DurableOnchainMintQuoteMintState
  /** The last `amount_paid` and `amount_issued` that the mint reported, in msat. */
  readonly amountPaid: string
  readonly amountIssued: string
  /** The number of mint operations bound so far. It is the sequence of the next operation. */
  readonly mintOperationCount: number
  readonly activeMintOperation: DurableOnchainMintQuoteOperation | null
  readonly revision: number
}

export type OnchainMintSplit =
  | { readonly kind: 'parts'; readonly partsMsat: readonly bigint[] }
  /** The mint does not accept on-chain deposits in msat. */
  | { readonly kind: 'not-accepted' }
  /** No split puts every part inside the mint limits. */
  | { readonly kind: 'outside-limits' }

interface QuoteIdentity {
  readonly mintUrl: string
  readonly unit: string
  readonly paymentMethod: string
  readonly quoteId: string
}

interface QuoteObservation {
  readonly quoteId: string
  readonly address: string
  readonly unit: string
  readonly pubkey: string
  readonly expiryUnixSeconds: number | null
  readonly amountPaid: bigint
  readonly amountIssued: bigint
}

/** Build the record from a NUT-30 quote response that is locked to the quote key. */
export function createDurableOnchainMintQuote(input: {
  readonly mintUrl: string
  readonly quoteKeyCounter: number
  readonly quotePubkey: string
  readonly response: unknown
}): DurableOnchainMintQuote {
  const observation = decodeQuoteResponse(input.response)
  if (observation.unit !== 'msat') fail('unit is invalid')
  requirePubkey(input.quotePubkey)
  if (observation.pubkey !== input.quotePubkey) fail('response is not locked to the quote key')
  const identity = decodeIdentity({
    mintUrl: input.mintUrl,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: observation.quoteId,
  })
  return decodeDurableOnchainMintQuote({
    schemaVersion: DURABLE_ONCHAIN_MINT_QUOTE_SCHEMA_VERSION,
    quoteRecordId: deriveDurableOnchainMintQuoteRecordId(identity),
    mintUrl: identity.mintUrl,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: identity.quoteId,
    address: observation.address,
    quoteKeyCounter: input.quoteKeyCounter,
    quotePubkey: input.quotePubkey,
    expiryUnixSeconds: observation.expiryUnixSeconds,
    mintState: 'known',
    amountPaid: observation.amountPaid.toString(),
    amountIssued: observation.amountIssued.toString(),
    mintOperationCount: 0,
    activeMintOperation: null,
    revision: 0,
  })
}

export function decodeDurableOnchainMintQuote(value: unknown): DurableOnchainMintQuote {
  if (!isRecord(value)) fail('is invalid')
  exactKeys(value, [
    'schemaVersion',
    'quoteRecordId',
    'mintUrl',
    'unit',
    'paymentMethod',
    'quoteId',
    'address',
    'quoteKeyCounter',
    'quotePubkey',
    'expiryUnixSeconds',
    'mintState',
    'amountPaid',
    'amountIssued',
    'mintOperationCount',
    'activeMintOperation',
    'revision',
  ])
  if (value.schemaVersion !== DURABLE_ONCHAIN_MINT_QUOTE_SCHEMA_VERSION) {
    fail('schema is unsupported')
  }
  const identity = decodeIdentity(value)
  if (value.quoteRecordId !== deriveDurableOnchainMintQuoteRecordId(identity)) {
    fail('record identity is foreign')
  }
  requireText(value.address, 'address')
  requireNut20QuoteKeyCounter(value.quoteKeyCounter)
  requirePubkey(value.quotePubkey)
  requireExpiry(value.expiryUnixSeconds)
  if (value.mintState !== 'known' && value.mintState !== 'unknown') fail('mint state is invalid')
  const amountPaid = decimalAmount(value.amountPaid)
  const amountIssued = decimalAmount(value.amountIssued)
  if (amountIssued > amountPaid) fail('amounts are invalid')
  requireCount(value.mintOperationCount, 'mint operation count')
  requireCount(value.revision, 'revision')
  const activeMintOperation = decodeActiveOperation(
    value.activeMintOperation,
    identity,
    value.mintOperationCount,
  )
  return {
    schemaVersion: DURABLE_ONCHAIN_MINT_QUOTE_SCHEMA_VERSION,
    quoteRecordId: value.quoteRecordId,
    mintUrl: identity.mintUrl,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: identity.quoteId,
    address: value.address,
    quoteKeyCounter: value.quoteKeyCounter,
    quotePubkey: value.quotePubkey,
    expiryUnixSeconds: value.expiryUnixSeconds,
    mintState: value.mintState,
    amountPaid: value.amountPaid as string,
    amountIssued: value.amountIssued as string,
    mintOperationCount: value.mintOperationCount,
    activeMintOperation,
    revision: value.revision,
  }
}

export function deriveDurableOnchainMintQuoteRecordId(input: QuoteIdentity): string {
  return deriveIdentity(RECORD_DOMAIN, identityArtifact(decodeIdentity(input)))
}

/** Each mint operation of one quote has its own sequence and so its own identity. */
export function deriveDurableOnchainMintOperationId(
  input: QuoteIdentity,
  sequence: number,
): string {
  requireCount(sequence, 'mint operation sequence')
  return deriveIdentity(OPERATION_DOMAIN, { ...identityArtifact(decodeIdentity(input)), sequence })
}

/** Apply a NUT-30 quote read. The amounts only rise. A read also makes an unknown quote known. */
export function observeDurableOnchainMintQuote(
  input: DurableOnchainMintQuote,
  response: unknown,
): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(input)
  const observation = decodeQuoteResponse(response)
  if (
    observation.quoteId !== quote.quoteId ||
    observation.address !== quote.address ||
    observation.unit !== quote.unit ||
    observation.pubkey !== quote.quotePubkey
  ) {
    fail('observation is foreign')
  }
  const paid = BigInt(quote.amountPaid)
  const issued = BigInt(quote.amountIssued)
  if (observation.amountPaid < paid || observation.amountIssued < issued) {
    fail('observation regresses')
  }
  if (
    quote.mintState === 'known' &&
    observation.amountPaid === paid &&
    observation.amountIssued === issued
  ) {
    return input
  }
  return {
    ...quote,
    mintState: 'known',
    amountPaid: observation.amountPaid.toString(),
    amountIssued: observation.amountIssued.toString(),
    revision: quote.revision + 1,
  }
}

export function markDurableOnchainMintQuoteUnknown(
  input: DurableOnchainMintQuote,
): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(input)
  switch (quote.mintState) {
    case 'unknown':
      return input
    case 'known':
      return { ...quote, mintState: 'unknown', revision: quote.revision + 1 }
  }
}

export function isReusableDurableOnchainMintQuote(
  input: DurableOnchainMintQuote,
  nowUnixSeconds: number,
): boolean {
  const quote = decodeDurableOnchainMintQuote(input)
  if (!Number.isSafeInteger(nowUnixSeconds)) fail('current time is invalid')
  switch (quote.mintState) {
    case 'unknown':
      return false
    case 'known':
      break
  }
  if (quote.amountPaid !== '0' || quote.mintOperationCount !== 0) return false
  return (
    quote.expiryUnixSeconds === null ||
    quote.expiryUnixSeconds - nowUnixSeconds >= ONCHAIN_MINT_QUOTE_REUSE_MIN_SECONDS
  )
}

/** The msat amount that the mint lets this quote mint now: `amount_paid - amount_issued`. */
export function durableOnchainMintQuoteMintableMsat(input: DurableOnchainMintQuote): bigint {
  const quote = decodeDurableOnchainMintQuote(input)
  return BigInt(quote.amountPaid) - BigInt(quote.amountIssued)
}

/**
 * Split the mintable msat amount into the fewest near-equal parts inside the mint limits. The
 * fewest parts is `ceil(amount / max)`. A split is possible only when that many minimum parts fit.
 */
export function splitOnchainMintAmount(
  availableMsat: bigint,
  limits: MintPaymentLimits,
): OnchainMintSplit {
  if (typeof availableMsat !== 'bigint' || availableMsat <= 0n) fail('split amount is invalid')
  switch (limits.state) {
    case 'disabled':
    case 'unsupported':
      return { kind: 'not-accepted' }
    case 'enabled':
      break
  }
  const minMsat = limits.minSat === null ? 1n : BigInt(limits.minSat) * MSAT_PER_SAT
  const maxMsat = limits.maxSat === null ? null : BigInt(limits.maxSat) * MSAT_PER_SAT
  if (maxMsat !== null && maxMsat < minMsat) return { kind: 'outside-limits' }
  const count = maxMsat === null ? 1n : (availableMsat + maxMsat - 1n) / maxMsat
  if (count > BigInt(ONCHAIN_MINT_SPLIT_PARTS_MAX) || count * minMsat > availableMsat) {
    return { kind: 'outside-limits' }
  }
  const base = availableMsat / count
  const larger = availableMsat % count
  return {
    kind: 'parts',
    partsMsat: Array.from({ length: Number(count) }, (_, index) =>
      BigInt(index) < larger ? base + 1n : base,
    ),
  }
}

/** Bind the next signed mint operation once. Its amount must fit the mintable amount. */
export function bindDurableOnchainMintQuoteOperation(
  input: DurableOnchainMintQuote,
  operation: DurableWalletMintOperation,
): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(input)
  if (quote.activeMintOperation !== null) {
    return verifyDurableOnchainMintQuoteOperation(input, operation)
  }
  const sequence = quote.mintOperationCount
  const active = requireExactOperation(quote, operation, sequence)
  if (BigInt(active.amount) > BigInt(quote.amountPaid) - BigInt(quote.amountIssued)) {
    fail('operation exceeds the mintable amount')
  }
  return {
    ...quote,
    mintOperationCount: sequence + 1,
    activeMintOperation: active,
    revision: quote.revision + 1,
  }
}

/** Verify that a retry uses the exact operation and output plan that the quote bound. */
export function verifyDurableOnchainMintQuoteOperation(
  input: DurableOnchainMintQuote,
  operation: DurableWalletMintOperation,
): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(input)
  const bound = quote.activeMintOperation
  if (bound === null) fail('mint operation is not active')
  const active = requireExactOperation(quote, operation, quote.mintOperationCount - 1)
  if (
    active.operationId !== bound.operationId ||
    active.amount !== bound.amount ||
    active.authority.requestFingerprint !== bound.authority.requestFingerprint ||
    active.authority.outputPlanFingerprint !== bound.authority.outputPlanFingerprint
  ) {
    fail('mint operation conflicts')
  }
  return input
}

/**
 * Clear the active operation after its proofs are stored, or after the mint refused it and signed
 * none of its outputs. The count keeps the sequence, so a new operation never reuses its ID. The
 * next read updates the amounts.
 */
export function settleDurableOnchainMintQuoteOperation(
  input: DurableOnchainMintQuote,
  operationId: string,
): DurableOnchainMintQuote {
  const quote = decodeDurableOnchainMintQuote(input)
  if (quote.activeMintOperation?.operationId !== operationId) {
    fail('mint operation is not active')
  }
  return { ...quote, activeMintOperation: null, revision: quote.revision + 1 }
}

function requireExactOperation(
  quote: DurableOnchainMintQuote,
  value: DurableWalletMintOperation,
  sequence: number,
): DurableOnchainMintQuoteOperation {
  const operation = decodeDurableWalletOperation(value)
  if (
    operation.kind !== 'wallet-mint' ||
    operation.preview.method !== 'onchain' ||
    operation.operationId !== deriveDurableOnchainMintOperationId(quote, sequence) ||
    operation.mintUrl !== quote.mintUrl ||
    operation.unit !== quote.unit ||
    operation.preview.payload.quote !== quote.quoteId
  ) {
    fail('mint operation is foreign')
  }
  if (operation.preview.payload.signature === null) fail('mint operation has no NUT-20 signature')
  const amount = operation.preview.payload.outputs.reduce(
    (total, output) => total + BigInt(output.amount),
    0n,
  )
  return {
    operationId: operation.operationId,
    amount: amount.toString(),
    authority: deriveDurableWalletOperationAuthority(operation),
  }
}

function decodeActiveOperation(
  value: unknown,
  identity: QuoteIdentity,
  mintOperationCount: number,
): DurableOnchainMintQuoteOperation | null {
  if (value === null) return null
  if (!isRecord(value)) fail('active mint operation is invalid')
  exactKeys(value, ['operationId', 'amount', 'authority'])
  if (
    mintOperationCount === 0 ||
    value.operationId !== deriveDurableOnchainMintOperationId(identity, mintOperationCount - 1)
  ) {
    fail('active mint operation identity is foreign')
  }
  if (decimalAmount(value.amount) === 0n) fail('active mint operation amount is invalid')
  if (!isRecord(value.authority)) fail('active mint operation authority is invalid')
  exactKeys(value.authority, ['requestFingerprint', 'outputPlanFingerprint'])
  requireFingerprint(value.authority.requestFingerprint)
  requireFingerprint(value.authority.outputPlanFingerprint)
  return {
    operationId: value.operationId,
    amount: value.amount as string,
    authority: {
      requestFingerprint: value.authority.requestFingerprint,
      outputPlanFingerprint: value.authority.outputPlanFingerprint,
    },
  }
}

function decodeQuoteResponse(value: unknown): QuoteObservation {
  if (!isRecord(value)) fail('response is invalid')
  requireText(value.quote, 'quote id')
  requireText(value.request, 'address')
  requireText(value.unit, 'unit')
  if (value.method !== undefined && value.method !== 'onchain') fail('response method is invalid')
  if (typeof value.pubkey !== 'string') fail('response is not locked to the quote key')
  const expiry = value.expiry === undefined ? null : value.expiry
  requireExpiry(expiry)
  const amountPaid = responseAmount(value.amount_paid)
  const amountIssued = responseAmount(value.amount_issued)
  if (amountIssued > amountPaid) fail('amounts are invalid')
  return {
    quoteId: value.quote,
    address: value.request,
    unit: value.unit,
    pubkey: value.pubkey.toLowerCase(),
    expiryUnixSeconds: expiry,
    amountPaid,
    amountIssued,
  }
}

function decodeIdentity(value: {
  readonly mintUrl?: unknown
  readonly unit?: unknown
  readonly paymentMethod?: unknown
  readonly quoteId?: unknown
}): { mintUrl: string; unit: 'msat'; paymentMethod: 'onchain'; quoteId: string } {
  let mintUrl: string
  try {
    mintUrl = decodeCanonicalMintOrigin(value.mintUrl)
  } catch {
    fail('mint URL is not normalized')
  }
  if (value.unit !== 'msat') fail('unit is invalid')
  if (value.paymentMethod !== 'onchain') fail('payment method is invalid')
  requireText(value.quoteId, 'quote id')
  return { mintUrl, unit: value.unit, paymentMethod: value.paymentMethod, quoteId: value.quoteId }
}

function identityArtifact(identity: QuoteIdentity) {
  return {
    mintUrl: identity.mintUrl,
    unit: identity.unit,
    paymentMethod: identity.paymentMethod,
    quoteId: identity.quoteId,
  }
}

function deriveIdentity(domain: string, artifact: Record<string, string | number>): string {
  return bytesToHex(
    sha256(
      concatBytes(
        utf8ToBytes(domain),
        utf8ToBytes(deriveDurableCustodyArtifactFingerprint(artifact)),
      ),
    ),
  )
}

function responseAmount(value: unknown): bigint {
  try {
    return Amount.from(value as Parameters<typeof Amount.from>[0]).toBigInt()
  } catch {
    fail('amounts are invalid')
  }
}

function decimalAmount(value: unknown): bigint {
  if (typeof value !== 'string' || !/^(0|[1-9][0-9]{0,19})$/.test(value)) {
    fail('amounts are invalid')
  }
  return BigInt(value)
}

function requirePubkey(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^0[23][0-9a-f]{64}$/.test(value)) fail('pubkey is invalid')
}

function requireExpiry(value: unknown): asserts value is number | null {
  if (value !== null && (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0)) {
    fail('expiry is invalid')
  }
}

function requireCount(value: unknown, label: string): asserts value is number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    fail(`${label} is invalid`)
  }
}

function requireText(value: unknown, label: string): asserts value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    utf8ToBytes(value).byteLength > TEXT_BYTES_MAX
  ) {
    fail(`${label} is invalid`)
  }
}

function requireFingerprint(value: unknown): asserts value is string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    fail('active mint operation authority is invalid')
  }
}

function exactKeys(value: Record<string, unknown>, keys: readonly string[]): void {
  const allowed = new Set(keys)
  if (
    Object.keys(value).length !== keys.length ||
    Object.keys(value).some((key) => !allowed.has(key))
  ) {
    fail('contains foreign fields')
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function fail(reason: string): never {
  throw new Error(`durable on-chain mint quote ${reason}`)
}
