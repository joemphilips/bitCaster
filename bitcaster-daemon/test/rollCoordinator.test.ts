import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  NUMERIC_CONDITION_ID,
  NUMERIC_MINT_URL,
} from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import { HI_MARKET_ID, withNumericOrderBench } from './support/numericOrderBench.ts'
import { createDaemonStateSqliteSession } from '../src/stateSqlite.ts'
import { rollStore } from '../src/numericRollSqlite.ts'

for (const side of ['Sell', 'Buy', 'unfunded'] as const) {
  test(`roll journal and real ${side} custody agree after restart and application`, async (t) => {
    await withNumericOrderBench(t, { HI: [3_000_000], cash: [1_500_000] }, async (bench) => {
      const sale = side !== 'Buy'
      const store = rollStore(createDaemonStateSqliteSession(bench.directory))
      const row = await store.start(
        {
          mint: NUMERIC_MINT_URL,
          sourceConditionId: sale ? NUMERIC_CONDITION_ID : 'b'.repeat(64),
          targetConditionId: sale ? 'b'.repeat(64) : NUMERIC_CONDITION_ID,
          side: 'HI',
          rollId: 'one',
          shares: 2,
          createdAtMs: Date.now(),
          revision: 0,
          orders: [],
          stopReason: null,
        },
        null,
      )
      const draft = {
        marketId: HI_MARKET_ID,
        outcomeId: 'HI',
        side: sale ? 'Sell' : 'Buy',
        amountSubunits: 2_000_000,
        timeInForce: 'FOK',
      }
      const preview = await bench.send({ method: 'order.fee-preview', params: draft })
      assert.equal(preview.ok, true)
      const params = { ...draft, feeConsent: preview.result }
      bench.roll = { ...row, revision: 0 }
      assert.equal((await bench.send({ method: 'order.submit', params })).ok, false)
      assert.deepEqual(await bench.journal(), [])
      assert.deepEqual((await store.rows())[0].orders, [])
      bench.roll = row
      if (side === 'unfunded') {
        const before = await bench.holdings()
        const at = { request: 'POST /v1/restore', nth: 2, when: 'before' } as const
        assert.equal(
          await bench.stopAt(at, () => bench.send({ method: 'order.submit', params })),
          'stopped',
        )
        assert.deepEqual(await bench.journal(), ['prepared'])
        await bench.restart()
        await bench.recover()
        assert.deepEqual(await bench.journal(), ['terminal'])
        assert.deepEqual(await bench.holdings(), before)
        assert.equal(await bench.result((await store.rows())[0]), 'released')
        assert.equal(bench.engine.orders.length, 0)
        return
      }
      // A recovery pass between the stored preparation and its reservation leaves the order alone.
      const fetch = globalThis.fetch
      let restores = 0
      t.mock.method(globalThis, 'fetch', async (input: string, init?: RequestInit) => {
        if (String(input).endsWith('/v1/restore') && ++restores === 2) {
          assert.deepEqual(await bench.journal(), ['prepared'])
          await bench.recover()
          assert.deepEqual(await bench.journal(), ['prepared'])
        }
        return fetch(input, init)
      })
      const answer = await bench.send({ method: 'order.submit', params })
      assert.ok(restores >= 2)
      assert.equal(answer.ok, true, answer.error)
      const saved = (await store.rows())[0]
      assert.deepEqual(saved.orders, [
        { kind: sale ? 'sale' : 'purchase', operationId: answer.result.operationId },
      ])
      assert.equal(await bench.result(saved), 'pending')
      await bench.restart()
      assert.equal(await bench.result(saved), 'pending')
      const terminal = bench.wait(saved.orders[0].operationId)
      await bench.recoverAll()
      assert.equal(await terminal, true)
      assert.equal(await bench.wait(saved.orders[0].operationId), true)
      const balance = (await bench.holdings()).available.cash
      assert.deepEqual(await bench.result(saved), {
        shares: 2,
        cash: Math.abs(balance - 1_500_000),
      })
      assert.equal(bench.engine.orders.length, 1)
      await assert.rejects(bench.result({ ...saved, side: 'LO' }), /Wrong roll/)
    })
  })
}
