import assert from 'node:assert/strict'
import test from 'node:test'
import { Amount, OutputData } from '@cashu/cashu-ts'
import {
  bindDurableOnchainMintQuoteOperation,
  createDurableOnchainMintQuote,
  decodeDurableOnchainMintQuote,
  deriveDurableOnchainMintOperationId,
  deriveDurableOnchainMintQuoteRecordId,
  isReusableDurableOnchainMintQuote,
  markDurableOnchainMintQuoteUnknown,
  observeDurableOnchainMintQuote,
  settleDurableOnchainMintQuoteOperation,
  splitOnchainMintAmount,
  verifyDurableOnchainMintQuoteOperation,
  type DurableOnchainMintQuote,
} from '../src/durableOnchainMintQuote.ts'
import { serializeDurableWalletMintOperation } from '../src/durableWalletOperation.ts'
import type { MintPaymentLimits } from '../src/mintPaymentLimits.ts'
import { deriveNut20QuoteKey } from '../src/nut20QuoteKey.ts'

const MINT_URL = 'https://mint.example'
const KEYSET_ID = `01${'a'.repeat(64)}`
const KEY = deriveNut20QuoteKey(new Uint8Array(64).fill(3), 7)
const EXPIRY = 1_800_000_000

test('creates a strict record that keeps the quote key counter and address', () => {
  const quote = quoteRecord()

  assert.deepEqual(decodeDurableOnchainMintQuote(quote), quote)
  assert.equal(quote.paymentMethod, 'onchain')
  assert.equal(quote.unit, 'msat')
  assert.equal(quote.address, 'bcrt1qdeposit')
  assert.equal(quote.quoteKeyCounter, 7)
  assert.equal(quote.quotePubkey, KEY.pubkey)
  assert.equal(quote.expiryUnixSeconds, EXPIRY)
  assert.equal(quote.mintState, 'known')
  assert.equal(quote.amountPaid, '0')
  assert.equal(quote.amountIssued, '0')
  assert.equal(quote.activeMintOperation, null)
  assert.throws(() => decodeDurableOnchainMintQuote({ ...quote, note: 'x' }), /foreign fields/)
  assert.throws(
    () => decodeDurableOnchainMintQuote({ ...quote, quoteRecordId: 'f'.repeat(64) }),
    /identity is foreign/,
  )
  assert.throws(
    () => decodeDurableOnchainMintQuote({ ...quote, amountIssued: '1' }),
    /amounts are invalid/,
  )
})

test('refuses a quote response that is not locked to the quote key or not in msat', () => {
  const other = deriveNut20QuoteKey(new Uint8Array(64).fill(3), 8)

  assert.throws(() => quoteRecord({ pubkey: other.pubkey }), /not locked to the quote key/)
  assert.throws(() => quoteRecord({ unit: 'sat' }), /unit is invalid/)
  assert.throws(() => quoteRecord({ method: 'bolt11' }), /method is invalid/)
  assert.throws(() => quoteRecord({ request: '' }), /address is invalid/)
})

test('derives domain-separated record and mint operation identities', () => {
  const quote = quoteRecord()
  const identity = {
    mintUrl: MINT_URL,
    unit: 'msat',
    paymentMethod: 'onchain',
    quoteId: 'quote-1',
  } as const

  assert.equal(quote.quoteRecordId, deriveDurableOnchainMintQuoteRecordId(identity))
  const first = deriveDurableOnchainMintOperationId(quote, 0)
  const second = deriveDurableOnchainMintOperationId(quote, 1)
  assert.equal(first, deriveDurableOnchainMintOperationId(quote, 0))
  assert.equal(new Set([quote.quoteRecordId, first, second]).size, 3)
  assert.notEqual(
    deriveDurableOnchainMintQuoteRecordId({ ...identity, quoteId: 'quote-2' }),
    quote.quoteRecordId,
  )
})

test('observations raise the amounts and refuse a foreign or regressing quote state', () => {
  const quote = quoteRecord()
  const paid = observeDurableOnchainMintQuote(
    quote,
    quoteResponse({ amount_paid: Amount.from(5_000) }),
  )

  assert.equal(paid.amountPaid, '5000')
  assert.equal(paid.revision, 1)
  assert.equal(
    observeDurableOnchainMintQuote(paid, quoteResponse({ amount_paid: Amount.from(5_000) })),
    paid,
  )
  assert.throws(() => observeDurableOnchainMintQuote(paid, quoteResponse()), /regresses/)
  for (const foreign of [
    { quote: 'quote-2' },
    { request: 'bcrt1qother' },
    { pubkey: deriveNut20QuoteKey(new Uint8Array(64).fill(3), 8).pubkey },
    { unit: 'sat' },
  ]) {
    assert.throws(() => observeDurableOnchainMintQuote(paid, quoteResponse(foreign)), /foreign/)
  }
  assert.throws(
    () =>
      observeDurableOnchainMintQuote(
        quote,
        quoteResponse({ amount_paid: Amount.from(1), amount_issued: Amount.from(2) }),
      ),
    /amounts are invalid/,
  )
})

test('an unknown quote is not reused until the mint reports it again', () => {
  const unknown = markDurableOnchainMintQuoteUnknown(quoteRecord())

  assert.equal(unknown.mintState, 'unknown')
  assert.equal(markDurableOnchainMintQuoteUnknown(unknown), unknown)
  assert.equal(isReusableDurableOnchainMintQuote(unknown, EXPIRY - 86_400), false)
  assert.equal(observeDurableOnchainMintQuote(unknown, quoteResponse()).mintState, 'known')
})

test('reuses only a known unpaid quote with at least 12 hours left', () => {
  const quote = quoteRecord()
  const twelveHours = 12 * 60 * 60

  assert.equal(isReusableDurableOnchainMintQuote(quote, EXPIRY - twelveHours), true)
  assert.equal(isReusableDurableOnchainMintQuote(quote, EXPIRY - twelveHours + 1), false)
  assert.equal(isReusableDurableOnchainMintQuote(quoteRecord({ expiry: null }), EXPIRY), true)
  const paid = observeDurableOnchainMintQuote(quote, quoteResponse({ amount_paid: Amount.from(1) }))
  assert.equal(isReusableDurableOnchainMintQuote(paid, EXPIRY - 86_400), false)
})

test('splits the mintable amount into the fewest parts inside the mint limits', () => {
  const limits = enabled(2, 5)
  const cases: Array<[bigint, readonly bigint[]]> = [
    [2_000n, [2_000n]],
    [5_000n, [5_000n]],
    [5_001n, [2_501n, 2_500n]],
    [12_000n, [4_000n, 4_000n, 4_000n]],
    [14_999n, [5_000n, 5_000n, 4_999n]],
  ]
  for (const [available, parts] of cases) {
    assert.deepEqual(splitOnchainMintAmount(available, limits), { kind: 'parts', partsMsat: parts })
  }
  assert.deepEqual(splitOnchainMintAmount(1_999n, limits), { kind: 'outside-limits' })
  assert.deepEqual(splitOnchainMintAmount(5_001n, enabled(3, 5)), { kind: 'outside-limits' })
  assert.deepEqual(splitOnchainMintAmount(9_000_000n, enabled(null, null)), {
    kind: 'parts',
    partsMsat: [9_000_000n],
  })
  assert.deepEqual(splitOnchainMintAmount(1_000n, { state: 'disabled' }), { kind: 'not-accepted' })
  assert.deepEqual(splitOnchainMintAmount(1_000n, { state: 'unsupported' }), {
    kind: 'not-accepted',
  })
})

test('every split part stays inside the limits and the parts add up to the mintable amount', () => {
  const limits = enabled(20, 50)
  for (let available = 20_000n; available <= 400_000n; available += 997n) {
    const split = splitOnchainMintAmount(available, limits)
    assert.equal(split.kind, 'parts')
    if (split.kind !== 'parts') continue
    assert.equal(
      split.partsMsat.reduce((total, part) => total + part, 0n),
      available,
    )
    assert.ok(split.partsMsat.every((part) => part >= 20_000n && part <= 50_000n))
  }
})

test('binds one signed on-chain mint operation for the next sequence and settles it once', () => {
  const quote = paidQuote(9_000)
  const operation = mintOperation(quote, 0, [4_096, 512])
  const bound = bindDurableOnchainMintQuoteOperation(quote, operation)

  assert.equal(bound.mintOperationCount, 1)
  assert.equal(bound.activeMintOperation?.operationId, operation.operationId)
  assert.equal(bound.activeMintOperation?.amount, '4608')
  assert.equal(bound.revision, quote.revision + 1)
  assert.equal(bindDurableOnchainMintQuoteOperation(bound, operation), bound)
  assert.equal(verifyDurableOnchainMintQuoteOperation(bound, operation), bound)
  assert.deepEqual(decodeDurableOnchainMintQuote(bound), bound)
  const other = mintOperation(quote, 0, [4_096, 256])
  assert.throws(() => bindDurableOnchainMintQuoteOperation(bound, other), /conflicts/)
  assert.throws(() => verifyDurableOnchainMintQuoteOperation(bound, other), /conflicts/)

  const settled = settleDurableOnchainMintQuoteOperation(bound, operation.operationId)
  assert.equal(settled.activeMintOperation, null)
  assert.equal(settled.mintOperationCount, 1)
  assert.throws(
    () => settleDurableOnchainMintQuoteOperation(settled, operation.operationId),
    /not active/,
  )
  const next = mintOperation(settled, 1, [4_096])
  assert.equal(
    bindDurableOnchainMintQuoteOperation(settled, next).activeMintOperation?.operationId,
    deriveDurableOnchainMintOperationId(quote, 1),
  )
})

test('refuses a foreign, unsigned, or oversized mint operation', () => {
  const quote = paidQuote(4_096)

  assert.throws(
    () =>
      bindDurableOnchainMintQuoteOperation(
        quote,
        mintOperation(quote, 0, [4_096], { method: 'bolt11' }),
      ),
    /foreign/,
  )
  assert.throws(
    () =>
      bindDurableOnchainMintQuoteOperation(
        quote,
        mintOperation(quote, 0, [4_096], { signature: null }),
      ),
    /signature/,
  )
  assert.throws(
    () => bindDurableOnchainMintQuoteOperation(quote, mintOperation(quote, 1, [4_096])),
    /foreign/,
  )
  assert.throws(
    () =>
      bindDurableOnchainMintQuoteOperation(
        quote,
        mintOperation(quote, 0, [4_096], { quoteId: 'quote-2' }),
      ),
    /foreign/,
  )
  assert.throws(
    () => bindDurableOnchainMintQuoteOperation(quote, mintOperation(quote, 0, [4_096, 1])),
    /mintable amount/,
  )
})

function quoteResponse(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    quote: 'quote-1',
    request: 'bcrt1qdeposit',
    unit: 'msat',
    method: 'onchain',
    expiry: EXPIRY,
    pubkey: KEY.pubkey,
    amount_paid: Amount.from(0),
    amount_issued: Amount.from(0),
    updated_at: 1,
    ...overrides,
  }
}

function quoteRecord(overrides: Record<string, unknown> = {}): DurableOnchainMintQuote {
  return createDurableOnchainMintQuote({
    mintUrl: MINT_URL,
    quoteKeyCounter: KEY.counter,
    quotePubkey: KEY.pubkey,
    response: quoteResponse(overrides),
  })
}

function paidQuote(amountMsat: number): DurableOnchainMintQuote {
  return observeDurableOnchainMintQuote(
    quoteRecord(),
    quoteResponse({ amount_paid: Amount.from(amountMsat) }),
  )
}

function enabled(minSat: number | null, maxSat: number | null): MintPaymentLimits {
  return { state: 'enabled', minSat, maxSat }
}

function mintOperation(
  quote: DurableOnchainMintQuote,
  sequence: number,
  amounts: readonly number[],
  overrides: { method?: string; signature?: string | null; quoteId?: string } = {},
) {
  const outputs = amounts.map((amount, index) =>
    OutputData.createSingleData(
      String(amount),
      KEYSET_ID,
      `secret-${sequence}-${index}-${amounts.length}`,
      BigInt(index + 2),
    ),
  )
  const quoteId = overrides.quoteId ?? quote.quoteId
  const signature = overrides.signature === undefined ? 'a'.repeat(128) : overrides.signature
  return serializeDurableWalletMintOperation({
    operationId: deriveDurableOnchainMintOperationId(quote, sequence),
    mintUrl: MINT_URL,
    unit: 'msat',
    preview: {
      method: overrides.method ?? 'onchain',
      payload: {
        quote: quoteId,
        outputs: outputs.map((output) => output.blindedMessage),
        ...(signature === null ? {} : { signature }),
      },
      outputData: outputs,
      keysetId: KEYSET_ID,
      quote: { quote: quoteId, expiry: EXPIRY },
    },
  })
}
