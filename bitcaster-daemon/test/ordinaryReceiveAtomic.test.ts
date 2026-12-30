import { awaitAbortable } from '@bitcaster-market/client-sdk/engineClient'
import { serializeDurableWalletReceiveOperation } from '@bitcaster-market/client-sdk/durableWalletOperation'
import assert from 'node:assert/strict'
import test from 'node:test'
import { CheckStateEnum, MintOperationError, hashToCurve, getEncodedToken } from '@cashu/cashu-ts'
import { dispatch, type EngineClientLike } from '../src/server.ts'
import { createCustodyReadinessTracker } from '../src/startupRecovery.ts'
import {
  recoverDurableWalletReceives,
  restoreOutputGroups,
  createWallet,
  prepareRegularWalletReceive,
} from '../src/walletOps.ts'
import { DaemonDurableWalletReceiveCoordinator } from '../src/durableWalletReceiveCoordinator.ts'
import { reserveDaemonKeysetCounter } from '../src/state.ts'
import { withDaemonStateSqliteTransaction } from '../src/stateSqlite.ts'
import {
  assertWalletUnlocked,
  serviceFixture,
  PROOFS,
  MINT,
  SEED,
  message,
} from './nativePaymentRequestServiceFixture.ts'

async function rows(directory: string) {
  return withDaemonStateSqliteTransaction(directory, (db) => ({
    counters: db
      .prepare('SELECT next_counter FROM target_keyset_counters')
      .all()
      .map((row) => Number(row.next_counter)),
    operations: Number(db.prepare('SELECT count(*) n FROM custody_operations').get()!.n),
    receipts: Number(db.prepare('SELECT count(*) n FROM native_payment_request_receipts').get()!.n),
  }))
}

async function draft(f: Awaited<ReturnType<typeof serviceFixture>>) {
  return prepareRegularWalletReceive({
    encodedToken: getEncodedToken({ mint: MINT, unit: 'msat', proofs: PROOFS }),
    mintUrl: MINT,
    unit: 'msat',
    secrets: { walletSeedHex: SEED },
    deps: f.deps,
  })
}

for (const initial of [0, 7])
  test(`default wallet drafts auto-counter range ${initial} without durable writes`, async () => {
    const f = await serviceFixture({ defaultWallet: true })
    try {
      if (initial)
        await reserveDaemonKeysetCounter(
          PROOFS[0]!.id,
          initial,
          { fence: f.fence, observedAtMs: Date.now() },
          { normalizedMint: MINT, unit: 'msat' },
        )
      const before = await rows(f.directory)
      const prepared = await draft(f)
      assert.equal(prepared.prepared.operation.derivationRange!.counterStart, initial)
      assert.deepEqual(await rows(f.directory), before)
      assert.equal(f.counts.swaps, 0)
      const complete = prepared.wallet.completeSwap!.bind(prepared.wallet)
      prepared.wallet.completeSwap = async (preview) => {
        const committed = await rows(f.directory)
        assert.equal(committed.operations, 1)
        assert.equal(
          committed.counters[0],
          initial + prepared.prepared.operation.derivationRange!.counterCount,
        )
        return complete(preview)
      }
      await new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        f.deps.restoreOutputGroups!,
      ).execute(prepared)
      assert.equal(f.counts.swaps, 1)
    } finally {
      await f.close()
    }
  })

test('default receive rolls counter and journal back before COMMIT, but reconciles a lost COMMIT reply', async () => {
  for (const fault of ['before-commit', 'after-commit'] as const) {
    const f = await serviceFixture({ defaultWallet: true })
    try {
      const prepared = await draft(f)
      let injected = false
      const coordinator = new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        f.deps.restoreOutputGroups!,
        Date.now,
        (phase) => {
          if (!injected && phase === fault) {
            injected = true
            throw new Error('controlled commit reply failure')
          }
        },
      )
      if (fault === 'before-commit') {
        await assert.rejects(coordinator.execute(prepared), /controlled commit reply failure/)
        assert.deepEqual(await rows(f.directory), { counters: [], operations: 0, receipts: 0 })
        assert.equal(f.counts.swaps, 0)
      } else {
        await coordinator.execute(prepared)
        assert.equal((await rows(f.directory)).operations, 1)
        assert.equal(f.counts.swaps, 1)
      }
    } finally {
      await f.close()
    }
  }
})

test('default receive CAS conflict rebuilds without committing the discarded range', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    const prepared = await draft(f)
    await reserveDaemonKeysetCounter(
      PROOFS[0]!.id,
      1,
      { fence: f.fence, observedAtMs: Date.now() },
      { normalizedMint: MINT, unit: 'msat' },
    )
    const rebuilt = prepared.prepared.rebuild!
    let attempts = 0
    const rebuild = async () => {
      attempts++
      const next = await rebuilt()
      assert.equal(next.prepared.operation.operationId, prepared.prepared.operation.operationId)
      assert.equal(next.prepared.operation.derivationRange!.counterStart, 1)
      return next
    }
    await new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    ).execute({ ...prepared, prepared: { ...prepared.prepared, rebuild } })
    assert.equal(attempts, 1)
    assert.equal((await rows(f.directory)).operations, 1)
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

test('default wallet native receipt retry uses saved operation without another counter allocation', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    await f.ops.receive(message())
    const before = await rows(f.directory)
    assert.equal(before.receipts, 1)
    await f.createOps().receive(message(true))
    assert.deepEqual(await rows(f.directory), before)
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

test('duplicate receipt chooses saved bytes before stale CAS and prepares saved historical keysets', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    const first = await draft(f)
    f.control.alternateKeyset = true
    const loser = await draft(f)
    assert.notEqual(
      first.prepared.operation.derivationRange!.keysetId,
      loser.prepared.operation.derivationRange!.keysetId,
    )
    const { paymentRequestReceiptBinding } =
      await import('../src/nativePaymentRequestReceiptSqlite.ts')
    const receipt = paymentRequestReceiptBinding({
      scopeId: f.fence.scopeId,
      requestId: 'request',
      mintUrl: MINT,
      proofs: PROOFS,
    })
    const coordinator = new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    )
    await coordinator.execute({ ...first, receipt })
    const before = await rows(f.directory)
    let checked = false
    const ensure = loser.wallet.ensureOperableKeysets!.bind(loser.wallet)
    loser.wallet.ensureOperableKeysets = async (ids) => {
      checked = true
      assert.ok(ids.includes(first.prepared.operation.derivationRange!.keysetId))
      await ensure(ids)
    }
    loser.wallet.completeSwap = async () => {
      throw new Error('discarded draft must never execute')
    }
    const result = await coordinator.execute({ ...loser, receipt })
    assert.equal(result.operationId, first.prepared.operation.operationId)
    assert.equal(checked, true)
    assert.deepEqual(await rows(f.directory), before)
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

test('conflicting receipt identity refuses without committing its speculative counter', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    await f.ops.receive(message())
    const prepared = await draft(f)
    const before = await rows(f.directory)
    const { paymentRequestReceiptBinding } =
      await import('../src/nativePaymentRequestReceiptSqlite.ts')
    const receipt = paymentRequestReceiptBinding({
      scopeId: f.fence.scopeId,
      requestId: 'request',
      mintUrl: MINT,
      proofs: [PROOFS[0]!],
    })
    await assert.rejects(
      new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        f.deps.restoreOutputGroups!,
      ).execute({ ...prepared, receipt }),
    )
    assert.deepEqual(await rows(f.directory), before)
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

test('three competing counter commits exhaust bounded preparation retries without a receive journal', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    let attempts = 0
    const conflictingDraft = async (): ReturnType<typeof draft> => {
      const prepared = await draft(f)
      attempts++
      await reserveDaemonKeysetCounter(
        PROOFS[0]!.id,
        1,
        { fence: f.fence, observedAtMs: Date.now() },
        { normalizedMint: MINT, unit: 'msat' },
      )
      return { ...prepared, prepared: { ...prepared.prepared, rebuild: conflictingDraft } }
    }
    await assert.rejects(
      new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        f.deps.restoreOutputGroups!,
      ).execute(await conflictingDraft()),
      /counter snapshot changed/,
    )
    assert.equal(attempts, 3)
    assert.deepEqual(await rows(f.directory), { counters: [3], operations: 0, receipts: 0 })
    assert.equal(f.counts.swaps, 0)
  } finally {
    await f.close()
  }
})

test('failure before first mint execution retains the exact journal for recovery without allocation', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    const prepared = await draft(f)
    const complete = prepared.wallet.completeSwap!.bind(prepared.wallet)
    prepared.wallet.completeSwap = async () => {
      throw new Error('controlled before mint')
    }
    const coordinator = new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    )
    await assert.rejects(coordinator.execute(prepared), /controlled before mint/)
    const committed = await rows(f.directory)
    assert.equal(committed.operations, 1)
    assert.equal(f.counts.swaps, 0)
    prepared.wallet.completeSwap = complete
    const recovered = await coordinator.recover({ walletFor: async () => prepared.wallet })
    assert.equal(recovered.recoveredCount, 1)
    assert.deepEqual(await rows(f.directory), committed)
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

for (const state of ['PENDING', 'UNSPENT'] as const)
  test(
    `overlapping ${state} receipt callers use one saved journal while the winner awaits its mint reply`,
    { timeout: 15000 },
    async () => {
      const f = await serviceFixture({ defaultWallet: true })
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let first: Promise<unknown> | undefined
      try {
        await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
        const winner = await draft(f)
        f.control.alternateKeyset = true
        const loser = await draft(f)
        const { paymentRequestReceiptBinding } =
          await import('../src/nativePaymentRequestReceiptSqlite.ts')
        const receipt = paymentRequestReceiptBinding({
          scopeId: f.fence.scopeId,
          requestId: 'request',
          mintUrl: MINT,
          proofs: PROOFS,
        })
        const complete = winner.wallet.completeSwap!.bind(winner.wallet)
        winner.wallet.completeSwap = async (preview) => {
          started.resolve()
          await release.promise
          return complete(preview)
        }
        const coordinator = () =>
          new DaemonDurableWalletReceiveCoordinator(
            f.directory,
            () => f.fence,
            f.deps.restoreOutputGroups!,
          )
        first = coordinator().execute({ ...winner, receipt })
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
        assert.equal(committed.operations, 1)
        assert.equal(committed.receipts, 1)
        assert.equal(committed.counters[0], winner.prepared.operation.derivationRange!.counterCount)
        let checked = 0
        loser.wallet.checkProofsStates = async (proofs) => {
          checked++
          assert.deepEqual(
            proofs.map((proof) => proof.secret),
            winner.prepared.operation.preview.inputs.map((proof) => proof.secret),
          )
          return proofs.map((proof) => ({
            Y: hashToCurve(new TextEncoder().encode(proof.secret)).toHex(true),
            state: state as import('@cashu/cashu-ts').CheckStateEnum,
          }))
        }
        const loserComplete = loser.wallet.completeSwap!.bind(loser.wallet)
        let savedSubmissions = 0
        loser.wallet.completeSwap = async (preview) => {
          assert.equal(state, 'UNSPENT')
          const operation = serializeDurableWalletReceiveOperation({
            operationId: winner.prepared.operation.operationId,
            mintUrl: MINT,
            unit: 'msat',
            preview,
            derivationRange: winner.prepared.operation.derivationRange!,
          })
          assert.deepEqual(operation, winner.prepared.operation)
          savedSubmissions++
          return loserComplete(preview)
        }
        if (state === 'PENDING')
          await assert.rejects(
            coordinator().execute({ ...loser, receipt }),
            /did not reach a terminal state/,
          )
        else
          assert.equal(
            (await coordinator().execute({ ...loser, receipt })).operationId,
            winner.prepared.operation.operationId,
          )
        assert.equal(savedSubmissions, state === 'PENDING' ? 0 : 1)
        assert.equal(checked, 1)
        assert.deepEqual(await rows(f.directory), committed)
        assert.equal(f.counts.swaps, state === 'PENDING' ? 0 : 1)
        release.resolve()
        await first
        assert.equal(f.counts.swaps, state === 'PENDING' ? 1 : 2)
        if (state === 'UNSPENT') assert.equal(f.swapRequests[0], f.swapRequests[1])
      } finally {
        release.resolve()
        if (first) await first.catch(() => undefined)
        await f.close()
      }
    },
  )

test('receipt exact-input failure after journal insertion rolls back journal and counter together', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    const prepared = await draft(f)
    const { paymentRequestReceiptBinding } =
      await import('../src/nativePaymentRequestReceiptSqlite.ts')
    const receipt = paymentRequestReceiptBinding({
      scopeId: f.fence.scopeId,
      requestId: 'request',
      mintUrl: MINT,
      proofs: [PROOFS[0]!],
    })
    await assert.rejects(
      new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        f.deps.restoreOutputGroups!,
      ).execute({ ...prepared, receipt }),
      /receive input is foreign/,
    )
    assert.deepEqual(await rows(f.directory), { counters: [], operations: 0, receipts: 0 })
    assert.equal(f.counts.swaps, 0)
  } finally {
    await f.close()
  }
})

for (const fault of ['duplicate-callback', 'wrong-range', 'extra-allocation'] as const)
  test(`receive draft refuses ${fault} without durable counter writes`, async () => {
    const f = await serviceFixture({ defaultWallet: true })
    try {
      const original = { ...f.deps }
      f.deps.createCashuWallet = (mint, unit, source) => {
        const wallet = createWallet(
          mint,
          { walletSeedHex: SEED },
          original,
          'sat',
          unit,
          undefined,
          source,
        )
        const prepare = wallet.prepareSwapToReceive!.bind(wallet)
        wallet.prepareSwapToReceive = async (token, config, output) => {
          let used: import('@cashu/cashu-ts').OperationCounters | undefined
          const preview = await prepare(
            token,
            {
              ...config,
              onCountersReserved: (range) => {
                used = range
                config?.onCountersReserved?.(
                  fault === 'wrong-range' ? { ...range, start: range.start + 1 } : range,
                )
              },
            },
            output,
          )
          assert.ok(used)
          if (fault === 'duplicate-callback') config?.onCountersReserved?.(used)
          if (fault === 'extra-allocation') await source!.reserve(used.keysetId, 1)
          return preview
        }
        return wallet
      }
      await assert.rejects(draft(f), /did not reserve a deterministic output range/)
      assert.deepEqual(await rows(f.directory), { counters: [], operations: 0, receipts: 0 })
      assert.equal(f.counts.swaps, 0)
    } finally {
      await f.close()
    }
  })

test('default native receipt lost COMMIT reply retains one operation and exact retry identity', async () => {
  const f = await serviceFixture({ defaultWallet: true })
  try {
    await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
    let fired = false
    f.deps.injectCustodyFault = (phase) => {
      if (!fired && phase === 'after-commit') {
        fired = true
        throw new Error('controlled lost receipt COMMIT reply')
      }
    }
    await f.createOps().receive(message())
    assert.equal(fired, true)
    const before = await rows(f.directory)
    const saved = await withDaemonStateSqliteTransaction(f.directory, (db) =>
      db
        .prepare(
          'SELECT regular_operation_id, source_fingerprint FROM native_payment_request_receipts',
        )
        .get(),
    )
    assert.equal(before.operations, 1)
    assert.equal(before.receipts, 1)
    await f.createOps().receive(message(true))
    assert.deepEqual(await rows(f.directory), before)
    assert.deepEqual(
      await withDaemonStateSqliteTransaction(f.directory, (db) =>
        db
          .prepare(
            'SELECT regular_operation_id, source_fingerprint FROM native_payment_request_receipts',
          )
          .get(),
      ),
      saved,
    )
    assert.equal(f.counts.swaps, 1)
  } finally {
    await f.close()
  }
})

const spentMessage = 'The token was already spent, so nothing was received.'
const secrets = { walletSeedHex: SEED }
const aborted = { state: 'aborted', active: 0, proofs: 0, counter: 2 }
const pending = { state: 'dispatch-intent', active: 1, proofs: 0, counter: 2 }

async function receiveState(directory: string) {
  return withDaemonStateSqliteTransaction(directory, (db) => ({
    state: db.prepare('SELECT operation_state FROM custody_operations').get()?.operation_state,
    active: db.prepare('SELECT count(*) n FROM custody_active_work').get()!.n,
    proofs: db.prepare('SELECT count(*) n FROM target_wallet_proofs').get()!.n,
    counter: db.prepare('SELECT next_counter FROM target_keyset_counters').get()?.next_counter,
  }))
}

const partlySpentMessage =
  'Part of the token was already spent, so nothing was received. Keep the token. The rest can still be in it.'

function partlySpentStates(other: CheckStateEnum) {
  const spentY = hashToCurve(new TextEncoder().encode(PROOFS[0]!.secret)).toHex(true)
  return (y: string) => (y === spentY ? CheckStateEnum.SPENT : other)
}

async function spentFixture(other = CheckStateEnum.SPENT) {
  const f = await serviceFixture({ defaultWallet: true })
  let attempts = 0
  f.control.beforeSwap = async () => {
    attempts++
    throw new MintOperationError(11001, 'mint refused the swap')
  }
  f.control.proofState = partlySpentStates(other)
  delete f.deps.restoreOutputGroups
  let restores = 0
  globalThis.fetch = async (url, init) => {
    assert.ok(f.proofStateRequests.length > restores)
    assert.equal(String(url), MINT + '/v1/restore')
    assert.equal(JSON.parse(String(init?.body)).outputs.length, 2)
    restores++
    return Response.json({ outputs: [], signatures: [] })
  }
  const recover = () => recoverDurableWalletReceives(secrets, f.deps)
  return { ...f, attempts: () => attempts, restores: () => restores, recover }
}

for (const other of [CheckStateEnum.SPENT, CheckStateEnum.UNSPENT, CheckStateEnum.PENDING])
  test(`spent refusal with ${other} ends immediately and permits receive and send before and after restart`, async (t) => {
    const f = await spentFixture(other)
    t.after(f.close)
    const token = getEncodedToken({ mint: MINT, unit: 'msat', proofs: PROOFS })
    assert.deepEqual(await dispatch({ method: 'wallet.receive', params: { token } }, f.deps), {
      ok: false,
      mintError: { code: 11001, detail: 'mint refused the swap' },
      error: other === CheckStateEnum.SPENT ? spentMessage : partlySpentMessage,
    })
    assert.deepEqual(await receiveState(f.directory), aborted)
    assert.equal(f.attempts(), 1)
    assert.equal(f.proofStateRequests.length, 1)
    assert.equal(f.restores(), 1)
    f.control.beforeSwap = undefined
    f.control.proofState = undefined
    await assertWalletUnlocked(f, 'direct')
    assert.equal((await f.recover()).pendingCount, 0)
    await assertWalletUnlocked(f, 'restart')
  })

for (const other of [CheckStateEnum.SPENT, CheckStateEnum.UNSPENT])
  test(`spent receive with ${other} left prepared on disk clears the readiness gate on restart`, async (t) => {
    const f = await spentFixture(other)
    t.after(f.close)
    const prepared = await draft(f)
    prepared.wallet.completeSwap = async () => {
      throw new Error('stopped after preparation')
    }
    await assert.rejects(
      new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        restoreOutputGroups,
      ).execute(prepared),
      /stopped after preparation/,
    )
    assert.deepEqual(await receiveState(f.directory), pending)
    const startup = await f.recover()
    const readiness = createCustodyReadinessTracker({
      nonRetirementPending: startup.pendingCount > 0 || startup.hasMore,
      retryPending: false,
      retirementPending: false,
    })
    const deps = {
      ...f.deps,
      createEngineClient: () => ({}) as EngineClientLike,
      onManualCustodyRecoveryStatus: readiness.updateManualRecovery,
      isCustodyReady: readiness.isReady,
    }
    const readyAtStart = readiness.isReady()
    await dispatch({ method: 'wallet.recover', params: {} }, deps)
    f.control.beforeSwap = undefined
    const next = await dispatch(
      {
        method: 'wallet.receive',
        params: {
          token: getEncodedToken({ mint: MINT, unit: 'msat', proofs: [f.mintProof(1, 'next')] }),
        },
      },
      deps,
    )
    assert.equal(startup.recoveredCount, 1)
    assert.equal(startup.pendingCount, 0)
    assert.equal(readyAtStart, true)
    assert.equal(readiness.isReady(), true)
    assert.equal(next.ok, true)
    assert.equal(f.restores(), 1)
  })

for (const mode of ['execute', 'recover'])
  test('spent verdict finishes custody on ' + mode, async (t) => {
    const f = await serviceFixture({ defaultWallet: true })
    t.after(f.close)
    const prepared = await draft(f)
    const coordinator = new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    )
    f.control.beforeSwap = async () => {
      throw new Error('interrupted')
    }
    await assert.rejects(coordinator.execute(prepared), /interrupted/)
    f.control.state = CheckStateEnum.SPENT
    if (mode === 'execute') {
      await assert.rejects(coordinator.execute(prepared), { message: spentMessage })
    } else {
      const result = await coordinator.recover({ walletFor: async () => prepared.wallet })
      assert.equal(result.recoveredCount, 1)
      assert.equal(result.pendingCount, 0)
    }
    assert.deepEqual(await receiveState(f.directory), aborted)
    await assert.rejects(coordinator.execute(prepared), { message: spentMessage })
    assert.equal(f.proofStateRequests.length, 1)
    assert.equal(f.counts.restores, 1)
  })

async function spentAfterCheck(other = CheckStateEnum.SPENT) {
  const f = await spentFixture(other)
  f.control.proofState = undefined
  f.control.beforeSwap = async () => {
    f.control.proofState = partlySpentStates(other)
    throw new MintOperationError(11001, 'mint refused the swap')
  }
  return f
}

test('spent payment request releases custody without crediting the receipt', async (t) => {
  const f = await spentAfterCheck()
  t.after(f.close)
  const ops = f.createOps()
  const request = { requestId: 'request' }
  await ops.create({ ...request, nprofile: f.nprofile })
  assert.equal((await ops.receive(message()))?.state, 'failed')
  const status = await f.createOps().recover(request)
  const recovery = await f.recover()
  assert.deepEqual(status, { state: 'failed', requestId: 'request', error: spentMessage })
  assert.equal(await ops.hasUncreditedRequests(), false)
  assert.equal((await rows(f.directory)).receipts, 1)
  assert.equal(f.restores(), 1)
  assert.equal(recovery.pendingCount, 0)
  assert.deepEqual(await receiveState(f.directory), aborted)
  await assertWalletUnlocked(f)
})

for (const other of [CheckStateEnum.SPENT, CheckStateEnum.PENDING])
  for (const fault of ['before-commit', 'after-commit'] as const)
    test(`spent receive with ${other} crash ${fault} of the abort`, async (t) => {
      const f = await spentFixture(other)
      t.after(f.close)
      let commits = 0
      const coordinator = new DaemonDurableWalletReceiveCoordinator(
        f.directory,
        () => f.fence,
        restoreOutputGroups,
        Date.now,
        (phase) => {
          if (phase === fault && ++commits === 2) throw new Error('simulated crash')
        },
      )
      await assert.rejects(coordinator.execute(await draft(f)), /simulated crash/)
      const before = fault === 'before-commit'
      assert.deepEqual(await receiveState(f.directory), before ? pending : aborted)
      const restarted = await f.recover()
      assert.equal(restarted.recoveredCount, before ? 1 : 0)
      assert.equal(restarted.pendingCount, 0)
      assert.equal(f.restores(), before ? 2 : 1)
      assert.deepEqual(await receiveState(f.directory), aborted)
    })

test('signed outputs after a lost swap reply are credited exactly once, even after a partial restore', async (t) => {
  const f = await serviceFixture({ defaultWallet: true })
  t.after(f.close)
  const prepared = await draft(f)
  const restore = f.deps.restoreOutputGroups!
  const coordinator = new DaemonDurableWalletReceiveCoordinator(f.directory, () => f.fence, restore)
  f.control.failAfterMintEffect = true
  await assert.rejects(coordinator.execute(prepared), /mint failure/)
  assert.equal(f.proofStateRequests.length, 0)
  f.control.state = CheckStateEnum.SPENT
  f.control.restore = true
  f.deps.restoreOutputGroups = async (mint, groups) => ({
    receive: (await restore(mint, groups)).receive.slice(0, 1),
  })
  const recover = () => recoverDurableWalletReceives(secrets, f.deps)
  assert.equal((await recover()).pendingCount, 1)
  assert.deepEqual(await receiveState(f.directory), pending)
  f.deps.restoreOutputGroups = restore
  assert.equal((await recover()).recoveredCount, 1)
  assert.equal((await recover()).pendingCount, 0)
  assert.equal(f.counts.swaps, 1)
  assert.equal(f.counts.restores, 2)
  assert.equal(await f.targetCount(), 2)
})

for (const other of [CheckStateEnum.SPENT, CheckStateEnum.UNSPENT])
  test(`uncertain restore responses with ${other} retain the saved outputs after a refusal`, async (t) => {
    const f = await spentFixture(other)
    t.after(f.close)
    const prepared = await draft(f)
    const empty = { outputs: [], signatures: [] }
    const good = globalThis.fetch
    const responses = [
      () => Response.json(empty, { status: 206 }),
      () => Response.json(empty, { status: 400 }),
      () => Response.json({ outputs: [] }),
      () => Response.json({ signatures: [] }),
      (init?: RequestInit) =>
        Response.json({
          outputs: JSON.parse(String(init?.body)).outputs.slice(0, 1),
          signatures: [],
        }),
      () => new Response('{"outputs":[],"signatures":['),
      () => {
        throw new Error('offline')
      },
    ]
    let calls = 0
    for (const reply of responses) {
      globalThis.fetch = async (_url, init) => {
        calls++
        return reply(init)
      }
      if (reply === responses[0]) {
        await assert.rejects(
          new DaemonDurableWalletReceiveCoordinator(
            f.directory,
            () => f.fence,
            restoreOutputGroups,
          ).execute(prepared),
        )
      } else assert.equal((await f.recover()).pendingCount, 1)
      assert.deepEqual(await receiveState(f.directory), pending)
    }
    assert.equal(calls, responses.length)
    const malformed: Record<string, never[]>[] = [{}, { receive: [], foreign: [] }]
    for (const groups of malformed) {
      f.deps.restoreOutputGroups = async () => groups
      assert.equal((await f.recover()).pendingCount, 1)
    }
    delete f.deps.restoreOutputGroups
    globalThis.fetch = good
    assert.equal((await f.recover()).pendingCount, 0)
  })

for (const other of [CheckStateEnum.UNSPENT, CheckStateEnum.PENDING])
  test(`partly spent with ${other} retains signed outputs until all spent`, async (t) => {
    const f = await serviceFixture({ defaultWallet: true })
    t.after(f.close)
    const prepared = await draft(f)
    const coordinator = new DaemonDurableWalletReceiveCoordinator(
      f.directory,
      () => f.fence,
      f.deps.restoreOutputGroups!,
    )
    f.control.failAfterMintEffect = true
    await assert.rejects(coordinator.execute(prepared), /mint failure/)
    f.control.restore = true
    f.control.proofState = partlySpentStates(other)
    const recover = () => recoverDurableWalletReceives(secrets, f.deps)
    assert.equal((await recover()).pendingCount, 1)
    assert.equal(f.counts.restores, 1)
    assert.deepEqual(await receiveState(f.directory), pending)
    f.control.proofState = undefined
    f.control.state = CheckStateEnum.SPENT
    assert.equal((await recover()).pendingCount, 0)
    assert.equal(await f.targetCount(), 2)
    assert.equal(f.counts.swaps, 1)
  })

const changedKeys =
  'The mint refused the token, so nothing was received. Keep the token and try once more.'
for (const code of [12001, 12002])
  test('unspent keyset refusal ' + code, async (t) => {
    const f = await spentFixture()
    t.after(f.close)
    f.control.proofState = undefined
    f.control.beforeSwap = async () => {
      throw new MintOperationError(code, 'inactive')
    }
    const token = getEncodedToken({ mint: MINT, unit: 'msat', proofs: PROOFS })
    if (code === 12001) {
      await assert.rejects(dispatch({ method: 'wallet.receive', params: { token } }, f.deps), {
        name: 'StaleKeysetError',
      })
      assert.deepEqual(await receiveState(f.directory), pending)
      assert.equal((await f.recover()).pendingCount, 1)
      assert.equal(f.restores(), 0)
      return
    }
    assert.deepEqual(await dispatch({ method: 'wallet.receive', params: { token } }, f.deps), {
      ok: false,
      error: changedKeys,
      mintError: { code, detail: 'inactive' },
    })
    assert.deepEqual(await receiveState(f.directory), aborted)
    assert.equal(f.restores(), 1)
    assert.equal((await f.recover()).pendingCount, 0)
    await assertWalletUnlocked(f)
  })
for (const phase of ['before-commit', 'after-commit'] as const)
  for (const reason of ['partial', 'keys'])
    test('failed receipt ' + reason + ' crash ' + phase, async (t) => {
      const f = await spentAfterCheck(CheckStateEnum.UNSPENT)
      t.after(f.close)
      if (reason === 'keys') {
        f.control.proofState = undefined
        f.control.beforeSwap = async () => {
          throw new MintOperationError(12002, 'inactive')
        }
      }
      await f.ops.create({ requestId: 'request', nprofile: f.nprofile })
      let commits = 0
      f.deps.injectCustodyFault = (observed) => {
        if (phase === observed && ++commits === 2) throw Error('crash')
      }
      await assert.rejects(f.createOps().receive(message()), /receive failed/)
      delete f.deps.injectCustodyFault
      assert.deepEqual(
        await receiveState(f.directory),
        phase === 'before-commit' ? pending : aborted,
      )
      assert.equal((await f.recover()).pendingCount, 0)
      const restarted = f.createOps()
      const status = await restarted.recover({ requestId: 'request' })
      assert.deepEqual(status, {
        state: 'failed',
        requestId: 'request',
        error: reason === 'keys' ? changedKeys : partlySpentMessage,
      })
      assert.deepEqual(await restarted.receive(message(true)), status)
      assert.equal(await restarted.hasUncreditedRequests(), false)
      const other = JSON.stringify({
        ...JSON.parse(message()),
        proofs: [f.mintProof(1, 'different')],
      })
      await assert.rejects(restarted.receive(other), /receive failed/)
      assert.equal((await rows(f.directory)).receipts, 1)
      await assertWalletUnlocked(f)
    })
