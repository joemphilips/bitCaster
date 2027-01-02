import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CtfRangeOrderFeeFacts } from '@bitcaster-market/client-sdk/ctfRangeOrderFeeComposition'
import type { ProtectedOrderConsentRequest } from '../src/protocol.ts'
import { mulberry32 } from '../../bitcaster-client-sdk/test/support/changedSample.ts'
import { NUMERIC_D } from '../../bitcaster-client-sdk/test/support/numericMarketFixture.ts'
import {
  feeOf,
  HI_MARKET_ID,
  withNumericOrderBench,
  type Artifact,
} from './support/numericOrderBench.ts'

const D = BigInt(NUMERIC_D)

/** The worst settlement of `shares` that the mint accepts for this authorization. */
function worstSettlement(side: 'Buy' | 'Sell', shares: bigint) {
  return ({ policy }: Artifact) => {
    const [rateN, rateD, minReceive, maxDebit] = [
      policy.rateN,
      policy.rateD,
      policy.minReceive,
      policy.maxDebit,
    ].map(BigInt) as [bigint, bigint, bigint, bigint]
    const face = shares * D
    if (side === 'Buy') {
      const debit = (face * rateD) / rateN
      return { receive: face, debit: debit < maxDebit ? debit : maxDebit }
    }
    const receive = (face * rateN + rateD - 1n) / rateD
    return { receive: receive > minReceive ? receive : minReceive, debit: face }
  }
}

/** Proofs for at least `amount`, in up to five random parts, and some more. */
function randomProofs(random: () => number, amount: number): number[] {
  const parts: number[] = []
  let left = amount
  while (parts.length < 4 && left > 1) {
    const part = 1 + Math.floor(random() * left)
    parts.push(part)
    left -= part
  }
  return [...parts, left + 100 + Math.floor(random() * 50_000)]
}

test('in the worst case that the mint accepts, an order costs no more than its ticket and its fees', async (t) => {
  const random = mulberry32(20_261_228)
  let refused = 0
  for (let run = 0; run < 12; run += 1) {
    const side = run % 2 === 0 ? 'Buy' : 'Sell'
    const shares = 1 + Math.floor(random() * 4)
    const edge = Math.floor(random() * 12_000)
    const sampled = [1 + Math.floor(random() * (NUMERIC_D - 1)), 5 + edge, NUMERIC_D - 1 - edge][
      Math.floor(run / 2) % 3
    ]!
    // Market sells at the fee boundary and one unit above it.
    const price = run === 3 ? 5_001 : run === 9 ? 5_002 : sampled
    // Every third pair has a price of the user, up to 2,000 msat worse than the market.
    const distance = Math.floor(random() * 2_000)
    const limit =
      Math.floor(run / 2) % 3 === 2
        ? side === 'Buy'
          ? Math.min(NUMERIC_D - 1, price + distance)
          : Math.max(1, price - distance)
        : undefined
    const filled = run % 4 < 2 ? shares : 1 + Math.floor(random() * shares)
    const face = shares * NUMERIC_D
    const cash = side === 'Buy' ? face : Math.floor(random() * 3) * 40_000
    const held = {
      ...(cash > 0 && { cash: randomProofs(random, cash) }),
      HI: randomProofs(random, side === 'Sell' ? face : 1_000),
    }
    await withNumericOrderBench(t, held, async (bench) => {
      const { engine } = bench
      engine.price = price
      engine.settlement = worstSettlement(side, BigInt(filled))
      const before = await bench.holdings()
      const params = {
        marketId: HI_MARKET_ID,
        outcomeId: 'HI',
        side,
        amountSubunits: face,
        timeInForce: 'FOK' as const,
        ...(limit !== undefined && { price: limit }),
      } as const
      const label = JSON.stringify({ run, side, shares, filled, price, limit, held })
      const preview = await bench.send({ method: 'order.fee-preview', params })
      const sellFee = feeOf(face.toString(2).replaceAll('0', '').length)
      const cannotSell = side === 'Sell' && Math.max(1, limit ?? price - 5_000) <= sellFee
      assert.equal(preview.ok, !cannotSell, label)
      if (!preview.ok) {
        // The payment of one share does not cover the fee: no authorization exists.
        assert.equal(preview.code, 'fee-preview-unavailable', label)
        assert.deepEqual(await bench.holdings(), before)
        refused += 1
        return
      }
      const { request, feeFacts } = preview.result as {
        request: ProtectedOrderConsentRequest
        feeFacts: CtfRangeOrderFeeFacts
      }
      const ticketLimit = BigInt(request.price)
      const bound = request.maxQuotePaymentSubunits ?? request.minQuotePaymentSubunits
      assert.equal(BigInt(bound!), BigInt(shares) * ticketLimit, label)

      const submitted = await bench.send({
        method: 'order.submit',
        params: { ...params, feeConsent: { request, feeFacts } },
      })
      assert.equal(submitted.ok, true, `${label} ${submitted.error}`)
      if (filled === shares) await bench.recoverAll()
      else {
        // The mint accepts a part of the order. The wallet takes the proofs and keeps the order open.
        await bench.recover()
        assert.deepEqual(await bench.journal(), ['order-submitted'], label)
      }
      const after = await bench.holdings()
      assert.deepEqual(after.locked, { cash: 0, HI: 0, LO: 0 }, label)

      const fees = { cash: 0n, HI: 0n }
      for (const [fee, asset] of [
        [feeFacts.sourcePreparationFeeSubunits, feeFacts.sourcePreparationAsset],
        [feeFacts.consolidationFeeSubunits, feeFacts.consolidationAsset],
      ] as const)
        fees[asset.kind === 'regular' ? 'cash' : 'HI'] += BigInt(fee)
      const settlementFee = BigInt(feeFacts.settlementInputFeeSubunits)
      const cashChange = BigInt(after.available.cash - before.available.cash)
      const shareChange = BigInt(after.available.HI - before.available.HI)
      const count = BigInt(filled)
      if (side === 'Buy') {
        assert.equal(shareChange, count * D - fees.HI, label)
        assert.ok(-cashChange <= count * (ticketLimit + settlementFee) + fees.cash, label)
        assert.ok(-cashChange <= BigInt(bound!) + settlementFee + fees.cash, label)
      } else {
        assert.equal(settlementFee, BigInt(sellFee), label)
        assert.equal(shareChange, -count * D - fees.HI, label)
        assert.ok(cashChange >= count * (ticketLimit - settlementFee) - fees.cash, label)
      }
    })
  }
  assert.ok(refused > 0 && refused < 12)
})
