import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { EngineClientError } from '@bitcaster-market/client-sdk/engineClient'
import { ctfNumericConditionId } from '@bitcaster-market/client-sdk/ctfNumericCondition'
import { previewRoll, runRoll, readRolls } from '@bitcaster-market/client-sdk/numericRoll'
import { mulberry32 } from '../../bitcaster-client-sdk/test/support/changedSample.ts'
import {
  pricedNumericPreview,
  refusedNumericPreview,
} from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import { withTestDataDir } from './dataDirTestSetup.ts'
import { bootstrapFreshDaemonProfile } from '../src/profileBootstrap.ts'
import { createDaemonStateSqliteSession } from '../src/stateSqlite.ts'
import { rollStore, updateRoll } from '../src/numericRollSqlite.ts'
import {
  encodeCanonicalRangePreparation,
  insertRangePreparation,
  transitionRangePreparation,
  readRangePreparation,
} from '../src/ctfRangeOrderJournalSqlite.ts'

const mint = 'https://mint.example',
  face = 1_000_000
const fees = {
  sourcePreparationFeeSubunits: '3',
  settlementInputFeeSubunits: '5',
  consolidationFeeSubunits: '0',
}
const bootstrap = (directory) =>
  bootstrapFreshDaemonProfile({
    directory,
    engineBaseUrl: 'https://engine.example',
    mintUrl: mint,
    walletSeedHex: '11'.repeat(64),
    nostrSecretKeyHex: '22'.repeat(32),
  })
function market(year, upper) {
  const slot = 'w' + year + '03251500',
    oracleEventId = 'usd1-' + slot + '-000001'
  const oraclePubkey = 'aa'.repeat(32)
  const conditionId = ctfNumericConditionId(
    { oraclePublicKey: oraclePubkey, eventId: oracleEventId },
    { loBound: 0, hiBound: upper, precision: 0 },
  )
  return {
    conditionId,
    numeric: {
      feed: 'usd1',
      slot,
      precision: 0,
      oraclePubkey,
      oracleEventId,
      lower: 0,
      upper,
      unit: 'usd',
      endsAt: year + '-03-25T15:00:00Z',
    },
    numericStatus: { end: null, resultValue: null, index: null },
  }
}

test('two processes compete for one roll and the same preparation revision', async () => {
  await withTestDataDir('roll-', async (directory) => {
    await bootstrap(directory)
    const compete = async (id, append) => {
      const code = `
        import {createDaemonStateSqliteSession} from './src/stateSqlite.ts'
        import {rollStore,updateRoll} from './src/numericRollSqlite.ts'
        const storage=createDaemonStateSqliteSession(process.argv[1])
        const store=rollStore(storage)
        const input=JSON.parse(process.argv[2])
        if (!input.append) {
          const row=await store.start({mint:'mint',rollId:input.id,shares:1,side:'HI',
            sourceConditionId:'s',targetConditionId:'t',orders:[],createdAtMs:1,revision:0},null)
          console.log((row.current??row).rollId)
        } else {
          try {
            await storage.transaction(db=>updateRoll(db,input.append,null,{kind:'sale',operationId:input.id}))
            console.log('saved')
          } catch(e) {
            if(e.message!=='Roll changed') throw e
            console.log('stale')
          }
        }`
      const answer = await promisify(execFile)(
        process.execPath,
        ['--input-type=module', '-e', code, directory, JSON.stringify({ id, append })],
        { cwd: new URL('../', import.meta.url), timeout: 30000 },
      )
      return answer.stdout.trim()
    }
    const ids = await Promise.all([compete('one'), compete('two')])
    assert.equal(ids[0], ids[1])
    const store = rollStore(createDaemonStateSqliteSession(directory))
    const rows = await store.rows()
    assert.equal(rows.length, 1)
    const writes = await Promise.all([compete('a', rows[0]), compete('b', rows[0])])
    assert.deepEqual(writes.sort(), ['saved', 'stale'])
    assert.equal((await store.rows())[0].orders.length, 1)
    const next = { ...rows[0], rollId: 'next', revision: 0 }
    assert.equal((await store.start(next, rows[0])).current.rollId, ids[0])
    assert.equal((await store.rows()).length, 1)
    await assert.rejects(store.stop(rows[0], 'market'), /changed/)
  })
})

test('random rolls survive SQLite commit cuts, refusal, late application, unrelated money and market end', async () => {
  await withTestDataDir('roll-', async (directory) => {
    await bootstrap(directory)
    const storage = createDaemonStateSqliteSession(directory)
    const scopeId = await storage.read(
      (db) =>
        db.prepare("SELECT scope_id FROM custody_scopes WHERE scope_kind='wallet'").get().scope_id,
    )
    const random = mulberry32(1106)
    const seen = new Set()
    let serial = 0,
      balance = 0
    for (let run = 0; run < 12; run++) {
      const source = market(2060 + run, 300),
        target = market(2080 + run, 200)
      for (const m of [source, target]) m.numericStatus.currentConditionId = target.conditionId
      const marketId = source.conditionId + '-HI'
      const applied = new Map()
      const P = 10 + Math.floor(random() * 20)
      let Q = 0,
        B = 0,
        cash = 0,
        pending = null,
        attempts = 0,
        problem = null
      const cut = async (point) => {
        seen.add(point)
        if (problem === point) throw new Error('stop')
      }
      const apply = async (fill) => {
        const { id, sale, shares } = pending
        await storage.transaction((db) => {
          const record = readRangePreparation(db, scopeId, id)
          transitionRangePreparation(db, {
            scopeId,
            rangeOperationId: id,
            from: record.lifecycleState,
            expectedRevision: record.revision,
            to: 'terminal',
            updatedAtMs: Date.now(),
          })
        })
        if (fill) {
          const amount = shares * 500000 + (sale ? -8 : 8)
          applied.set(id, { shares, cash: amount })
          if (sale) {
            Q += shares
            cash += amount
          } else {
            B += shares
            cash -= amount
          }
          balance += sale ? amount : -amount
        } else applied.set(id, 'released')
        pending = null
      }
      function open() {
        const store = rollStore(storage)
        return {
          ...store,
          rows: async () =>
            (await store.rows()).filter((r) => r.sourceConditionId === source.conditionId),
          mint,
          score: async () => ({ enabled: false, balance: 0 }),
          held: async () => P - Q,
          market: async (id) => (id === source.conditionId ? source : target),
          async start(...args) {
            const row = await store.start(...args)
            await cut('start')
            return row
          },
          async stop(...args) {
            const saved = await store.stop(...args)
            await cut('stop')
            return saved
          },
          fees: async () => ({ fees, headroom: 2 }),
          preview: async (r) => {
            const max = (r.side === 'Sell' ? 3 : 2) * face
            if (r.faceAmountSubunits > max) {
              const p = refusedNumericPreview('insufficient_liquidity', 'numeric-position-limit')
              p.numeric.maxFaceAmountSubunits = max
              return p
            }
            const p = pricedNumericPreview(r, 500000)
            Object.assign(p.numeric, {
              readingIndex: r.side === 'Sell' ? 150 : 100,
              carryRatePpm: 0,
            })
            return p
          },
          result: async (_, l) => applied.get(l.operationId) ?? 'pending',
          async place(row, { ticket: { request: r, marketId }, bound }) {
            const sale = r.side === 'Sell',
              shares = r.amountSubunits / face,
              id = 'range-' + ++serial
            const need = Math.ceil((Q * 2) / 3) - B
            const canBuy = Math.min(need, 2, Math.floor((cash - 10) / 505000))
            const expected = canBuy > 0 ? canBuy : Math.min(3, P - Q)
            if (pending || shares !== expected || sale !== canBuy <= 0 || (!sale && bound > cash))
              problem = 'unsafe order'
            attempts++
            const conditionId = (sale ? source : target).conditionId
            await storage.transaction(
              (db) => {
                insertRangePreparation(db, {
                  scopeId,
                  rangeOperationId: id,
                  sourceOperationId: 's' + id,
                  authorizationId: 'a' + id,
                  clientOrderId: 'c' + id,
                  orderRouteId: marketId,
                  normalizedMint: mint,
                  conditionId,
                  side: r.side,
                  unit: 'msat',
                  tokenSide: 'Outcome',
                  priceSubunits: r.price,
                  amountSubunits: r.amountSubunits,
                  minimumFillAmountSubunits: r.amountSubunits,
                  consolidateProofs: false,
                  divisibility: face,
                  authorizationExpiresAtUnixSeconds: 2e9,
                  preparationBytes: encodeCanonicalRangePreparation({ rangeOperationId: id }),
                  feeConsentBytes: null,
                  createdAtMs: Date.now(),
                })
                updateRoll(db, row, null, { operationId: id, kind: sale ? 'sale' : 'purchase' })
              },
              {
                injectFault: (phase) => {
                  if (phase === 'before-commit' && problem === 'rollback') {
                    seen.add(problem)
                    throw Error('stop')
                  }
                },
              },
            )
            pending = { id, sale, shares }
            await cut('preparation')
            if (problem === 'refused' || problem === 'lost') {
              seen.add(problem)
              return problem === 'refused' ? 'refused' : 'interrupted'
            }
            await apply(problem !== 'stop')
            await cut('application')
            return null
          },
        }
      }
      const preview = () => previewRoll(open(), marketId, P)
      const first = await preview()
      for (let step = 0; step < 80; step++) {
        problem = [
          'start',
          'stop',
          'preparation',
          'rollback',
          'refused',
          'lost',
          'application',
          null,
        ][Math.floor(random() * 8)]
        const p = step === 0 ? first : await preview()
        try {
          await runRoll(open(), p)
        } catch (e) {
          assert.equal(e.message, 'stop')
        }
        assert.notEqual(problem, 'unsafe order')
        assert.ok(Q <= P && cash >= 0 && B <= Math.ceil((Q * 2) / 3))
        const sent = attempts
        balance += Math.floor(random() * 2e6) - 800000
        applied.set('unrelated-' + step, { shares: 1, cash: Math.abs(balance) })
        const check = async () => {
          const state = (await readRolls(open()))[0]
          assert.deepEqual(
            [state.sold, state.bought, state.cash, state.goal],
            [Q, B, cash, Math.ceil((Q * 2) / 3)],
          )
          assert.equal(attempts, sent)
          return state
        }
        let state = await check()
        if (pending) {
          assert.equal(state.status, 'recovering')
          await runRoll(open(), await preview())
          assert.equal(attempts, sent)
          const late = random() < 0.65
          if (problem === 'refused' && late) seen.add('late')
          await apply(late)
          state = await check()
        }
        if (run % 3 === 0 && step === 4) {
          target.numericStatus.end = {}
          state = await check()
          assert.equal(state.canContinue, false)
          seen.add('market')
          break
        }
        if (state.status === 'done') {
          assert.equal(Q, P)
          seen.add('done')
          break
        }
      }
      const rows = await rollStore(storage).rows()
      const count = await storage.read(
        (db) => db.prepare('SELECT count(*) n FROM daemon_ctf_range_preparations').get().n,
      )
      assert.equal(count, rows.flatMap((r) => r.orders).length)
    }
    for (const name of [
      'start',
      'stop',
      'rollback',
      'preparation',
      'application',
      'late',
      'lost',
      'market',
      'done',
    ])
      assert.ok(seen.has(name), name)
  })
})

test('the roll RPC binds a continuation and refuses to buy Score', async () => {
  await withTestDataDir('roll-', async (directory) => {
    const { dispatch } = await import('../src/server.ts')
    await bootstrap(directory)
    const storage = createDaemonStateSqliteSession(directory)
    const store = rollStore(storage)
    const source = market(2080, 200),
      target = market(2081, 200)
    for (const m of [source, target]) {
      m.numericStatus.currentConditionId = target.conditionId
      Object.assign(m, {
        baseAsset: 'sat',
        divisibility: face,
        state: 'open',
        outcomes: ['HI', 'LO'],
        latestConfirmedTrades: [],
      })
      m.numeric.generation = 1
    }
    const asset = { kind: 'regular', unit: 'msat' }
    let balance = 20
    let attempts = 0,
      allowed = 0,
      charges = 0
    const deps = {
      createEngineClient: () => ({
        submitOrder: async () => {
          throw new EngineClientError(402, 'Score', 'settlement-capability-score-required')
        },
        queryMarkets: async (q) => ({
          markets: [q.ids[0] === source.conditionId ? source : target],
        }),
        getMarket: async () => target,
        previewNumericOrder: async (r) => {
          const p = pricedNumericPreview(r, 500000)
          Object.assign(p.numeric, { readingIndex: 100, carryRatePpm: 0 })
          return p
        },
        getParticipationScore: async () => ({ enabled: true, balance }),
        getDurableRecipientDeliveryStatus: async () => {
          charges++
        },
        submitDurableRecipientDelivery: async () => {
          charges++
        },
      }),
      rollCoordinator: {
        rollResult: async () => ({ shares: 2, cash: 999990 }),
        rollFees: async () => ({
          headroom: 1,
          fees: {
            ...fees,
            sourceMode: 'wallet-send',
            settlementAsset: asset,
            sourcePreparationAsset: asset,
            consolidationAsset: asset,
          },
        }),
      },
      prepareSettlementCapability: async (input, client, check) => {
        attempts++
        await check(5)
        allowed++
      },
      participationScoreOps: {
        quote: async () => {
          charges++
        },
        deliver: async () => {
          charges++
        },
      },
    }
    const params = { marketId: source.conditionId + '-HI' }
    const { emptyDaemonState, writeState } = await import('../src/state.ts')
    const state = emptyDaemonState()
    const at = new Date().toISOString()
    state.wallet.proofs.push({
      proof: {
        id: '01' + '33'.repeat(32),
        amount: 2 * face,
        secret: 'proof-secret',
        C: 'proof-signature',
      },
      mintUrl: mint,
      state: 'available',
      asset: {
        kind: 'Outcome',
        conditionId: source.conditionId,
        outcomeSetId: 'HI',
        baseAsset: 'sat',
        unit: 'msat',
      },
      createdAt: at,
      updatedAt: at,
    })
    await writeState(state)
    const start = await dispatch({ method: 'order.roll', params }, deps)
    assert.ok(start.ok, start.error)
    assert.equal(start.result.shares, 2)
    assert.equal(start.result.order.ticket.request.side, 'Sell')
    assert.deepEqual(await store.rows(), [])
    const row = await store.start(
      {
        rollId: 'roll',
        mint,
        sourceConditionId: source.conditionId,
        side: 'HI',
        targetConditionId: target.conditionId,
        orders: [],
        shares: 2,
        stopReason: null,
        revision: 0,
        createdAtMs: 1,
      },
      null,
    )
    await storage.transaction((db) =>
      updateRoll(db, row, null, { operationId: 'sale', kind: 'sale' }),
    )
    const preview = await dispatch({ method: 'order.roll', params }, deps)
    assert.ok(preview.ok, preview.error)
    assert.equal(preview.result.order.ticket.request.amountSubunits, face)
    const confirm = preview.result.consent
    await dispatch(
      { method: 'order.roll', params: { ...params, confirm: { ...confirm, target: 'wrong' } } },
      deps,
    )
    assert.equal(attempts, 0)
    const result = await dispatch({ method: 'order.roll', params: { ...params, confirm } }, deps)
    assert.equal(result.result.stopReason, 'score')
    assert.equal(result.result.purchaseScore, 120)
    assert.equal(attempts, 0)
    assert.equal(allowed + charges, 0)
    const list = await dispatch({ method: 'order.rolls' }, deps)
    assert.equal(list.result[0].cash, 999990)
    assert.equal(attempts, 0)

    assert.equal(list.result[0].stopReason, 'score')
    balance = 120
    deps.prepareSettlementCapability = async ({ clientOrderId, marketId }, client, check) => {
      await check(1)
      return {
        operationId: 'purchase',
        admission: { clientOrderId, marketId },
        consolidation: { feeSubunits: 0, operationIds: [] },
        recordRejected: async () => {},
      }
    }
    const retry = await dispatch({ method: 'order.roll', params }, deps)
    const refused = await dispatch(
      { method: 'order.roll', params: { ...params, confirm: retry.result.consent } },
      deps,
    )
    assert.equal(refused.result.stopReason, 'score')
    deps.prepareSettlementCapability = async () => {
      throw Error('storage unavailable')
    }
    const fresh = await dispatch({ method: 'order.roll', params }, deps)
    const stopped = await dispatch(
      { method: 'order.roll', params: { ...params, confirm: fresh.result.consent } },
      deps,
    )
    assert.equal(stopped.result.stopReason, 'interrupted')
    const conflict = await dispatch(
      { method: 'order.roll', params: { ...params, shares: 1 } },
      deps,
    )
    assert.match(conflict.error, /open roll has 2 shares.*without --shares/i)
  })
})

test('only the winning SQLite continuation places an order or stops the roll', async () => {
  await withTestDataDir('roll-', async (directory) => {
    await bootstrap(directory)
    const storage = createDaemonStateSqliteSession(directory)
    const store = rollStore(storage)
    const source = market(2080, 200),
      target = market(2081, 200)
    for (const m of [source, target]) m.numericStatus.currentConditionId = target.conditionId
    const entered = Promise.withResolvers(),
      go = Promise.withResolvers()
    const placed = []
    const adapter = {
      ...store,
      mint,
      score: async () => ({ enabled: true, balance: 1000 }),
      held: async () => 2,
      market: async (id) => (id === source.conditionId ? source : target),
      preview: async (r) => {
        const p = pricedNumericPreview(r, 500000)
        Object.assign(p.numeric, { readingIndex: 100, carryRatePpm: 0 })
        return p
      },
      fees: async () => ({ fees, headroom: 2 }),
      result: async (_, l) =>
        l.kind === 'sale' ? { shares: 2, cash: 999990 } : { shares: 1, cash: 500005 },
      place: async (row, { ticket }) => {
        const kind = ticket.request.side === 'Sell' ? 'sale' : 'purchase'
        placed.push(kind)
        if (placed.length === 1) {
          entered.resolve()
          await go.promise
        }
        await storage.transaction((db) => updateRoll(db, row, null, { operationId: kind, kind }))
        return null
      },
    }
    const preview = () => previewRoll(adapter, source.conditionId + '-HI')
    await store.start((await preview()).row, null)
    const p = await preview()
    const winner = runRoll(adapter, p)
    await entered.promise
    await runRoll(adapter, p)
    const during = await store.rows()
    go.resolve()
    const done = await winner
    assert.equal(during[0].revision, 2)
    assert.deepEqual(placed, ['sale', 'purchase'])
    assert.equal(done.status, 'done')
    const saved = (await store.rows())[0]
    assert.equal(saved.stopReason, 'done')
    await assert.rejects(store.stop(saved, 'failed'), /changed/)
  })
})
