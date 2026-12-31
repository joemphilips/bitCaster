import { createNativeLightningOps } from '../src/nativeLightningOps.ts'
import { dispatch } from '../src/server.ts'
import { createFakeOnchainMint } from '../../bitcaster-client-sdk/test/support/fakeOnchainMint.ts'
import { readActivityRows } from './nativeActivityTestHelpers.ts'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import { secp256k1 } from '@noble/curves/secp256k1.js'
import {
  Mint as CashuMint,
  Wallet,
  MintOperationError,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type Proof,
  type CounterSource,
} from '@cashu/cashu-ts'
import {
  applyDurableCustodyTransaction,
  createDurableBolt11MintQuote,
  deriveDurableCustodyScopeId,
  deriveDurableCustodyWalletId,
  deriveNut20QuoteKey,
} from '@bitcaster-market/client-sdk'
import { prepareDurableCustodyMintOperationAuthority } from '@bitcaster-market/client-sdk/durableCustodyMintResult'
import {
  bindDurableCustodyProofOperation,
  createDurableCustodyProofOperation,
} from '@bitcaster-market/client-sdk/durableCustodyProofOperationRecord'
import {
  serializeDurableWalletMintOperation,
  toDurableCustodyProofOperationInput,
} from '@bitcaster-market/client-sdk/durableWalletOperation'
import { NativeBolt11MintQuoteCoordinator } from '../src/nativeBolt11MintQuoteCoordinator.ts'
import { DurableCustodySqliteStore } from '../src/durableCustodySqliteStore.ts'
import { DurableCustodyTransactionSqlite } from '../src/durableCustodyTransactionSqlite.ts'
import { withDurableCustodyUnitOfWork } from '../src/durableCustodyUnitOfWork.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { claimCustodyScopeLease, renewCustodyScopeLease } from '../src/profileFencing.ts'
import { NativeBolt11MintQuoteSqliteStore } from '../src/nativeBolt11MintQuoteSqlite.ts'
import { createWallet } from '../src/walletOps.ts'
import { reserveDaemonKeysetCounter } from '../src/state.ts'
import { openDaemonStateSqlite } from '../src/stateSqlite.ts'
import { readAvailableWalletProofs } from './support/availableWalletProofs.ts'

const MINT_URL = 'https://mint.example'
const WALLET_SEED_HEX = '11'.repeat(64)
const NOSTR_SECRET_HEX = '22'.repeat(32)
const PRIVATE_KEY = Uint8Array.from([...new Uint8Array(31), 7])
const KEYS = { '1': bytesToHex(secp256k1.getPublicKey(PRIVATE_KEY, true)) }
const KEYSET_ID = deriveKeysetId(KEYS, { unit: 'msat', versionByte: 1 })

test('commits quote and exact custody authority before invoice disclosure', async () => {
  const fixture = await createFixture()
  try {
    const failing = fixture.coordinator({
      injectFault: (phase) => {
        if (phase === 'before-commit') throw new Error('injected quote commit failure')
      },
    })
    await assert.rejects(
      failing.create({ mintUrl: MINT_URL, amountMsat: 1 }),
      /injected quote commit failure/,
    )
    assert.deepEqual(await fixture.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
    assert.equal(await fixture.counter(), 0)

    const view = await fixture.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(view.invoiceRequest, 'lnbc-quote-2')
    assert.equal(view.unit, 'msat')
    assert.equal(view.requestedAmount, '1')
    assert.deepEqual(Object.keys(view).sort(), [
      'expiryUnixSeconds',
      'invoiceRequest',
      'mintUrl',
      'observedState',
      'paymentMethod',
      'presentationState',
      'quoteId',
      'quoteRecordId',
      'requestedAmount',
      'revision',
      'unit',
    ])
    assert.deepEqual(await fixture.counts(), { quotes: 1, operations: 1, active: 1, proofs: 0 })

    const hidden = await fixture.coordinator().hide(view.quoteRecordId)
    const diagnosticCanary = 'sensitive diagnostic canary: invoice and proof material'
    fixture.failNextQuoteCreation(diagnosticCanary)
    const originalWrite = process.stderr.write
    let diagnostic = ''
    try {
      process.stderr.write = ((chunk: string | Uint8Array) => {
        diagnostic += chunk.toString()
        return true
      }) as typeof process.stderr.write
      await assert.rejects(
        failing.create({ mintUrl: MINT_URL, amountMsat: 1 }),
        (error: unknown) => error instanceof Error && error.message === diagnosticCanary,
      )
    } finally {
      process.stderr.write = originalWrite
    }
    assert.equal(diagnostic, 'native-bolt11-invoice-create-failed stage=create-quote error=Error\n')
    assert.doesNotMatch(diagnostic, /sensitive diagnostic canary|invoice and proof material/)
    const reopened = fixture.coordinator()
    assert.deepEqual(await reopened.get(view.quoteRecordId), hidden)
    const unpaid = await reopened.recoverActivePage({ cursor: null })
    assert.deepEqual(unpaid.outcomes, [
      { quoteRecordId: view.quoteRecordId, outcome: 'unpaid', retryPending: true, blocking: false },
    ])
    assert.equal(unpaid.nextCursor, null)
    assert.equal(fixture.calls.complete, 0)
    assert.equal(fixture.calls.prepare, 2)
    assert.deepEqual(await fixture.counts(), { quotes: 1, operations: 1, active: 1, proofs: 0 })
  } finally {
    await fixture.close()
  }
})

test('recovers a hidden paid quote from staged custody without mint I/O or double credit', async () => {
  const fixture = await createFixture()
  try {
    const coordinator = fixture.coordinator()
    const created = await coordinator.create({ mintUrl: MINT_URL, amountMsat: 1 })
    const hidden = await coordinator.hide(created.quoteRecordId)
    assert.equal(hidden.presentationState, 'hidden')
    fixture.setState(hidden.quoteId, 'PAID')

    let afterCommitCount = 0
    const interrupted = fixture.coordinator({
      injectFault: (phase) => {
        if (phase === 'after-commit' && ++afterCommitCount === 2) {
          throw new Error('injected staged-result interruption')
        }
      },
    })
    const failedPage = await interrupted.recoverActivePage({ cursor: null })
    assert.deepEqual(failedPage.outcomes, [
      {
        quoteRecordId: hidden.quoteRecordId,
        outcome: 'error',
        blocking: true,
        error: 'native BOLT11 mint quote recovery failed',
      },
    ])
    assert.equal((await fixture.counts()).proofs, 0)
    assert.equal((await readActivityRows(fixture.directory)).length, 0)
    assert.equal((await fixture.operationResultState()).state, 'verified-staged')
    assert.equal((await interrupted.get(hidden.quoteRecordId))?.observedState, 'PAID')

    const beforeRetry = { ...fixture.calls }
    const reopened = fixture.coordinator()
    const resumed = await reopened.recoverActivePage({ cursor: null })
    assert.deepEqual(resumed.outcomes, [
      { quoteRecordId: hidden.quoteRecordId, outcome: 'recovered', blocking: false },
    ])
    assert.equal(fixture.calls.walletFor, beforeRetry.walletFor)
    assert.equal(fixture.calls.check, beforeRetry.check)
    assert.equal(fixture.calls.complete, beforeRetry.complete)
    assert.equal(fixture.calls.restore, beforeRetry.restore)
    assert.deepEqual(await fixture.counts(), { quotes: 1, operations: 1, active: 0, proofs: 1 })
    const available = await readAvailableWalletProofs(MINT_URL, {
      kind: 'sats',
      baseAsset: 'sat',
      unit: 'msat',
    })
    assert.equal(available.length, 1)
    assert.equal(Number(available[0]!.proof.amount), 1)
    const activity = await readActivityRows(fixture.directory)
    assert.equal(activity.length, 1)
    assert.equal(activity[0]?.item.type, 'deposit')
    assert.equal(activity[0]?.item.amountSubunits, 1)
    assert.equal(activity[0]?.item.txId, hidden.quoteId)
    assert.equal(activity[0]?.item.lightningInvoice, hidden.invoiceRequest)
    assert.equal(activity[0]?.item.walletId, fixture.fence.scopeId.slice('custody:wallet:'.length))
    assert.equal(await fixture.counter(), 1)
    assert.deepEqual(await reopened.get(hidden.quoteRecordId), {
      ...hidden,
      observedState: 'ISSUED',
      revision: hidden.revision + 2,
    })
    assert.deepEqual(await reopened.recoverActivePage({ cursor: null }), {
      outcomes: [],
      nextCursor: null,
      hasMore: false,
    })
    assert.equal((await fixture.counts()).proofs, 1)
    assert.deepEqual(await readActivityRows(fixture.directory), activity)
  } finally {
    await fixture.close()
  }
})

test('rejects empty duplicate-output restore, then admits only the exact issued output', async () => {
  const fixture = await createFixture()
  try {
    const coordinator = fixture.coordinator()
    const view = await coordinator.create({ mintUrl: MINT_URL, amountMsat: 1 })
    fixture.setState(view.quoteId, 'ISSUED')
    fixture.setDuplicateMint(true)
    fixture.setRestoreValid(false)

    const rejected = await fixture.coordinator().recoverActivePage({ cursor: null })
    assert.equal(rejected.outcomes[0]?.outcome, 'error')
    assert.equal((await fixture.counts()).proofs, 0)
    assert.equal((await fixture.counts()).active, 1)
    assert.equal(fixture.calls.prepare, 1)
    assert.equal(fixture.calls.restore, 1)

    fixture.setRestoreValid(true)
    const recovered = await fixture.coordinator().recoverActivePage({ cursor: null })
    assert.deepEqual(recovered.outcomes, [
      { quoteRecordId: view.quoteRecordId, outcome: 'recovered', blocking: false },
    ])
    assert.equal(fixture.calls.prepare, 1)
    assert.equal(fixture.calls.complete, 2)
    assert.equal(fixture.calls.restore, 2)
    assert.equal(await fixture.counter(), 1)
    assert.deepEqual(await fixture.counts(), { quotes: 1, operations: 1, active: 0, proofs: 1 })
    assert.deepEqual(await fixture.coordinator().recoverActivePage({ cursor: null }), {
      outcomes: [],
      nextCursor: null,
      hasMore: false,
    })
    assert.equal(fixture.calls.complete, 2)
    assert.equal(fixture.calls.restore, 2)
    assert.equal((await fixture.counts()).proofs, 1)
  } finally {
    await fixture.close()
  }
})

test('recovers an issued invoice with the restore request of the running daemon', async (t) => {
  const fixture = await createFixture()
  t.after(fixture.close)
  const fetchBefore = globalThis.fetch
  t.after(() => {
    globalThis.fetch = fetchBefore
  })
  globalThis.fetch = async (request, init) => {
    const { pathname } = new URL(String(request))
    if (pathname === `/v1/keys/${KEYSET_ID}`)
      return Response.json({ keysets: [{ id: KEYSET_ID, unit: 'msat', active: true, keys: KEYS }] })
    assert.equal(pathname, '/v1/restore')
    const { outputs } = JSON.parse(String(init?.body)) as { outputs: { B_: string }[] }
    return Response.json({
      outputs,
      signatures: outputs.map(({ B_ }) => ({ ...signOutput(B_), amount: 1 })),
    })
  }
  const view = await fixture.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
  fixture.setState(view.quoteId, 'ISSUED')
  fixture.setDuplicateMint(true)

  const page = await createNativeLightningOps({
    directory: fixture.directory,
    mintUrl: MINT_URL,
    walletSeedHex: WALLET_SEED_HEX,
    getCustodyFence: () => fixture.fence,
    now: () => 1_000,
    walletFor: async () => fixture.wallet as never,
  }).recoverPage()

  assert.deepEqual(page.recovery.recovered, [view.quoteRecordId])
  assert.deepEqual(await fixture.counts(), { quotes: 1, operations: 1, active: 0, proofs: 1 })
})

test('rejects a foreign prepared quote or non-msat quote before mint I/O', async () => {
  for (const scenario of [
    { name: 'non-msat quote response', responseUnit: 'sat', preparedQuote: null, prepareCalls: 0 },
    {
      name: 'foreign prepared quote',
      responseUnit: null,
      preparedQuote: 'foreign-quote',
      prepareCalls: 1,
    },
  ]) {
    const fixture = await createFixture()
    try {
      fixture.setNextQuoteOverrides({
        ...(scenario.responseUnit === null ? {} : { unit: scenario.responseUnit }),
        ...(scenario.preparedQuote === null ? {} : { preparedQuote: scenario.preparedQuote }),
      })
      await assert.rejects(
        fixture.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }),
        /native BOLT11 mint (quote response|output plan) is invalid/,
        scenario.name,
      )
      assert.equal(fixture.calls.prepare, scenario.prepareCalls)
      assert.equal(fixture.calls.check, 0)
      assert.equal(fixture.calls.complete, 0)
      if (scenario.prepareCalls === 1) assert.equal(await fixture.counter(), 0)
      assert.deepEqual(await fixture.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
    } finally {
      await fixture.close()
    }
  }
})

test('advances the generic active-work cursor across non-quote work and unpaid pages', async () => {
  const fixture = await createFixture()
  try {
    const coordinator = fixture.coordinator()
    for (let index = 0; index < 257; index += 1) {
      await coordinator.create({ mintUrl: MINT_URL, amountMsat: 1 })
    }
    const unjoinedOperationId = await insertUnjoinedGenericOperation(fixture)

    let database = await openDaemonStateSqlite(fixture.directory)
    let firstCursor: string
    let paidQuoteId: string
    try {
      database
        .prepare(
          `UPDATE custody_active_work SET next_attempt_at_ms = 1
           WHERE operation_id IN (SELECT custody_operation_id FROM daemon_bolt11_mint_quotes)`,
        )
        .run()
      database
        .prepare(`UPDATE custody_active_work SET next_attempt_at_ms = 0 WHERE operation_id = ?`)
        .run(unjoinedOperationId)
      const custody = new DurableCustodySqliteStore(database)
      const quoteStore = new NativeBolt11MintQuoteSqliteStore(database)
      const firstPage = custody.listActiveWorkPage(fixture.scope.scopeId)
      assert.equal(firstPage.rows.length, 256)
      assert.ok(firstPage.nextCursor)
      assert.ok(firstPage.rows.some(({ operationId }) => operationId === unjoinedOperationId))
      firstCursor = firstPage.nextCursor
      const secondPage = custody.listActiveWorkPage(fixture.scope.scopeId, firstCursor)
      const secondQuotes = quoteStore.getActiveByCustodyOperationIds(
        fixture.scope.scopeId,
        secondPage.rows.map(({ operationId }) => operationId),
      )
      assert.ok(secondQuotes.length > 0)
      paidQuoteId = secondQuotes[0]!.quote.quoteId
    } finally {
      database.close()
    }

    fixture.setState(paidQuoteId, 'PAID')
    const first = await coordinator.recoverActivePage({ cursor: null })
    assert.equal(first.nextCursor, firstCursor)
    assert.equal(first.hasMore, true)
    assert.ok(first.outcomes.length < 256)
    assert.ok(first.outcomes.every((item) => item.outcome === 'unpaid'))
    assert.equal(fixture.calls.complete, 0)

    const second = await coordinator.recoverActivePage({ cursor: first.nextCursor })
    assert.equal(second.nextCursor, null)
    assert.equal(second.hasMore, false)
    assert.ok(second.outcomes.some((item) => item.outcome === 'recovered'))
    assert.equal(fixture.calls.prepare, 257)
    assert.equal(fixture.calls.complete, 1)
    assert.equal((await fixture.counts()).proofs, 1)
  } finally {
    await fixture.close()
  }
})

test('real default wallet quote rolls back counters and binds counter zero then nonzero', async () => {
  const f = await createFixture(true)
  try {
    const before = await f.facts()
    await assert.rejects(
      f
        .coordinator({
          injectFault: (phase) => {
            if (phase === 'before-commit') throw new Error('atomic rollback')
          },
        })
        .create({ mintUrl: MINT_URL, amountMsat: 1 }),
      /atomic rollback/,
    )
    assert.equal(await f.counter(), 0)
    assert.deepEqual(await f.facts(), before)
    assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
    await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(await f.counter(), 1)
    await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(await f.counter(), 2)
  } finally {
    await f.close()
  }
})

test('real default quote retains one remote response across exactly three CAS conflicts', async () => {
  const f = await createFixture(true)
  try {
    f.observeDraft(async () => {
      await reserveDaemonKeysetCounter(
        KEYSET_ID,
        1,
        { fence: f.fence, observedAtMs: 20 },
        { normalizedMint: MINT_URL, unit: 'msat' },
      )
    })
    await assert.rejects(
      f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }),
      /counter snapshot/,
    )
    assert.equal(f.calls.quote, 1)
    assert.equal(f.calls.prepare, 3)
    assert.equal(await f.counter(), 3)
    assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
  } finally {
    await f.close()
  }
})

test('quote creation reconciles lost COMMIT reply without a second allocation', async () => {
  const f = await createFixture(true)
  try {
    let injected = 0
    const result = await f
      .coordinator({
        injectFault: (phase) => {
          if (phase === 'after-commit') {
            injected += 1
            throw new Error('lost COMMIT reply')
          }
        },
      })
      .create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(result.quoteId, 'quote-1')
    assert.equal(injected, 1)
    assert.equal(f.calls.quote, 1)
    assert.equal(await f.counter(), 1)
    assert.deepEqual(await f.counts(), { quotes: 1, operations: 1, active: 1, proofs: 0 })
  } finally {
    await f.close()
  }
})

test('competing saved quote wins with its own outputs rather than the losing transcript', async () => {
  const f = await createFixture(true)
  try {
    let winner: Awaited<ReturnType<ReturnType<typeof f.coordinator>['create']>> | undefined
    f.observeDraft(async () => {
      f.observeDraft(undefined)
      await reserveDaemonKeysetCounter(
        KEYSET_ID,
        1,
        { fence: f.fence, observedAtMs: 20 },
        { normalizedMint: MINT_URL, unit: 'msat' },
      )
      f.reuseLastQuote()
      winner = await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    })
    const result = await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.deepEqual(result, winner)
    assert.equal(f.draftPoints.length, 2)
    assert.notDeepEqual(f.draftPoints[0], f.draftPoints[1])
    const bodies = await f.savedArtifactBodies()
    for (const point of f.draftPoints[1]!) assert.ok(bodies.includes(point))
    for (const point of f.draftPoints[0]!) assert.ok(!bodies.includes(point))
    assert.equal(await f.counter(), 2)
    assert.deepEqual(await f.counts(), { quotes: 1, operations: 1, active: 1, proofs: 0 })
  } finally {
    await f.close()
  }
})

test('quote refuses repeated reservation callbacks without durable allocation', async () => {
  const f = await createFixture()
  try {
    f.duplicateReservation()
    await assert.rejects(
      f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }),
      /counter range was reserved more than once|counter transcript conflicts/,
    )
    assert.equal(await f.counter(), 0)
    assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
  } finally {
    await f.close()
  }
})

test('corrupt competing saved authority refuses instead of accepting or retrying a draft', async () => {
  const f = await createFixture(true)
  try {
    f.observeDraft(async () => {
      f.observeDraft(undefined)
      f.reuseLastQuote()
      await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
      await f.corruptSavedArtifact()
    })
    await assert.rejects(f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }))
    assert.equal(f.calls.prepare, 2)
    assert.equal(await f.counter(), 1)
    assert.deepEqual(await f.counts(), { quotes: 1, operations: 1, active: 1, proofs: 0 })
  } finally {
    await f.close()
  }
})

test('quote permits renewed lease with unchanged operation identity', async () => {
  const f = await createFixture(true)
  try {
    f.observeDraft(async () => {
      f.setFence(await renewCustodyScopeLease(f.directory, f.fence, 50))
    })
    await f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(await f.counter(), 1)
  } finally {
    await f.close()
  }
})

test('quote refuses changed operation fence after drafting without committing private outputs', async () => {
  const f = await createFixture(true)
  try {
    f.observeDraft(async () => {
      f.setFence({ ...f.fence, scopeId: 'foreign' })
    })
    await assert.rejects(
      f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }),
      /operation fence changed/,
    )
    assert.equal(await f.counter(), 0)
    assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
  } finally {
    await f.close()
  }
})

async function createFixture(realWallet = false) {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-native-bolt11-coordinator-'))
  const previousHome = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = directory
  const initialized = await bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: MINT_URL,
    walletSeedHex: WALLET_SEED_HEX,
    nostrSecretKeyHex: NOSTR_SECRET_HEX,
    initializedAtMs: 1,
  })
  const walletId = deriveDurableCustodyWalletId(Buffer.from(WALLET_SEED_HEX, 'hex'))
  const scope = {
    scopeKind: 'wallet' as const,
    walletId,
    scopeId: deriveDurableCustodyScopeId({ scopeKind: 'wallet', walletId }),
  }
  let fence = await claimCustodyScopeLease(directory, {
    scopeId: initialized.walletScopeId,
    incarnationId: 'native-bolt11-coordinator-test',
    observedAtMs: 2,
  })
  const draftPoints: string[][] = []
  let afterDraft: (() => Promise<void>) | undefined
  let quoteNumber = 0
  let currentTime = 10
  let duplicateReservation = false
  let duplicateMint = false
  let restoreValid = true
  let nextQuoteCreationError: string | null = null
  let nextQuoteUnit: string | null = null
  let nextInvoice: string | null = null
  let nextPreparedQuote: string | null = null
  const quoteStates = new Map<string, 'UNPAID' | 'PAID' | 'ISSUED'>()
  const outputs = new Map<string, OutputData>()
  const calls = { walletFor: 0, load: 0, quote: 0, prepare: 0, check: 0, complete: 0, restore: 0 }
  const wallet = {
    mint: { mintUrl: MINT_URL, restore: async () => ({ outputs: [] }) },
    loadMint: async () => {
      calls.load += 1
    },
    createMintQuoteBolt11: async (amountMsat: number) => {
      calls.quote += 1
      if (nextQuoteCreationError !== null) {
        const message = nextQuoteCreationError
        nextQuoteCreationError = null
        throw new Error(message)
      }
      const quote = `quote-${++quoteNumber}`
      quoteStates.set(quote, 'UNPAID')
      const unit = nextQuoteUnit ?? 'msat'
      nextQuoteUnit = null
      return {
        quote,
        request: nextInvoice ?? `lnbc-${quote}`,
        unit,
        amount: amountMsat,
        state: 'UNPAID' as const,
        expiry: 1_800_000_000,
      }
    },
    prepareMint: async (
      _method: 'bolt11',
      amountMsat: number,
      quote: { quote: string; expiry?: number | null },
      config: {
        onCountersReserved: (range: {
          keysetId: string
          start: number
          count: number
          next: number
        }) => void
      },
      source?: CounterSource,
    ) => {
      calls.prepare += 1
      if (!source) throw new Error('fixture requires speculative counter source')
      const reserved = await source.reserve(KEYSET_ID, 1)
      config.onCountersReserved({
        keysetId: KEYSET_ID,
        ...reserved,
        next: reserved.start + reserved.count,
      })
      if (duplicateReservation)
        config.onCountersReserved({
          keysetId: KEYSET_ID,
          ...reserved,
          next: reserved.start + reserved.count,
        })
      const output = OutputData.createSingleData(
        amountMsat,
        KEYSET_ID,
        `secret:${quote.quote}`,
        BigInt(reserved.start + 101),
      )
      outputs.set(quote.quote, output)
      const previewQuote = nextPreparedQuote ?? quote.quote
      nextPreparedQuote = null
      return {
        method: 'bolt11',
        payload: { quote: previewQuote, outputs: [output.blindedMessage] },
        outputData: [output],
        keysetId: KEYSET_ID,
        quote: {
          quote: quote.quote,
          ...(quote.expiry === undefined ? {} : { expiry: quote.expiry }),
        },
      }
    },
    checkMintQuote: async (quoteId: string) => {
      calls.check += 1
      return { quote: quoteId, state: quoteStates.get(quoteId) ?? 'UNPAID' }
    },
    completeMint: async (preview: { payload: { quote: string } }) => {
      calls.complete += 1
      if (duplicateMint) throw new MintOperationError(11001, 'Invoice already paid or pending')
      const output = outputs.get(preview.payload.quote)
      if (output === undefined) throw new Error('fixture output plan is absent')
      return [proofForOutput(output)]
    },
    getKeyset: (id?: string) =>
      id === undefined || id === KEYSET_ID
        ? { id: KEYSET_ID, unit: 'msat', keys: KEYS, fee: 0, verify: () => true }
        : undefined,
  }
  const restoreExactOutputs = async (input: {
    mintUrl: string
    unit: string
    outputs: readonly {
      secret: string
      blindedMessage: { id: string; amount: string; B_: string }
      blindingFactor: string
    }[]
  }) => {
    calls.restore += 1
    assert.equal(input.mintUrl, MINT_URL)
    assert.equal(input.unit, 'msat')
    if (!restoreValid) return []
    const restored = input.outputs.map((saved) => {
      const output = outputs.get(`quote-${saved.secret.slice('secret:quote-'.length)}`)
      assert.ok(output)
      assert.equal(Buffer.from(output.secret).toString('utf8'), saved.secret)
      assert.equal(output.blindedMessage.B_, saved.blindedMessage.B_)
      return proofForOutput(output)
    })
    return restored
  }
  const coordinator = (
    options: {
      readonly injectFault?: (
        phase: 'transaction-opened' | 'before-commit' | 'after-commit',
      ) => void
    } = {},
  ) =>
    new NativeBolt11MintQuoteCoordinator({
      seed: Buffer.from(WALLET_SEED_HEX, 'hex'),
      directory,
      getFence: () => fence,
      walletFor: async (mintUrl, unit, source) => {
        calls.walletFor += 1
        assert.equal(mintUrl, MINT_URL)
        assert.equal(unit, 'msat')
        if (!realWallet)
          return {
            ...wallet,
            prepareMint: async (method, amount, quote, config) => {
              const preview = await wallet.prepareMint(method, amount, quote, config, source)
              await afterDraft?.()
              return preview
            },
          }
        const mint = new CashuMint(MINT_URL)
        mint.restore = async () => ({ outputs: [], signatures: [] })
        mint.getInfo = async () => ({
          nuts: { '4': { methods: [{ method: 'bolt11', unit: 'msat' }], disabled: false } },
        })
        mint.getKeySets = async () => ({
          keysets: [{ id: KEYSET_ID, unit: 'msat', active: true, input_fee_ppk: 0 }],
        })
        mint.getKeys = async () => ({ keysets: [{ id: KEYSET_ID, unit: 'msat', keys: KEYS }] })
        const actual = createWallet(
          MINT_URL,
          { walletSeedHex: WALLET_SEED_HEX },
          { getCustodyFence: () => fence, createCashuMint: () => mint },
          'sat',
          'msat',
          undefined,
          source,
        )
        actual.createMintQuoteBolt11 = wallet.createMintQuoteBolt11
        const prepare = actual.prepareMint!.bind(actual)
        actual.prepareMint = async (...args) => {
          const preview = await prepare(...args)
          calls.prepare += 1
          draftPoints.push(preview.outputData.map((output) => output.blindedMessage.B_))
          await afterDraft?.()
          return preview
        }
        return actual as unknown as import('../src/nativeBolt11MintQuoteCoordinator.ts').NativeBolt11MintQuoteWallet
      },
      restoreExactOutputs,
      now: () => ++currentTime,
      ...options,
    })
  return {
    directory,
    scope,
    fence,
    duplicateReservation: () => {
      duplicateReservation = true
    },
    corruptSavedArtifact: async () => {
      const database = await openDaemonStateSqlite(directory)
      try {
        database
          .prepare("UPDATE custody_artifacts SET body = ? WHERE artifact_kind = 'private-material'")
          .run(Buffer.from('{}'))
      } finally {
        database.close()
      }
    },
    draftPoints,
    savedArtifactBodies: async () => {
      const database = await openDaemonStateSqlite(directory)
      try {
        return database
          .prepare('SELECT body FROM custody_artifacts')
          .all()
          .map((row) => Buffer.from(row.body as Uint8Array).toString('utf8'))
          .join('\n')
      } finally {
        database.close()
      }
    },
    reuseLastQuote: () => {
      quoteNumber -= 1
    },
    setFence: (value: typeof fence) => {
      fence = value
    },
    observeDraft: (value: (() => Promise<void>) | undefined) => {
      afterDraft = value
    },
    calls,
    coordinator,
    wallet,
    setState: (quoteId: string, state: 'UNPAID' | 'PAID' | 'ISSUED') =>
      quoteStates.set(quoteId, state),
    setDuplicateMint: (value: boolean) => (duplicateMint = value),
    setRestoreValid: (value: boolean) => (restoreValid = value),
    failNextQuoteCreation: (message = 'fixture quote creation failed') => {
      nextQuoteCreationError = message
    },
    setNextQuoteOverrides: (value: { unit?: string; preparedQuote?: string; invoice?: string }) => {
      nextInvoice = value.invoice ?? null
      nextQuoteUnit = value.unit ?? null
      nextPreparedQuote = value.preparedQuote ?? null
    },
    counts: async () => ({
      quotes: await countScoped(
        directory,
        'SELECT count(*) AS count FROM daemon_bolt11_mint_quotes',
      ),
      operations: await countScoped(directory, 'SELECT count(*) AS count FROM custody_operations'),
      active: await countScoped(directory, 'SELECT count(*) AS count FROM custody_active_work'),
      proofs: await countScoped(directory, 'SELECT count(*) AS count FROM custody_proofs'),
    }),
    facts: async () => {
      const database = await openDaemonStateSqlite(directory)
      try {
        return Object.fromEntries(
          [
            'target_keyset_counters',
            'custody_keyset_counters',
            'custody_artifacts',
            'custody_operation_artifact_links',
            'custody_operations',
            'custody_active_work',
            'daemon_bolt11_mint_quotes',
          ].map((table) => [
            table,
            database
              .prepare(`SELECT * FROM ${table}`)
              .all()
              .map((row) => JSON.stringify(row))
              .sort(),
          ]),
        )
      } finally {
        database.close()
      }
    },
    counter: async () => {
      const database = await openDaemonStateSqlite(directory)
      try {
        return (
          (
            database
              .prepare(
                `SELECT next_counter AS count FROM custody_keyset_counters
               WHERE scope_id = ? AND normalized_mint = ? AND unit = 'msat' AND keyset_id = ?`,
              )
              .get(scope.scopeId, MINT_URL, KEYSET_ID) as { count: number }
          )?.count ?? 0
        )
      } finally {
        database.close()
      }
    },
    operationResultState: async () => {
      const database = await openDaemonStateSqlite(directory)
      try {
        return database
          .prepare('SELECT result_state AS state FROM custody_operations WHERE scope_id = ?')
          .get(scope.scopeId) as { state: string }
      } finally {
        database.close()
      }
    },
    close: async () => {
      if (previousHome === undefined) delete process.env.BITCASTER_DAEMON_HOME
      else process.env.BITCASTER_DAEMON_HOME = previousHome
      await rm(directory, { recursive: true, force: true })
    },
  }
}

async function insertUnjoinedGenericOperation(
  fixture: Awaited<ReturnType<typeof createFixture>>,
): Promise<string> {
  const quote = createDurableBolt11MintQuote({
    mintUrl: MINT_URL,
    unit: 'msat',
    requestedAmount: '1',
    quoteId: 'unjoined-generic-operation',
    invoiceRequest: 'lnbc-unjoined',
  })
  const output = OutputData.createSingleData(1, KEYSET_ID, 'secret:unjoined', 987n)
  const operation = serializeDurableWalletMintOperation({
    operationId: quote.walletMintOperationId,
    mintUrl: MINT_URL,
    unit: 'msat',
    preview: {
      method: 'bolt11',
      payload: { quote: quote.quoteId, outputs: [output.blindedMessage] },
      outputData: [output],
      keysetId: KEYSET_ID,
      quote: { quote: quote.quoteId },
    },
  })
  const custodyOperation = toDurableCustodyProofOperationInput(operation)
  const authority = prepareDurableCustodyMintOperationAuthority({
    operation: custodyOperation,
    keysets: [
      {
        canonicalMintUrl: MINT_URL,
        id: KEYSET_ID,
        unit: 'msat',
        keys: KEYS,
        inputFeePpk: 0,
        finalExpiry: null,
        identity: { kind: 'regular' },
      },
    ],
  })
  const record = createDurableCustodyProofOperation({
    scope: fixture.scope,
    operation: custodyOperation,
    facts: authority.facts,
    inventoryAccountId: null,
    exactBoundary: {
      method: 'POST',
      path: '/v1/mint/bolt11',
      idempotencyKey: operation.operationId,
      requestBody: authority.exactRequest,
      output: authority.exactOutput,
      privateMaterial: authority.exactAuthority,
    },
  })
  const observedAtMs = Date.now()
  await withDurableCustodyUnitOfWork(fixture.directory, fixture.fence, observedAtMs, (database) => {
    const transaction = new DurableCustodyTransactionSqlite(
      database,
      fixture.scope.scopeId,
      observedAtMs,
    )
    applyDurableCustodyTransaction(
      transaction,
      {
        scope: record.scope,
        owner: {
          incarnationId: fixture.fence.incarnationId,
          fencingEpoch: fixture.fence.fencingEpoch,
          observedAtMs,
        },
        operationRows: [{ operationId: record.operation.operationId, expectedRevision: null }],
      },
      (selected) =>
        bindDurableCustodyProofOperation(selected, record, {
          requestBody: authority.exactRequest,
          output: authority.exactOutput,
          privateMaterial: authority.exactAuthority,
        }),
    )
    database
      .prepare(
        'UPDATE custody_active_work SET next_attempt_at_ms = 0 WHERE scope_id = ? AND operation_id = ?',
      )
      .run(fixture.scope.scopeId, record.operation.operationId)
  })
  return record.operation.operationId
}

function proofForOutput(output: OutputData): Proof {
  return output.toProof(
    { ...signOutput(output.blindedMessage.B_), amount: output.blindedMessage.amount },
    { id: KEYSET_ID, keys: KEYS },
  )
}

function signOutput(blindedSecret: string) {
  const point = pointFromHex(blindedSecret)
  const dleq = createDLEQProof(point, PRIVATE_KEY)
  return {
    id: KEYSET_ID,
    C_: createBlindSignature(point, PRIVATE_KEY, KEYSET_ID).C_.toHex(true),
    dleq: { e: bytesToHex(dleq.e), s: bytesToHex(dleq.s) },
  }
}

async function countScoped(directory: string, sql: string): Promise<number> {
  const database = await openDaemonStateSqlite(directory)
  try {
    return (database.prepare(sql).get() as { count: number }).count
  } finally {
    database.close()
  }
}

test('oversize optional invoice metadata cannot prevent an exact mint credit', async () => {
  const fixture = await createFixture()
  try {
    fixture.setNextQuoteOverrides({ invoice: `lnbc${'a'.repeat(8192)}` })
    const created = await fixture.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 })
    fixture.setState(created.quoteId, 'PAID')
    const recovered = await fixture.coordinator().recoverActivePage({ cursor: null })
    assert.equal(recovered.outcomes[0]?.outcome, 'recovered')
    assert.equal((await fixture.counts()).proofs, 1)
    const rows = await readActivityRows(fixture.directory)
    assert.equal(rows.length, 1)
    assert.equal(rows[0]?.item.amountSubunits, 1)
    assert.equal(rows[0]?.item.lightningInvoice, null)
    assert.equal(rows[0]?.item.txId, created.quoteId)
  } finally {
    await fixture.close()
  }
})

test('onchain RPC recovers paid and partly issued deposits after expiry and a failed restore', async (t) => {
  const f = await createFixture()
  t.after(f.close)
  const address = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT'
  const mint = createFakeOnchainMint({ address, minMsat: 1, maxMsat: 5000, nowUnixSeconds: -86399 })
  let now = 10
  let fail = false
  let refuse = false
  const seed = Buffer.from(WALLET_SEED_HEX, 'hex')
  const nativeLightningOps = createNativeLightningOps({
    directory: f.directory,
    mintUrl: 'https://Mint.Example:443',
    walletSeedHex: WALLET_SEED_HEX,
    getCustodyFence: () => f.fence,
    now: () => now,
    walletFor: async (_, __, source) => {
      const w = mint.wallet(seed, source)
      if (refuse) w.completeMint = () => Promise.reject(new MintOperationError(11006, 'limit'))
      if (fail) w.mint.restore = () => Promise.reject(Error('offline'))
      return w
    },
  })
  const rpc = async (method: string, params: object) => {
    const request = { method: 'wallet.onchain.' + method, params }
    const reply = await dispatch(request as never, { nativeLightningOps })
    assert.ok(reply.ok, reply.error)
    return reply.result as Record<string, string>
  }
  await assert.rejects(nativeLightningOps.onchain!.deposit(6), /1 to 5 sats/)
  const deposit = await rpc('deposit', { amountSat: 3 })
  assert.equal(deposit.address, address)
  const { quoteId, quoteRecordId } = deposit
  assert.ok(await nativeLightningOps.onchain!.show(quoteRecordId))
  const db = await openDaemonStateSqlite(f.directory)
  db.prepare("UPDATE daemon_onchain_mint_quotes SET body=json_set(body,'$.mintUrl',?)").run(
    'https://MINT.example',
  )
  db.close()
  now = 2000
  assert.equal((await rpc('show', { quoteRecordId })).status, 'expired')
  mint.pay(quoteId, 3000n)
  mint.mintByOtherHolder(quoteId, 1000n)
  fail = true
  await assert.rejects(rpc('recover', { quoteId }), /restore.*Retry/)
  assert.equal((await f.counts()).operations, 0)
  fail = false
  await nativeLightningOps.recoverPage()
  assert.equal((await rpc('show', { quoteRecordId })).amountIssued, '3000')
  mint.pay(quoteId, 3000n)
  mint.control.loseNextMintResponse = true
  await nativeLightningOps.recoverPage()
  fail = true
  assert.equal((await rpc('recover', { quoteId })).kind, 'pending')
  fail = false
  await nativeLightningOps.recoverPage()
  assert.equal((await rpc('show', { quoteRecordId })).status, 'issued')
  assert.equal((await readActivityRows(f.directory)).length, 2)
  const lost = mint.wallet(seed)
  await lost.loadMint()
  const { quote } = await lost.createMintQuoteOnchain(deriveNut20QuoteKey(seed, 1000).pubkey)
  mint.pay(quote, 3000n)
  await assert.rejects(rpc('recover', { quoteId: quote }), /0.*999.*--counter-start 1000/)
  const recover = () => rpc('recover', { quoteId: quote, counterStart: 1000 })
  refuse = true
  assert.equal((await recover()).kind, 'refused')
  refuse = false
  await nativeLightningOps.recoverPage()
  assert.equal((await recover()).kind, 'refused')
  now += 300_000
  assert.equal((await recover()).mintedMsat, '3000')
})

async function deposits(t: test.TestContext, address = '1BoatSLRHtKNngkdXEeobR76b53LETtpyT') {
  const f = await createFixture()
  t.after(f.close)
  const mint = createFakeOnchainMint({ address, minMsat: 1, maxMsat: 5000, nowUnixSeconds: 1 })
  const seed = Buffer.from(WALLET_SEED_HEX, 'hex')
  const nativeLightningOps = createNativeLightningOps({
    directory: f.directory,
    mintUrl: MINT_URL,
    walletSeedHex: WALLET_SEED_HEX,
    getCustodyFence: () => f.fence,
    now: () => 10,
    walletFor: async (_, __, source) => mint.wallet(seed, source),
  })
  const chain = nativeLightningOps.onchain!
  await chain.check()
  return { mint, seed, nativeLightningOps, chain, f }
}

test('onchain preserves a saved dotted mint identity across show, reuse and recovery', async (t) => {
  const { mint, seed, f } = await deposits(t)
  const chain = createNativeLightningOps({
    directory: f.directory,
    mintUrl: 'https://Mint.Example.:443/',
    walletSeedHex: WALLET_SEED_HEX,
    getCustodyFence: () => f.fence,
    now: () => 10,
    walletFor: async (_, unit, counterSource) =>
      new Wallet(new CashuMint(MINT_URL + '.', { customRequest: mint.customRequest }), {
        unit,
        bip39seed: seed,
        counterSource,
      }),
  }).onchain!
  const { quoteRecordId, quoteId } = await chain.deposit(3)
  assert.ok(await chain.show(quoteRecordId))
  assert.equal((await chain.deposit(3)).quoteRecordId, quoteRecordId)
  mint.pay(quoteId, 3000n)
  await chain.check()
  assert.equal((await chain.show(quoteRecordId))?.status, 'issued')
})

test('onchain checks a plan spanning signed counters beyond the gap at 1–300', async (t) => {
  const { mint, seed, chain } = await deposits(t)
  mint.setLimits(1, 1_280_000_000)
  const wallet = mint.wallet(seed)
  await wallet.loadMint()
  const key = deriveNut20QuoteKey(seed, 0)
  const { quote } = await wallet.createMintQuoteOnchain(key.pubkey)
  mint.pay(quote, 1_280_000_032n)
  for (const [counter, amount] of [
    [0, 1],
    [301, 31],
  ]) {
    const paid = await wallet.checkMintQuoteOnchain(quote)
    const preview = await wallet.prepareMint(
      'onchain',
      amount,
      paid,
      { privkey: key.privateKey },
      { type: 'deterministic', counter },
    )
    assert.equal(preview.outputData.length, counter ? 5 : 1)
    await wallet.completeMint(preview)
  }
  const result = await chain.recover(quote)
  assert.deepEqual(mint.calls.refusals, [])
  assert.equal('mintedMsat' in result && result.mintedMsat, '1280000000')
})

test('onchain refuses an inconclusive exact output check before binding', async (t) => {
  const { mint, chain, f } = await deposits(t)
  const { quoteId } = await chain.deposit(3)
  mint.pay(quoteId, 3000n)
  const wallet = mint.wallet
  mint.wallet = (...args) => {
    const w = wallet(...args)
    const restore = w.mint.restore.bind(w.mint)
    w.mint.restore = (payload, request) =>
      payload.outputs.length < 100 ? Promise.reject(Error('offline')) : restore(payload, request)
    return w
  }
  await assert.rejects(chain.recover(quoteId), /restore.*Retry/)
  assert.equal((await f.counts()).operations, 0)
  assert.equal(mint.calls.mintRequests, 0)
})

test('onchain fresh profile skips outputs already signed for the seed', async (t) => {
  const { mint, seed, chain } = await deposits(t)
  const wallet = mint.wallet(seed)
  await wallet.loadMint()
  const key = deriveNut20QuoteKey(seed, 0)
  const q = await wallet.createMintQuoteOnchain(key.pubkey)
  mint.pay(q.quote, 5000n)
  const paid = await wallet.checkMintQuoteOnchain(q.quote)
  const preview = await wallet.prepareMint('onchain', 3000, paid, { privkey: key.privateKey })
  await wallet.completeMint(preview)
  const result = await chain.recover(q.quote)
  assert.deepEqual(mint.calls.refusals, [])
  assert.equal('mintedMsat' in result && result.mintedMsat, '2000')
})

for (const reused of [false, true]) {
  test(`onchain rejects legacy keyset before address disclosure (reuse=${reused})`, async (t) => {
    const { chain, mint } = await deposits(t)
    if (reused) await chain.deposit(3)
    mint.legacyKeyset()
    await assert.rejects(chain.deposit(3), /keyset/)
  })
}

test('onchain wrong network reports the default and option before saving', async (t) => {
  const { nativeLightningOps } = await deposits(
    t,
    'tb1qrp33g0q5c5txsp9arysrx4k6zdkfs4nce4xj0gdcccefvpysxf3q0sl5k7',
  )
  const result = await dispatch(
    { method: 'wallet.onchain.deposit', params: { amountSat: 3 } },
    { nativeLightningOps },
  )
  assert.match(result.error ?? '', /bitcoin.*--bitcoin-network/)
})

for (const stale of [true, false])
  test('guards a new invoice and never rechecks saved outputs, stale=' + stale, async (t) => {
    const f = await createFixture()
    t.after(f.close)
    const seed = Buffer.from(WALLET_SEED_HEX, 'hex')
    const signed = OutputData.createSingleDeterministicData(1, seed, 0, KEYSET_ID).blindedMessage.B_
    let checks = 0
    f.wallet.mint.restore = async ({ outputs }) => {
      checks++
      return { outputs: outputs.filter((o) => stale && o.B_ === signed) }
    }
    const c = f.coordinator()
    const q = await c.create({ mintUrl: MINT_URL, amountMsat: 1 })
    assert.equal(await f.counter(), stale ? 152 : 1)
    assert.equal(f.calls.prepare, 1)
    const before = checks
    assert.ok(before > 0)
    f.setState(q.quoteId, 'PAID')
    assert.equal((await c.recoverActivePage({ cursor: null })).outcomes[0].outcome, 'recovered')
    assert.equal(checks, before)
    assert.equal(f.calls.complete, 1)
  })
test('offline invoice guard leaves no invoice or custody changes', async (t) => {
  const f = await createFixture()
  t.after(f.close)
  f.wallet.mint.restore = async () => {
    throw Error('offline')
  }
  const before = await f.facts()
  await assert.rejects(f.coordinator().create({ mintUrl: MINT_URL, amountMsat: 1 }), /offline/)
  assert.deepEqual(await f.facts(), before)
})
