import assert from 'node:assert/strict'
import test from 'node:test'
import {
  createEphemeralCounterSource,
  Mint,
  MintOperationError,
  type Proof,
  type Wallet,
} from '@cashu/cashu-ts'
import {
  bindDurableOnchainMintQuoteOperation,
  deriveDurableOnchainMintOperationId,
  observeDurableOnchainMintQuote,
  type DurableOnchainMintQuote,
} from '../src/durableOnchainMintQuote.ts'
import {
  confirmedRestore,
  serializeDurableWalletMintOperation,
  restoreSignedOnchainMintOutputs,
  type DurableWalletMintOperationSnapshot,
} from '../src/durableWalletOperation.ts'
import type { MintPaymentLimits } from '../src/mintPaymentLimits.ts'
import { deriveNut20QuoteKey } from '../src/nut20QuoteKey.ts'
import {
  checkOnchainDeposits,
  findNut20QuoteKeyCounter,
  mintOnchainDeposit,
  ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX,
  onchainQuoteCheckBatchSize,
  openOnchainDeposit,
  recoverOnchainDepositByQuoteId,
  type OnchainDepositMintPreparation,
  type OnchainDepositStore,
} from '../src/onchainDeposit.ts'
import {
  createFakeOnchainMint,
  FAKE_ONCHAIN_MINT_URL,
  FAKE_ONCHAIN_SECOND_KEYSET_ID,
  onchainDepositWalletPort,
  restoreExactFakeOutputs,
} from './support/fakeOnchainMint.ts'

const SEED = new Uint8Array(64).fill(5)
const NOW = 1_800_000_000
// The fake mint accepts 2,000 to 5,000 msat for each output and each mint operation.
const LIMITS: MintPaymentLimits = { state: 'enabled', minSat: 2, maxSat: 5 }

test('opening a deposit stores the quote record before it returns the address', async () => {
  const harness = await depositHarness()
  harness.store.nextQuoteKeyCounter = 4

  const quote = await harness.open([])

  assert.deepEqual(harness.store.events, ['reserve-counter', 'insert-quote'])
  assert.equal(harness.store.quotes.get(quote.quoteRecordId), quote)
  assert.equal(quote.quoteKeyCounter, 4)
  assert.equal(quote.quotePubkey, deriveNut20QuoteKey(SEED, 4).pubkey)
  assert.equal(quote.address, 'bcrt1qfakeaddress1')

  harness.store.failInsert = true
  await assert.rejects(harness.open([]), /store refused the quote/)
})

test('opening a deposit reuses an unpaid quote with at least 12 hours left', async () => {
  const harness = await depositHarness()
  const first = await harness.open([])

  assert.equal(await harness.open([first]), first)
  const corrupt = { ...first, quoteRecordId: 'f'.repeat(64) }
  assert.notEqual((await harness.open([corrupt])).quoteId, first.quoteId)
  const late = await harness.open([first], first.expiryUnixSeconds! - 12 * 60 * 60 + 1)
  assert.notEqual(late.quoteId, first.quoteId)
})

test('detected payments are transient and cannot authorize a mint', async () => {
  const h = await depositHarness()
  const payment = {
    outpoint: 'a'.repeat(64) + ':10',
    amount: 3000,
    confirmations: 0,
    eligible: true,
  }
  const expected = {
    outpoint: payment.outpoint,
    amountMsat: 3000,
    confirmations: 0,
    eligible: true,
  }
  const create = h.wallet.createMintQuoteOnchain
  h.wallet.createMintQuoteOnchain = async (key) => ({ ...(await create(key)), payments: [payment] })
  let initial: unknown
  const quote = await openOnchainDeposit({
    seed: SEED,
    nowUnixSeconds: NOW,
    quotes: [],
    wallet: h.wallet,
    store: h.store,
    onPayments: (value) => {
      initial = value
    },
  })
  assert.deepEqual(initial, [expected])
  assert.equal('payments' in quote, false)
  const response = await h.wallet.checkMintQuoteOnchain(quote.quoteId)
  const read = async (payments: unknown) => {
    h.wallet.checkMintQuoteOnchain = async () => ({ ...(response as object), payments })
    const result = await h.mintDeposit(quote)
    assert.equal(result.mintedMsat, '0')
    assert.equal(result.quote.amountPaid, '0')
    return result.payments
  }
  assert.deepEqual(await read([payment]), [expected])
  assert.deepEqual(await read([{ ...payment, eligible: false, confirmations: 3 }]), [
    { ...expected, eligible: false, confirmations: 3 },
  ])
  assert.deepEqual(await read([]), [])
  const outputs = Array.from({ length: 51 }, (_, index) => ({
    ...payment,
    outpoint: 'a'.repeat(64) + ':' + index,
  }))
  assert.equal((await read(outputs.slice(0, 50)))?.length, 50)
  assert.equal(await read([payment, { ...payment, amount: 4000 }]), undefined)
  for (const invalid of [
    null,
    undefined,
    {},
    outputs,
    [null],
    ...[
      { outpoint: 'A'.repeat(64) + ':0' },
      { outpoint: 'a'.repeat(64) + ':-1' },
      { amount: -1 },
      { amount: 1.5 },
      { amount: 2 ** 53 },
      { amount: '3000' },
      { confirmations: -1 },
      { confirmations: 1.5 },
      { confirmations: 2 ** 32 },
      { eligible: 1 },
    ].map((fields) => [payment, { ...outputs[0], ...fields }]),
  ])
    assert.equal(await read(invalid), undefined)
  assert.deepEqual(h.store.mintedPartsMsat(), [])
})

test('a malformed payment list cannot block a credit', async () => {
  const h = await depositHarness()
  const quote = await h.open([])
  const read = h.wallet.checkMintQuoteOnchain
  h.wallet.checkMintQuoteOnchain = async (id) => ({
    ...((await read(id)) as object),
    payments: [null],
  })
  h.mint.pay(quote.quoteId, 3_000n)
  const result = await h.mintDeposit(quote)
  assert.equal(result.payments, undefined)
  assert.equal(result.mintedMsat, '3000')
})

test('a paid deposit mints in signed parts inside the mint limits', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 12_000n)

  const outcome = await harness.mintDeposit(quote)

  assert.equal(outcome.kind, 'settled')
  assert.equal(outcome.mintedMsat, '12000')
  assert.equal(harness.mint.issued(quote.quoteId), 12_000n)
  assert.deepEqual(harness.store.mintedPartsMsat(), [4_000n, 4_000n, 4_000n])
  assert.equal(proofTotal(harness.store.proofs), 12_000n)
  const saved = harness.store.quotes.get(quote.quoteRecordId)!
  assert.equal(saved.mintOperationCount, 3)
  assert.equal(saved.activeMintOperation, null)
  assert.equal((await harness.mintDeposit(quote)).mintedMsat, '0')
})

test('a mint response lost after the mint signed recovers the exact proofs once', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.mint.control.loseNextMintResponse = true

  await assert.rejects(harness.mintDeposit(quote), /response was lost/)
  assert.equal(harness.store.proofs.length, 0)
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation?.amount, '3000')

  const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
  const outcome = await restarted.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [20002])
  assert.equal(outcome.kind, 'settled')
  assert.equal(outcome.mintedMsat, '3000')
  assert.equal(harness.mint.issued(quote.quoteId), 3_000n)
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation, null)
})

test('a replay refused with 11003 restores the signed part and mints the rest', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 6_000n)
  harness.mint.control.loseNextMintResponse = true
  await assert.rejects(harness.mintDeposit(quote), /response was lost/)

  const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
  const outcome = await restarted.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [11003])
  assert.equal(outcome.mintedMsat, '6000')
  assert.deepEqual(harness.store.mintedPartsMsat(), [3_000n, 3_000n])
  assert.equal(proofTotal(harness.store.proofs), 6_000n)
})

test('a replay refused with 11005 after another holder minted restores the signed part', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 6_000n)
  harness.mint.control.loseNextMintResponse = true
  await assert.rejects(harness.mintDeposit(quote), /response was lost/)
  harness.mint.mintByOtherHolder(quote.quoteId, 1_000n)

  const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
  const outcome = await restarted.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [11005])
  assert.equal(outcome.mintedMsat, '5000')
  assert.deepEqual(harness.store.mintedPartsMsat(), [3_000n, 2_000n])
  assert.equal(harness.mint.issued(quote.quoteId), 6_000n)
})

test('a crash after the proofs are stored settles later without a new mint request', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.store.failSettle = true
  await assert.rejects(harness.mintDeposit(quote), /crashed before the settle/)
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
  const requests = harness.mint.calls.mintRequests

  const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
  const outcome = await restarted.mintDeposit(quote)

  assert.equal(outcome.kind, 'settled')
  assert.equal(harness.mint.calls.mintRequests, requests)
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation, null)
})

test('a signed part whose response was lost is restored after its keyset became inactive', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.mint.control.loseNextMintResponse = true
  await assert.rejects(harness.mintDeposit(quote), /response was lost/)
  harness.mint.deactivateKeyset()

  const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
  const outcome = await restarted.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [12002])
  assert.equal(outcome.mintedMsat, '3000')
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
  assert.equal(harness.mint.issued(quote.quoteId), 3_000n)
})

test('an unsent part on a keyset that became inactive is abandoned and minted on the new keyset', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  await bindUnsentPart(harness, quote, 3_000)
  harness.mint.deactivateKeyset()

  const outcome = await harness.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [12002])
  assert.equal(outcome.mintedMsat, '3000')
  const saved = harness.store.quotes.get(quote.quoteRecordId)!
  assert.equal(saved.mintOperationCount, 2)
  assert.equal(saved.activeMintOperation, null)
  assert.equal(harness.store.operations.size, 2)
  assert.ok(harness.store.proofs.every((proof) => proof.id === FAKE_ONCHAIN_SECOND_KEYSET_ID))
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
})

test('an unsent part outside changed mint limits is abandoned and split again', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  await bindUnsentPart(harness, quote, 3_000)
  harness.mint.setLimits(1_000, 2_000)

  const outcome = await harness.mintDeposit(quote, { state: 'enabled', minSat: 1, maxSat: 2 })

  assert.deepEqual(harness.mint.calls.refusals, [11006])
  assert.equal(outcome.mintedMsat, '3000')
  assert.deepEqual(harness.store.mintedPartsMsat(), [1_500n, 1_500n])
})

test('a second refusal in one call stops the call after two abandoned parts', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.mint.setLimits(1_000, 2_000)

  await assert.rejects(harness.mintDeposit(quote), /outside of limit range/)

  assert.deepEqual(harness.mint.calls.refusals, [11006, 11006])
  const saved = harness.store.quotes.get(quote.quoteRecordId)!
  assert.equal(saved.mintOperationCount, 2)
  assert.equal(saved.activeMintOperation, null)
  assert.equal(harness.store.proofs.length, 0)
})

test('an unsent part refused after another holder minted is abandoned, and a later payment mints', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  await bindUnsentPart(harness, quote, 3_000)
  harness.mint.mintByOtherHolder(quote.quoteId, 3_000n)

  const first = await harness.mintDeposit(quote)

  assert.deepEqual(harness.mint.calls.refusals, [20002])
  assert.equal(first.kind, 'settled')
  assert.equal(first.mintedMsat, '0')
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation, null)
  harness.mint.pay(quote.quoteId, 2_000n)
  assert.equal((await harness.mintDeposit(quote)).mintedMsat, '2000')
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.mintOperationCount, 2)
  assert.equal(proofTotal(harness.store.proofs), 2_000n)
})

test('restore uses only the public request status and requires HTTP 200 on that call', async () => {
  const statuses = [200, 503, undefined]
  const mint = new Mint(FAKE_ONCHAIN_MINT_URL, {
    customRequest: async (args) => {
      const status = statuses.shift()
      if (status !== undefined)
        args.onResponseMeta?.({ endpoint: args.endpoint, status, headers: new Headers() })
      return { outputs: [], signatures: [] } as never
    },
  })
  const port = new Proxy(mint, {
    get(target, key) {
      if (key === 'restore') return target.restore.bind(target)
      if (key === 'requestWithStatus') return target.requestWithStatus
      throw new Error('Unexpected mint access')
    },
  })
  await confirmedRestore(port, { outputs: [] })
  await assert.rejects(confirmedRestore(port, { outputs: [] }), /Unconfirmed/)
  await assert.rejects(confirmedRestore(port, { outputs: [] }), /Unconfirmed/)
})

for (const evidence of ['unsigned', 'issued', 'unknown', 'foreign', 'offline'] as const) {
  test(`11003 checks the bound quote and exact outputs before replanning: ${evidence}`, async () => {
    const harness = await depositHarness({
      restore: async (wallet, input) => {
        if (evidence === 'offline') throw new Error('restore offline')
        return restoreSignedOnchainMintOutputs(wallet, input)
      },
    })
    const { wallet, store, mint } = harness
    const quote = await harness.open([])
    mint.pay(quote.quoteId, 3_000n)
    const send = wallet.completeMint
    wallet.completeMint = async () => {
      wallet.completeMint = send
      if (evidence === 'issued') mint.mintByOtherHolder(quote.quoteId, 1_000n)
      if (evidence === 'unknown') mint.forget(quote.quoteId)
      if (evidence === 'foreign') wallet.checkMintQuoteOnchain = async () => ({ quote: 'other' })
      throw new MintOperationError(11003, 'Blinded message already signed or pending')
    }
    const result = await harness.mintDeposit(quote)
    if (evidence === 'unsigned') {
      assert.equal(result.mintedMsat, '3000')
      assert.equal(store.operations.size, 2)
      const [old, fresh] = [...store.operations.values()]
      const used = new Set(old!.operation.preview.payload.outputs.map((o) => o.B_))
      assert.ok(fresh!.operation.preview.payload.outputs.every((o) => !used.has(o.B_)))
    } else {
      assert.equal(result.kind, 'pending')
      assert.equal(store.operations.size, 1)
      assert.equal(
        result.quote.activeMintOperation?.operationId,
        deriveDurableOnchainMintOperationId(quote, 0),
      )
      assert.equal(store.proofs.length, 0)
    }
  })
}

for (const [conflict, issued] of [
  ['same', 0],
  ['partial', 0],
  ['partial', 3000],
  ['amount', 0],
  ['amount', 3000],
  ['signature', 0],
] as const) {
  test(`11003 with ${conflict} outputs and ${issued} issued`, () => checkConflict(conflict, issued))
}

async function checkConflict(conflict: string, issued: number) {
  const first = await depositHarness()
  const quote = await first.open([])
  first.mint.pay(quote.quoteId, BigInt(3000 + issued))
  await bindUnsentPart(first, quote, 3_000)
  first.mint.mintByOtherHolder(quote.quoteId, BigInt(issued))
  const other = await depositHarness({ mint: first.mint })
  const second = await other.open([])
  const amount = conflict === 'amount' || conflict === 'signature' ? 2996n : 3000n
  first.mint.pay(second.quoteId, amount)
  assert.equal((await other.mintDeposit(second)).mintedMsat, String(amount))
  const mint = first.store.cashuWallet!.mint
  const restore = mint.restore.bind(mint)
  mint.restore = async (...args) => {
    const { outputs, signatures } = await restore(...args)
    if (conflict === 'partial')
      return { outputs: outputs.slice(1), signatures: signatures.slice(1) }
    if (conflict === 'amount')
      return {
        outputs: outputs.map((o, i) => ({ ...o, amount: signatures[i]!.amount })),
        signatures,
      }
    return { outputs, signatures }
  }

  assert.equal((await first.mintDeposit(quote)).kind, issued ? 'pending' : 'settled')
  assert.deepEqual(first.mint.calls.refusals, [11003])
  assert.equal(first.store.operations.size, issued ? 1 : 2)
  assert.equal(proofTotal(first.store.proofs), issued ? 0n : 3000n)
  const foreign = new Set(other.store.proofs.map((p) => p.secret))
  assert.ok(first.store.proofs.every((p) => !foreign.has(p.secret)))
}

for (const evidence of ['partial', 'empty', 'substituted']) {
  test(`11003 keeps the issued part bound across retries with ${evidence} restore`, async () => {
    const harness = await depositHarness({
      restore: async (wallet, input) => {
        if (evidence === 'empty') return []
        const proofs = await restoreExactFakeOutputs(wallet, input)
        if (evidence === 'partial') return proofs.slice(1)
        return proofs.map((proof) => ({ ...proof, secret: 'foreign' }))
      },
    })
    const quote = await harness.open([])
    harness.mint.pay(quote.quoteId, 6_000n)
    harness.mint.control.loseNextMintResponse = true
    await assert.rejects(harness.mintDeposit(quote), /response was lost/)
    for (let attempt = 0; attempt < 2; attempt++) {
      assert.equal((await harness.mintDeposit(quote)).kind, 'pending')
      assert.equal(harness.store.operations.size, 1)
      assert.equal(harness.store.proofs.length, 0)
    }
    const restarted = await depositHarness({ mint: harness.mint, store: harness.store })
    assert.equal((await restarted.mintDeposit(quote)).mintedMsat, '6000')
  })
}

test('a refused operation stays pending when the restore gets no answer', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  await bindUnsentPart(harness, quote, 3_000)
  harness.mint.mintByOtherHolder(quote.quoteId, 3_000n)
  const noAnswer = await depositHarness({
    mint: harness.mint,
    store: harness.store,
    restore: async () => {
      throw new Error('restore got no answer')
    },
  })

  const outcome = await noAnswer.mintDeposit(quote)

  assert.equal(outcome.kind, 'pending')
  assert.notEqual(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation, null)
})

test('a generic mint error keeps the operation, and the next call sends it again', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.mint.control.failNextMint = true

  const outcome = await harness.mintDeposit(quote)

  assert.equal(outcome.kind, 'pending')
  assert.deepEqual(harness.mint.calls.refusals, [50000])
  const pending = harness.store.quotes.get(quote.quoteRecordId)!
  assert.notEqual(pending.activeMintOperation, null)

  assert.equal((await harness.mintDeposit(quote)).mintedMsat, '3000')
  const settled = harness.store.quotes.get(quote.quoteRecordId)!
  assert.equal(settled.mintOperationCount, 1)
  assert.equal(proofTotal(harness.store.proofs), 3_000n)
})

test('a partly signed operation fails closed and stays active', async () => {
  const harness = await depositHarness()
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)
  harness.mint.control.loseNextMintResponse = true
  await assert.rejects(harness.mintDeposit(quote), /response was lost/)
  const partial = await depositHarness({
    mint: harness.mint,
    store: harness.store,
    restore: async (wallet, input) => (await restoreExactFakeOutputs(wallet, input)).slice(1),
  })

  await assert.rejects(partial.mintDeposit(quote), /partly signed/)

  assert.equal(harness.store.proofs.length, 0)
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.activeMintOperation?.amount, '3000')
})

test('a found bound quote resumes startup recovery without changing its baseline', async () => {
  const h = await depositHarness()
  const quote = await h.open([])
  h.mint.pay(quote.quoteId, 3_000n)
  await bindUnsentPart(h, quote, 3_000)
  const read = h.wallet.checkMintQuoteOnchain
  h.wallet.checkMintQuoteOnchain = async () => {
    throw new MintOperationError(50000, 'Unknown quote')
  }
  const unknown = (await h.mintDeposit(quote)).quote
  assert.equal(unknown.mintState, 'unknown')
  h.wallet.checkMintQuoteOnchain = read
  h.mint.pay(quote.quoteId, 1_000n)
  h.mint.mintByOtherHolder(quote.quoteId, 1_000n)
  h.mint.control.failNextMint = true
  assert.equal((await h.mintDeposit(quote)).kind, 'pending')

  const saved = h.store.quotes.get(quote.quoteRecordId)!
  assert.deepEqual(saved, { ...unknown, mintState: 'known', revision: unknown.revision + 1 })
  const [result] = await h.check([saved])
  assert.equal(result?.kind === 'checked' && result.outcome.mintedMsat, '3000')
})

test('the start check reads an unknown record alone and mints the paid deposit beside it', async () => {
  const harness = await depositHarness()
  const stale = await harness.open([])
  const paid = await harness.open([], NOW + 13 * 60 * 60)
  harness.mint.pay(paid.quoteId, 3_000n)
  harness.mint.forget(stale.quoteId)

  const results = await harness.check([stale, paid])

  assert.deepEqual(harness.mint.calls.batchChecks, [[stale.quoteId, paid.quoteId]])
  assert.deepEqual(harness.mint.calls.singleReads.slice(0, 2), [stale.quoteId, paid.quoteId])
  assert.deepEqual(
    results.map((result) => (result.kind === 'checked' ? result.outcome.kind : result.kind)),
    ['unknown-at-mint', 'settled'],
  )
  assert.equal(harness.store.quotes.get(stale.quoteRecordId)!.mintState, 'unknown')
  assert.equal(proofTotal(harness.store.proofs), 3_000n)

  await harness.check([...harness.store.quotes.values()])
  assert.deepEqual(harness.mint.calls.batchChecks.at(-1), [paid.quoteId])
})

test('the start check reports a deleted record and a batch without an answer for each record', async () => {
  const harness = await depositHarness()
  const deleted = await harness.open([])
  const kept = await harness.open([], NOW + 13 * 60 * 60)
  harness.mint.pay(kept.quoteId, 3_000n)
  harness.store.quotes.delete(deleted.quoteRecordId)
  harness.mint.control.failNextBatch = true

  const results = await harness.check([deleted, kept])

  assert.deepEqual(
    results.map((result) => (result.kind === 'error' ? (result.error as Error).message : '')),
    ['on-chain deposit quote record is absent', 'fake mint batch check got no answer'],
  )
  assert.deepEqual(harness.mint.calls.singleReads, [])
  const [retry] = await harness.check([kept])
  assert.equal(retry?.kind === 'checked' && retry.outcome.mintedMsat, '3000')
})

test('the batch size comes from the NUT-29 setting of the mint', () => {
  assert.equal(onchainQuoteCheckBatchSize({ nuts: { '29': { max_batch_size: 25 } } }), 25)
  assert.equal(onchainQuoteCheckBatchSize({ nuts: { '29': { max_batch_size: 1_000 } } }), 100)
  assert.equal(onchainQuoteCheckBatchSize({ nuts: { '29': {} } }), 100)
  assert.equal(onchainQuoteCheckBatchSize({ nuts: { '29': { max_batch_size: 0 } } }), null)
  assert.equal(onchainQuoteCheckBatchSize({ nuts: {} }), null)
})

test('recovery by quote ID finds the key counter of a lost record and mints the deposit', async () => {
  const lost = await depositHarness()
  lost.store.nextQuoteKeyCounter = ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX - 1
  const quote = await lost.open([])
  lost.mint.pay(quote.quoteId, 3_000n)
  const other = await depositHarness({ mint: lost.mint })

  const result = await other.recover(quote.quoteId)

  assert.equal(result.kind, 'recovered')
  assert.equal(result.kind === 'recovered' && result.outcome.kind, 'settled')
  assert.equal(result.kind === 'recovered' && result.outcome.mintedMsat, '3000')
  assert.deepEqual(other.store.events, ['insert-quote'])
  const saved = other.store.quotes.get(quote.quoteRecordId)!
  assert.equal(saved.quoteKeyCounter, ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX - 1)
  assert.equal(saved.address, quote.address)
  assert.equal(proofTotal(other.store.proofs), 3_000n)
  assert.equal(lost.mint.issued(quote.quoteId), 3_000n)
})

test('recovery scans at most 1,000 counters and stores nothing for a key it cannot find', async () => {
  const lost = await depositHarness()
  lost.store.nextQuoteKeyCounter = ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX
  const quote = await lost.open([])
  lost.mint.pay(quote.quoteId, 3_000n)
  const other = await depositHarness({ mint: lost.mint })

  assert.deepEqual(await other.recover(quote.quoteId), { kind: 'key-not-found' })
  assert.equal(other.store.quotes.size, 0)
  assert.equal(lost.mint.calls.mintRequests, 0)
  assert.equal(ONCHAIN_DEPOSIT_RECOVERY_COUNTER_SCAN_MAX, 1_000)
  const fifth = deriveNut20QuoteKey(SEED, 5).pubkey
  assert.equal(findNut20QuoteKeyCounter(SEED, fifth, 5), null)
  assert.equal(findNut20QuoteKeyCounter(SEED, fifth, 6), 5)
  const foreign = deriveNut20QuoteKey(new Uint8Array(64).fill(6), 0).pubkey
  assert.equal(findNut20QuoteKeyCounter(SEED, foreign, 10), null)
  assert.throws(() => findNut20QuoteKeyCounter(SEED, fifth, 1_001), /scan count is invalid/)
})

test('recovery of a quote ID that the mint does not know stores no new record', async () => {
  const lost = await depositHarness()
  const quote = await lost.open([])
  lost.mint.forget(quote.quoteId)
  const other = await depositHarness({ mint: lost.mint })

  assert.deepEqual(await other.recover(quote.quoteId), { kind: 'unknown-at-mint' })
  assert.equal(other.store.quotes.size, 0)
  assert.deepEqual(await lost.recover(quote.quoteId), { kind: 'unknown-at-mint' })
  assert.equal(lost.store.quotes.get(quote.quoteRecordId)!.mintState, 'unknown')
})

test('recovery uses the stored record when the device still has it', async () => {
  const harness = await depositHarness()
  harness.store.nextQuoteKeyCounter = 3
  const quote = await harness.open([])
  harness.mint.pay(quote.quoteId, 3_000n)

  const result = await harness.recover(quote.quoteId)

  assert.equal(result.kind === 'recovered' && result.outcome.mintedMsat, '3000')
  assert.deepEqual(harness.store.events, ['reserve-counter', 'insert-quote'])
  assert.equal(harness.store.quotes.get(quote.quoteRecordId)!.mintOperationCount, 1)
})

async function depositHarness(
  shared: {
    mint?: ReturnType<typeof createFakeOnchainMint>
    store?: MemoryStore
    restore?: typeof restoreExactFakeOutputs
  } = {},
) {
  const mint =
    shared.mint ?? createFakeOnchainMint({ minMsat: 2_000, maxMsat: 5_000, nowUnixSeconds: NOW })
  const store = shared.store ?? new MemoryStore()
  // A restart builds a new wallet. The output counters stay in the store, as in a consumer.
  const cashuWallet = mint.wallet(SEED, store.outputCounters)
  await cashuWallet.loadMint()
  store.cashuWallet = cashuWallet
  const wallet = onchainDepositWalletPort(cashuWallet)
  const context = {
    seed: SEED,
    wallet,
    store,
    restoreExactOutputs: (input: Parameters<typeof restoreExactFakeOutputs>[1]) =>
      (shared.restore ?? restoreSignedOnchainMintOutputs)(cashuWallet, input),
  }
  return {
    mint,
    store,
    wallet,
    open: (quotes: readonly DurableOnchainMintQuote[], now = NOW) =>
      openOnchainDeposit({ seed: SEED, nowUnixSeconds: now, quotes, wallet, store }),
    mintDeposit: (quote: DurableOnchainMintQuote, limits = LIMITS) =>
      mintOnchainDeposit({ ...context, quoteRecordId: quote.quoteRecordId, limits }),
    check: (quotes: readonly DurableOnchainMintQuote[]) =>
      checkOnchainDeposits({ ...context, quotes, limits: LIMITS, batchSize: 100 }),
    recover: (quoteId: string) =>
      recoverOnchainDepositByQuoteId({ ...context, quoteId, limits: LIMITS }),
  }
}

/** Bind one part that the client never sent, as after a crash before the mint request. */
async function bindUnsentPart(
  harness: Awaited<ReturnType<typeof depositHarness>>,
  quote: DurableOnchainMintQuote,
  amountMsat: number,
): Promise<void> {
  const observed = observeDurableOnchainMintQuote(
    quote,
    await harness.wallet.checkMintQuoteOnchain(quote.quoteId),
  )
  harness.store.quotes.set(quote.quoteRecordId, observed)
  await harness.store.prepareMintOperation({
    quote: observed,
    operationId: deriveDurableOnchainMintOperationId(observed, 0),
    amountMsat,
    quoteSigningKey: deriveNut20QuoteKey(SEED, observed.quoteKeyCounter).privateKey,
  })
}

/** One in-memory profile. Each method stands for one durable transaction of a consumer store. */
class MemoryStore implements OnchainDepositStore {
  readonly quotes = new Map<string, DurableOnchainMintQuote>()
  readonly operations = new Map<string, DurableWalletMintOperationSnapshot>()
  readonly proofs: Proof[] = []
  readonly events: string[] = []
  readonly outputCounters = createEphemeralCounterSource()
  cashuWallet: Wallet | null = null
  nextQuoteKeyCounter = 0
  failInsert = false
  failSettle = false

  async reserveQuoteKeyCounter(): Promise<number> {
    this.events.push('reserve-counter')
    return this.nextQuoteKeyCounter++
  }

  async insertQuote(quote: DurableOnchainMintQuote): Promise<void> {
    if (this.failInsert) throw new Error('store refused the quote')
    if (this.quotes.has(quote.quoteRecordId)) throw new Error('quote record exists')
    this.events.push('insert-quote')
    this.quotes.set(quote.quoteRecordId, quote)
  }

  async loadQuote(quoteRecordId: string): Promise<DurableOnchainMintQuote | null> {
    return this.quotes.get(quoteRecordId) ?? null
  }

  async updateQuote(input: {
    readonly expectedRevision: number
    readonly quote: DurableOnchainMintQuote
  }): Promise<void> {
    const stored = this.quotes.get(input.quote.quoteRecordId)
    if (stored?.revision !== input.expectedRevision) {
      throw new Error('quote record revision is stale')
    }
    if (
      this.failSettle &&
      stored.activeMintOperation !== null &&
      !input.quote.activeMintOperation
    ) {
      this.failSettle = false
      throw new Error('store crashed before the settle')
    }
    this.quotes.set(input.quote.quoteRecordId, input.quote)
  }

  /** A consumer prepares the outputs with its wallet and keeps the counters in the same transaction. */
  async prepareMintOperation(
    input: OnchainDepositMintPreparation,
  ): Promise<DurableOnchainMintQuote> {
    const preview = await this.cashuWallet!.prepareMint(
      'onchain',
      input.amountMsat,
      { quote: input.quote.quoteId, pubkey: input.quote.quotePubkey },
      { privkey: input.quoteSigningKey },
    )
    const operation = serializeDurableWalletMintOperation({
      operationId: input.operationId,
      mintUrl: FAKE_ONCHAIN_MINT_URL,
      unit: 'msat',
      preview,
    })
    const bound = bindDurableOnchainMintQuoteOperation(input.quote, operation)
    await this.updateQuote({ expectedRevision: input.quote.revision, quote: bound })
    this.operations.set(operation.operationId, { operation, state: 'prepared', result: null })
    return bound
  }

  async loadOperation(operationId: string): Promise<DurableWalletMintOperationSnapshot | null> {
    return this.operations.get(operationId) ?? null
  }

  async persistCompletedResult(input: {
    readonly operation: DurableWalletMintOperationSnapshot['operation']
    readonly result: { readonly receive: readonly Proof[] }
  }): Promise<'completed'> {
    this.operations.set(input.operation.operationId, {
      operation: input.operation,
      state: 'completed',
      result: input.result,
    })
    this.proofs.push(...input.result.receive)
    return 'completed'
  }

  /** The msat total of each completed operation. A refused and abandoned operation stays prepared. */
  mintedPartsMsat(): bigint[] {
    const completed = [...this.operations.values()].filter(({ state }) => state === 'completed')
    return completed.map(({ operation }) =>
      operation.preview.outputData.reduce(
        (total, output) => total + BigInt(output.blindedMessage.amount),
        0n,
      ),
    )
  }
}

function proofTotal(proofs: readonly Proof[]): bigint {
  return proofs.reduce((total, proof) => total + BigInt(proof.amount.toString()), 0n)
}
