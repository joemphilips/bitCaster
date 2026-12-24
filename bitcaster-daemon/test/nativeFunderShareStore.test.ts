import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { StatementSync } from 'node:sqlite'
import test from 'node:test'
import { bytesToHex } from '@noble/curves/utils.js'
import {
  OutputData,
  createBlindSignature,
  createDLEQProof,
  deriveKeysetId,
  pointFromHex,
  type Mint,
  type SerializedBlindedMessage,
} from '@cashu/cashu-ts'
import {
  mintDenominationKeys,
  mintDenominationPrivateKey,
} from '../../bitcaster-client-sdk/test/support/mintDenominationKeys.ts'
import { createNativeLightningOps } from '../src/nativeLightningOps.ts'
import { updateNativeConfig } from '../src/nativeConfig.ts'
import { dispatch, type DispatchDependencies, type DaemonServerOptions } from '../src/server.ts'
import { claimCustodyScopeLease } from '../src/profileFencing.ts'
import { readExactBoundCounter, reserveDaemonKeysetCounter } from '../src/state.ts'
import { readActivityRows } from './nativeActivityTestHelpers.ts'
import { readAvailableWalletProofs } from './support/availableWalletProofs.ts'
import { createSeedRecoveryProfile } from './seedRecoveryTestSupport.ts'
import { cashOutFunderShare } from '@bitcaster-market/client-sdk/funderShareCashOut'
import { createNativeFunderShareStore } from '../src/nativeFunderShareStore.ts'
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
import { createDaemonStateSqliteSession } from '../src/stateSqlite.ts'

const MINT_URL = 'https://mint.example'
const WALLET_SEED_HEX = '11'.repeat(64)
const NOSTR_SECRET_HEX = '22'.repeat(32)
function keyset(n: number) {
  const root = new Uint8Array(32).fill(n)
  const keys = mintDenominationKeys(root, ['1', '2', '4'])
  const id = deriveKeysetId(keys, { unit: 'msat', versionByte: 1 })
  return { id, unit: 'msat', keys, root }
}
const first = keyset(1)
const second = keyset(2)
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
    [first, second].map(({ id, keys, unit }) => ({ id, keys, unit, active: id === active.id }))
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
  assert.deepEqual(await store.load(foreignAccount), { state: 'open', plans: [] })
  await assert.rejects(store.load(foreignWallet), /Foreign/)
  for (const other of [foreignAccount, foreignWallet]) {
    await assert.rejects(store.append(other, previous, plan, change, keys), /Foreign/)
    await assert.rejects(store.close(other, [plan], { state: 'paid-elsewhere' }), /Foreign|Stale/)
  }
  await assert.rejects(store.close(scope, [plan, plan], { state: 'paid-elsewhere' }), /Stale/)
  assert.equal((await store.load(scope)).plans.length, 1)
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

test('actual startup and both hub reconnects leave a pending share alone', async (t) => {
  const f = await shareFixture(t, 'pending')
  assert.equal((await f.run()).result.state, 'pending')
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
    assert.deepEqual((await dispatch(list, deps)).result.unfinished, [unfinished])
  } finally {
    shutdown()
    assert.equal(await exit.promise, 0)
  }
  assert.equal(fetch.mock.callCount(), 0)
})
