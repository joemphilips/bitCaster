import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { cp, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync, StatementSync } from 'node:sqlite'
import test from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  Mint,
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type SerializedBlindedMessage,
} from '@cashu/cashu-ts'
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from '../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import { createNativeLightningOps } from '../src/nativeLightningOps.ts'
import { updateNativeConfig } from '../src/nativeConfig.ts'
import { dispatch, type DispatchDependencies, type DaemonServerOptions } from '../src/server.ts'
import {
  CUSTODY_SCOPE_LEASE_DURATION_MS,
  claimCustodyScopeLease,
  type CustodyScopeFence,
} from '../src/profileFencing.ts'
import { readExactBoundCounter, reserveDaemonKeysetCounter } from '../src/state.ts'
import { readActivityRows } from './nativeActivityTestHelpers.ts'
import { readAvailableWalletProofs } from './support/availableWalletProofs.ts'
import {
  boundary,
  checkFunderShareSequences,
  type Share,
  type ShareWorld,
  storedPlan,
} from '../../bitcaster-client-sdk/test/support/funderShareSequences.ts'
import { createSeedRecoveryProfile } from './seedRecoveryTestSupport.ts'
import {
  encodeBoundedDurableArtifact,
  deriveDurableCustodyWalletId,
} from '@bitcaster-market/client-sdk/durableCustody'
import { cashOutFunderShare } from '@bitcaster-market/client-sdk/funderShareCashOut'
import { createSeedRecoveryScanPolicy } from '@bitcaster-market/client-sdk/seedRecoveryScanPolicy'
import {
  createNativeFunderShareStore,
  funderShareMint,
  unfinishedFunderShares,
} from '../src/nativeFunderShareStore.ts'
import { DurableCustodySqliteStore } from '../src/durableCustodySqliteStore.ts'
import {
  BitcasterEngineClient,
  EngineFetchError,
  type FunderSharePaymentRequest,
} from '@bitcaster-market/client-sdk/engineClient'
import { readDaemonRecoveryIndexLocalEntries } from '../src/daemonRecoveryIndex.ts'
import { runOfflineDaemonSeedRecovery } from '../src/emergencySeedRecovery.ts'
import { SeedRecoverySqliteStore } from '../src/seedRecoverySqlite.ts'
import {
  disconnectDaemonSigner,
  reconnectDaemonSigner,
  hasUnfinishedDaemonAccountWork,
} from '../src/secrets.ts'
import { DAEMON_PROFILE_DATABASE } from '../src/profileSchema.ts'
import { createDaemonStateSqliteSession } from '../src/stateSqlite.ts'

const MINT_URL = 'https://mint.example'
const WALLET_SEED_HEX = '11'.repeat(64)
const NOSTR_SECRET_HEX = '22'.repeat(32)
function keyset(n: number, input_fee_ppk = 0) {
  const root = new Uint8Array(32).fill(n)
  const keys = mintDenominationKeys(root, ['1', '2', '4'])
  const id = deriveKeysetId(keys, { unit: 'msat', versionByte: 1, input_fee_ppk })
  return { id, unit: 'msat', keys, root, input_fee_ppk }
}
const first = keyset(1)
const second = keyset(2, 500)
const KEYSET_ID = first.id
const conditionId = 'a'.repeat(64)
const share = { conditionId, amountMsat: 1 }
const unfinished = { ...share, mintUrl: MINT_URL }
const list = { method: 'funder-shares.list' } as const
const cashOut = { method: 'funder-shares.cash-out', params: { conditionId } } as const
const paid = { ok: true, result: { ...share, state: 'paid' } }
const pending = { ok: true, result: { ...share, state: 'pending' } }
const elsewhere = { ok: true, result: { ...share, state: 'paid-elsewhere' } }

/** The one output of the plan at this counter. */
function planAt(counter: number, id = KEYSET_ID) {
  const seed = Buffer.from(WALLET_SEED_HEX, 'hex')
  const { blindedMessage, secret } = OutputData.createSingleDeterministicData(1, seed, counter, id)
  return {
    outputs: [{ amount: 1, id, B_: blindedMessage.B_ }],
    secret: new TextDecoder().decode(secret),
  }
}

function sign({ amount, id, B_ }: { amount: number; id: string; B_: string }) {
  const key = mintDenominationPrivateKey(
    id === KEYSET_ID ? first.root : second.root,
    String(amount),
  )
  const point = pointFromHex(B_)
  const { e, s } = createDLEQProof(point, key)
  const C_ = createBlindSignature(point, key, id).C_.toHex(true)
  return { amount, id, B_, C_, dleq: { e: bytesToHex(e), s: bytesToHex(s) } }
}

async function shareFixture(t: test.TestContext, ...answers: string[]) {
  const directory = await mkdtemp(join(tmpdir(), 'bitcaster-share-'))
  const previous = process.env.BITCASTER_DAEMON_HOME
  process.env.BITCASTER_DAEMON_HOME = directory
  t.after(async () => {
    if (previous === undefined) delete process.env.BITCASTER_DAEMON_HOME
    else process.env.BITCASTER_DAEMON_HOME = previous
    await rm(directory, { recursive: true, force: true })
  })
  const { fence, profile } = await createSeedRecoveryProfile({
    directory,
    walletSeedHex: WALLET_SEED_HEX,
    nostrSecretKeyHex: NOSTR_SECRET_HEX,
    incarnationId: 'funder-share-test-owner',
  })
  const session = createDaemonStateSqliteSession(directory)
  let active = first
  const keysets = () =>
    [first, second].map(({ id, keys, unit, input_fee_ppk }) => ({
      id,
      keys,
      unit,
      input_fee_ppk,
      active: id === active.id,
    }))
  const signed = new Set<string>()
  let committed: FunderSharePaymentRequest['outputs'] | undefined
  const mint = {
    mintUrl: MINT_URL,
    getKeySets: async () => ({ keysets: keysets() }),
    getKeys: async (id: string) => ({ keysets: keysets().filter((k) => k.id === id) }),
    // An honest mint. Its empty answer before a late commit must not end a plan.
    restore: async ({ outputs }: { outputs: SerializedBlindedMessage[] }) => ({
      outputs: outputs.filter((o) => signed.has(o.B_)),
    }),
  }
  const requests: FunderSharePaymentRequest['outputs'][] = []
  const sent: string[] = []
  let state = 'payable'
  const client = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: () => 'Nostr test',
    async fetchImpl(url, init) {
      const path = new URL(String(url))
      if (path.pathname === '/api/v1/funder-shares/me') {
        if (!path.searchParams.has('cursor'))
          return Response.json({ shares: [], nextCursor: 'second' })
        assert.equal(path.searchParams.get('cursor'), 'second')
        return Response.json({ shares: [{ ...share, state }], nextCursor: null })
      }
      assert.equal(path.pathname, '/api/v1/markets/' + conditionId + '/funder-share/payment')
      const { outputs }: FunderSharePaymentRequest = JSON.parse(String(init?.body))
      requests.push(outputs)
      const [output] = outputs
      sent.push(output.B_)
      const answer =
        answers[0] === 'replace-first' ? (output.B_ === sent[0] ? fresh : 'paid') : answers.shift()
      if (answer === 'lost') {
        for (const o of outputs) signed.add(o.B_)
        state = 'paid'
        throw new EngineFetchError('lost')
      }
      if (answer === 'in-flight') throw new EngineFetchError('lost')
      if (answer === 'pending') return new Response(null, { status: 202 })
      if (answer === 'error') throw new Error('secret blindingFactor ' + output.B_)
      if (answer?.startsWith('funder-share-'))
        return Response.json({ code: answer }, { status: 409 })
      const winner = committed ?? (answer === 'older' ? requests[0] : outputs)
      return Response.json({
        conditionId,
        amountMsat: winner.reduce((sum, o) => sum + o.amount, 0),
        outputs: winner.map(({ amount, id, B_ }) => {
          if (answer === 'foreign')
            B_ = OutputData.createSingleData(amount, id, 'foreign', 8n).blindedMessage.B_
          return sign({ amount, id, B_ })
        }),
      })
    },
  })
  const deps: DispatchDependencies = {
    getCustodyFence: () => fence,
    createEngineClient: ({ nostrSecretKeyHex, baseUrl }) => {
      assert.equal(nostrSecretKeyHex, NOSTR_SECRET_HEX)
      assert.equal(baseUrl, 'https://engine.example')
      return client
    },
    createCashuMint: (url: string) => {
      assert.equal(url, MINT_URL)
      return mint as Mint
    },
    fetchConsolidationCondition: async (url) => {
      const known = String(url) === MINT_URL + '/v1/conditions/' + conditionId
      return known
        ? Response.json({ condition_id: conditionId })
        : new Response(null, { status: 404 })
    },
  }
  return {
    directory,
    fence,
    session,
    rotate: () => (active = second),
    requests,
    counter: (id = KEYSET_ID) =>
      session.read((db) =>
        readExactBoundCounter(db, fence.scopeId, id, { normalizedMint: MINT_URL, unit: 'msat' }),
      ),
    counts: () =>
      session.read((db) => ({
        ...db
          .prepare(
            `SELECT
      (SELECT count(*) FROM daemon_bolt11_mint_quotes) AS quotes,
      (SELECT count(*) FROM custody_operations) AS operations,
      (SELECT count(*) FROM custody_active_work) AS active,
      (SELECT count(*) FROM custody_proofs) AS proofs`,
          )
          .get(),
      })),
    input: {
      ...share,
      mintUrl: MINT_URL,
      mint,
      engine: client,
      seed: Buffer.from(WALLET_SEED_HEX, 'hex'),
      accountSubject: profile.nostrPublicKeyHex,
    },
    sent,
    deps,
    run: () => dispatch(cashOut, deps),
    setState: (s: string) => (state = s),
    /** The swap reaches the mint, long after the request. The engine then says that the share is paid. */
    commit(outputs = requests.at(-1)!) {
      committed = outputs
      for (const o of outputs) signed.add(o.B_)
      state = 'paid'
    },
    /** A new process takes the lease over. Only the database stays. */
    async restart() {
      const next = await claimCustodyScopeLease(directory, {
        scopeId: fence.scopeId,
        incarnationId: 'restarted-share-owner',
        observedAtMs: Date.now(),
      })
      deps.getCustodyFence = () => next
      return next
    },
  }
}

async function assertOneCredit(f: Awaited<ReturnType<typeof shareFixture>>, counter: number) {
  const proofs = await readAvailableWalletProofs(MINT_URL, {
    kind: 'sats',
    baseAsset: 'sat',
    unit: 'msat',
  })
  assert.deepEqual(
    proofs.map(({ proof }) => proof.secret),
    [planAt(counter).secret],
  )
  assert.equal((await f.counts()).proofs, 1)
  assert.equal((await readActivityRows(f.directory)).length, 1)
  assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [])
}

test('simultaneous funder share calls import once and replay one payment', async (t) => {
  const f = await shareFixture(t)
  assert.deepEqual(await Promise.all([f.run(), f.run()]), [paid, paid])
  assert.deepEqual(await f.run(), paid)
  assert.equal(f.sent.length, 1)
  assert.deepEqual(await f.counts(), { quotes: 0, operations: 1, active: 0, proofs: 1 })
  assert.equal(await f.counter(), 1)
  const rows = await readActivityRows(f.directory)
  assert.equal(rows.length, 1)
  assert.match(rows[0].sourceId, /^funder-share:[0-9a-f]{64}$/)
  assert.equal(rows[0].item.type, 'payout_claimed')
  assert.equal(rows[0].item.amountSubunits, 1)
  assert.equal(await hasUnfinishedDaemonAccountWork(), false)
})

test('lost funder share stays actionable through restart, startup recovery and signer reconnect', async (t) => {
  const f = await shareFixture(t, 'lost')
  assert.deepEqual(await f.run(), pending)
  assert.equal(await hasUnfinishedDaemonAccountWork(), false)
  const scopeId = f.fence.scopeId
  assert.deepEqual(await f.session.read((db) => readDaemonRecoveryIndexLocalEntries(db, scopeId)), [
    { kind: 'regular', mintUrl: MINT_URL, keysetId: KEYSET_ID },
  ])
  const fence = await claimCustodyScopeLease(f.directory, {
    scopeId,
    incarnationId: 'restarted-share-owner',
    observedAtMs: Date.now(),
  })
  f.deps.getCustodyFence = () => fence
  const recovery = new SeedRecoverySqliteStore({
    directory: f.directory,
    fence,
    invocationId: 'share-seed-recovery',
    observedAtMs: Date.now(),
  })
  await assert.rejects(
    recovery.assertRecoveryKeysetMintBindings({
      walletScopeId: scopeId,
      mintUrl: MINT_URL,
      keysetIds: [KEYSET_ID],
    }),
    /custody-operation-nonterminal/,
  )
  const nativeLightningOps = createNativeLightningOps({
    directory: f.directory,
    mintUrl: MINT_URL,
    walletSeedHex: WALLET_SEED_HEX,
    getCustodyFence: f.deps.getCustodyFence,
    walletFor: async () => {
      throw new Error('unexpected mint')
    },
  })
  const startup = await nativeLightningOps.recoverPage()
  assert.equal(startup.retryPending, false)
  assert.equal(startup.blockingPending, false)
  await disconnectDaemonSigner(0)
  for (const cmd of [cashOut, list])
    assert.equal((await dispatch(cmd, f.deps)).code, 'signer-disconnected')
  let ready = false
  assert.deepEqual(
    await dispatch(
      { method: 'wallet.recover' },
      {
        ...f.deps,
        nativeLightningOps,
        markCustodyReady: () => {
          ready = true
        },
      },
    ),
    { ok: true, result: { recovered: [], recoveredCount: 0, pending: [] } },
  )
  assert.equal(ready, true)
  await reconnectDaemonSigner(1)
  assert.deepEqual(await dispatch(list, f.deps), {
    ok: true,
    result: { shares: [{ ...share, state: 'paid' }], unfinished: [unfinished] },
  })
  assert.equal(f.sent.length, 1)
  assert.deepEqual(await f.run(), paid)
  assert.equal(f.sent[1], f.sent[0])
  assert.equal(await f.counter(), 1)
})

const fresh = 'funder-share-new-outputs-required'
for (const winner of ['older', 'newer', 'foreign']) {
  test('funder share replacement closes all plans for ' + winner, async (t) => {
    const f = await shareFixture(t, fresh, 'pending', winner)
    assert.equal((await f.run()).result.state, 'pending')
    assert.notEqual(f.sent[0], f.sent[1])
    const operations = (params = {}) => dispatch({ method: 'wallet.operations', params }, f.deps)
    const view = await operations({ kind: 'funder-share', state: 'prepared' })
    assert.deepEqual(view.result, [{ ...unfinished, kind: 'funder-share', state: 'prepared' }])
    assert.deepEqual((await operations({ state: 'completed' })).result, [])
    assert.deepEqual((await operations({ kind: 'wallet-send' })).result, [])
    const result =
      winner === 'foreign' ? { ok: true, result: { ...share, state: 'paid-elsewhere' } } : paid
    assert.deepEqual(await f.run(), result)
    assert.deepEqual(await f.run(), result)
    assert.equal(f.sent.length, 3)
    assert.equal(f.sent[2], f.sent[1])
    assert.equal(await f.counter(), 2)
    assert.deepEqual((await operations()).result, [])
    // The oldest plan has the result of a payment elsewhere.
    const results = await f.session.read((db) =>
      db
        .prepare(
          `SELECT CAST(substr(o.reservation_id, -16) AS INTEGER) AS plan
           FROM custody_operations o JOIN custody_operation_artifact_links l USING (operation_id)
           WHERE l.link_kind = 'result' AND l.artifact_id = 'artifact:' || operation_id || ':result'`,
        )
        .all(),
    )
    assert.deepEqual(
      results.map(({ plan }) => plan),
      [winner === 'newer' ? 1 : 0],
    )
    if (winner === 'foreign') {
      const receipt = await f.session.read((db) =>
        db
          .prepare(
            `SELECT operation_id, body FROM custody_operation_artifact_links
          JOIN custody_artifacts USING (artifact_id) WHERE link_kind = 'result'`,
          )
          .get(),
      )
      assert.deepEqual(JSON.parse(new TextDecoder().decode(receipt.body)), {
        operationId: receipt.operation_id,
        state: 'paid-elsewhere',
      })
    }
    const count = Number(winner !== 'foreign')
    assert.deepEqual(await f.counts(), { quotes: 0, operations: 2, active: 0, proofs: count })
    assert.equal((await readActivityRows(f.directory)).length, count)
    const proofs = await readAvailableWalletProofs(MINT_URL, {
      kind: 'sats',
      baseAsset: 'sat',
      unit: 'msat',
    })
    assert.equal(proofs.length, count)
    if (count) {
      const expected = OutputData.createSingleDeterministicData(
        1,
        Buffer.from(WALLET_SEED_HEX, 'hex'),
        winner === 'older' ? 0 : 1,
        KEYSET_ID,
      )
      assert.equal(proofs[0].proof.secret, new TextDecoder().decode(expected.secret))
    }
  })
}

for (const answer of ['funder-share-not-final', 'funder-share-nothing-payable']) {
  test(
    'a restart between each step keeps the plan whose swap commits after ' + answer,
    async (t) => {
      const f = await shareFixture(t, 'in-flight', answer)
      for (let i = 0; i < 2; i++) {
        assert.deepEqual(await f.run(), pending)
        await f.restart()
        assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [unfinished])
      }
      f.commit()
      await f.restart()
      assert.deepEqual(await f.run(), paid)
      await f.restart()
      assert.deepEqual(await f.run(), paid)
      assert.deepEqual(f.requests, Array(3).fill(planAt(0).outputs))
      assert.equal(await f.counter(), 1)
      await assertOneCredit(f, 0)
    },
  )

  test('a foreign payment after ' + answer + ' ends the plan without credit', async (t) => {
    const f = await shareFixture(t, answer, 'foreign')
    assert.deepEqual(await f.run(), pending)
    assert.equal(await hasUnfinishedDaemonAccountWork(), false)
    assert.deepEqual(await f.run(), elsewhere)
    assert.deepEqual(await f.run(), elsewhere)
    assert.equal(f.sent.length, 2)
    assert.equal((await f.counts()).proofs, 0)
    assert.equal(await f.counter(), 1)
  })
}

test('share discovery filters the account and condition and refuses foreign authority', async (t) => {
  const f = await shareFixture(t, 'pending')
  const { scopeId } = f.fence
  const { accountSubject } = f.input
  const other = 'c'.repeat(64)
  assert.deepEqual(await f.run(), pending)
  await f.session.transaction((db) => {
    assert.deepEqual(unfinishedFunderShares(db, scopeId), [unfinished])
    assert.deepEqual(unfinishedFunderShares(db, scopeId, other), [])
    assert.equal(funderShareMint(db, scopeId, accountSubject, conditionId), MINT_URL)
    assert.equal(funderShareMint(db, scopeId, accountSubject, other), null)
    assert.equal(funderShareMint(db, scopeId, other, conditionId), null)
    const row = db.prepare('SELECT reservation_id FROM custody_operations').get()
    assert.match(row.reservation_id, /^funder-share:[0-9a-f]{64}:0000000000000000$/)
    for (const update of [
      "unit = 'sat'",
      "normalized_mint = 'https://other.example'",
      "reservation_id = 'other'",
    ]) {
      db.exec('SAVEPOINT changed')
      db.exec('UPDATE custody_operations SET ' + update)
      assert.throws(() => unfinishedFunderShares(db, scopeId))
      db.exec('ROLLBACK TO changed; RELEASE changed')
    }
  })
  const read = DurableCustodySqliteStore.prototype.getOperation
  for (const mismatch of ['wallet', 'input']) {
    const spy = t.mock.method(DurableCustodySqliteStore.prototype, 'getOperation', function (id) {
      const record = read.call(this, id)!
      if (mismatch === 'wallet') record.scope.walletId = other
      else
        record.operation.reservation.inputs.push({
          proofId: other,
          keysetId: KEYSET_ID,
          curve: 'secp256k1',
        })
      return record
    })
    await assert.rejects(
      f.session.read((db) => unfinishedFunderShares(db, scopeId)),
      /Foreign funder share authority/,
    )
    spy.mock.restore()
  }
  assert.deepEqual(await f.run(), paid)
  assert.deepEqual(await f.session.read((db) => unfinishedFunderShares(db, scopeId)), [])
})

test('a store loads no plan of another mint, and none after it lost its lease', async (t) => {
  const f = await shareFixture(t, 'lost')
  const store = createNativeFunderShareStore(f.session, f.fence)
  const { conditionId, accountSubject, mintUrl, seed } = f.input
  const walletId = deriveDurableCustodyWalletId(seed)
  const scope = { walletId, conditionId, accountSubject, mintUrl }
  const other = { ...scope, mintUrl: 'https://other.example' }
  const prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql.includes('reservation_id GLOB')) assert.equal(this.isTransaction, true)
    return prepare.call(this, sql)
  })
  for (const state of ['open', 'paid']) {
    await f.run()
    const saved = await store.load(scope)
    assert.equal(saved.state, state)
    assert.equal(saved.plans?.length ?? 0, state === 'open' ? 1 : 0)
    assert.deepEqual(await store.load(other), { state: 'open', plans: [] })
  }
  await f.restart()
  await assert.rejects(store.load(scope), /stale or expired authority: owner changed/)
})

test('two concurrent retries of an open plan import once', async (t) => {
  const f = await shareFixture(t, 'in-flight')
  const cash = () =>
    cashOutFunderShare({ ...f.input, store: createNativeFunderShareStore(f.session, f.fence) })
  assert.equal(await cash(), 'pending')
  f.commit()
  const results = await Promise.allSettled([cash(), cash()])
  assert.equal(f.sent.length, 3)
  // The second close finds no open plan, and it writes nothing.
  assert.deepEqual(
    results.map((r) => (r.status === 'fulfilled' ? r.value : r.reason.message)).sort(),
    ['Stale funder share completion', 'paid'],
  )
  assert.equal(await cash(), 'paid')
  assert.equal(await f.counter(), 1)
  await assertOneCredit(f, 0)
})

test('share RPC validates scope, signer readiness and engine responses without private diagnostics', async (t) => {
  const f = await shareFixture(t, 'error')
  for (const cmd of [cashOut, list])
    assert.equal((await dispatch(cmd, { ...f.deps, isCustodyReady: () => false })).ok, false)
  for (const params of [
    undefined,
    { conditionId: 'A'.repeat(64) },
    { ...share },
    { conditionId, mintUrl: 'foreign' },
  ])
    assert.equal((await dispatch({ ...cashOut, params }, f.deps)).code, 'invalid-funder-share')
  for (const state of ['Payable', 'unknown', undefined]) {
    f.setState(state)
    assert.equal((await dispatch(list, f.deps)).code, 'funder-share-unavailable')
  }
  f.setState('accruing')
  assert.equal((await f.run()).result.state, 'not-payable')
  assert.equal(f.sent.length, 0)
  f.setState('payable')
  const log = t.mock.method(process.stderr, 'write', () => true)
  const response = await f.run()
  assert.equal(response.code, 'funder-share-unavailable')
  assert.doesNotMatch(
    JSON.stringify([response, log.mock.calls.map((c) => c.arguments)]),
    /secret|blindingFactor|B_|private/,
  )
  assert.ok(!JSON.stringify(response).includes(f.sent[0]))
})

test('stop after each SQL write of append, replacement and payment, then retry', async (t) => {
  const f = await shareFixture(t, 'replace-first')
  // Stop successively later in each transaction. Successful commits survive the next stop.
  const { input } = f
  const run = StatementSync.prototype.run
  let stop = 1,
    writes = 0
  t.mock.method(StatementSync.prototype, 'run', function (...args) {
    const result = run.apply(this, args)
    if (++writes === stop) throw new Error('interrupted write')
    return result
  })
  let committed = 0
  for (let attempt = 0; attempt < 150; attempt++) {
    writes = 0
    try {
      const store = createNativeFunderShareStore(f.session, f.fence)
      assert.equal(await cashOutFunderShare({ ...input, store }), 'paid')
      break
    } catch (error) {
      assert.match(String(error), /interrupted write/)
    }
    const count = await f.session.read((db) => {
      const count = (table: string) => db.prepare('SELECT count(*) AS n FROM ' + table).get().n
      for (const table of [
        'custody_proofs',
        'target_wallet_proofs',
        'daemon_activity_feed',
        'custody_active_work',
      ])
        assert.equal(count(table), 0)
      const attempts = count('custody_operations')
      for (const table of ['target_keyset_counters', 'custody_keyset_counters'])
        assert.equal(
          db.prepare('SELECT next_counter FROM ' + table).get()?.next_counter ?? 0,
          attempts,
        )
      return attempts
    })
    assert.ok(count >= committed && count <= 2)
    if (count > committed) {
      committed = count
      stop = 2 // The first write after the commit just failed.
    } else stop++
  }
  assert.equal(await f.counter(), 2)
  assert.equal((await f.counts()).proofs, 1)
  assert.equal((await readActivityRows(f.directory)).length, 1)
})

test('stale counter, tail and open set refuse the entire share mutation', async (t) => {
  const f = await shareFixture(t, 'pending', 'pending')
  const store = createNativeFunderShareStore(f.session, f.fence)
  const { input } = f
  const binding = { normalizedMint: MINT_URL, unit: 'msat' as const }
  const mutation = { fence: f.fence, observedAtMs: Date.now() }
  const competing = {
    ...store,
    async append(...args) {
      await reserveDaemonKeysetCounter(KEYSET_ID, 1, mutation, binding)
      await store.append(...args)
    },
  }
  await assert.rejects(cashOutFunderShare({ ...input, store: competing }), /counter snapshot/)
  assert.equal(f.sent.length, 0)
  assert.equal(await f.counter(), 1)
  let saved
  const capture = {
    ...store,
    async append(...args) {
      saved = args
      await store.append(...args)
    },
  }
  assert.equal(await cashOutFunderShare({ ...input, store: capture }), 'pending')
  await assert.rejects(store.append(...saved), /Stale/)
  const [scope, previous, plan, change, keys] = saved
  const foreignAccount = { ...scope, accountSubject: 'c'.repeat(64) }
  const foreignWallet = { ...scope, walletId: 'd'.repeat(64) }
  await assert.rejects(store.readCounter(foreignWallet, KEYSET_ID), /Foreign/)
  for (const [delta, keyset] of [
    [change, { ...keys, id: second.id }],
    [change, { ...keys, unit: 'sat' }],
    [{ ...change, keysetId: second.id }, keys],
    [{ ...change, expectedNextCounter: 0 }, keys],
    [{ ...change, nextCounter: 3 }, keys],
  ]) {
    await assert.rejects(store.append(scope, previous, plan, delta, keyset), /Foreign/)
  }
  // A valid new plan at the current cursor and tail must still match the open amount.
  const replacement: typeof store = {
    ...store,
    load: async () => ({ state: 'open' as const, plans: [] }),
    append: (key, _previous, next, delta, keyset) =>
      store.append(key, plan.operationId, next, delta, keyset),
  }
  await assert.rejects(cashOutFunderShare({ ...input, amountMsat: 2, store: replacement }), /Stale/)
  assert.deepEqual(await store.load(foreignAccount), { state: 'open', plans: [] })
  await assert.rejects(store.close(foreignAccount, [], { state: 'paid-elsewhere' }), /Stale/)
  await assert.rejects(store.load(foreignWallet), /Foreign/)
  for (const other of [foreignAccount, foreignWallet]) {
    await assert.rejects(store.append(other, previous, plan, change, keys), /Foreign/)
    await assert.rejects(store.close(other, [plan], { state: 'paid-elsewhere' }), /Foreign|Stale/)
  }
  await assert.rejects(store.close(scope, [plan, plan], { state: 'paid-elsewhere' }), /Stale/)
  await assert.rejects(
    store.close(scope, [plan], { state: 'paid', operationId: 'other', proofs: [] }),
    /Unknown funder share winner/,
  )
  assert.equal((await store.load(scope)).plans.length, 1)
  await store.close(scope, [plan], { state: 'paid-elsewhere' })
  await assert.rejects(store.append(...saved), /Stale/)
  await assert.rejects(store.close(scope, [plan], { state: 'paid-elsewhere' }), /Stale/)
  assert.equal(await f.counter(), 2)
})

function selectMint(mintUrl: string) {
  updateNativeConfig((config) => ({
    ...config,
    daemon: { ...config.daemon, mintUrl, mintUrls: [mintUrl] },
  }))
}

test('a mint without the market gets no plan, and the right mint then pays', async (t) => {
  const f = await shareFixture(t, 'paid')
  selectMint('https://other.example')
  assert.equal((await f.run()).code, 'market-not-found')
  assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
  assert.equal(f.sent.length, 0)
  selectMint(MINT_URL)
  assert.deepEqual(await f.run(), paid)
})

test('an answer of the mint for another market makes no plan', async (t) => {
  const f = await shareFixture(t, 'paid')
  for (const body of ['{}', 'null', '<html></html>', `{"condition_id":"${'b'.repeat(64)}"}`]) {
    f.deps.fetchConsolidationCondition = async () => new Response(body)
    assert.equal((await f.run()).code, 'funder-share-unavailable')
  }
  assert.deepEqual(await f.counts(), { quotes: 0, operations: 0, active: 0, proofs: 0 })
  assert.equal(f.sent.length, 0)
})

test('a failed list of the engine still shows the open payment', async (t) => {
  const f = await shareFixture(t, 'lost')
  assert.equal((await f.run()).result.state, 'pending')
  f.setState('unknown')
  const response = await dispatch(list, f.deps)
  assert.equal(response.ok, false)
  assert.equal(response.code, 'funder-share-unavailable')
  assert.deepEqual(response.result, { shares: null, unfinished: [unfinished] })
})

test('a finished payment stays paid after a change of the configured mint', async (t) => {
  const f = await shareFixture(t, 'paid')
  assert.deepEqual(await f.run(), paid)
  f.setState('paid')
  selectMint('https://other.example')
  assert.deepEqual(await f.run(), paid)
  assert.equal(f.sent.length, 1)
})

test('lost answer survives removing the configured mint and retries only its original plan', async (t) => {
  const f = await shareFixture(t, 'lost')
  assert.equal((await f.run()).result.state, 'pending')
  selectMint('https://other.example')
  assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [unfinished])
  assert.deepEqual(await f.run(), paid)
  assert.deepEqual(f.sent, [f.sent[0], f.sent[0]])
  assert.deepEqual(await f.counts(), { quotes: 0, operations: 1, active: 0, proofs: 1 })
})

test('paid with no local plan is paid elsewhere without requesting payment', async (t) => {
  const f = await shareFixture(t)
  f.setState('paid')
  assert.deepEqual(await f.run(), { ok: true, result: { ...share, state: 'paid-elsewhere' } })
  assert.equal(f.sent.length, 0)
  assert.equal(await f.counter(), 0)
})

test('a signed plan survives refusal after a lost answer and pays on explicit retry', async (t) => {
  const f = await shareFixture(t, 'lost', 'funder-share-nothing-payable', 'funder-share-not-final')
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(await f.run(), pending)
    assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [unfinished])
  }
  assert.deepEqual(await f.run(), paid)
  assert.equal(await f.counter(), 1)
  assert.equal((await f.counts()).proofs, 1)
})

test('lease takeover during payment fences out the old owner and admits only once', async (t) => {
  const f = await shareFixture(t)
  const store = createNativeFunderShareStore(f.session, f.fence)
  const env = { ...process.env }
  delete env.NODE_TEST_CONTEXT
  const engine = {
    async requestFunderSharePayment(...args) {
      const child = spawnSync(
        process.execPath,
        [
          '--experimental-strip-types',
          join(import.meta.dirname, 'fixtures/readSnapshotTakeover.ts'),
          f.directory,
          f.fence.scopeId,
          String(Date.now()),
        ],
        { env, encoding: 'utf8', timeout: 10000 },
      )
      assert.equal(child.status, 0, child.stderr)
      const next = createNativeFunderShareStore(f.session, JSON.parse(child.stdout))
      assert.equal(await cashOutFunderShare({ ...f.input, store: next }), 'paid')
      return f.input.engine.requestFunderSharePayment(...args)
    },
  }
  await assert.rejects(cashOutFunderShare({ ...f.input, engine, store }), {
    name: 'DurableCustodyFenceError',
  })
  assert.equal(f.sent[0], f.sent[1])
  assert.deepEqual(await f.counts(), { quotes: 0, operations: 1, active: 0, proofs: 1 })
  assert.equal((await readActivityRows(f.directory)).length, 1)
})

test('older multi-output plan wins after keyset rotation', async (t) => {
  const f = await shareFixture(t, 'pending', fresh, 'pending', 'older')
  const store = createNativeFunderShareStore(f.session, f.fence)
  const run = () => cashOutFunderShare({ ...f.input, amountMsat: 7, store })
  assert.equal(await run(), 'pending')
  f.rotate()
  assert.equal(await run(), 'pending')
  const fees = await f.session.read((db) =>
    db
      .prepare(`SELECT body FROM custody_artifacts WHERE artifact_kind = 'private-material'`)
      .all()
      .map(({ body }) => JSON.parse(new TextDecoder().decode(body)).keysets[0].inputFeePpk),
  )
  assert.deepEqual(
    fees.sort((a, b) => a - b),
    [0, 500],
  )
  assert.equal(await run(), 'paid')
  assert.equal(await run(), 'paid')
  assert.deepEqual(
    f.requests.map((r) => r[0].id),
    [first.id, first.id, second.id, second.id],
  )
  for (const id of [first.id, second.id]) assert.equal(await f.counter(id), 3)
  const proofs = await readAvailableWalletProofs(MINT_URL, {
    kind: 'sats',
    baseAsset: 'sat',
    unit: 'msat',
  })
  assert.equal(proofs.length, 3)
  assert.deepEqual(
    proofs.map((p) => p.proof.secret).sort(),
    [4, 2, 1]
      .map((amount, i) =>
        new TextDecoder().decode(
          OutputData.createSingleDeterministicData(amount, f.input.seed, i, first.id).secret,
        ),
      )
      .sort(),
  )
  assert.equal((await readActivityRows(f.directory)).length, 1)
})

test('a payment of the same seed that shares counters with the plan ends it, and a seed recovery finds the ecash', async (t) => {
  const f = await shareFixture(t, 'pending')
  const store = createNativeFunderShareStore(f.session, f.fence)
  const run = () => cashOutFunderShare({ ...f.input, amountMsat: 7, store })
  assert.equal(await run(), 'pending')
  // The other client is one counter ahead.
  const other = [4, 2, 1].map((amount, i) => {
    const data = OutputData.createSingleDeterministicData(amount, f.input.seed, 1 + i, first.id)
    return { amount, id: first.id, B_: data.blindedMessage.B_, secret: data.secret }
  })
  assert.equal(other[0].B_, f.requests[0][1].B_)
  f.commit(other.map(({ secret, ...output }) => output))
  assert.equal(await run(), 'paid-elsewhere')
  assert.equal(await run(), 'paid-elsewhere')
  assert.equal(f.sent.length, 2)
  assert.equal((await f.counts()).proofs, 0)
  assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [])

  const mintAnswer = (path: string, body) => {
    if (path === '/v1/info') return { nuts: {} }
    if (path === '/v1/keysets')
      return { keysets: [{ id: first.id, unit: 'msat', active: true, input_fee_ppk: 0 }] }
    if (path.startsWith('/v1/keys'))
      return { keysets: [{ id: first.id, unit: 'msat', keys: first.keys }] }
    if (path === '/v1/checkstate')
      return { states: body.Ys.map((Y) => ({ Y, state: 'UNSPENT', witness: null })) }
    assert.equal(path, '/v1/restore')
    const found = body.outputs.flatMap((output) => {
      const paidOutput = other.find((o) => o.B_ === output.B_)
      if (!paidOutput) return []
      const { B_, ...signature } = sign(paidOutput)
      return [{ output, signature }]
    })
    return { outputs: found.map((o) => o.output), signatures: found.map((o) => o.signature) }
  }
  t.mock.method(globalThis, 'fetch', async (url, init) =>
    Response.json(mintAnswer(new URL(String(url)).pathname, init?.body && JSON.parse(init.body))),
  )
  const seedDirectory = await mkdtemp(join(tmpdir(), 'bitcaster-share-seed-'))
  t.after(() => rm(seedDirectory, { recursive: true, force: true }))
  const walletSeedHexFile = join(seedDirectory, 'seed.hex')
  await writeFile(walletSeedHexFile, WALLET_SEED_HEX + '\n', { mode: 0o600 })
  await runOfflineDaemonSeedRecovery({
    recoveryId: 'share-recovery',
    mintUrl: MINT_URL,
    unit: 'msat',
    walletSeedHexFile,
    disclosureAcknowledged: true,
  })
  const proofs = await readAvailableWalletProofs(MINT_URL, {
    kind: 'sats',
    baseAsset: 'sat',
    unit: 'msat',
  })
  assert.deepEqual(
    proofs.map(({ proof }) => proof.secret).sort(),
    other.map(({ secret }) => new TextDecoder().decode(secret)).sort(),
  )
  assert.ok((await f.counter()) >= 4)
})

const openAllocation = (page = 1, amountMsat = 1024) => ({
  conditionId,
  state: 'returning',
  page,
  amountMsat,
  paidMsat: 1_000_000,
})
const statement = {
  conditionId,
  state: 'returned',
  paidMsat: 1_000_000,
  creditedMsat: 999_999,
  returnedMsat: 1024,
  keptMsat: 2,
  completedAt: '2026-12-28T10:00:00Z',
}
type PageRequest = FunderSharePaymentRequest & { page: number }
const conflict = (code: string, allocation?: unknown) =>
  Response.json({ code: 'allocation-' + code, allocation }, { status: 409 })
const uncertain = () => new Response(null, { status: 202 })
const lost = () => {
  throw new EngineFetchError('response lost')
}
const ok = (result: unknown) => ({ ok: true, result })
const paidPage = (page = 1, amountMsat = 1024) => ok({ state: 'paid', page, amountMsat })
const waiting = (page = 1) => ok({ state: 'pending', page })
async function pagesFixture(t: test.TestContext, denominations = 11, ...ordinary: string[]) {
  const f = await shareFixture(t, ...ordinary)
  let active = 0
  const keys = [first, second].map(({ root, input_fee_ppk, unit }) => {
    const keys = mintDenominationKeys(
      root,
      Array.from({ length: denominations }, (_, i) => String(2 ** i)),
    )
    return {
      keys,
      root,
      input_fee_ppk,
      unit,
      id: deriveKeysetId(keys, { unit, versionByte: 1, input_fee_ppk }),
    }
  })
  const requests: PageRequest[] = []
  const reads: string[] = []
  const actions: ((req: PageRequest) => Response | Promise<Response>)[] = []
  let mintCalls = 0
  const mint = {
    mintUrl: MINT_URL,
    getKeySets: async () => ({ keysets: keys.map((k, i) => ({ ...k, active: active === i })) }),
    getKeys: async (id: string) => ({ keysets: keys.filter((k) => k.id === id) }),
  }
  const receipt = ({ page, outputs }: PageRequest) => ({
    conditionId,
    page,
    amountMsat: outputs.reduce((n, o) => n + o.amount, 0),
    outputs: outputs
      .map(({ id, B_, amount }) => {
        const key = mintDenominationPrivateKey(keys.find((k) => k.id === id)!.root, String(amount))
        const point = pointFromHex(B_)
        const { e, s } = createDLEQProof(point, key)
        return {
          id,
          amount,
          B_,
          C_: createBlindSignature(point, key, id).C_.toHex(true),
          dleq: { e: bytesToHex(e), s: bytesToHex(s) },
        }
      })
      .reverse(),
  })
  const script = { get: () => Response.json(openAllocation()) }
  const engine = new BitcasterEngineClient({
    baseUrl: 'https://engine.example',
    authorization: () => 'Nostr test',
    async fetchImpl(url, init) {
      const path = new URL(String(url)).pathname
      const base = '/api/v1/markets/' + conditionId + '/allocation'
      if (path === base) {
        reads.push(path)
        return script.get()
      }
      assert.equal(path, base + '/return')
      const request = JSON.parse(String(init?.body))
      assert.deepEqual(Object.keys(request).sort(), ['outputs', 'page'])
      requests.push(request)
      const action = actions.shift()
      return action ? action(request) : Response.json(receipt(request))
    },
  })
  const deps = {
    ...f.deps,
    createEngineClient: () => engine,
    createCashuMint: (url: string) => {
      mintCalls++
      assert.equal(url, MINT_URL)
      return mint as Mint
    },
  }
  const read = () => dispatch({ method: 'numeric.market', params: { conditionId } }, deps)
  const collect = (page = 1) =>
    dispatch({ method: 'numeric.collect', params: { conditionId, page } }, deps)
  const balance = async () =>
    (await dispatch({ method: 'wallet.balance' }, deps)).result.spendableMsat
  return {
    ...f,
    keys,
    actions,
    reads,
    requests,
    receipt,
    script,
    read,
    collect,
    balance,
    numericDeps: deps,
    mintCalls: () => mintCalls,
    rotate: () => (active = 1),
    restart: async () => {
      await f.restart()
      deps.getCustodyFence = f.deps.getCustodyFence
    },
  }
}

test('numeric read bypasses catalogue and mint and distinguishes absence from failure', async (t) => {
  const f = await pagesFixture(t)
  const expected = (allocation: unknown, payment: unknown = null) =>
    ok({ allocation, payment, openPage: null, unknownPages: [] })
  assert.deepEqual(await f.read(), expected(openAllocation()))
  f.script.get = () => new Response(null, { status: 404 })
  assert.deepEqual(await f.read(), expected({ state: 'unregistered' }))
  for (const get of [lost, () => new Response(null, { status: 503 }), () => Response.json({})]) {
    f.script.get = get
    const read = await f.read()
    assert.equal(read.ok, false)
    assert.ok(read.code)
  }
  const payment = {
    transferId: '11111111-1111-1111-1111-111111111111',
    deliveryState: 'delivery-pending',
    createdAtMs: 25,
    amountMsat: 6000,
  }
  f.numericDeps.marketFundingOps = {
    head: async (input) => {
      assert.equal(input.divisibility, 1_000_000)
      assert.equal(input.conditionId, conditionId)
      assert.equal(input.accountSubject, f.input.accountSubject)
      return { ...payment, revision: 2, token: 'private' }
    },
  }
  f.script.get = () => Response.json(statement)
  assert.deepEqual(await f.read(), expected(statement, payment))
  assert.equal(f.mintCalls(), 0)
  assert.equal((await f.counts()).operations, 0)
})

test('numeric replay after loss before and after payment keeps exact request through statement', async (t) => {
  const f = await pagesFixture(t)
  let saved
  f.actions.push(
    lost,
    (req) => {
      saved = f.receipt(req)
      return lost()
    },
    () => conflict('wrong-page', statement),
    () => Response.json(saved),
  )
  assert.deepEqual(await f.collect(), waiting())
  await f.restart()
  const { openPage } = (await f.read()).result
  assert.equal(openPage.page, 1)
  assert.ok(openPage.createdAtMs > 0)
  assert.deepEqual((await dispatch(list, f.deps)).result.unfinished, [])
  assert.deepEqual((await dispatch({ method: 'wallet.operations', params: {} }, f.deps)).result, [])
  assert.equal((await f.counts()).active, 0)
  assert.equal(await f.balance(), 0)
  const stored = await f.session.read((db) =>
    db
      .prepare(
        'SELECT request_path,body FROM custody_operations JOIN custody_artifacts ON request_artifact_id=artifact_id',
      )
      .get(),
  )
  assert.equal(stored.request_path, '/api/v1/markets/' + conditionId + '/allocation/return')
  assert.deepEqual(JSON.parse(new TextDecoder().decode(stored.body)), f.requests[0])
  f.script.get = () => Response.json(statement)
  assert.deepEqual(await f.collect(), waiting())
  await f.restart()
  f.rotate()
  assert.deepEqual(await f.collect(), paidPage())
  await f.restart()
  assert.deepEqual(await f.collect(), paidPage())
  assert.equal(f.reads.length, 2)
  assert.deepEqual(f.requests, Array(4).fill(f.requests[0]))
  assert.equal(await f.balance(), 1024)
  assert.equal((await readActivityRows(f.directory)).length, 1)
  assert.equal((await f.read()).result.openPage, null)
  selectMint('https://other.example')
  assert.equal(await f.balance(), 0)
})

for (const count of [1, 2])
  test('numeric pays once with ' + count + ' outputs', async (t) => {
    const f = await pagesFixture(t)
    const amount = 1024 * count
    f.script.get = () => Response.json(openAllocation(1, amount))
    assert.deepEqual(
      await Promise.all([f.collect(), f.collect()]),
      Array(2).fill(paidPage(1, amount)),
    )
    assert.equal(f.requests.length, 1)
    assert.equal(f.requests[0].outputs.length, count)
    assert.equal((await f.counts()).proofs, count)
    assert.equal(await f.balance(), amount)
  })

test('numeric statement and late payment use no wallet operation', async (t) => {
  const f = await pagesFixture(t)
  const receiving = { conditionId, state: 'receiving', paidMsat: 1024 }
  const none = { conditionId, state: 'none' }
  const show = (allocation: unknown) => ok({ state: 'allocation', allocation })
  f.script.get = () => Response.json(receiving)
  assert.deepEqual(await f.collect(2), show(receiving))
  f.actions.push(
    () => Response.json(receiving, { status: 202 }),
    () => Response.json(openAllocation()),
    () => conflict('wrong-page', statement),
    () => {
      f.script.get = () => Response.json(none)
      return conflict('none')
    },
  )
  assert.deepEqual(await f.collect(), show(receiving))
  assert.deepEqual(await f.collect(), show(openAllocation()))
  assert.deepEqual(await f.collect(), show(statement))
  assert.deepEqual(await f.collect(), show(none))
  assert.deepEqual(await f.collect(), show(none))
  f.script.get = () => Response.json(openAllocation(3, 0))
  f.actions.push(() => Response.json(statement))
  assert.deepEqual(await f.collect(2), show(openAllocation(3, 0)))
  assert.deepEqual(await f.collect(3), show(statement))
  assert.deepEqual(f.requests, [
    ...Array(4).fill({ page: 1, outputs: [] }),
    { page: 3, outputs: [] },
  ])
  assert.equal(f.mintCalls(), 0)
  assert.equal((await f.counts()).operations, 0)
})

for (const [start, end] of [
  [1024, 2048],
  [2048, 1024],
])
  for (const winner of [0, 1]) {
    test('numeric release ' + start + ' to ' + end + ' winner ' + winner, async (t) => {
      const f = await pagesFixture(t)
      f.script.get = () => Response.json(openAllocation(1, start))
      f.actions.push(
        lost,
        () => {
          f.script.get = () => Response.json(openAllocation(1, end))
          return conflict('new-outputs-required')
        },
        () => conflict('new-outputs-required'),
        () => Response.json(f.receipt(f.requests[winner * 2])),
      )
      assert.deepEqual(await f.collect(), waiting())
      await f.restart()
      f.rotate()
      assert.deepEqual(await f.collect(), waiting())
      assert.equal(f.requests.length, 3)
      assert.deepEqual(f.requests[0], f.requests[1])
      assert.equal(f.requests[2].outputs.length, end / 1024)
      assert.equal(f.requests[2].outputs[0].id, f.keys[1].id)
      assert.equal((await f.counts()).operations, 2)
      await f.restart()
      const amount = winner ? end : start
      assert.deepEqual(await f.collect(), paidPage(1, amount))
      assert.deepEqual(f.requests[3], f.requests[2])
      await f.restart()
      assert.deepEqual(await f.collect(), paidPage(1, amount))
      assert.equal(await f.balance(), amount)
      assert.deepEqual(
        (await readActivityRows(f.directory)).map((r) => r.item.amountSubunits),
        [amount],
      )
      assert.deepEqual((await f.read()).result.unknownPages, [])
    })
  }

function foreign({ page, outputs }: PageRequest) {
  return {
    page,
    outputs: outputs.map(({ amount, id }, i) => ({
      id,
      amount,
      B_: OutputData.createSingleData(amount, id, 'other-' + page + '-' + i, 8n).blindedMessage.B_,
    })),
  }
}
test('numeric invalid receipts keep the plan and valid foreign signatures give no credit', async (t) => {
  const f = await pagesFixture(t)
  f.script.get = () => Response.json(openAllocation(1, 2048))
  const corrupt = (receipt: ReturnType<typeof f.receipt>) => {
    receipt.outputs[1].dleq.e = '0'.repeat(64)
    return receipt
  }
  for (const transform of [
    (req) => corrupt(f.receipt(req)),
    (req) => corrupt(f.receipt(foreign(req))),
    (req) => ({ ...f.receipt(req), page: 2 }),
    (req) => ({ ...f.receipt(req), conditionId: 'b'.repeat(64) }),
    (req) => ({ ...f.receipt(req), amountMsat: 2049 }),
    (req) => {
      const r = f.receipt(req)
      r.outputs[1] = r.outputs[0]
      return r
    },
  ]) {
    f.actions.push((req) => Response.json(transform(req)))
    assert.equal((await f.collect()).ok, false)
    assert.equal((await f.counts()).proofs, 0)
  }
  assert.deepEqual(f.requests, Array(6).fill(f.requests[0]))
  f.actions.push((req) => Response.json(f.receipt(foreign(req))))
  const expected = ok({ state: 'paid-elsewhere', page: 1 })
  assert.deepEqual(await f.collect(), expected)
  await f.restart()
  assert.deepEqual(await f.collect(), expected)
  assert.equal(f.requests.length, 7)
  const row = (await f.read()).result
  assert.deepEqual(row.unknownPages, [1])
  assert.equal(row.openPage, null)
  assert.equal(await f.balance(), 0)
  assert.equal((await readActivityRows(f.directory)).length, 0)
})

test('numeric conflicts and uncertain answers never replace an unreleased plan', async (t) => {
  const f = await pagesFixture(t)
  for (const reply of [
    uncertain,
    () => conflict('not-final'),
    () => conflict('none'),
    () => new Response(null, { status: 429 }),
    () => new Response(null, { status: 503 }),
  ]) {
    f.actions.push(reply)
    assert.deepEqual(await f.collect(), waiting())
  }
  f.actions.push(() => new Response(null, { status: 403 }))
  assert.equal((await f.collect()).ok, false)
  assert.deepEqual(await f.collect(), paidPage())
  assert.deepEqual(f.requests, Array(7).fill(f.requests[0]))
  assert.equal(f.reads.length, 1)
  assert.equal(await f.counter(f.keys[0].id), 1)
})

test('numeric rejects foreign authority and caller amounts before dispatch', async (t) => {
  const f = await pagesFixture(t)
  for (const params of [
    { conditionId, page: 1, amountMsat: 1024 },
    { conditionId, page: 0 },
    { conditionId, page: 1.5 },
    { conditionId, page: 2 ** 31 },
    { conditionId: 'a', page: 1 },
  ])
    assert.equal((await dispatch({ method: 'numeric.collect', params }, f.numericDeps)).ok, false)
  assert.equal(f.reads.length, 0)
  f.actions.push(uncertain)
  assert.deepEqual(await f.collect(), waiting())
  const before = await f.counts()
  const secrets = await import('../src/secrets.ts')
  const original = await secrets.readSecrets()
  let identity = original
  t.mock.module(new URL('../src/secrets.ts', import.meta.url).href, {
    namedExports: { ...secrets, readSecrets: async () => identity },
  })
  const { dispatch: changed } = await import('../src/server.ts?changedIdentity')
  const snapshot = await records(f)
  for (const patch of [{ nostrPublicKeyHex: 'b'.repeat(64) }, { walletSeedHex: '09'.repeat(64) }]) {
    identity = { ...original, ...patch }
    for (const cmd of [
      { method: 'numeric.collect', params: { conditionId, page: 1 } },
      { method: 'numeric.market', params: { conditionId } },
    ]) {
      assert.equal((await changed(cmd, f.numericDeps)).code, 'allocation-unavailable')
    }
    assert.deepEqual(await records(f), snapshot)
    assert.equal(f.reads.length, 1)
    assert.equal(f.requests.length, 1)
  }
  selectMint('https://other.example')
  assert.equal((await f.collect()).ok, false)
  assert.deepEqual(await f.counts(), before)
  assert.equal(f.reads.length, 1)
  assert.equal(f.requests.length, 1)
  selectMint(MINT_URL)
  assert.deepEqual(await f.collect(), paidPage())
})

for (const seed of [37, 229])
  test('numeric seeded ledger ' + seed, async (t) => {
    const f = await pagesFixture(t)
    let random = seed
    const pick = (n: number) => {
      random = (Math.imul(random, 1664525) + 1013904223) >>> 0
      return (random >>> 8) % n
    }
    const ledger = new Map<number, { amount: number; foreign: boolean }>()
    const points = new Set<string>()
    for (let page = 1; page <= 6; page++) {
      await f.restart()
      let amount = 1024 * (pick(3) + 1)
      f.script.get = () => Response.json(openAllocation(page, amount))
      const plans: PageRequest[] = []
      const plan = (req: PageRequest) => {
        assert.equal(req.page, page)
        assert.equal(
          req.outputs.reduce((n, o) => n + o.amount, 0),
          amount,
        )
        for (const o of req.outputs) {
          assert.ok(!points.has(o.B_))
          points.add(o.B_)
        }
        plans.push(req)
      }
      f.actions.push((req) => {
        plan(req)
        return lost()
      })
      assert.deepEqual(await f.collect(page), waiting(page))
      for (let i = pick(3); i > 0; i--) {
        if (pick(2)) await f.restart()
        f.actions.push(
          (req) => {
            assert.deepEqual(req, plans.at(-1))
            amount = 1024 * (pick(3) + 1)
            return conflict('new-outputs-required')
          },
          (req) => {
            plan(req)
            return uncertain()
          },
        )
        assert.deepEqual(await f.collect(page), waiting(page))
      }
      const other = pick(3) === 0
      const winner = plans[pick(plans.length)]
      const payment = f.receipt(other ? foreign(winner) : winner)
      ledger.set(page, { amount: winner.outputs.reduce((n, o) => n + o.amount, 0), foreign: other })
      f.script.get = () => Response.json(page === 6 ? statement : openAllocation(page + 1))
      if (pick(2)) {
        f.actions.push(lost)
        assert.deepEqual(await f.collect(page), waiting(page))
        await f.restart()
      }
      f.actions.push(() => Response.json(payment))
      const expected = other
        ? ok({ state: 'paid-elsewhere', page })
        : paidPage(page, ledger.get(page)!.amount)
      assert.deepEqual(await f.collect(page), expected)
      assert.deepEqual(await f.collect(page), expected)
      const owned = [...ledger.values()].filter((p) => !p.foreign)
      assert.equal(
        await f.balance(),
        owned.reduce((n, p) => n + p.amount, 0),
      )
      const row = (await f.read()).result
      assert.equal(row.openPage, null)
      assert.deepEqual(
        row.unknownPages,
        [...ledger.keys()].filter((n) => ledger.get(n)!.foreign),
      )
      assert.deepEqual(
        (await readActivityRows(f.directory)).map((r) => r.item.amountSubunits).sort(),
        owned.map((p) => p.amount).sort(),
      )
    }
  })

test('numeric restart after interrupted admission credits only the stored plan', async (t) => {
  const f = await pagesFixture(t)
  const run = StatementSync.prototype.run
  let stopped = false
  const interrupt = t.mock.method(StatementSync.prototype, 'run', function (...args) {
    const result = run.apply(this, args)
    if (this.sourceSQL.includes('INSERT INTO custody_proofs')) {
      stopped = true
      throw new Error('stop after proof write')
    }
    return result
  })
  f.actions.push(async (req) => {
    assert.equal((await f.counts()).operations, 1)
    assert.equal(await f.counter(f.keys[0].id), 1)
    return Response.json(f.receipt(req))
  })
  assert.equal((await f.collect()).ok, false)
  interrupt.mock.restore()
  assert.equal(stopped, true)
  assert.equal(await f.balance(), 0)
  assert.equal((await readActivityRows(f.directory)).length, 0)
  await f.restart()
  f.script.get = () => Response.json(statement)
  f.actions.push(() => Response.json(f.receipt(f.requests[0])))
  assert.deepEqual(await f.collect(), paidPage())
  assert.deepEqual(f.requests[1], f.requests[0])
  assert.equal(await f.balance(), 1024)
})

test('numeric and ordinary shares of the same condition have separate plans', async (t) => {
  const f = await pagesFixture(t)
  f.actions.push(uncertain)
  assert.deepEqual(await f.collect(), waiting())
  assert.deepEqual(await f.run(), paid)
  assert.deepEqual(await f.collect(), paidPage())
  assert.equal(await f.balance(), 1025)
  assert.equal((await f.counts()).operations, 2)
  assert.equal((await readActivityRows(f.directory)).length, 2)
})

async function records(f: Awaited<ReturnType<typeof pagesFixture>>) {
  return f.session.read((db) =>
    Object.fromEntries(
      [
        'target_keyset_counters',
        'custody_keyset_counters',
        'custody_operations',
        'custody_artifacts',
        'daemon_activity_feed',
        'daemon_market_funding_heads',
        'custody_proofs',
        'target_wallet_proofs',
      ].map((table) => [table, db.prepare('SELECT * FROM ' + table).all()]),
    ),
  )
}

test('numeric first plan checks the mint once before committing', async (t) => {
  const f = await pagesFixture(t)
  selectMint('https://other.example')
  const before = await records(f)
  assert.equal((await f.collect()).code, 'market-not-found')
  assert.deepEqual(await records(f), before)
  assert.equal(f.requests.length, 0)
  assert.equal(f.mintCalls(), 0)
  selectMint(MINT_URL)
  f.actions.push(uncertain)
  assert.deepEqual(await f.collect(), waiting())
  let lookups = 0
  f.numericDeps.fetchConsolidationCondition = async () => {
    lookups++
    return new Response(null, { status: 404 })
  }
  assert.deepEqual(await f.collect(), paidPage())
  f.script.get = () => Response.json(openAllocation(2, 0))
  f.actions.push(() => Response.json(statement))
  assert.deepEqual(await f.collect(2), ok({ state: 'allocation', allocation: statement }))
  assert.equal(lookups, 0)
})

test('numeric record fits the treasury range at 32 denominations', async (t) => {
  const f = await pagesFixture(t, 32)
  const amount = 1_999_999_999
  f.script.get = () => Response.json(openAllocation(1, amount))
  const bytes = () =>
    f.session.read((db) => {
      const id = db.prepare('SELECT operation_id FROM custody_operations').get().operation_id
      const record = new DurableCustodySqliteStore(db).getOperation(id)
      return encodeBoundedDurableArtifact(record, 65536).byteLength
    })
  f.actions.push(uncertain)
  assert.deepEqual(await f.collect(), waiting())
  const initial = await bytes()
  const outputs = f.requests[0].outputs.length
  assert.equal(outputs, amount.toString(2).split('1').length - 1)
  assert.deepEqual(await f.collect(), paidPage(1, amount))
  assert.equal(await f.balance(), amount)
  const completed = await bytes()
  t.diagnostic(JSON.stringify({ outputs, initial, completed }))
  assert.ok(initial > 0 && completed > initial && completed <= 65536)
})

test('numeric oversized record refuses before any durable change', async (t) => {
  const f = await pagesFixture(t)
  f.script.get = () => Response.json(openAllocation(1, 256 * 1024))
  const before = await records(f)
  assert.equal((await f.collect()).code, 'wallet-operation-too-large')
  assert.deepEqual(await records(f), before)
  assert.equal(f.requests.length, 0)
})

for (const elsewhere of [false, true])
  test('numeric unsent stale plan and stop after each commit, foreign=' + elsewhere, async (t) => {
    const f = await pagesFixture(t)
    const exec = DatabaseSync.prototype.exec
    let stops = 0
    const stop = t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
      const result = exec.call(this, sql)
      if (sql === 'COMMIT') {
        const rows = this.prepare('SELECT operation_state FROM custody_operations').all()
        const stage =
          rows.length === 2 &&
          rows.every((r) => ['aborted', 'reconciled'].includes(r.operation_state))
            ? 3
            : rows.length
        if (stage === stops + 1) {
          stops++
          throw new Error('stop after commit')
        }
      }
      return result
    })
    f.script.get = () => Response.json(openAllocation(1, 2048))
    assert.equal((await f.collect()).ok, false)
    assert.equal(stops, 1)
    assert.equal(f.requests.length, 0)
    assert.equal(await f.counter(f.keys[0].id), 2)
    await f.restart()
    f.script.get = () => Response.json(openAllocation())
    f.actions.push(() => conflict('new-outputs-required'))
    assert.equal((await f.collect()).ok, false)
    assert.equal(stops, 2)
    assert.equal(f.requests.length, 1)
    assert.equal(f.requests[0].outputs.length, 2)
    assert.equal(await f.counter(f.keys[0].id), 3)
    await f.restart()
    f.actions.push((req) => Response.json(f.receipt(elsewhere ? foreign(req) : req)))
    assert.equal((await f.collect()).ok, false)
    assert.equal(stops, 3)
    stop.mock.restore()
    assert.equal(f.requests[1].outputs.length, 1)
    await f.restart()
    const closed = await records(f)
    assert.deepEqual(closed.custody_operations.map((r) => r.operation_state).sort(), [
      'aborted',
      elsewhere ? 'aborted' : 'reconciled',
    ])
    assert.deepEqual(
      await f.collect(),
      elsewhere ? ok({ state: 'paid-elsewhere', page: 1 }) : paidPage(),
    )
    assert.equal(f.requests.length, 2)
    assert.equal(await f.balance(), elsewhere ? 0 : 1024)
    assert.equal(closed.daemon_activity_feed.length, elsewhere ? 0 : 1)
    assert.deepEqual((await f.read()).result.unknownPages, elsewhere ? [1] : [])
    assert.deepEqual(await records(f), closed)
  })

test('ordinary share from before numeric pages keeps request, fingerprint and group', async (t) => {
  const f = await shareFixture(t)
  const old = {
    scope: {
      walletId: '7219ed497ad2018e2c24871d3e853bdf0ca2e8a3cef4049d6e1be90d776abf3e',
      mintUrl: 'https://mint.example',
      accountSubject: '466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27',
      conditionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    },
    plan: {
      schemaVersion: 1,
      kind: 'funder-share',
      unit: 'msat',
      mintUrl: 'https://mint.example',
      preview: {
        walletId: '7219ed497ad2018e2c24871d3e853bdf0ca2e8a3cef4049d6e1be90d776abf3e',
        conditionId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        accountSubject: '466d7fcae563e5cb09a0d1870bb580344804617879a14949cf22285f1bae3f27',
        amountMsat: 1,
        plan: {
          schemaVersion: 1,
          keysetId: '01c621a5503c17ec5dd695c3c55e0736f9038b5cdbbafcfd6068432d2119df55a4',
          counterStart: 0,
          counterCount: 1,
          outputs: [
            {
              blindedMessage: {
                amount: '1',
                id: '01c621a5503c17ec5dd695c3c55e0736f9038b5cdbbafcfd6068432d2119df55a4',
                B_: '022386dd7572ef808cd1bd89fec62041581f6548e81477965bdbdd2c7ae3f7877d',
              },
              blindingFactor:
                '102366924053831526161799163650862768326563994435069963702313434982673913674404',
              secret:
                '31383465623465363936636636393436363466636230633336653635653064363761636235353237303135666365303532626236396666633234643033396561',
            },
          ],
        },
      },
      operationId: 'funder-share:c8439b889670b90142eaf3a59b7664e30eecd118f2b73b0bb86b1994251f9a8f',
    },
    change: {
      keysetId: '01c621a5503c17ec5dd695c3c55e0736f9038b5cdbbafcfd6068432d2119df55a4',
      expectedNextCounter: null,
      nextCounter: 1,
    },
    request: {
      outputs: [
        {
          amount: 1,
          id: '01c621a5503c17ec5dd695c3c55e0736f9038b5cdbbafcfd6068432d2119df55a4',
          B_: '022386dd7572ef808cd1bd89fec62041581f6548e81477965bdbdd2c7ae3f7877d',
        },
      ],
    },
    reservation_id:
      'funder-share:81d4bb482df02aa4547f5d190782199a48d0e6c5f751d28af71ea1fea1a92739:0000000000000000',
    request_fingerprint: 'b03c8d4cb7202994991254caae4b8097f8af51917be74df9fecc360ed332c0b9',
    request_path:
      '/api/v1/markets/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/funder-share/payment',
  }
  const store = createNativeFunderShareStore(f.session, f.fence)
  await store.append(old.scope, null, old.plan, old.change, first)
  const row = await f.session.read((db) =>
    db
      .prepare('SELECT reservation_id,request_fingerprint,request_path FROM custody_operations')
      .get(),
  )
  for (const key of Object.keys(row)) assert.equal(row[key], old[key])
  assert.deepEqual((await store.load(old.scope)).plans, [old.plan])
  await f.restart()
  assert.deepEqual(await f.run(), paid)
  assert.deepEqual(f.requests, [old.request.outputs])
  await assertOneCredit(f, 0)
})

// Starting the daemon freezes its config for this process. Run mint selection tests first.
test('actual startup and both hub reconnects leave a pending share and numeric page alone', async (t) => {
  const f = await pagesFixture(t, 11, 'pending')
  assert.deepEqual(await f.run(), pending)
  f.actions.push(uncertain)
  assert.deepEqual(await f.collect(), waiting())
  assert.equal((await f.counts()).active, 0)
  updateNativeConfig((config) => ({
    ...config,
    daemon: {
      ...config.daemon,
      recoveryIndexRealm: 'disabled',
      autoRetireResolvedConditionInventory: false,
      nostrRelays: [],
    },
    cli: { trustedEngineUrls: [config.daemon.engineUrl] },
  }))
  const reconnects: Array<() => void | Promise<void>> = []
  class Hub {
    constructor(options) {
      reconnects.push(options.onReconnected)
    }
    async start() {}
    async stop() {}
    async setManagedMarkets() {}
  }
  for (const [file, name] of [
    ['marketHubConnection', 'SignalRMarketHubConnection'],
    ['orderHubConnection', 'SignalROrderLifecycleConnection'],
  ])
    t.mock.module(new URL('../src/' + file + '.ts', import.meta.url).href, {
      namedExports: { [name]: Hub },
    })
  let server: DaemonServerOptions
  t.mock.module(new URL('../src/server.ts', import.meta.url).href, {
    namedExports: {
      async startDaemonServer(options) {
        server = options
        return {
          close(done) {
            done()
          },
        }
      },
    },
  })
  const fetch = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('unexpected network')
  })
  const exit = Promise.withResolvers<number>()
  t.mock.method(process, 'exit', exit.resolve)
  const once = process.once
  let shutdown
  t.mock.method(process, 'once', function (event, listener) {
    if (event === 'SIGTERM') shutdown = listener
    else if (event !== 'SIGINT') return once.call(this, event, listener)
    return this
  })
  const { runDaemonRuntime } = await import('../src/daemonRuntime.ts')
  await runDaemonRuntime()
  try {
    assert.equal(server.isCustodyReady(), true)
    assert.equal(reconnects.length, 2)
    for (const reconnect of reconnects) await reconnect()
    assert.equal(await hasUnfinishedDaemonAccountWork(), false)
    const deps = { ...f.deps, getCustodyFence: server.getCustodyFence }
    assert.deepEqual(
      (await dispatch(list, { ...deps, isCustodyReady: server.isCustodyReady })).result.unfinished,
      [unfinished],
    )
    assert.equal(f.requests.length, 1)
  } finally {
    shutdown()
    assert.equal(await exit.promise, 0)
  }
  assert.equal(fetch.mock.callCount(), 0)
})

/** One daemon with its own profile. Two calls have the same lease, and a restart takes it over. */
async function sequenceWallet(
  t: test.TestContext,
  world: ShareWorld,
  root: string,
  fence: CustodyScopeFence,
) {
  const directory = await mkdtemp(join(root, 'copy-'))
  await cp(join(root, 'profile'), directory, { recursive: true })
  let processes = 0
  // The session keeps nothing, and it opens the database again for each transaction.
  const session = createDaemonStateSqliteSession(directory)
  const epoch = () =>
    session.read((db) => db.prepare('SELECT fencing_epoch FROM custody_scope_state').get())
  /** The store, with a boundary at each transaction. None works after another process has the lease. */
  function storeWith(held: CustodyScopeFence) {
    const parts = {
      load: 'load',
      readCounter: 'counter',
      append: 'append',
      close: 'close',
    } as const
    const methods = Object.entries(parts).map(([method, step]) => {
      const run = (action) =>
        boundary(step, async () => {
          const isLost = (await epoch()).fencing_epoch !== held.fencingEpoch
          const result = await action()
          assert.ok(!isLost, 'the store works without its lease')
          return result
        })
      const storage = {
        read: (action) => run(() => session.read(action)),
        transaction: (...args) => run(() => session.transaction(...args)),
      }
      return [method, createNativeFunderShareStore(storage, held)[method]]
    })
    return Object.fromEntries(methods)
  }
  async function restart() {
    t.mock.timers.tick(CUSTODY_SCOPE_LEASE_DURATION_MS)
    const incarnationId = `funder-share-process-${++processes}`
    const { scopeId } = fence
    fence = await claimCustodyScopeLease(session, {
      scopeId,
      incarnationId,
      observedAtMs: Date.now(),
    })
  }
  await restart()
  return {
    restart,
    async read() {
      const db = new DatabaseSync(join(directory, DAEMON_PROFILE_DATABASE), { readOnly: true })
      try {
        const rows = (sql: string) => db.prepare(sql).all()
        const countersOf = (table: string) =>
          Object.fromEntries(
            rows('SELECT * FROM ' + table).map((r) => [r.keyset_id, r.next_counter]),
          )
        const counters = countersOf('custody_keyset_counters')
        assert.deepEqual(countersOf('target_keyset_counters'), counters, 'the counters differ')
        const states = { 'dispatch-intent': 'open', reconciled: 'paid', aborted: 'ended' }
        const plans = rows(
          `SELECT o.*, CAST(a.body AS TEXT) AS body FROM custody_operations o JOIN custody_artifacts a
           ON a.artifact_id = 'artifact:' || o.operation_id || ':private'
           WHERE o.retained_operation_key GLOB 'funder-share:*' ORDER BY o.reservation_id`,
        ).map((row) =>
          storedPlan(JSON.parse(row.body).operation.metadata, states[row.operation_state], row),
        )
        const bodies = (table: string) =>
          rows('SELECT *, CAST(proof_body AS TEXT) AS body FROM ' + table).map((row) => {
            const { secret, amount, id, C } = JSON.parse(row.body)
            assert.deepEqual([row.keyset_id, row.amount], [id, Number(amount)])
            return { secret, amount: Number(amount), id, C, row }
          })
        const columns = rows(
          'SELECT secret, amount, keyset_id AS id, signature AS C FROM target_wallet_proofs',
        ).map((row) => ({ ...row, row: null }))
        const proofs = [bodies('custody_proofs'), bodies('target_wallet_proofs'), columns]
        return { plans, counters, proofs }
      } finally {
        db.close()
      }
    },
    async cashOut(share: Share) {
      return cashOutFunderShare({
        ...share,
        seed: Buffer.from(WALLET_SEED_HEX, 'hex'),
        mintUrl: MINT_URL,
        mint: new Mint(MINT_URL),
        store: storeWith(fence),
        engine: new BitcasterEngineClient({
          baseUrl: 'https://engine.example',
          authorization: () => 'Nostr test',
          fetchImpl: world.fetch,
        }),
      })
    },
    /** An offline recovery takes the lease over. A cash-out that still runs has it no more. */
    async recover() {
      t.mock.timers.tick(CUSTODY_SCOPE_LEASE_DURATION_MS)
      process.env.BITCASTER_DAEMON_HOME = directory
      try {
        const { scannedRanges } = await runOfflineDaemonSeedRecovery({
          recoveryId: `share-recovery-${++processes}`,
          mintUrl: MINT_URL,
          unit: 'msat',
          walletSeedHexFile: join(root, 'seed.hex'),
          disclosureAcknowledged: true,
          scanPolicy: createSeedRecoveryScanPolicy({ gapLimit: 30 }),
        })
        return scannedRanges.map(({ keysetId }) => keysetId)
      } catch (error) {
        if (!/custody-operation-nonterminal/.test(String(error))) throw error
        return []
      } finally {
        await restart()
      }
    },
  }
}

test('random sequences keep the rules of the store', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let world: ShareWorld
  t.mock.method(globalThis, 'fetch', (...args: Parameters<typeof fetch>) => world.fetch(...args))
  const { BITCASTER_DAEMON_HOME } = process.env
  const root = await mkdtemp(join(tmpdir(), 'bitcaster-share-sequences-'))
  await writeFile(join(root, 'seed.hex'), WALLET_SEED_HEX, { mode: 0o600 })
  const { fence } = await createSeedRecoveryProfile({
    directory: join(root, 'profile'),
    walletSeedHex: WALLET_SEED_HEX,
    nostrSecretKeyHex: NOSTR_SECRET_HEX,
    incarnationId: 'funder-share-process-0',
  })
  t.after(() => {
    process.env.BITCASTER_DAEMON_HOME = BITCASTER_DAEMON_HOME
    return rm(root, { recursive: true })
  })
  await checkFunderShareSequences(
    {
      seed: Buffer.from(WALLET_SEED_HEX, 'hex'),
      accounts: ['b'.repeat(64), 'd'.repeat(64)],
      open: (next) => sequenceWallet(t, (world = next), root, fence),
      conflicts: [
        'Stale funder share plan',
        'Stale funder share completion',
        'daemon CTF preparation counter snapshot changed',
        // Another process took the lease from a cash-out or from a recovery.
        'custody unit of work has stale or expired authority: owner changed',
        'custody scope fence is stale',
      ],
      postpones: () => true,
    },
    [5, 9, 28, 54, 71],
  )
})
