import { readSelectedDaemonSigner } from '../src/secrets.ts'
import { dispatch } from '../src/server.ts'
import { awaitAbortable } from '@bitcaster-market/client-sdk/engineClient'
import { DurableOutgoingCashuSqliteStore } from '../src/durableOutgoingCashuSqlite.ts'
import { predecessorProfile } from './support/predecessorProfile.ts'
import { upgradeDaemonProfileSchema } from '../src/profileSchemaUpgrade.ts'
import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import { DAEMON_PROFILE_DATABASE } from '../src/profileSchema.ts'
import { CheckStateEnum, hashToCurve } from '@cashu/cashu-ts'
import {
  MarketFundingRejectedError,
  decodeDurableRecipientDeliveryStatus,
  deriveDurableRecipientTupleFingerprint,
  type DurableRecipientDeliverySubmission,
} from '@bitcaster-market/client-sdk/durableRecipientDelivery'
import {
  createWallet,
  reclaimDurableOutgoingCashuTransfer,
  recoverDurableOutgoingCashuTransfers,
} from '../src/walletOps.ts'
import { reserveDaemonKeysetCounter } from '../src/state.ts'
import { DaemonDurableOutgoingCashuCoordinator } from '../src/durableOutgoingCashuCoordinator.ts'
import { deliverMarketFundingCashu, deliverParticipationScoreCashu } from '../src/walletOps.ts'
import { prepareRegularWalletReceive } from '../src/walletOps.ts'
import { DaemonDurableWalletReceiveCoordinator } from '../src/durableWalletReceiveCoordinator.ts'
import { getEncodedToken } from '@cashu/cashu-ts'
import assert from 'node:assert/strict'
import test from 'node:test'
import { sendWalletToken } from '../src/walletOps.ts'
import { serviceFixture, SEED, MINT } from './nativePaymentRequestServiceFixture.ts'
import { withDaemonStateSqliteTransaction } from '../src/stateSqlite.ts'

async function funded(amount: number | number[] = 2, inputFeePpk = 0, numeric = false) {
  const f = await serviceFixture({
    defaultWallet: true,
    largeDenominations: numeric ? 'numeric' : true,
    inputFeePpk,
  })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    const prepared = await prepareRegularWalletReceive({
      encodedToken: getEncodedToken({
        mint: MINT,
        unit: 'msat',
        proofs: Array.isArray(amount)
          ? amount.map((n) => f.mintProof(n, 'fund-' + n))
          : [f.mintProof(amount, 'send-funding')],
      }),
      mintUrl: MINT,
      unit: 'msat',
      secrets: { walletSeedHex: SEED },
      deps: f.deps,
    })
    await new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    ).execute(prepared)
    return {
      ...f,
      send: (id = 'send-atomic') =>
        sendWalletToken(
          1,
          {
            mintUrl: MINT,
            engineBaseUrl: 'https://engine.example',
            initializedAt: new Date().toISOString(),
          },
          { walletSeedHex: SEED },
          f.deps,
          MINT,
          id,
        ),
    }
  } catch (error) {
    await f.close()
    throw error
  }
}
async function rows(directory: string) {
  return withDaemonStateSqliteTransaction(directory, (db) => ({
    fundRows: Object.fromEntries(
      [
        'target_wallet_proofs',
        'target_keyset_counters',
        'target_proof_operations',
        'custody_proofs',
        'custody_keyset_counters',
        'custody_artifacts',
        'custody_operations',
        'custody_operation_inputs',
        'custody_proof_reservations',
        'custody_operation_artifact_links',
        'custody_verification_bindings',
        'custody_verification_keyset_uses',
        'custody_operation_pins',
        'custody_proof_lineage',
        'custody_selected_successors',
        'custody_successor_admissions',
        'custody_successor_admission_proofs',
        'custody_deliveries',
        'custody_active_work',
        'daemon_outgoing_cashu_transfers',
      ].map((table) => [
        table,
        db
          .prepare(`SELECT * FROM ${table}`)
          .all()
          .map((row) => JSON.stringify(row))
          .sort(),
      ]),
    ),
    counters: db
      .prepare('SELECT next_counter FROM target_keyset_counters')
      .all()
      .map((row) => Number(row.next_counter)),
    operations: Number(db.prepare('SELECT count(*) n FROM custody_operations').get()!.n),
    transfers: Number(
      db.prepare('SELECT count(*) n FROM daemon_outgoing_cashu_transfers').get()!.n,
    ),
    pointers: db.prepare('SELECT * FROM daemon_participation_score_delivery_pointers').all(),
  }))
}

test('actual default send commits counter inputs journal and transfer before mint and exact retry', async () => {
  const f = await funded()
  try {
    const before = await rows(f.directory)
    f.control.beforeSwap = async () => {
      const committed = await rows(f.directory)
      assert.equal(committed.operations, before.operations + 1)
      assert.equal(committed.transfers, 1)
      assert.equal(committed.counters[0], before.counters[0]! + 2)
    }
    const sent = await f.send()
    assert.match(sent.keysetIds[0]!, /^01[0-9a-f]{64}$/)
    const committed = await rows(f.directory)
    const swaps = f.counts.swaps
    assert.deepEqual(await f.send(), sent)
    assert.deepEqual(await rows(f.directory), committed)
    assert.equal(f.counts.swaps, swaps)
  } finally {
    await f.close()
  }
})

for (const phase of [
  'counter-written',
  'inputs-reserved',
  'journal-bound',
  'transfer-bound',
] as const)
  test(`actual default send ${phase} failure rolls every fund fact back`, async () => {
    const f = await funded()
    try {
      const before = await rows(f.directory)
      const swaps = f.counts.swaps
      f.deps.injectSendFault = (observed) => {
        if (observed === phase) throw new Error('controlled send fault')
      }
      await assert.rejects(f.send(), /controlled send fault/)
      assert.deepEqual(await rows(f.directory), before)
      assert.equal(f.counts.swaps, swaps)
      delete f.deps.injectSendFault
      await f.send()
    } finally {
      await f.close()
    }
  })

// These cases use the public Score wrapper and the actual default wallet.
for (const epoch of [2, 3, 4])
  test(`Score pointer-only epoch ${epoch} read selection and failed atomic replacement preserve the old pointer`, async () => {
    const f = await funded(8192)
    try {
      const coordinator = new DaemonDurableOutgoingCashuCoordinator(
        f.directory,
        () => f.fence,
        f.deps,
      )
      const old = {
        transferId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
        amountMsat: 1000,
        purchasedTotal: 3,
        accountSubject: 'subject-1',
        mintUrl: MINT,
      }
      await coordinator.preflightParticipationScoreDelivery(old)
      const before = await rows(f.directory)
      const request = {
        ...old,
        transferId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        purchasedTotal: epoch,
      }
      const selected = await coordinator.resolveParticipationScoreDelivery(request)
      assert.equal(selected.transferId, epoch > 3 ? request.transferId : old.transferId)
      assert.deepEqual(await rows(f.directory), before)
      f.deps.injectSendFault = (phase) => {
        if (phase === 'inputs-reserved') throw new Error('controlled Score rollback')
      }
      const swaps = f.counts.swaps
      await assert.rejects(
        deliverParticipationScoreCashu({
          deliveryId: request.transferId,
          accountSubject: old.accountSubject,
          amountMsat: 1000,
          purchasedTotalEpoch: epoch,
          profile: {
            mintUrl: MINT,
            engineBaseUrl: 'https://engine.example',
            initializedAt: new Date().toISOString(),
          },
          secrets: { walletSeedHex: SEED },
          deps: f.deps,
          client: {
            getDurableRecipientDeliveryStatus: async () => {
              throw new Error('recipient must not run')
            },
            submitDurableRecipientDelivery: async () => {
              throw new Error('recipient must not run')
            },
          },
        }),
        /controlled Score rollback/,
      )
      assert.deepEqual(await rows(f.directory), before)
      assert.equal(f.counts.swaps, swaps)
    } finally {
      await f.close()
    }
  })

for (const phase of [
  'counter-written',
  'inputs-reserved',
  'journal-bound',
  'transfer-bound',
] as const)
  test(`actual default funding ${phase} failure rolls back the head and all fund facts`, async () => {
    const f = await funded(8192)
    try {
      const before = await rows(f.directory)
      const heads = () =>
        withDaemonStateSqliteTransaction(f.directory, (db) =>
          db.prepare('SELECT * FROM daemon_market_funding_heads').all(),
        )
      const beforeHeads = await heads()
      const swaps = f.counts.swaps
      f.deps.injectSendFault = (observed) => {
        if (observed === phase) throw new Error('controlled funding rollback')
      }
      await assert.rejects(
        deliverMarketFundingCashu({
          attempt: {
            kind: 'begin',
            expectedPreviousTransferId: null,
            newAttemptId: '33333333-3333-4333-8333-333333333333',
            requestedAmount: '8000',
          },
          accountSubject: 'subject-1',
          conditionId: 'b'.repeat(64),
          divisibility: 1000,
          outcomeCount: 8,
          maxWalletDebitMsat: 8000,
          profile: {
            mintUrl: MINT,
            engineBaseUrl: 'https://engine.example',
            initializedAt: new Date().toISOString(),
          },
          secrets: { walletSeedHex: SEED },
          deps: f.deps,
          client: {
            getDurableRecipientDeliveryStatus: async () => null,
            submitDurableRecipientDelivery: async () => {
              throw new Error('recipient must not run')
            },
          },
        }),
        /controlled funding rollback/,
      )
      assert.deepEqual(await rows(f.directory), before)
      assert.deepEqual(await heads(), beforeHeads)
      assert.equal(f.counts.swaps, swaps)
    } finally {
      await f.close()
    }
  })

test('counter and Score selection conflicts consume one three-attempt budget with actual default drafts', async () => {
  const f = await funded(8192)
  try {
    const before = await rows(f.directory)
    const swaps = f.counts.swaps
    let drafts = 0
    const coordinator = new DaemonDurableOutgoingCashuCoordinator(
      f.directory,
      () => f.fence,
      f.deps,
    )
    f.deps.createCashuWallet = (_mint, _unit, source) => {
      const wallet = createWallet(
        MINT,
        { walletSeedHex: SEED },
        { ...f.deps, createCashuWallet: undefined },
        'sat',
        'msat',
        undefined,
        source,
      )
      const prepare = wallet.prepareSwapToSend!.bind(wallet)
      wallet.prepareSwapToSend = async (...args) => {
        const result = await prepare(...args)
        drafts++
        if (drafts === 2)
          await coordinator.preflightParticipationScoreDelivery({
            transferId: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
            amountMsat: 1000,
            purchasedTotal: 3,
            accountSubject: 'subject-1',
            mintUrl: MINT,
          })
        else
          await reserveDaemonKeysetCounter(
            wallet.getKeyset!().id,
            1,
            { fence: f.fence, observedAtMs: Date.now() },
            { normalizedMint: MINT, unit: 'msat' },
          )
        return result
      }
      return wallet
    }
    await assert.rejects(
      deliverParticipationScoreCashu({
        deliveryId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
        accountSubject: 'subject-1',
        amountMsat: 1000,
        purchasedTotalEpoch: 3,
        profile: {
          mintUrl: MINT,
          engineBaseUrl: 'https://engine.example',
          initializedAt: new Date().toISOString(),
        },
        secrets: { walletSeedHex: SEED },
        deps: f.deps,
        client: {
          getDurableRecipientDeliveryStatus: async () => null,
          submitDurableRecipientDelivery: async () => {
            throw new Error('recipient must not run')
          },
        },
      }),
      /outgoing preparation must be selected again/,
    )
    assert.equal(drafts, 3)
    const after = await rows(f.directory)
    assert.equal(after.operations, before.operations)
    assert.equal(after.transfers, 0)
    assert.equal(after.counters[0], before.counters[0]! + 2)
    assert.equal(after.pointers.length, 1)
    assert.equal(f.counts.swaps, swaps)
  } finally {
    await f.close()
  }
})

test('saved send linkage corruption refuses the public retry before metadata or mint work', async () => {
  const f = await funded()
  try {
    f.control.beforeSwap = async () => {
      throw new Error('controlled before-mint failure')
    }
    await assert.rejects(f.send(), /controlled before-mint failure/)
    await withDaemonStateSqliteTransaction(f.directory, (db) => {
      const foreign = db
        .prepare(
          "SELECT operation_id FROM custody_operations WHERE wallet_stage = 'receive' LIMIT 1",
        )
        .get()!.operation_id
      db.prepare(
        'UPDATE daemon_outgoing_cashu_transfers SET custody_operation_id = ? WHERE transfer_id = ?',
      ).run(foreign, 'send-atomic')
    })
    const before = await rows(f.directory)
    let wallets = 0
    f.deps.createCashuWallet = () => {
      wallets++
      throw new Error('metadata must not run')
    }
    await assert.rejects(f.send(), /custody operation is foreign|original send journal conflicts/)
    assert.equal(wallets, 0)
    assert.deepEqual(await rows(f.directory), before)
  } finally {
    await f.close()
  }
})

for (const phase of ['before-commit', 'after-commit'] as const)
  test(`actual default send ${phase} fault preserves exact durable selection`, async () => {
    const f = await funded()
    try {
      const before = await rows(f.directory)
      let injected = false
      f.deps.injectCustodyFault = (observed) => {
        if (!injected && observed === phase) {
          injected = true
          throw new Error('controlled COMMIT reply')
        }
      }
      if (phase === 'before-commit') {
        await assert.rejects(f.send(), /controlled COMMIT reply/)
        assert.deepEqual(await rows(f.directory), before)
      } else {
        const sent = await f.send()
        const after = await rows(f.directory)
        assert.equal(after.operations, before.operations + 1)
        assert.equal(after.transfers, 1)
        assert.deepEqual(await f.send(), sent)
        assert.deepEqual(await rows(f.directory), after)
      }
      assert.equal(injected, true)
    } finally {
      await f.close()
    }
  })

function credited(submission: DurableRecipientDeliverySubmission) {
  const { token: _token, ...delivery } = submission
  return decodeDurableRecipientDeliveryStatus({
    delivery,
    tupleFingerprint: deriveDurableRecipientTupleFingerprint(submission),
    state: 'credited',
    result: {
      creditedAmount: submission.requestedAmount,
      receiveFee: '0',
      creditVerification: submission.creditPolicy,
      receiveOperationId: 'receive-1',
      receivedAt: '2026-08-11T00:00:00.000Z',
      businessEventId: 'event-1',
      businessEventAt: '2026-08-11T00:00:00.000Z',
    },
  })
}
for (const kind of ['score', 'funding'] as const)
  test(`actual default ${kind} completes and exact retry makes no second allocation or mint request`, async () => {
    const f = await funded(8192)
    try {
      let saved: DurableRecipientDeliverySubmission | undefined
      let posts = 0
      const common = {
        accountSubject: 'subject-1',
        profile: {
          mintUrl: MINT,
          engineBaseUrl: 'https://engine.example',
          initializedAt: new Date().toISOString(),
        },
        secrets: { walletSeedHex: SEED },
        deps: f.deps,
        client: {
          getDurableRecipientDeliveryStatus: async () => (saved ? credited(saved) : null),
          submitDurableRecipientDelivery: async (
            submission: DurableRecipientDeliverySubmission,
          ) => {
            saved = submission
            posts++
            return credited(submission)
          },
        },
      }
      const deliver = () =>
        kind === 'score'
          ? deliverParticipationScoreCashu({
              ...common,
              deliveryId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
              amountMsat: 1000,
              purchasedTotalEpoch: 3,
              requireExactRequest: true,
              maxWalletDebitMsat: 1000,
            })
          : deliverMarketFundingCashu({
              ...common,
              conditionId: 'b'.repeat(64),
              divisibility: 1000,
              outcomeCount: 8,
              maxWalletDebitMsat: 8000,
              attempt: {
                kind: 'begin',
                expectedPreviousTransferId: null,
                newAttemptId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
                requestedAmount: '8000',
              },
            })
      const result = await deliver()
      assert.equal(result.state, 'credited')
      const committed = await rows(f.directory)
      const swaps = f.counts.swaps
      assert.deepEqual(await deliver(), result)
      assert.deepEqual(await rows(f.directory), committed)
      assert.equal(f.counts.swaps, swaps)
      assert.equal(posts, 1)
    } finally {
      await f.close()
    }
  })

test(
  'overlapping public sends select one saved allocation and return the winner result',
  { timeout: 15000 },
  async () => {
    const f = await funded()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let first: Promise<unknown> | undefined
    try {
      const priorRequests = f.swapRequests.length
      let calls = 0
      f.control.beforeSwap = async () => {
        if (++calls === 1) {
          started.resolve()
          await release.promise
        }
      }
      first = f.send()
      await awaitAbortable(
        Promise.race([
          started.promise,
          first.then(() => {
            throw new Error('winner ended before barrier')
          }),
        ]),
        AbortSignal.timeout(5000),
      )
      const committed = await rows(f.directory)
      f.control.state = CheckStateEnum.UNSPENT
      // The second run of the same send waits for the first run, so it starts after the release.
      const second = f.send()
      release.resolve()
      const [winner, replay] = await Promise.all([first, second])
      assert.deepEqual(winner, replay)
      const after = await rows(f.directory)
      assert.equal(after.operations, committed.operations)
      assert.deepEqual(after.counters, committed.counters)
      assert.equal(after.transfers, 1)
      // The second run finds the settled transfer and makes no mint request of its own.
      assert.equal(f.swapRequests.length, priorRequests + 1)
    } finally {
      release.resolve()
      await first?.catch(() => {})
      await f.close()
    }
  },
)

test(
  'a losing default draft on another keyset recovers only the saved winner bytes',
  { timeout: 15000 },
  async () => {
    const f = await funded()
    const drafted = Promise.withResolvers<void>()
    const releaseDraft = Promise.withResolvers<void>()
    const mintEntered = Promise.withResolvers<void>()
    const releaseMint = Promise.withResolvers<void>()
    let loser: Promise<unknown> | undefined
    let winner: Promise<unknown> | undefined
    try {
      let drafts = 0
      let firstKeyset: string | undefined
      let secondKeyset: string | undefined
      f.deps.createCashuWallet = (_mint, _unit, source) => {
        const wallet = createWallet(
          MINT,
          { walletSeedHex: SEED },
          { ...f.deps, createCashuWallet: undefined },
          'sat',
          'msat',
          undefined,
          source,
        )
        const prepare = wallet.prepareSwapToSend!.bind(wallet)
        wallet.prepareSwapToSend = async (...args) => {
          const preview = await prepare(...args)
          if (++drafts === 1) {
            firstKeyset = preview.keysetId
            drafted.resolve()
            await releaseDraft.promise
          } else secondKeyset = preview.keysetId
          return preview
        }
        return wallet
      }
      const prior = f.swapRequests.length
      let calls = 0
      f.control.beforeSwap = async () => {
        if (++calls === 1) {
          mintEntered.resolve()
          await releaseMint.promise
        }
      }
      loser = f.send()
      await awaitAbortable(
        Promise.race([
          drafted.promise,
          loser.then(() => {
            throw new Error('draft ended before barrier')
          }),
        ]),
        AbortSignal.timeout(5000),
      )
      f.control.alternateKeyset = true
      winner = f.send()
      await awaitAbortable(
        Promise.race([
          mintEntered.promise,
          winner.then(() => {
            throw new Error('winner ended before barrier')
          }),
        ]),
        AbortSignal.timeout(5000),
      )
      assert.notEqual(firstKeyset, secondKeyset)
      const committed = await rows(f.directory)
      // The losing run waits for the winner run of the same send, so the mint answers first.
      releaseDraft.resolve()
      releaseMint.resolve()
      const [recovered, won] = await Promise.all([loser, winner])
      assert.deepEqual(won, recovered)
      assert.deepEqual((await rows(f.directory)).counters, committed.counters)
      assert.equal((await rows(f.directory)).transfers, 1)
      // Only the winner bytes reach the mint. The losing run takes the settled winner result.
      assert.equal(f.swapRequests.length, prior + 1)
    } finally {
      releaseDraft.resolve()
      releaseMint.resolve()
      await Promise.allSettled([loser, winner])
      await f.close()
    }
  },
)

const rejectedId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const nextId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const competingId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'

async function fundingFixture(fee = 1, numeric = false) {
  const f = await funded(numeric ? 2 ** 25 : 16384, fee, numeric)
  const coordinator = new DaemonDurableOutgoingCashuCoordinator(f.directory, () => f.fence, f.deps)
  const submissions = new Map<string, DurableRecipientDeliverySubmission>()
  const secrets = { walletSeedHex: SEED }
  const answer = { reject: true, wrongId: false }
  const status = (submission: DurableRecipientDeliverySubmission) => {
    if (answer.reject && submission.deliveryId === rejectedId)
      throw new MarketFundingRejectedError(answer.wrongId ? nextId : rejectedId)
    return credited(submission)
  }
  const client = {
    getDurableRecipientDeliveryStatus: async (id: string) => {
      const saved = submissions.get(id)
      return saved ? status(saved) : null
    },
    submitDurableRecipientDelivery: async (submission: DurableRecipientDeliverySubmission) => {
      submissions.set(submission.deliveryId, submission)
      return status(submission)
    },
  }
  const accountSubject = numeric ? (await readSelectedDaemonSigner()).publicKeyHex : 'subject-1'
  const fund = (id = rejectedId) =>
    deliverMarketFundingCashu({
      accountSubject,
      conditionId: 'b'.repeat(64),
      divisibility: numeric ? 1_000_000 : 1000,
      outcomeCount: 2,
      profile: {
        mintUrl: MINT,
        engineBaseUrl: 'https://engine.example',
        initializedAt: new Date().toISOString(),
      },
      deps: f.deps,
      secrets,
      client,
      maxWalletDebitMsat: numeric ? 12_000_000 : 8001,
      attempt: {
        kind: 'begin',
        expectedPreviousTransferId: id === rejectedId ? null : rejectedId,
        newAttemptId: id,
        requestedAmount: numeric
          ? id === rejectedId
            ? '10000000'
            : '11000000'
          : id === rejectedId
            ? '8000'
            : '1000',
      },
    })
  return {
    ...f,
    answer,
    client,
    coordinator,
    fund,
    saved: () => coordinator.loadTransfer(rejectedId),
    reclaim: (fee?: number) =>
      reclaimDurableOutgoingCashuTransfer(rejectedId, secrets, f.deps, fee),
    recover: () =>
      recoverDurableOutgoingCashuTransfers(secrets, f.deps, {
        client,
        accountSubject: 'subject-1',
      }),
  }
}

test('wallet reclaim dispatch quotes again on a different fee and accepts the quoted fee', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  const reclaim = async (feeMsat?: number) => {
    const response = await dispatch(
      { method: 'wallet.reclaim', params: { transferId: rejectedId, feeMsat } },
      f.deps,
    )
    assert.equal(response.ok, true, response.error)
    return response.result as Awaited<ReturnType<typeof f.reclaim>>
  }
  const quote = await reclaim()
  assert.equal(quote.deliveryState, 'reclaim-quote')
  assert.equal(quote.receiveFee, '1')
  assert.deepEqual(await reclaim(2), quote)
  assert.equal((await reclaim(Number(quote.receiveFee))).deliveryState, 'reclaimed')
})

async function pendingFunding(t: import('node:test').TestContext) {
  const f = await fundingFixture()
  t.after(f.close)
  f.answer.wrongId = true
  await assert.rejects(f.fund(), MarketFundingRejectedError)
  f.answer.wrongId = false
  return f
}

test('a rejection during mint load still returns a funding quote', async (t) => {
  const f = await pendingFunding(t)
  const wallet = createWallet(MINT, { walletSeedHex: SEED }, f.deps, 'sat', 'msat')
  const load = wallet.loadMint.bind(wallet)
  f.deps.createCashuWallet = () => wallet
  wallet.loadMint = async () => {
    delete f.deps.createCashuWallet
    await f.fund()
    return load()
  }
  const quote = await f.reclaim()
  assert.equal(quote.deliveryState, 'reclaim-quote')
  assert.equal(quote.receiveFee, '1')
  assert.equal(quote.returnedAmount, '7999')
  assert.equal(quote.recipientRejection, 'market-funding-rejected')
})

for (const creditFirst of [true, false])
  test(`concurrent received and credited preserve the credit (credit first: ${creditFirst})`, async (t) => {
    const f = await pendingFunding(t)
    f.answer.reject = false
    const get = f.client.getDurableRecipientDeliveryStatus
    const credit = (await get(rejectedId))!
    assert.ok(credit.result)
    const { businessEventId: _id, businessEventAt, ...result } = credit.result
    const received = decodeDurableRecipientDeliveryStatus({ ...credit, state: 'received', result })
    f.client.getDurableRecipientDeliveryStatus = async () => {
      f.client.getDurableRecipientDeliveryStatus = async () => (creditFirst ? credit : received)
      await f.fund()
      return creditFirst ? received : credit
    }
    assert.deepEqual((await f.recover()).recovered, [rejectedId])
    const saved = await f.saved()
    assert.ok(saved?.recipientReceipt?.receivedResultFingerprint)
    f.client.getDurableRecipientDeliveryStatus = async () => ({
      ...credit,
      state: 'credited',
      result: { ...result, businessEventId: 'different', businessEventAt: businessEventAt! },
    })
    await assert.rejects(f.fund(), /integrity conflict/)
    assert.deepEqual(await f.saved(), saved)
  })

test('a late credit cannot schedule a retry of a prepared reclaim', async (t) => {
  const f = await pendingFunding(t)
  const get = f.client.getDurableRecipientDeliveryStatus
  let before
  f.client.getDurableRecipientDeliveryStatus = async (id) => {
    f.client.getDurableRecipientDeliveryStatus = get
    await f.fund()
    f.control.failAfterMintEffect = true
    await assert.rejects(f.reclaim(1))
    before = await f.saved()
    f.answer.reject = false
    return get(id)
  }
  assert.match((await f.recover()).pending[0].error, /integrity conflict/)
  assert.deepEqual(await f.saved(), before)
})

test('a failed status read cannot reschedule a newer revision', async (t) => {
  const f = await pendingFunding(t)
  let before
  f.client.getDurableRecipientDeliveryStatus = async () => {
    f.client.getDurableRecipientDeliveryStatus = async () => {
      throw new Error('offline')
    }
    await f.recover()
    before = await f.saved()
    throw new Error('late')
  }
  assert.equal((await f.recover()).pending[0].error, 'late')
  assert.deepEqual(await f.saved(), before)
})

test('rejected funding quotes the exact fee before dispatch and serializes reclaim and next payment', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  assert.equal((await f.fund()).state, 'rejected')
  const saved = await f.saved()
  assert.equal(saved?.deliveryState, 'recipient-rejected')
  assert.equal(saved?.recipientRejection, 'market-funding-rejected')
  await withDaemonStateSqliteTransaction(f.directory, (db) => {
    const store = new DurableOutgoingCashuSqliteStore(db)
    const scopeId = f.fence.scopeId
    const product = store.readMarketFundingProductForTransfer({ scopeId, transferId: rejectedId })!
    const { recipientRejection: _, ...original } = saved!
    assert.throws(
      () =>
        store.putMarketFunding({
          scopeId,
          product,
          custodyOperationId: 'unused',
          transfer: {
            ...original,
            token: null,
            deliveryState: 'prepared',
            transferId: nextId,
            recipientSequence: { predecessorTransferId: rejectedId },
          },
          expectedPreviousTransferId: rejectedId,
          nowMs: Date.now(),
        }),
      /requires reclaim/,
    )
  })
  const before = await rows(f.directory)
  const swaps = f.counts.swaps
  const checks = f.proofStateRequests.length
  await f.recover()
  assert.equal(f.proofStateRequests.length, checks)
  await assert.rejects(f.fund(nextId), /requires reclaim/)
  assert.deepEqual(await rows(f.directory), before)
  for (const fee of [undefined, 0, 2]) {
    const quote = await f.reclaim(fee)
    assert.equal(quote.recipientRejection, 'market-funding-rejected')
    assert.equal(quote.deliveryState, 'reclaim-quote')
    assert.equal(quote.receiveFee, '1')
    assert.equal(quote.returnedAmount, '7999')
    assert.equal(f.counts.swaps, swaps)
    assert.deepEqual((await rows(f.directory)).counters, before.counters)
    assert.equal((await f.saved())?.reclaim, null)
  }
  const [a, b] = await Promise.all([f.reclaim(1), f.reclaim(1)])
  assert.deepEqual(a, b)
  assert.equal(a.deliveryState, 'reclaimed')
  assert.equal(a.returnedAmount, '7999')
  assert.equal(a.receiveFee, '1')
  assert.equal(f.counts.swaps, swaps + 1)
  const completed = await f.saved()
  assert.ok(completed?.reclaim?.completionEvidence)
  assert.equal(completed.token?.encodedToken, saved?.token?.encodedToken)
  assert.equal(completed.recipientRejection, saved?.recipientRejection)
  const results = await Promise.all([f.fund(nextId), f.fund(competingId)])
  assert.equal(results[0].state, 'credited')
  assert.deepEqual(results[0], results[1])
  assert.equal((await rows(f.directory)).transfers, 2)
  assert.equal(f.counts.swaps, swaps + 2)
})

for (const rejected of [true, false])
  test(`rejected funding integrity conflict after ${rejected ? 'rejection' : 'credit'} preserves all authority`, async (t) => {
    const f = await fundingFixture()
    t.after(f.close)
    f.answer.reject = rejected
    assert.equal((await f.fund()).state, rejected ? 'rejected' : 'credited')
    const before = await rows(f.directory)
    f.answer.reject = !rejected
    await assert.rejects(f.fund(), /integrity conflict/)
    if (!rejected) await assert.rejects(f.reclaim(1), /not authorized/)
    // A stale writer cannot clear either outcome, even with the next revision.
    await withDaemonStateSqliteTransaction(f.directory, (db) => {
      const store = new DurableOutgoingCashuSqliteStore(db)
      const scopeId = f.fence.scopeId
      const { transfer, custodyOperationId } = store.get(scopeId, rejectedId)!
      const { recipientRejection: _, ...previous } = transfer
      assert.throws(
        () =>
          store.put({
            scopeId,
            custodyOperationId,
            transfer: {
              ...previous,
              revision: transfer.revision + 1,
              recipientReceipt: null,
              deliveryState: 'delivery-pending',
            },
            nowMs: Date.now(),
          }),
        /integrity conflict/,
      )
    })
    assert.deepEqual(await rows(f.directory), before)
  })

test('rejected funding must match the delivery even during recovery', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  f.answer.wrongId = true
  await assert.rejects(f.fund(), MarketFundingRejectedError)
  assert.equal((await f.saved())?.deliveryState, 'delivery-pending')
  await assert.rejects(f.reclaim(1), /not authorized/)
  f.answer.wrongId = false
  assert.deepEqual((await f.recover()).recovered, [rejectedId])
  assert.equal((await f.saved())?.deliveryState, 'recipient-rejected')
})

test('rejected funding with all inputs spent closes without credit or a swap', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  const swaps = f.counts.swaps
  f.control.state = CheckStateEnum.SPENT
  const result = await f.reclaim()
  assert.equal(result.deliveryState, 'rejected-spent')
  assert.equal(result.returnedAmount, '0')
  assert.equal(result.receiveFee, '0')
  assert.equal((await f.saved())?.recipientReceipt, null)
  assert.equal(f.counts.swaps, swaps)
  f.control.state = CheckStateEnum.UNSPENT
  assert.equal((await f.fund(nextId)).state, 'credited')
})

test('rejected funding preserves a mixed token on pending or unavailable checks and swaps only the remainder', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  const proofs = (await f.saved())!.token!.proofs
  const [spent, ...unspent] = proofs
  const spentY = hashToCurve(new TextEncoder().encode(spent.secret)).toHex(true)
  f.control.proofState = (y) => (y === spentY ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT)
  const quote = await f.reclaim()
  assert.equal(quote.returnedAmount, String(7999 - Number(spent.amount)))
  const partial = await f.saved()
  assert.deepEqual(partial?.token?.unspentProofs, unspent)
  const mixed = f.control.proofState
  for (const state of [CheckStateEnum.PENDING, undefined]) {
    f.control.proofState = () => {
      if (!state) throw new Error('offline')
      return state
    }
    await assert.rejects(f.reclaim(1))
    assert.deepEqual(await f.saved(), partial)
  }
  f.control.proofState = () => CheckStateEnum.UNSPENT
  assert.equal((await f.reclaim()).returnedAmount, quote.returnedAmount)
  f.control.proofState = mixed
  assert.equal((await f.reclaim(1)).returnedAmount, quote.returnedAmount)
  assert.deepEqual((await f.saved())?.reclaim?.proofs, unspent)
  const inputs = JSON.parse(f.swapRequests.at(-1)!).inputs
  assert.deepEqual(
    inputs.map(({ secret }: { secret: string }) => secret).sort(),
    unspent.map((p) => p.secret).sort(),
  )
})

test('rejected funding recovers lost swap reply from the same journal and exact outputs', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  f.control.failAfterMintEffect = true
  await assert.rejects(f.reclaim(1))
  const interrupted = await f.saved()
  assert.equal(interrupted?.deliveryState, 'reclaim-prepared')
  assert.equal(interrupted?.reclaim?.walletReceiveOperation.preview.fees, '1')
  const counters = (await rows(f.directory)).counters
  const swaps = f.counts.swaps
  await assert.rejects(f.fund(nextId), /requires reclaim/)
  f.control.state = CheckStateEnum.SPENT
  f.control.restore = true
  await f.recover()
  const done = await f.saved()
  assert.equal(done?.deliveryState, 'reclaimed')
  assert.deepEqual(
    done?.reclaim?.walletReceiveOperation,
    interrupted?.reclaim?.walletReceiveOperation,
  )
  assert.deepEqual((await rows(f.directory)).counters, counters)
  assert.equal(f.counts.swaps, swaps)
  assert.equal((await f.reclaim()).returnedAmount, '7999')
})

test('recovery and simultaneous commands dispatch the saved bytes once', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  f.control.failAfterMintEffect = true
  await assert.rejects(f.reclaim(1))
  f.control.failAfterMintEffect = false
  const swaps = f.counts.swaps
  await Promise.allSettled([f.recover(), f.reclaim(), f.reclaim()])
  assert.equal(f.counts.swaps, swaps + 1)
  assert.equal(f.swapRequests.at(-1), f.swapRequests.at(-2))
  assert.equal((await f.saved())?.deliveryState, 'reclaimed')
})

test('rejected funding retries the same bytes if the mint still reports unspent', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  f.control.failAfterMintEffect = true
  await assert.rejects(f.reclaim(1))
  const counters = (await rows(f.directory)).counters
  f.control.failAfterMintEffect = false
  f.control.state = CheckStateEnum.PENDING
  const uncertain = await f.reclaim()
  assert.equal(uncertain.deliveryState, 'reclaim-prepared')
  assert.equal(uncertain.returnedAmount, null)
  f.control.state = CheckStateEnum.UNSPENT
  assert.equal((await f.reclaim()).deliveryState, 'reclaimed')
  assert.equal(f.swapRequests.at(-1), f.swapRequests.at(-2))
  assert.deepEqual((await rows(f.directory)).counters, counters)
})

test('seeded rejected funding checks and store stops preserve unspent proofs and return them once', async () => {
  let seed = 0x378357
  const random = () => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0)
  const phases = [
    'counter-written',
    'journal-bound',
    'transfer-bound',
    'result-staged',
    'proofs-admitted',
  ] as const
  const stops = [...phases]
  while (stops.length) {
    const [stop] = stops.splice(random() % stops.length, 1)
    const f = await fundingFixture()
    try {
      await f.fund()
      const original = (await f.saved())!.token!
      const unspent = original.proofs.filter((_, i) => i === 0 || random() % 3 !== 0)
      const ys = new Set(
        unspent.map((p) => hashToCurve(new TextEncoder().encode(p.secret)).toHex(true)),
      )
      const swaps = f.counts.swaps
      const before = await rows(f.directory)
      for (let i = random() % 3; i > 0; i--) {
        f.control.state = CheckStateEnum.PENDING
        await assert.rejects(f.reclaim(1))
        assert.deepEqual((await f.saved())?.token, original)
      }
      f.control.proofState = (y) => (ys.has(y) ? CheckStateEnum.UNSPENT : CheckStateEnum.SPENT)
      f.deps.injectReclaimFault = (phase) => {
        if (phase === stop) throw new Error('stop ' + stop)
      }
      await assert.rejects(f.reclaim(1), new RegExp('stop ' + stop))
      const interrupted = await f.saved()
      assert.equal(interrupted!.token!.encodedToken, original.encodedToken)
      assert.deepEqual(interrupted!.token!.unspentProofs, unspent)
      delete f.deps.injectReclaimFault
      if (f.counts.swaps !== swaps) {
        f.control.proofState = undefined
        f.control.state = CheckStateEnum.SPENT
        f.control.restore = true
      } else {
        assert.deepEqual((await rows(f.directory)).counters, before.counters)
        assert.equal(interrupted?.reclaim, null)
      }
      const result = await f.reclaim(1)
      assert.equal(result.deliveryState, 'reclaimed')
      assert.equal(
        Number(result.returnedAmount) + 1,
        unspent.reduce((sum, p) => sum + Number(p.amount), 0),
      )
      const committed = await rows(f.directory)
      assert.deepEqual(await f.reclaim(1), result)
      assert.deepEqual(await rows(f.directory), committed)
      assert.equal(f.counts.swaps, swaps + 1)
    } finally {
      await f.close()
    }
  }
})

test('version 20 to 21 keeps every outgoing row and its artifact byte for byte', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  f.answer.reject = false
  await f.fund()
  await f.fund(nextId)
  predecessorProfile(f.directory, 20)
  const snapshot = () => {
    const db = new DatabaseSync(join(f.directory, DAEMON_PROFILE_DATABASE), { readOnly: true })
    try {
      return db
        .prepare(
          `SELECT t.*, a.body FROM daemon_outgoing_cashu_transfers t
        JOIN custody_artifacts a ON a.scope_id = t.scope_id AND a.artifact_id = t.transfer_artifact_id
        ORDER BY t.scope_id, t.transfer_id`,
        )
        .all()
    } finally {
      db.close()
    }
  }
  const before = snapshot()
  assert.equal(before.length, 2)
  assert.equal(await upgradeDaemonProfileSchema(f.directory), 'upgraded')
  assert.deepEqual(snapshot(), before)
})

test('two funding acknowledgements accept only the identical receipt and preserve every row', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  f.answer.wrongId = true
  await assert.rejects(f.fund(), MarketFundingRejectedError)
  const transfer = (await f.saved())!
  f.answer.reject = false
  await f.fund()
  const stored = (await f.saved())!
  const receipt = stored.recipientReceipt!
  const before = await rows(f.directory)
  for (const source of [transfer, stored]) {
    const acknowledge = (change: Partial<typeof receipt>) =>
      f.coordinator.acknowledgeRecipientReceipt({
        transfer: source,
        receipt: { ...receipt, ...change },
      })
    assert.deepEqual(await acknowledge({}), stored)
    for (const changed of [
      { receiveOperationId: 'another-receive' },
      { durableResultFingerprint: 'f'.repeat(64) },
      { tokenSha256: 'e'.repeat(64) },
    ])
      await assert.rejects(acknowledge(changed), /integrity conflict/)
  }
  assert.deepEqual(await rows(f.directory), before)
})

test('a prepared funding reclaim waits on unknown inputs and ends without a swap on mixed ones', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  const swaps = f.counts.swaps
  for (const state of ['UNKNOWN', ['UNSPENT'], ['SPENT']]) {
    f.control.state = state as CheckStateEnum
    await assert.rejects(f.reclaim(1))
    assert.equal((await f.saved())?.deliveryState, 'recipient-rejected')
    assert.equal(f.counts.swaps, swaps)
  }
  const proofs = (await f.saved())!.token!.proofs
  const spentY = hashToCurve(new TextEncoder().encode(proofs[0]!.secret)).toHex(true)
  let checked = 0
  // The input becomes spent after the reclaim is stored and before its swap.
  const mixed = (y: string) =>
    ++checked > proofs.length && y === spentY ? CheckStateEnum.SPENT : CheckStateEnum.UNSPENT
  const pending: CheckStateEnum[] = ['UNKNOWN' as CheckStateEnum, CheckStateEnum.PENDING]
  f.control.proofState = (y) => (++checked > proofs.length ? pending[0]! : CheckStateEnum.UNSPENT)
  await f.reclaim(1)
  const before = await f.saved()
  assert.equal(before?.deliveryState, 'reclaim-prepared')
  for (const state of pending) {
    f.control.proofState = () => state
    const result = await f.reclaim()
    assert.equal(result.deliveryState, 'reclaim-prepared')
    assert.equal(result.returnedAmount, null)
    assert.deepEqual(await f.saved(), before)
  }
  // The mint can never accept this swap. The user can then take the rest back.
  f.control.proofState = mixed
  assert.equal((await f.reclaim()).deliveryState, 'recipient-rejected')
  assert.equal((await f.saved())!.reclaim, null)
  assert.equal(f.counts.swaps, swaps)
})

for (const funding of [true, false])
  test(`prepared ${funding ? 'funding' : 'bearer'} reclaim closes only after SPENT and a valid empty HTTP restore`, async (t) => {
    const f = await fundingFixture(funding ? 1 : 0)
    t.after(f.close)
    if (funding) await f.fund()
    else await f.send(rejectedId)
    const swaps = f.counts.swaps
    f.control.beforeSwap = async () => {
      throw new Error('stopped')
    }
    await assert.rejects(f.reclaim(1), /stopped/)
    f.control.beforeSwap = undefined
    delete f.deps.restoreOutputGroups
    const prepared = await f.saved()
    const requests: number[] = []
    type Output = { amount: number; id: string; B_: string }
    let reply: (outputs: Output[]) => Response
    globalThis.fetch = async (url, init) => {
      assert.equal(new URL(String(url)).pathname, '/v1/restore')
      assert.equal(init?.method, 'POST')
      requests.push(f.proofStateRequests.length)
      return reply(JSON.parse(String(init?.body)).outputs)
    }
    const restored = (outputs: Output[]) =>
      Response.json({
        outputs,
        signatures: outputs.map(({ amount, id, B_ }) => ({ amount, id, C_: B_ })),
      })
    f.control.state = CheckStateEnum.PENDING
    assert.equal((await f.reclaim()).deliveryState, 'reclaim-prepared')
    assert.deepEqual(requests, [])
    f.control.state = CheckStateEnum.SPENT
    for (reply of [
      () => Response.json({ outputs: [] }),
      () => Response.json({ outputs: [{}], signatures: [] }),
      () => new Response('{"outputs":[],"signatures":['),
      () => Response.json({ outputs: [], signatures: [] }, { status: 400 }),
      () => Response.json({ outputs: [], signatures: [] }, { status: 206 }),
      (outputs: Output[]) => restored(outputs.slice(0, 1)),
      (outputs: Output[]) => restored([{ ...outputs[0], id: '00' + 'f'.repeat(14) }]),
    ]) {
      assert.equal((await f.reclaim()).deliveryState, 'reclaim-prepared')
      assert.deepEqual(await f.saved(), prepared)
    }
    reply = () => Response.json({ outputs: [], signatures: [] })
    const checks = f.proofStateRequests.length
    const restores = requests.length
    const [result, same] = await Promise.all([f.reclaim(), f.reclaim()])
    assert.ok(requests[restores] > checks)
    assert.equal(same.deliveryState, result.deliveryState)
    assert.equal(result.deliveryState, funding ? 'rejected-spent' : 'bearer-spent')
    assert.equal(result.returnedAmount, funding ? '0' : null)
    assert.equal((await f.saved())?.reclaim, null)
    assert.equal((await f.recover()).hasBlockingPending, false)
    assert.equal(f.counts.swaps, swaps)
    f.control.state = CheckStateEnum.UNSPENT
    if (funding) assert.equal((await f.fund(nextId)).state, 'credited')
  })

test('funding store rejects a dropped reclaim, spent with unspent proofs and terminal rollback', async (t) => {
  const f = await fundingFixture()
  t.after(f.close)
  await f.fund()
  const rejected = (await f.saved())!
  f.control.beforeSwap = async () => {
    throw new Error('stopped')
  }
  await assert.rejects(f.reclaim(1))
  const refuse = (next: typeof rejected) =>
    withDaemonStateSqliteTransaction(f.directory, (db) => {
      const store = new DurableOutgoingCashuSqliteStore(db)
      const scopeId = f.fence.scopeId
      const { transfer, custodyOperationId } = store.get(scopeId, rejectedId)!
      const update = { ...next, revision: transfer.revision + 1 }
      const put = () =>
        store.put({ scopeId, custodyOperationId, transfer: update, nowMs: Date.now() })
      assert.throws(put, /outgoing transfer integrity conflict/)
      assert.deepEqual(store.get(scopeId, rejectedId)!.transfer, transfer)
    })
  await refuse(rejected)
  await refuse({
    ...rejected,
    deliveryState: 'bearer-spent',
    token: { ...rejected.token!, unspentProofs: rejected.token!.proofs },
  })
  f.control.state = CheckStateEnum.SPENT
  assert.equal((await f.reclaim()).deliveryState, 'rejected-spent')
  await refuse(rejected)
})

for (const end of ['reclaimed', 'recipient-acknowledged'])
  test(`funding store keeps the final state ${end}`, async (t) => {
    const f = await pendingFunding(t)
    f.answer.reject = end === 'reclaimed'
    if (f.answer.reject) await f.fund()
    const earlier = (await f.saved())!
    await (f.answer.reject ? f.reclaim(1) : f.fund())
    const saved = (await f.saved())!
    assert.equal(saved.deliveryState, end)
    await withDaemonStateSqliteTransaction(f.directory, (db) => {
      const store = new DurableOutgoingCashuSqliteStore(db)
      const { custodyOperationId } = store.get(f.fence.scopeId, rejectedId)!
      const back = { ...earlier, revision: saved.revision + 1 }
      assert.throws(
        () =>
          store.put({
            scopeId: f.fence.scopeId,
            custodyOperationId,
            transfer: back,
            nowMs: Date.now(),
          }),
        /outgoing transfer integrity conflict/,
      )
    })
    assert.deepEqual(await f.saved(), saved)
  })

test('numeric newest payment and balance read leave the funded wallet unchanged', async (t) => {
  const f = await fundingFixture(0, true)
  t.after(f.close)
  f.answer.reject = false
  const conditionId = 'b'.repeat(64)
  const deps = {
    ...f.deps,
    createEngineClient: () => ({
      getNumericAllocation: async () => ({ conditionId, state: 'live', paidMsat: 21000000 }),
    }),
  }
  const snapshot = async () => ({
    wallet: await rows(f.directory),
    business: await withDaemonStateSqliteTransaction(f.directory, (db) =>
      ['daemon_market_funding_heads', 'daemon_activity_feed', 'target_state_metadata'].map(
        (table) => db.prepare('SELECT * FROM ' + table).all(),
      ),
    ),
  })
  for (const [transferId, amountMsat] of [
    [rejectedId, 10000000],
    [nextId, 11000000],
  ] as const) {
    assert.equal((await f.fund(transferId)).state, 'credited')
    const before = await snapshot()
    const row = await dispatch({ method: 'numeric.market', params: { conditionId } }, deps)
    assert.ok(row.ok, row.error)
    const payment = row.result.payment
    assert.deepEqual(payment, {
      transferId,
      deliveryState: 'recipient-acknowledged',
      amountMsat,
      createdAtMs: payment.createdAtMs,
    })
    assert.ok(payment.createdAtMs > 0)
    assert.deepEqual(await snapshot(), before)
    const balance = await dispatch({ method: 'wallet.balance' }, deps)
    assert.ok(balance.ok, balance.error)
    assert.deepEqual(await snapshot(), before)
  }
})

test('mixed wallet spendable msat equals the proofs offered to funding preparation', async (t) => {
  const f = await funded([1, 2, 4, 8, 16, 4096, 8192])
  t.after(f.close)
  await withDaemonStateSqliteTransaction(f.directory, (db) => {
    for (const [amount, fields] of [
      [1, "state='reserved', reserved_by='other'"],
      [2, "normalized_mint='https://other.example'"],
      [4, "asset_kind='outcome', condition_id='" + 'a'.repeat(64) + "',outcome_set_id='HI'"],
    ] as const) {
      assert.equal(
        db.prepare('UPDATE target_wallet_proofs SET ' + fields + ' WHERE amount=?').run(amount)
          .changes,
        1,
      )
    }
    assert.equal(
      db
        .prepare(
          "UPDATE custody_proofs SET nut07_state='PENDING',selectability='locked' WHERE amount=8",
        )
        .run().changes,
      1,
    )
    assert.equal(
      db
        .prepare(
          "UPDATE custody_proofs SET signature_verified=0,selectability='locked' WHERE amount=16",
        )
        .run().changes,
      1,
    )
  })
  const wallet = createWallet(MINT, { walletSeedHex: SEED }, f.deps, 'sat', 'msat')
  await wallet.loadMint()
  const prepare = t.mock.method(wallet, 'prepareSwapToSend')
  const coordinator = new DaemonDurableOutgoingCashuCoordinator(f.directory, () => f.fence, f.deps)
  await coordinator.quoteMarketFunding({ amountMsat: 4096, mintUrl: MINT, wallet, outcomeCount: 2 })
  const inputs = prepare.mock.calls[0].arguments[1]
  const amounts = inputs.map((p) => Number(p.amount)).sort((a, b) => a - b)
  assert.deepEqual(amounts, [4096, 8192])
  const balance = await dispatch({ method: 'wallet.balance' }, f.deps)
  assert.ok(balance.ok, balance.error)
  assert.equal(
    balance.result.spendableMsat,
    amounts.reduce((a, b) => a + b, 0),
  )
})

test('new send advances past a signed counter before its single swap', async (t) => {
  const f = await funded()
  t.after(f.close)
  const before = await rows(f.directory)
  const swaps = f.counts.swaps
  f.control.stale = true
  await f.send()
  assert.equal(f.counts.swaps, swaps + 1)
  assert.equal((await rows(f.directory)).counters[0], before.counters[0]! + 151 + 2)
})
