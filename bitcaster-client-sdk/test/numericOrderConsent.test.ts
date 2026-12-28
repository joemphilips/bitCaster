import assert from 'node:assert/strict'
import { test } from 'node:test'
import { planCtfRangeOrderAuthorization } from '../src/ctfRangeOrderAuthorization.ts'
import { buildNumericTradeTicket } from '../src/tradeTicket.ts'
import { mulberry32 } from './support/changedSample.ts'
import {
  NUMERIC_D,
  NUMERIC_FEE_PPK,
  NUMERIC_KEYSET_KEYS,
  numericPreviewRequest,
  pricedNumericPreview,
} from './support/numericMarketFixture.ts'

const D = BigInt(NUMERIC_D)

interface Policy {
  readonly rateN: string
  readonly rateD: string
  readonly minReceive: string
  readonly maxDebit: string
}

/** The rules of the mint that one settlement breaks: `PoolPolicy::validate_totals` of NUT-CTF. */
function mintRefusals(
  policy: Policy,
  inputTotal: bigint,
  receive: bigint,
  change: bigint,
): string[] {
  if (BigInt(policy.maxDebit) > inputTotal || change > inputTotal || change < 0n) return ['totals']
  const debit = inputTotal - change
  return [
    ...(receive * BigInt(policy.rateD) >= debit * BigInt(policy.rateN) ? [] : ['rate']),
    ...(receive >= BigInt(policy.minReceive) ? [] : ['minimum receive']),
    ...(debit <= BigInt(policy.maxDebit) ? [] : ['maximum debit']),
  ]
}

function mintPermits(policy: Policy, inputTotal: bigint, receive: bigint, change: bigint): boolean {
  return mintRefusals(policy, inputTotal, receive, change).length === 0
}

/** The fee bound of the mint for the proofs of one authorization. The plan must show the same value. */
function feeBoundOf(plan: {
  readonly authorizationAmounts: readonly string[]
  readonly participantFeeAllocationUpperBound: string
}): bigint {
  const fee = (BigInt(plan.authorizationAmounts.length) * BigInt(NUMERIC_FEE_PPK) + 999n) / 1000n
  assert.equal(BigInt(plan.participantFeeAllocationUpperBound), fee)
  return fee
}

/** The ticket of an order from the preview price, and the authorization that the wallet signs. */
function consent(side: 'Buy' | 'Sell', shares: number, price: number) {
  const request = numericPreviewRequest({
    side,
    price: side === 'Buy' ? NUMERIC_D - 1 : 1,
    faceAmountSubunits: shares * NUMERIC_D,
  })
  const answer = pricedNumericPreview(request, price)
  answer.numeric.maxFaceAmountSubunits = shares * NUMERIC_D
  const ticket = buildNumericTradeTicket({ previewRequest: request, previewResponse: answer })
  const plan = () =>
    planCtfRangeOrderAuthorization({
      side,
      priceNumerator: ticket.request.price,
      amountSubunits: ticket.request.amountSubunits,
      divisibility: NUMERIC_D,
      inputFeePpk: NUMERIC_FEE_PPK,
      offerKeysetKeys: NUMERIC_KEYSET_KEYS,
      maxPoolEntries: 128,
      maxInputs: 64,
    })
  return { ticket, plan }
}

function samplePrice(random: () => number, run: number): number {
  const edge = Math.floor(random() * 12_000)
  if (run % 4 === 0) return 1 + edge
  if (run % 4 === 1) return NUMERIC_D - 1 - edge
  return 1 + Math.floor(random() * (NUMERIC_D - 1))
}

test('a purchase never pays more than the confirmed bound plus the fee bound', () => {
  const random = mulberry32(1_000_061)
  for (let run = 0; run < 400; run += 1) {
    const shares = BigInt(1 + Math.floor(random() * (run % 5 === 0 ? 3_000 : 60)))
    const { ticket, plan: makePlan } = consent('Buy', Number(shares), samplePrice(random, run))
    const plan = makePlan()
    const limit = BigInt(ticket.request.price)
    const fee = feeBoundOf(plan)
    const input = BigInt(plan.inputAmount)
    const bound = shares * limit + fee
    assert.equal(BigInt(ticket.request.maxQuotePaymentSubunits!), shares * limit)
    assert.equal(BigInt(plan.policy.maxDebit), bound)
    assert.equal(BigInt(plan.manifest.maxReceive), shares * D)
    assert.ok(input >= bound)
    const permits = (receive: bigint, debit: bigint) =>
      mintPermits(plan.policy, input, receive, input - debit)
    // The whole order at the limit is permitted. One msat more is not.
    assert.equal(permits(shares * D, bound), true)
    assert.equal(permits(shares * D, bound + 1n), false)
    // With more input and more shares, one msat above the bound breaks the maximum debit only.
    assert.deepEqual(mintRefusals(plan.policy, bound + D, (shares + 1n) * D, D - 1n), [
      'maximum debit',
    ])
    // One share less than one share is never a result.
    assert.equal(permits(D - 1n, 0n), false)
    for (let sample = 0; sample < 12; sample += 1) {
      const filled = 1n + BigInt(Math.floor(random() * Number(shares)))
      const receive =
        sample % 3 === 0 ? filled * D - BigInt(Math.floor(random() * 1_000)) : filled * D
      const perShare = (receive * (limit + fee)) / D
      const debit =
        sample % 2 === 0
          ? perShare + BigInt(Math.floor(random() * 3)) - 1n
          : BigInt(Math.floor(random() * Number(input + 1n)))
      if (debit < 0n || debit > input) continue
      if (!permits(receive, debit)) {
        assert.ok(debit > perShare || debit > bound || receive < D)
        continue
      }
      assert.ok(debit <= bound, 'the debit is above the bound of the whole order')
      assert.ok(debit * D <= receive * (limit + fee), 'the rate is worse than the limit')
      if (receive === filled * D) assert.ok(debit <= filled * (limit + fee))
    }
  }
})

test('a sale of k shares never gives less than k times the limit minus the fee bound', () => {
  const random = mulberry32(2_000_061)
  let refusedBeforeLock = 0
  for (let run = 0; run < 1_500; run += 1) {
    const shares = BigInt(1 + Math.floor(random() * (run % 5 === 0 ? 3_000 : 60)))
    const { ticket, plan: makePlan } = consent('Sell', Number(shares), samplePrice(random, run))
    const limit = BigInt(ticket.request.price)
    assert.equal(BigInt(ticket.request.minQuotePaymentSubunits!), shares * limit)
    let plan: ReturnType<typeof makePlan>
    try {
      plan = makePlan()
    } catch (error) {
      // The limit is not above the fee bound: no authorization exists, so nothing is locked.
      assert.match(String(error), /sell fee exceeds the minimum whole-share receive amount/)
      assert.ok(limit <= 7n)
      refusedBeforeLock += 1
      continue
    }
    const fee = feeBoundOf(plan)
    const input = BigInt(plan.inputAmount)
    const worst = limit - fee
    assert.ok(worst > 0n)
    assert.equal(input, shares * D)
    assert.equal(BigInt(plan.policy.maxDebit), shares * D)
    assert.equal(BigInt(plan.policy.minReceive), worst)
    const permits = (sold: bigint, receive: bigint) =>
      mintPermits(plan.policy, input, receive, input - sold)
    for (let sample = 0; sample < 12; sample += 1) {
      const filled = sample === 0 ? shares : 1n + BigInt(Math.floor(random() * Number(shares)))
      // k shares at the worst price are permitted. One msat less is not.
      assert.equal(permits(filled * D, filled * worst), true)
      assert.equal(permits(filled * D, filled * worst - 1n), false)
      const sold = filled * D - BigInt(Math.floor(random() * 1_000))
      const receive = (sold * worst) / D + BigInt(Math.floor(random() * 3)) - 1n
      if (receive >= 0n && permits(sold, receive))
        assert.ok(receive * D >= sold * worst, 'the rate is worse than the limit')
    }
    // With more input and a high payment, one msat above the order breaks the maximum debit only.
    assert.deepEqual(mintRefusals(plan.policy, input + D, (shares + 1n) * D, D - 1n), [
      'maximum debit',
    ])
  }
  assert.ok(refusedBeforeLock > 0)
})
