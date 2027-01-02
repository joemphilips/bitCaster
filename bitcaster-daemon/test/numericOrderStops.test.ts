import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NUMERIC_D } from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import {
  HI_MARKET_ID,
  withNumericOrderBench,
  type OrderAnswer,
  type StopPoint,
} from './support/numericOrderBench.ts'

const HELD = { cash: [700_000], HI: [2_000_000] }
const REFUSED = { status: 409, code: 'numeric-near-bound' } as const
/** The most that the input fees of the source, the settlement or the refund take here. */
const FEES = 5

interface Stop extends StopPoint {
  readonly side?: 'Buy' | 'Sell'
  readonly answer?: OrderAnswer
  /** The stored step of the order when the daemon stops. */
  readonly step: string | null
}

const ORDER = `POST /${HI_MARKET_ID}/orders`
const RESULT = 'GET /settlement-capability-results/by-operation'
const stops: Stop[] = [
  { request: 'POST /v1/restore', when: 'after', step: null },
  // The daemon stored the plan of the order. The next restore checks the outputs of its source.
  { request: 'POST /v1/restore', nth: 2, when: 'before', step: 'prepared' },
  { request: 'POST /v1/swap', when: 'before', step: 'prepared' },
  { request: 'POST /v1/swap', when: 'after', step: 'prepared' },
  { request: 'POST /v1/ctf/convert', side: 'Sell', when: 'before', step: 'prepared' },
  { request: 'POST /v1/ctf/convert', side: 'Sell', when: 'after', step: 'prepared' },
  // The new proofs are stored, and then the authorization.
  { request: 'POST /v1/checkstate', when: 'before', step: 'prepared' },
  { request: 'GET /participation-score', when: 'before', step: 'prepared' },
  { request: ORDER, when: 'before', step: 'order-requested' },
  { request: ORDER, when: 'after', step: 'order-requested' },
  { request: ORDER, side: 'Sell', when: 'after', step: 'order-requested' },
  { request: RESULT, when: 'before', step: 'order-submitted' },
  { request: 'POST /acknowledgement', when: 'before', step: 'order-submitted' },
  { request: 'POST /acknowledgement', when: 'after', step: 'order-submitted' },
  // The first swap is in the preparation of the order. The second one is the refund.
  {
    request: 'POST /v1/swap',
    nth: 2,
    answer: REFUSED,
    when: 'before',
    step: 'order-request-rejected',
  },
  {
    request: 'POST /v1/swap',
    nth: 2,
    answer: REFUSED,
    when: 'after',
    step: 'order-request-rejected',
  },
]

for (const { side = 'Buy', answer = 'accept', step, ...stop } of stops)
  test(`a daemon that stops ${stop.when} ${stop.request.replace(HI_MARKET_ID, '{market}')} ${stop.nth ?? 1} of a ${side} order loses nothing`, async (t) => {
    await withNumericOrderBench(t, HELD, async (bench) => {
      const { engine } = bench
      const params = {
        marketId: HI_MARKET_ID,
        outcomeId: 'HI',
        side,
        amountSubunits: NUMERIC_D,
        timeInForce: 'FOK' as const,
      }
      const fees = await bench.send({ method: 'order.fee-preview', params })
      assert.equal(fees.ok, true, fees.error)
      engine.answers = [answer]
      const outcome = await bench.stopAt(stop, async () => {
        await bench.send({
          method: 'order.submit',
          params: { ...params, feeConsent: fees.result as never },
        })
        await bench.recoverAll()
      })
      assert.equal(outcome, 'stopped')
      assert.deepEqual(await bench.journal(), step === null ? [] : [step])

      // A daemon that sends the order again after the restart gets a fill, so the test sees it.
      engine.answers = ['accept']
      await bench.restart()
      await bench.recoverAll()

      const unsent =
        [null, 'prepared'].includes(step) || (step === 'order-requested' && stop.when === 'before')
      assert.equal(engine.orders.length, unsent ? 0 : 1)
      const filled = engine.accepted !== null
      const { available, locked } = await bench.holdings()
      assert.deepEqual(locked, { cash: 0, HI: 0, LO: 0 })
      assert.deepEqual(await bench.journal(), step === null ? [] : ['terminal'])
      const shares = filled ? (side === 'Buy' ? 1 : -1) : 0
      const cashFee = 700_000 - shares * engine.price - available.cash
      const shareFee = 2_000_000 + shares * NUMERIC_D - available.HI
      assert.ok(cashFee >= 0 && cashFee <= FEES, `the order took ${cashFee} msat of fees`)
      // A refund of shares pays its fee in shares.
      assert.ok(shareFee >= 0 && shareFee <= (filled ? 0 : FEES), `${shareFee} msat of shares`)
    })
  })
